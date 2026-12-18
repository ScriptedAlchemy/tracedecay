import { createHash } from 'node:crypto';
import { OrchestrationV2TurnItemJson } from '@t3tools/contracts';
import type { FeatureEvidenceWorkspace } from '@t3tools/plugin-api/feature-evidence';
import * as DateTime from 'effect/DateTime';
import * as Schema from 'effect/Schema';
import * as Struct from 'effect/Struct';
import type { ToolObservation } from '../../../dashboard/src/workspaces/agents/squad/model.ts';
import { activity } from './toolActivity.ts';

const { cases } = Schema.Union(OrchestrationV2TurnItemJson.members).pipe(Schema.toTaggedUnion('type'));
const status = Schema.Literals(['completed', 'failed', 'cancelled', 'interrupted']);
const fields = ['type', 'id', 'threadId', 'runId', 'nodeId', 'startedAt', 'completedAt', 'updatedAt',
  'toolNonExecutionKind'] as const;
const terminalToolItem = Schema.Union([
  cases.command_execution
    .mapFields(Struct.pick([...fields, 'input', 'exitCode']))
    .mapFields(selected => ({ ...selected, status })),
  cases.file_search
    .mapFields(Struct.pick(fields))
    .mapFields(selected => ({ ...selected, status })),
  cases.web_search
    .mapFields(Struct.pick(fields))
    .mapFields(selected => ({ ...selected, status })),
  cases.dynamic_tool
    .mapFields(Struct.pick([...fields, 'toolName']))
    .mapFields(selected => ({ ...selected, status })),
]).pipe(Schema.toTaggedUnion('type'));

export const isToolItemType = (type: string | undefined) =>
  type !== undefined && Object.hasOwn(terminalToolItem.cases, type);

export const decodeToolItem = Schema.decodeUnknownResult(Schema.fromJsonString(terminalToolItem));
export type ToolItem = typeof terminalToolItem.Type;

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
  scope: FeatureEvidenceWorkspace['scope'],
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
  const id = createHash('sha256')
    .update(JSON.stringify([scope.environmentId, scope.projectId, item.threadId, item.id]))
    .digest('hex');
  return { id, at: DateTime.formatIso(at), kind: classified.kind, status: item.status, checkoutId,
    ...('exitCode' in item && item.exitCode !== undefined && { exitCode: item.exitCode }) };
}
