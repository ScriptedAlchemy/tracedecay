import { isAbsolute } from 'node:path';
import { OrchestrationV2ExecutionNodeJson, OrchestrationV2RunJson, OrchestrationV2TurnItemJson } from '@t3tools/contracts';
import { FeatureEvidenceError, type FeatureEvidence, type FeatureEvidenceKind, type FeatureEvidencePage,
  type FeatureEvidenceWorkspace } from '@t3tools/plugin-api/feature-evidence';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import * as Struct from 'effect/Struct';
import { decodeFileItem, turnItemType } from '../fileEvidence.ts';
import { checkoutHistory } from '../threadWork.ts';
import { lineageMaxEdits, type LineageEdit, type LineageGap } from './definition.ts';
import { localPath, patchHunks, type PatchHunk } from './patch.ts';

const { file_change } = Schema.Union(OrchestrationV2TurnItemJson.members).pipe(Schema.toTaggedUnion('type')).cases;
const decodeEdit = Schema.decodeUnknownResult(Schema.fromJsonString(file_change.mapFields(Struct.pick([
  'id', 'threadId', 'runId', 'nodeId', 'providerThreadId', 'providerTurnId', 'nativeItemRef', 'status',
  'startedAt', 'completedAt', 'updatedAt', 'toolNonExecutionKind', 'fileName', 'changes', 'diffStr',
]))));
const decodeNode = Schema.decodeUnknownResult(Schema.fromJsonString(OrchestrationV2ExecutionNodeJson));
const decodeRun = Schema.decodeUnknownResult(Schema.fromJsonString(OrchestrationV2RunJson));
type Edit = ReturnType<typeof decodeEdit> extends Result.Result<infer A, unknown> ? A : never;
type Node = typeof OrchestrationV2ExecutionNodeJson.Type;
export type ObservedEdit = Omit<LineageEdit, 'hunks'> & { hunks: readonly PatchHunk[]; bound: boolean };

const maxItems = 100;
const chunkSize = 8_192;
const maxRecord = 4 * chunkSize;
const maxHistory = 24 * chunkSize;
const maxNodes = 8;
export const stale = () => new FeatureEvidenceError({ reason: 'stale' });

