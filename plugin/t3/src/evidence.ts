import {
  OrchestrationV2AppThreadJson, OrchestrationV2ExecutionNodeJson,
  OrchestrationV2ProviderThreadJson, OrchestrationV2RuntimeRequestJson,
  OrchestrationV2SubagentJson, type ThreadId,
} from '@t3tools/contracts';
import {
  FeatureEvidenceError, type FeatureEvidence, type FeatureEvidenceKind,
  type FeatureEvidenceRecord, type FeatureEvidencePage,
} from '@t3tools/plugin-api/feature-evidence';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import * as Result from 'effect/Result';
import type { Actor, Operation } from '../../../dashboard/src/workspaces/agents/squad/model.ts';
import type { ThreadSummary } from './schema.ts';
import { threadKey } from './projection.ts';
import { threadCheckout, threadLinkedWork } from './threadWork.ts';

const itemInfo = Schema.Union([Schema.Struct({
  type: Schema.Literal('approval_request'),
  requestId: Schema.String,
  reason: Schema.optionalKey(Schema.String),
  prompt: Schema.optionalKey(Schema.String),
}), Schema.Struct({
  type: Schema.Literal('user_input_request'),
  requestId: Schema.String,
  questions: Schema.Array(Schema.Struct({ question: Schema.String })),
}), Schema.Struct({
  type: Schema.String,
})]);
const stamp = (date: DateTime.Utc | null) => date === null ? null : DateTime.formatIso(date);

