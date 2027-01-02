import { isAbsolute, relative, resolve, sep } from 'node:path';
import { OrchestrationV2TurnItemJson } from '@t3tools/contracts';
import type { FeatureEvidenceWorkspace } from '@t3tools/plugin-api/feature-evidence';
import * as DateTime from 'effect/DateTime';
import * as Schema from 'effect/Schema';
import * as Struct from 'effect/Struct';
import type { FileObservation } from '../../../dashboard/src/workspaces/agents/squad/model.ts';
import { jsonDigest } from './core/digest.ts';

export const claudeItem = Schema.is(Schema.Struct({ driver: Schema.Literal('claudeAgent') }));
const { cases } = Schema.Union(OrchestrationV2TurnItemJson.members).pipe(Schema.toTaggedUnion('type'));
const itemFields = ['type', 'id', 'threadId', 'runId', 'nodeId', 'status', 'startedAt', 'completedAt', 'updatedAt',
  'toolNonExecutionKind'] as const;
const fileItem = Schema.Union([
  cases.file_change.mapFields(Struct.pick([...itemFields, 'fileName', 'changes', 'nativeItemRef', 'additions', 'deletions'])),
  cases.checkpoint.mapFields(Struct.pick([...itemFields, 'files'])),
]);
export type FileItem = typeof fileItem.Type;
export const decodeFileItem = Schema.decodeUnknownResult(Schema.fromJsonString(fileItem));

// The stored JSON encodes the item type before its body, so a first slice is enough to read it.
export function turnItemType(prefix: string): string | undefined {
  for (const match of prefix.matchAll(/"type"\s*:\s*"([a-z_]+)"/g)) {
    try {
      const header = JSON.parse(prefix.slice(0, match.index + match[0].length) + '}');
      if (header.type === match[1]) return match[1];
    } catch {
      // A match within a nested value does not form a complete top-level object.
    }
  }
  return undefined;
}

export function workspacePath(cwd: string, path: string) {
  if (!isAbsolute(cwd) || !path.trim() || /[\p{Cc}\p{Cf}]/u.test(path)) return null;
  const nonWorkspacePrefix = /^(?:[a-z][a-z0-9+.-]*:|~\/)/i;
  if (
    (!isAbsolute(path) && nonWorkspacePrefix.test(path)) ||
    (sep === '/' && path.includes('\\')) ||
    path.split(sep === '/' ? '/' : /[\\/]/).includes('..')
  )
    return null;
  const local = relative(cwd, resolve(cwd, path));
  if (!local || local === '..' || local.startsWith('..' + sep) || isAbsolute(local) || local.length > 2048)
    return null;
  const normalized = local.split(sep).join('/');
  return nonWorkspacePrefix.test(normalized) ? null : normalized;
}

/** Claude's adapter writes these in place of a file name until the tool call names its file. */
const placeholderName = (item: Pick<FileItem, 'type'> & { readonly nativeItemRef?: unknown }, fileName: string) =>
  claudeItem(item.nativeItemRef) && /^(?:file|(?:edit|multi[ _-]?edit|notebook[ _-]?edit|write) result)$/i.test(fileName);

/** Every path a record names, as T3 stored it. A placeholder names none. */
export function namedPaths(item: FileItem): readonly string[] {
  if (item.type === 'checkpoint') return item.files.map(file => file.path);
  if (item.changes?.length) return item.changes.map(change => change.path);
  return placeholderName(item, item.fileName) ? [] : [item.fileName];
}

const fileActions = new Set(['add', 'delete', 'update', 'modify', 'rename', 'copy']);
const checkpointActions = new Set(['added', 'deleted', 'modified', 'renamed', 'copied']);

// T3 names why a tool did not run. Only a person's refusal rejects the edit itself.
export const refusedEdit = (item: FileItem) => item.type === 'file_change' &&
  (item.toolNonExecutionKind === 'declined' || item.toolNonExecutionKind === 'user-rejected');

export function fileObservations(
  item: FileItem,
  workspace: FeatureEvidenceWorkspace,
  checkoutId: string | null,
  gaps: Set<string>,
): FileObservation[] {
  const id = jsonDigest([workspace.scope.environmentId, workspace.scope.projectId, item.threadId, item.id]);
  const observedAt = item.completedAt ?? item.updatedAt;
  if ((item.startedAt && DateTime.isLessThan(observedAt, item.startedAt)) ||
      DateTime.isGreaterThan(observedAt, item.updatedAt)) {
    gaps.add('Some file history records had inconsistent timestamps.');
    return [];
  }
  const at = DateTime.formatIso(observedAt);
  const refused = refusedEdit(item);
  const paths =
    item.type === 'checkpoint'
      ? item.files.map((file) => ({
          path: file.path, additions: file.additions, deletions: file.deletions,
          action: checkpointActions.has(file.kind) ? file.kind : null,
        }))
      : item.changes?.length
        ? item.changes.map((change) => ({
            path: change.path,
            oldPath: change.operation === 'update' || change.operation === 'rename' ? change.oldPath : undefined,
            // Per-turn totals cannot be assigned to each path of a multi-file edit.
            additions: item.changes?.length === 1 ? item.additions : undefined,
            deletions: item.changes?.length === 1 ? item.deletions : undefined,
            action:
              change.oldPath && change.oldPath !== change.path && change.operation === 'update'
                ? 'rename'
                : fileActions.has(change.operation)
                  ? change.operation
                  : null,
          }))
        : [{ path: item.fileName, action: null, additions: item.additions, deletions: item.deletions }];
  const observations = new Map<string, FileObservation>();
  for (const entry of paths) {
    const placeholder = item.type === 'file_change' && !item.changes?.length && placeholderName(item, entry.path);
    const path = placeholder ? null : workspacePath(workspace.cwd, entry.path);
    if (path === null) {
      gaps.add('Some file observations had no safe workspace-relative path.');
      continue;
    }
    const old = 'oldPath' in entry && typeof entry.oldPath === 'string' && entry.oldPath;
    const previousPath = old && workspacePath(workspace.cwd, old);
    if (old && !previousPath) gaps.add('A rename had no safe workspace-relative source path.');
    if (!observations.has(path))
      observations.set(path, {
        id,
        path,
        kind: item.type,
        status: item.status,
        at,
        checkoutId,
        ...(refused && { refused }),
        ...(entry.action && { action: entry.action }),
        ...(previousPath && previousPath !== path && { previousPath }),
        ...(entry.additions !== undefined && { additions: entry.additions }),
        ...(entry.deletions !== undefined && { deletions: entry.deletions }),
      });
  }
  return [...observations.values()];
}
