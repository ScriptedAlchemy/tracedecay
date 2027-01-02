import { OrchestrationV2TurnItemJson } from '@t3tools/contracts';
import type { FeatureEvidenceWorkspace } from '@t3tools/plugin-api/feature-evidence';
import * as DateTime from 'effect/DateTime';
import * as Schema from 'effect/Schema';
import * as Struct from 'effect/Struct';
import type { ToolObservation } from '../../../dashboard/src/workspaces/agents/squad/model.ts';
import { jsonDigest } from './core/digest.ts';
import { activity, readTarget } from './toolActivity.ts';
import { workspacePath } from './fileEvidence.ts';

const { cases } = Schema.Union(OrchestrationV2TurnItemJson.members).pipe(Schema.toTaggedUnion('type'));
const status = Schema.Literals(['completed', 'failed', 'cancelled', 'interrupted']);
const fields = ['type', 'id', 'threadId', 'runId', 'nodeId', 'startedAt', 'completedAt', 'updatedAt',
  'toolNonExecutionKind'] as const;
const terminalToolItem = Schema.Union([
  cases.command_execution
    .mapFields(Struct.pick([...fields, 'input', 'exitCode']))
    .mapFields(selected => ({ ...selected, status })),
  cases.file_search
    .mapFields(Struct.pick([...fields, 'results']))
    .mapFields(selected => ({ ...selected, status })),
  cases.web_search
    .mapFields(Struct.pick(fields))
    .mapFields(selected => ({ ...selected, status })),
  cases.dynamic_tool
    .mapFields(Struct.pick([...fields, 'toolName', 'input', 'nativeItemRef']))
    .mapFields(selected => ({ ...selected, status })),
]).pipe(Schema.toTaggedUnion('type'));

export const isToolItemType = (type: string | undefined) =>
  type !== undefined && Object.hasOwn(terminalToolItem.cases, type);

export const decodeToolItem = Schema.decodeUnknownResult(Schema.fromJsonString(terminalToolItem));
export type ToolItem = typeof terminalToolItem.Type;

/** The files a finished tool names, or nothing when T3 recorded none. */
export function toolPaths(item: ToolItem): readonly string[] | undefined {
  if (item.type === 'file_search') return item.results?.map(result => result.fileName);
  const target = item.type === 'dynamic_tool' ? readTarget(item) : undefined;
  return target === undefined ? undefined : [target];
}

function fileAccess(
  item: ToolItem,
  workspace: FeatureEvidenceWorkspace,
  checkoutId: string | null,
  gaps: Set<string>,
): ToolObservation['fileAccess'] {
  if (item.status !== 'completed') return undefined;
  const targets = toolPaths(item);
  const kind = item.type === 'file_search' ? 'search' : 'read';
  if (checkoutId === null || item.threadId !== workspace.scope.threadId || targets === undefined) {
    gaps.add('Some completed code tools had no auditable file targets in this checkout.');
    return undefined;
  }
  const paths = targets.map(path => workspacePath(workspace.cwd, path));
  if (paths.some(path => path === null)) {
    gaps.add('Some completed code tools had unsafe or ambiguous file targets.');
    return undefined;
  }
  const normalized = [...new Set(paths.filter((path): path is string => path !== null))].sort();
  return normalized.length ? { kind, paths: normalized } : undefined;
}

type RunNode = {
  readonly id: string; readonly kind: string; readonly threadId: string; readonly runId: string | null;
  readonly rootNodeId: string; readonly parentNodeId: string | null; readonly status: string;
};

// T3 records a launched run's workspace setup as this command on the run's root turn.
// The host ran it before the provider started, so no agent owns it.
export const isWorkspacePreparation = (item: ToolItem, node: RunNode | undefined) =>
  item.type === 'command_execution' && item.input === 'Preparing workspace' && node !== undefined &&
  node.id === item.nodeId && node.kind === 'root_turn' && node.rootNodeId === node.id &&
  node.parentNodeId === null && node.threadId === item.threadId && node.runId === item.runId &&
  node.status !== 'rolled_back';

export function toolObservation(
  item: ToolItem,
  workspace: FeatureEvidenceWorkspace,
  checkoutId: string | null,
  gaps: Set<string>,
): ToolObservation | null {
  const classified = activity(item);
  if (!classified || classified.kind === 'file_change') return null;
  const at = item.completedAt ?? item.updatedAt;
  if ((item.startedAt && DateTime.toEpochMillis(item.startedAt) > DateTime.toEpochMillis(at)) ||
    DateTime.toEpochMillis(at) > DateTime.toEpochMillis(item.updatedAt)) {
    gaps.add('Some tool history records had inconsistent timestamps.');
    return null;
  }
  const id = jsonDigest([workspace.scope.environmentId, workspace.scope.projectId, item.threadId, item.id]);
  const access = classified.kind === 'file_search' ? fileAccess(item, workspace, checkoutId, gaps) : undefined;
  return { id, at: DateTime.formatIso(at), kind: classified.kind, status: item.status, checkoutId,
    ...(access && { fileAccess: access }),
    ...('exitCode' in item && item.exitCode !== undefined && { exitCode: item.exitCode }) };
}