export const readThread = Effect.fn('TraceDecay.readThread')(function* (
  source: FeatureEvidence['Service'], threadId: ThreadId,
) {
  const workspace = yield* source.readWorkspace;
  const { scope, revision, watermark, threadTitle, threadDeleted, projectDeleted, threadArchived } = workspace;
  if (threadDeleted || projectDeleted || threadArchived || scope.threadId !== threadId) {
    return yield* new FeatureEvidenceError({ reason: 'invalid-scope' });
  }
  const gaps = new Set<string>();
  const jsonFor = Effect.fn('TraceDecay.jsonFor')(function* (kind: FeatureEvidenceKind, id: string) {
    let offset: number | null = 0;
    let json = '';
    do {
      const chunk: FeatureEvidenceRecord = yield* source.readRecord({
        kind, id, revision, offset, limit: 8192,
      });
      if (chunk.characters > 131072) {
        gaps.add('An oversized source record was omitted.');
        return null;
      }
      json += chunk.json;
      offset = chunk.nextOffset;
    } while (offset !== null);
    return json;
  });
  let truncatedChildren = false;
  const read = Effect.fn('TraceDecay.read')(function* <S extends Schema.ConstraintDecoder<unknown, never>>(
    kind: FeatureEvidenceKind, schema: S, activeOnly: boolean,
  ) {
    const decode = Schema.decodeEffect(Schema.fromJsonString(schema));
    const records: Array<S['Type']> = [];
    let cursor: string | null = null;
    let remaining = 200;
    do {
      const page: FeatureEvidencePage = yield* source.query({
        kind, revision, limit: 100, ...(activeOnly ? { activeOnly: true } : {}),
        ...(cursor === null ? {} : { cursor }),
      });
      for (const item of page.items) {
        if (item.characters > 131072) {
          gaps.add('An oversized source record was omitted.');
          continue;
        }
        const json = yield* jsonFor(kind, item.id);
        if (json !== null) records.push(yield* decode(json));
      }
      cursor = page.nextCursor;
      remaining -= page.items.length;
    } while (cursor !== null && remaining > 0);
    if (cursor !== null) {
      gaps.add('A thread has additional records beyond the display limit.');
      if (kind === 'subagent' && !activeOnly) truncatedChildren = true;
    }
    return records;
  });

  const [thread] = yield* read('thread', OrchestrationV2AppThreadJson, false);
  if (!thread) gaps.add('Thread metadata is unavailable.');
  if (thread && (thread.id !== threadId || thread.projectId !== scope.projectId))
    return yield* new FeatureEvidenceError({ reason: 'invalid-scope' });
  const pending = yield* read('runtime-request', OrchestrationV2RuntimeRequestJson, true);
  const nodes = yield* read('node', OrchestrationV2ExecutionNodeJson, true);
  const children = yield* read('subagent', OrchestrationV2SubagentJson, false);
  if (truncatedChildren) {
    const seen = new Set(children.map(child => child.id));
    const live = yield* read('subagent', OrchestrationV2SubagentJson, true);
    children.push(...live.filter(child => !seen.has(child.id)));
  }
  const providers = yield* read('provider-thread', OrchestrationV2ProviderThreadJson, true);
  const items = pending.length === 0 ? [] : yield* read('turn-item', itemInfo, false);
  const root = threadKey(threadId);
  const byNode = new Map(nodes.map((node) => [node.id, node]));
  const aliases = new Map(children.map((child) => [
    child.id, child.childThreadId === null ? JSON.stringify(['node', threadId, child.id]) : threadKey(child.childThreadId),
  ]));
  const ancestors = new Set([
    ...children.map((child) => child.parentNodeId),
    ...nodes.map((node) => node.parentNodeId),
    ...providers.map((provider) => provider.ownerNodeId),
    ...pending.map((request) => request.nodeId),
  ]);
  const decodeNode = Schema.decodeEffect(Schema.fromJsonString(OrchestrationV2ExecutionNodeJson));
  let budget = 200;
  for (const id of ancestors) {
    if (id === null || aliases.has(id) || byNode.has(id)) continue;
    if (budget-- === 0) {
      gaps.add('Some ancestors exceed the display limit.');
      break;
    }
    const result = yield* jsonFor('node', id).pipe(Effect.result);
    if (Result.isFailure(result)) {
      if (result.failure.reason === 'not-found') continue;
      return yield* result.failure;
    }
    if (result.success === null) continue;
    const node = yield* decodeNode(result.success);
    byNode.set(id, node);
    ancestors.add(node.parentNodeId);
  }
  function owner(nodeId: typeof nodes[number]['parentNodeId']): string | null {
    const seen = new Set<string>();
    while (nodeId !== null && !seen.has(nodeId)) {
      seen.add(nodeId);
      const actor = aliases.get(nodeId);
      if (actor) return actor;
      const node = byNode.get(nodeId);
      if (!node) return null;
      if (node.kind === 'root_turn') return root;
      nodeId = node.parentNodeId;
    }
    return null;
  }
  const rootParent = thread?.lineage.relationshipToParent === 'subagent' ? thread.lineage.parentThreadId : null;
  const current = nodes.filter((node) => node.kind === 'root_turn');
  const checkout = threadCheckout(workspace);
  const work = thread && threadLinkedWork(thread);
  const actors: Actor[] = [{
    ...(checkout && { checkout }), ...(work?.length && { work }),
    id: root, name: threadTitle.slice(0, 120) || threadId, provider: thread?.providerInstanceId ?? 'Unknown provider',
    parentId: rootParent === null ? null : threadKey(rootParent),
    link: rootParent === null ? 'root' : 'linked',
    status: current.length === 1 ? current[0]!.status : null,
    startedAt: current.length === 1 ? stamp(current[0]!.startedAt) : null, endedAt: null,
  }];
  const operations: Operation[] = [];
  for (const child of children) {
    const id = aliases.get(child.id)!;
    const parentId = owner(child.parentNodeId);
    actors.push({
      id, parentId, name: child.title?.slice(0, 120) || child.driver,
      provider: child.providerInstanceId, link: parentId === null ? 'missing_parent' : 'linked',
      status: child.status, startedAt: stamp(child.startedAt), endedAt: stamp(child.completedAt),
    });
    if (['pending', 'running', 'waiting'].includes(child.status)) {
      operations.push({ id: JSON.stringify([threadId, 'delegate', child.id]), actorId: parentId,
        kind: 'subagent', label: child.title?.slice(0, 120) || 'Delegation', status: child.status });
    }
  }
  for (const node of nodes) {
    if (node.kind !== 'tool_call' && node.kind !== 'hook') continue;
    operations.push({ id: JSON.stringify([threadId, 'call', node.id]), actorId: owner(node.parentNodeId),
      kind: node.kind, label: node.kind === 'hook' ? 'Hook' : 'Tool call', status: node.status });
  }
  for (const provider of providers) {
    for (const task of provider.pendingBackgroundTasks ?? []) {
      if (task.kind === 'subagent' && task.childThreadId &&
        children.some((child) => child.childThreadId === task.childThreadId)) continue;
      const actorId = provider.ownerNodeId === null ? root : owner(provider.ownerNodeId);
      operations.push({ id: JSON.stringify(['background', provider.id, task.taskId]),
        actorId, kind: task.kind, label: task.description?.slice(0, 120) || task.kind, status: 'pending' });
    }
  }
  const requests = pending.map((request) => {
    const actorId = owner(request.nodeId);
    const item = items.find((entry) => 'requestId' in entry && entry.requestId === request.id);
    const reason = item && 'requestId' in item
      ? item.type === 'approval_request' ? item.reason ?? item.prompt : item.questions[0]?.question
      : null;
    const capability = request.responseCapability;
    return {
      owner: { ...scope, requestId: request.id },
      implicated: actorId === null ? null : { actorId, precision: 'ancestor' as const },
      kind: request.kind,
      reason: reason?.slice(0, 512) ?? null,
      response: capability.type === 'not_resumable'
        ? { type: capability.type, reason: capability.reason.slice(0, 512) }
        : { type: capability.type },
    };
  });
  if (actors.some((actor) => actor.link === 'missing_parent')) gaps.add('Some delegation links were unavailable.');
  if (operations.some((operation) => operation.actorId === null)) gaps.add('Some operations have no known actor.');
  const latest = yield* source.readWorkspace;
  if (latest.revision !== revision || latest.threadArchived || latest.threadDeleted || latest.projectDeleted)
    return yield* new FeatureEvidenceError({ reason: 'stale' });
  return { type: 'thread', threadId, revision, watermark, actors, operations, requests, gaps: [...gaps] } satisfies ThreadSummary;
});
