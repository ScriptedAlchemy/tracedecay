import { OrchestrationV2ExecutionNodeJson, OrchestrationV2RunJson } from '@t3tools/contracts';
import type { FeatureContextRequest } from '@t3tools/plugin-api/feature-context';
import {
  FeatureEvidenceError, type FeatureEvidence, type FeatureEvidenceKind, type FeatureEvidenceWorkspace,
} from '@t3tools/plugin-api/feature-evidence';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import { decodeFileItem, fileObservations, type FileItem } from './fileEvidence.ts';
import { Decision } from './impact.ts';
import type { ContextCheckout, ScoutEdit } from './recall/context.ts';
import { latestScoutItem } from './recall/scout.ts';

export const scoutCommand = 'tracedecay scout';
const sequenceWindow = 512;
const maxFileItems = 16;
const recordLimit = 8192;
const validPath = Schema.is(Decision.fields.path);
const decodeRun = Schema.decodeEffect(Schema.fromJsonString(OrchestrationV2RunJson));
const decodeNode = Schema.decodeEffect(Schema.fromJsonString(OrchestrationV2ExecutionNodeJson));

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
    run.startedAt === null || run.providerThreadId !== request.providerThreadId || run.delegatedTaskId ||
    run.routingCoordinator || (request.phase === 'start' ? run.status !== 'completed' || run.completedAt === null
      : run.activeAttemptId !== request.attemptId || (run.status !== 'running' && run.status !== 'waiting'))) return;

  const page = yield* evidence.query({ kind: 'turn-item', runId: run.id, turnItemFilter: 'file-changes',
    revision, limit: maxFileItems });
  if (page.revision !== revision) return yield* new FeatureEvidenceError({ reason: 'stale' });
  if (page.completeness !== 'complete' || page.nextCursor !== null) return;
  const edits: Extract<FileItem, { type: 'file_change' }>[] = [];
  for (const entry of page.items) {
    if (entry.runId !== run.id || entry.characters > recordLimit) return;
    const json = yield* read('turn-item', entry.id);
    if (json === undefined) return;
    const item = decodeFileItem(json);
    if (Result.isFailure(item) || item.success.id !== entry.id || item.success.runId !== run.id ||
      item.success.threadId !== run.threadId) return;
    if (item.success.type === 'file_change') edits.push(item.success);
  }
  const latest = latestScoutItem(edits);
  if (!latest || latest.status !== 'completed' || latest.completedAt === null || latest.nodeId === null ||
    !changes.items.some(change => change.subject === 'thread' && change.eventType === 'turn-item.updated' &&
      change.entityId === latest.id && change.sequence > created.sequence)) return;
  if (DateTime.isLessThan(latest.completedAt, run.startedAt) ||
    DateTime.isGreaterThan(latest.completedAt, latest.updatedAt) ||
    DateTime.isGreaterThan(latest.updatedAt, requestedAt) ||
    (run.completedAt && DateTime.isGreaterThan(latest.completedAt, run.completedAt))) return;

  const nodeJson = yield* read('node', latest.nodeId);
  const rootJson = yield* read('node', run.rootNodeId);
  if (nodeJson === undefined || rootJson === undefined) return;
  const node = yield* decodeNode(nodeJson);
  const root = yield* decodeNode(rootJson);
  if (node.id !== latest.nodeId || node.kind !== 'tool_call' || node.status !== 'completed' ||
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
