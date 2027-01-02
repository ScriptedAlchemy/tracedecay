import { OrchestrationV2ExecutionNodeJson, OrchestrationV2RunJson, OrchestrationV2TurnItemJson } from '@t3tools/contracts';
import type { FeatureContextRequest } from '@t3tools/plugin-api/feature-context';
import {
  FeatureEvidenceError, type FeatureEvidence, type FeatureEvidenceKind, type FeatureEvidenceWorkspace,
} from '@t3tools/plugin-api/feature-evidence';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { fileObservations } from './fileEvidence.ts';
import { Decision } from './impact.ts';
import type { ContextCheckout, ScoutEdit } from './recall/context.ts';
import { delegatedNothing, latestScoutItem, wholePage } from './recall/scout.ts';

export const scoutCommand = 'tracedecay scout';
const sequenceWindow = 512;
const maxFileItems = 16;
const recordLimit = 8192;
const validPath = Schema.is(Decision.fields.path);
// Reject unknown run metadata instead of discarding a possible routing marker.
const decodeRun = Schema.decodeEffect(Schema.fromJsonString(OrchestrationV2RunJson), { onExcessProperty: 'error' });
const decodeItem = Schema.decodeEffect(Schema.fromJsonString(OrchestrationV2TurnItemJson));
const decodeNode = Schema.decodeEffect(Schema.fromJsonString(OrchestrationV2ExecutionNodeJson));

type FileChange = Extract<typeof OrchestrationV2TurnItemJson.Type, { type: 'file_change' }>;
type FinishedChange = FileChange & { readonly completedAt: DateTime.Utc; readonly nodeId: NonNullable<FileChange['nodeId']> };

export const findScoutEdit = Effect.fn('TraceDecay.findScoutEdit')(function* (
  request: FeatureContextRequest,
  evidence: FeatureEvidence['Service'],
  workspace: FeatureEvidenceWorkspace,
  checkout: ContextCheckout,
  requestedAt: DateTime.Utc,
) {
  const { revision, watermark } = workspace;

  // An edit's relative path alone cannot establish its historical checkout. Require the
  // run's creation in the covered window and reject any later event that can move it.
  const changes = yield* evidence.readChanges({
    afterSequence: Math.max(0, watermark - sequenceWindow), throughSequence: watermark, limit: 100,
  });
  if (changes.completeness !== 'complete' || changes.throughSequence !== watermark) return;
  const created = changes.items.findLast(change => change.subject === 'thread' && change.eventType === 'run.created' &&
    (request.phase === 'start' ? change.entityId !== request.runId : change.entityId === request.runId));
  if (!created?.entityId || changes.items.some(change => change.sequence > created.sequence && (
    change.subject === 'project' || change.eventType === 'thread.metadata-updated' ||
    change.eventType === 'thread.provider-switched' || change.eventType === 'thread.deleted' ||
    change.eventType === 'thread.created' || change.eventType === 'checkpoint.rollback-requested' ||
    change.eventType === 'execution-evidence.invalidated' || change.eventType === 'thread.invalidated'
  ))) return;

  const read = Effect.fn('TraceDecay.readScoutRecord')(function* (kind: FeatureEvidenceKind, id: string) {
    const record = yield* evidence.readRecord({ kind, id, revision, offset: 0, limit: recordLimit });
    if (record.revision !== revision) return yield* new FeatureEvidenceError({ reason: 'stale' });
    if (record.completeness === 'complete' && record.nextOffset === null)
      return record.json;
  });
  const runJson = yield* read('run', created.entityId);
  if (runJson === undefined) return;
  const run = yield* decodeRun(runJson);
  if (run.id !== created.entityId || run.threadId !== request.scope.threadId || run.rootNodeId === null ||
    run.startedAt === null || run.providerThreadId !== request.providerThreadId || run.delegatedTaskId !== undefined ||
    run.delegatedCompletion !== undefined || (request.phase === 'start' ? run.status !== 'completed' || run.completedAt === null
      : run.activeAttemptId !== request.attemptId || (run.status !== 'running' && run.status !== 'waiting'))) return;

  // A coordinator's completion cohort can be cleared after delivery. Settled
  // subagents still establish delegation even if the edit hangs off the root.
  const children = yield* evidence.query({ kind: 'subagent', runId: run.id, revision, limit: 1 });
  if (children.revision !== revision) return yield* new FeatureEvidenceError({ reason: 'stale' });
  if (!delegatedNothing(children)) return;

  const page = yield* evidence.query({ kind: 'turn-item', runId: run.id, turnItemFilter: 'file-changes',
    revision, limit: maxFileItems });
  if (page.revision !== revision) return yield* new FeatureEvidenceError({ reason: 'stale' });
  if (!wholePage(page)) return;
  const edits: FileChange[] = [];
  for (const entry of page.items) {
    if (entry.runId !== run.id || entry.characters > recordLimit) return;
    const json = yield* read('turn-item', entry.id);
    if (json === undefined) return;
    const item = yield* decodeItem(json);
    if (item.id !== entry.id || item.runId !== run.id || item.threadId !== run.threadId) return;
    if (item.type === 'file_change') edits.push(item);
    else if (item.type !== 'checkpoint') return;
  }
  const latest = latestScoutItem(edits, edit => DateTime.toEpochMillis(edit.updatedAt), DateTime.toEpochMillis(requestedAt),
    (edit): edit is FinishedChange => edit.status === 'completed' && edit.completedAt !== null && edit.nodeId !== null &&
      edit.providerThreadId === request.providerThreadId && edit.toolNonExecutionKind === undefined &&
      edit.deferredWork === undefined && edit.operation !== 'delete' && edit.operation !== 'move');
  if (!latest || !changes.items.some(change => change.subject === 'thread' && change.eventType === 'turn-item.updated' &&
      change.entityId === latest.id && change.sequence > created.sequence)) return;
  if (DateTime.isLessThan(latest.completedAt, run.startedAt) ||
    DateTime.isGreaterThan(latest.completedAt, latest.updatedAt) ||
    (run.completedAt && DateTime.isGreaterThan(latest.completedAt, run.completedAt))) return;

  const nodeJson = yield* read('node', latest.nodeId);
  const rootJson = yield* read('node', run.rootNodeId);
  if (nodeJson === undefined || rootJson === undefined) return;
  const node = yield* decodeNode(nodeJson);
  const root = yield* decodeNode(rootJson);
  if (node.id !== latest.nodeId || node.kind !== 'tool_call' || node.status !== 'completed' ||
    node.providerTurnId !== latest.providerTurnId || (root.providerTurnId !== null && root.providerTurnId !== latest.providerTurnId) ||
    node.parentNodeId !== run.rootNodeId || root.id !== run.rootNodeId || root.kind !== 'root_turn' ||
    root.parentNodeId !== null || (request.phase === 'start' ? root.status !== 'completed' :
      root.status !== 'running' && root.status !== 'waiting') ||
    [node, root].some(owner => owner.threadId !== run.threadId || owner.runId !== run.id ||
      owner.rootNodeId !== root.id || owner.providerThreadId !== request.providerThreadId)) return;

  const gaps = new Set<string>();
  const files = fileObservations(latest, workspace, null, gaps);
  const file = files[0];
  if (files.length !== 1 || !file || (latest.changes?.length ?? 0) > 1 || gaps.size || !validPath(file.path) ||
    file.action === 'delete' || file.action === 'rename') return;
  return { id: latest.id, completedAt: latest.completedAt, path: file.path, checkout } satisfies ScoutEdit;
});