export const readEdits = Effect.fn('TraceDecay.lineage.readEdits')(function* (
  source: FeatureEvidence['Service'], workspace: FeatureEvidenceWorkspace,
  root: string, filePath: string, gaps: Set<LineageGap>,
) {
  const { scope: { threadId }, revision } = workspace;
  let remaining = maxHistory;
  let itemsScanned = 0;
  const edits: ObservedEdit[] = [];
  const ownerRecords = new Map<string, string | null>();
  const read = Effect.fn('TraceDecay.lineage.readRecord')(function* (
    kind: FeatureEvidenceKind, id: string, expected?: number,
  ) {
    let offset = 0;
    let json = '';
    do {
      if (remaining <= 0 || (expected !== undefined && (expected > maxRecord || expected - offset > remaining))) {
        gaps.add('record-limit');
        return null;
      }
      const part = yield* source.readRecord({ kind, id, revision, offset, limit: Math.min(chunkSize, remaining) })
        .pipe(Effect.catch(error => error.reason === 'not-found' ? Effect.succeed(null) : Effect.fail(error)));
      if (part === null) {
        gaps.add('record-unavailable');
        return null;
      }
      if (part.revision !== revision) return yield* stale();
      const next = offset + Array.from(part.json).length;
      if (part.characters > maxRecord) {
        gaps.add('record-limit');
        return null;
      }
      if (part.encoding !== 'orchestration-v2-json' || next === offset || next > part.characters ||
          (expected !== undefined && expected !== part.characters) ||
          part.nextOffset !== (next === part.characters ? null : next) ||
          part.completeness !== (next === part.characters ? 'complete' : 'more')) {
        gaps.add('record-unavailable');
        return null;
      }
      remaining -= next - offset;
      expected = part.characters;
      json += part.json;
      if (part.nextOffset === null) return json;
      if (part.characters - next > remaining) {
        gaps.add('record-limit');
        return null;
      }
      offset = next;
    } while (true);
  });
  const readOwnerRecord = Effect.fn('TraceDecay.lineage.readOwnerRecord')(function* (kind: 'node' | 'run', id: string) {
    const key = JSON.stringify([kind, id]);
    const cached = ownerRecords.get(key);
    if (cached !== undefined) return cached;
    const body = yield* read(kind, id);
    ownerRecords.set(key, body);
    return body;
  });

  const verifyExecution = Effect.fn('TraceDecay.lineage.verifyExecution')(function* (item: Edit) {
    if (item.status !== 'completed' || item.completedAt === null || item.startedAt === null ||
        item.nodeId === null || item.toolNonExecutionKind !== undefined ||
        DateTime.isLessThan(item.completedAt, item.startedAt) || DateTime.isGreaterThan(item.completedAt, item.updatedAt)) return;
    let id: Node['id'] | null = item.nodeId;
    let rootId: Node['id'] | undefined;
    let child: Node | undefined;
    const seen = new Set<string>();
    for (let depth = 0; depth < maxNodes && id !== null; depth++) {
      if (seen.has(id)) return;
      seen.add(id);
      const decoded = decodeNode(yield* readOwnerRecord('node', id));
      if (Result.isFailure(decoded)) return;
      const node: Node = decoded.success;
      if (node.id !== id || node.threadId !== threadId || node.runId !== item.runId ||
          node.providerThreadId !== item.providerThreadId ||
          // T3 creates a run root before the provider reports its turn ID.
          // Only that run's independently validated root may lack this field.
          (node.providerTurnId !== item.providerTurnId &&
            !(item.runId !== null && depth > 0 && node.id === rootId && node.providerTurnId === null)) ||
          !settled(node, depth) || (rootId !== undefined && rootId !== node.rootNodeId)) return;
      if (depth === 0) {
        if (node.kind !== 'tool_call' || node.completedAt === null || !sameProviderRef(item.nativeItemRef, node.nativeItemRef) ||
            !DateTime.Equivalence(node.startedAt, item.startedAt) || !DateTime.Equivalence(node.completedAt, item.completedAt)) return;
        rootId = node.rootNodeId;
      } else if (child?.completedAt && node.completedAt && DateTime.isGreaterThan(child.completedAt, node.completedAt)) return;
      if (node.id === rootId) {
        if (depth === 0 || node.kind !== 'root_turn' || node.parentNodeId !== null ||
            DateTime.isGreaterThan(node.startedAt, item.startedAt) ||
            (node.completedAt && DateTime.isLessThan(node.completedAt, item.completedAt))) return;
        let run: LineageEdit['run'] = null;
        if (item.runId !== null) {
          const decodedRun = decodeRun(yield* readOwnerRecord('run', item.runId));
          if (Result.isFailure(decodedRun)) return;
          const record = decodedRun.success;
          if (record.id !== item.runId || record.threadId !== threadId || record.rootNodeId !== node.id ||
              record.providerThreadId !== item.providerThreadId || record.startedAt === null ||
              DateTime.isGreaterThan(record.startedAt, item.startedAt) ||
              (record.completedAt && DateTime.isLessThan(record.completedAt, item.completedAt))) return;
          run = { id: record.id, status: record.status };
        } else if ((item.providerThreadId === null || item.providerTurnId === null) &&
                   item.nativeItemRef?.strength !== 'strong') return;
        return { owner: { threadId, rootNodeId: node.id, toolNodeId: item.nodeId,
          providerThreadId: item.providerThreadId, providerTurnId: item.providerTurnId }, run };
      }
      if (node.kind === 'root_turn') return;
      child = node;
      id = node.parentNodeId;
    }
  });

  const binding = yield* Effect.cached(checkoutHistory(source, workspace));

  const cursors = new Set<string>();
  const ids = new Set<string>();
  let cursor: string | null = null;
  do {
    const page: FeatureEvidencePage = yield* source.query({ kind: 'turn-item', turnItemFilter: 'file-changes', revision,
      limit: Math.min(25, maxItems - itemsScanned), ...(cursor === null ? {} : { cursor }) });
    if (page.revision !== revision) return yield* stale();
    if (page.items.length > Math.min(25, maxItems - itemsScanned) ||
        (page.completeness === 'complete') !== (page.nextCursor === null) ||
        (page.nextCursor !== null && (!page.items.length || cursors.has(page.nextCursor)))) {
      gaps.add('history-limit');
      break;
    }
    itemsScanned += page.items.length;
    for (const row of page.items) {
      if (ids.has(row.id)) {
        gaps.add('invalid-edit');
        continue;
      }
      ids.add(row.id);
      const json = yield* read('turn-item', row.id, row.characters);
      if (json === null) continue;
      if (turnItemType(json) === 'checkpoint') {
        const decoded = decodeFileItem(json);
        if (Result.isFailure(decoded) || decoded.success.type !== 'checkpoint' || decoded.success.id !== row.id ||
            decoded.success.threadId !== threadId || decoded.success.runId !== row.runId) gaps.add('invalid-edit');
        else if (decoded.success.files.some(file => localPath(root, file.path, workspace.cwd) === filePath)) gaps.add('checkpoint-observation');
        continue;
      }
      const decoded = decodeEdit(json);
      if (Result.isFailure(decoded) || decoded.success.id !== row.id || decoded.success.threadId !== threadId ||
          decoded.success.runId !== row.runId) {
        gaps.add('invalid-edit');
        continue;
      }
      const item = decoded.success;
      if (item.nativeItemRef?.driver === 'claudeAgent' && !item.changes?.length &&
          /^(?:edit|multi[ _-]?edit|notebook[ _-]?edit|write) result$/i.test(item.fileName)) {
        gaps.add('path-unverified');
        continue;
      }
      const declared = item.changes?.length ? item.changes : [{ path: item.fileName, oldPath: undefined, operation: 'unknown' }];
      const candidates = declared.flatMap(change => {
        // Resolve relative provider paths from the thread cwd, including when the selected
        // repository is nested under that cwd. Absolute paths must remain inside the selected root.
        const path = localPath(root, change.path, workspace.cwd);
        const previousPath = change.oldPath === undefined ? null : localPath(root, change.oldPath, workspace.cwd);
        if (path !== filePath && previousPath !== filePath) return [];
        if (path === null || (change.oldPath !== undefined && previousPath === null)) {
          gaps.add('path-unverified');
          return [];
        }
        const action: LineageEdit['action'] = change.operation === 'rename' || (change.operation === 'update' && previousPath !== null && previousPath !== path)
          ? 'rename' : change.operation === 'add' || change.operation === 'delete' ? change.operation
            : change.operation === 'update' || change.operation === 'modify' ? 'update' : 'unknown';
        // A full path inside the selected root says which checkout it is in, wherever the thread has been since.
        const located = isAbsolute(change.path) && (change.oldPath === undefined || isAbsolute(change.oldPath));
        return [{ filePath: path, previousPath: previousPath === path ? null : previousPath, action, located }];
      });
      if (candidates.length !== 1) {
        if (candidates.length > 1) gaps.add('path-unverified');
        continue;
      }
      const { located, ...candidate } = candidates[0]!;
      if (edits.length >= lineageMaxEdits) {
        gaps.add('result-limit');
        continue;
      }
      const execution = yield* verifyExecution(item);
      if (!execution) {
        gaps.add('execution-unverified');
        continue;
      }
      const bound = located || ((yield* binding)?.(item) ?? false);
      if (!bound) gaps.add('checkout-unverified');
      const oldPath = candidate.action === 'add' ? null : candidate.previousPath ?? candidate.filePath;
      const newPath = candidate.action === 'delete' ? null : candidate.filePath;
      let action = candidate.action;
      let hunks = patchHunks(item.diffStr, root, oldPath, newPath, declared.length === 1 && action === 'update', workspace.cwd);
      if (!item.changes?.length && action === 'unknown') {
        // Claude's structured edit can identify add/delete in the file headers alone.
        const created = patchHunks(item.diffStr, root, null, candidate.filePath, false, workspace.cwd);
        const deleted = patchHunks(item.diffStr, root, candidate.filePath, null, false, workspace.cwd);
        if (Number(Boolean(hunks)) + Number(Boolean(created)) + Number(Boolean(deleted)) === 1) {
          action = created ? 'add' : deleted ? 'delete' : 'update';
          hunks = hunks ?? created ?? deleted;
        } else hunks = null;
      }
      if (!hunks) gaps.add('patch-unavailable');
      edits.push({ ...candidate, action, itemId: item.id, ...execution, hunks: hunks ?? [], bound });
    }
    cursor = page.nextCursor;
    if (cursor !== null) cursors.add(cursor);
  } while (cursor !== null && itemsScanned < maxItems && remaining > 0);
  if (cursor !== null) gaps.add('history-limit');
  return { edits, itemsScanned };
});

/**
 * The tool call itself must have completed. The turn and any agent around it may still be running, as they are when a
 * thread reads the edits of its current turn; the edit then reports its run as running.
 */
function settled(node: Node, depth: number): node is Node & { startedAt: NonNullable<Node['startedAt']> } {
  if (node.startedAt === null) return false;
  if (depth > 0 && node.status === 'running' && node.completedAt === null) return true;
  return node.status === 'completed' && node.completedAt !== null && !DateTime.isGreaterThan(node.startedAt, node.completedAt);
}

function sameProviderRef(left: Edit['nativeItemRef'], right: Node['nativeItemRef']) {
  if (left === null || right === null) return left === right;
  return left.driver === right.driver && left.nativeId === right.nativeId && left.strength === right.strength;
}
