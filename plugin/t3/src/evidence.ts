import { toolActivity } from './toolActivity.ts';
import {
  OrchestrationV2AppThreadJson, OrchestrationV2ExecutionNodeJson,
  OrchestrationV2ProviderThreadJson, OrchestrationV2RuntimeRequestJson,
  OrchestrationV2SubagentJson, type ThreadId,
} from '@t3tools/contracts';
import {
  FeatureEvidenceError, type FeatureEvidence, type FeatureEvidenceKind,
  type FeatureEvidenceRecord, type FeatureEvidencePage, type FeatureEvidenceWorkspace,
} from '@t3tools/plugin-api/feature-evidence';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import * as Result from 'effect/Result';
import type { Actor, DeliveryReceipt, FileObservation, Operation, ToolObservation } from '../../../dashboard/src/workspaces/agents/squad/model.ts';
import { decodeFileItem, fileObservations, turnItemType, type FileItem } from './fileEvidence.ts';
import type { ThreadSummary } from './schema.ts';
import { deliveryOrder, fileOrder, sameDelivery, threadKey, toolOrder } from './projection.ts';
import { decodeToolItem, isToolItemType, isWorkspacePreparation, toolObservation, type ToolItem } from './toolEvidence.ts';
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
const maxRecordCharacters = 131072;
const itemHeaderCharacters = 2048;
const historyCharacters = 524288;
const messagePageLimit = 50;
const maxMessagePages = 4;
const maxDeliveries = 32;
const deliveryBytes = 4096;

// A move and a title change both appear as thread.metadata-updated. A later
// item update can correct an old run, so only run creation restores continuity.
const checkoutHistory = Effect.fn('TraceDecay.checkoutHistory')(function* (
  source: FeatureEvidence['Service'], watermark: number,
) {
  const runs = new Set<string>();
  let afterSequence = 0;
  const missing = 'Checkout history is incomplete. Some activity has no verified checkout.';
  let reason: string | null = missing;
  const pageSize = 100;
  const maxPages = 8;
  for (let i = 0; i < maxPages; i++) {
    const result = yield* source.readChanges({ afterSequence, throughSequence: watermark, limit: pageSize })
      .pipe(Effect.result);
    if (Result.isFailure(result)) {
      if (['undeclared', 'invalid-input', 'unavailable'].includes(result.failure.reason)) break;
      return yield* result.failure;
    }
    const page = result.success;
    if (page.throughSequence !== watermark) return yield* new FeatureEvidenceError({ reason: 'stale' });
    for (const change of page.items) {
      if (change.subject === 'thread' && change.eventType === 'thread.created') {
        reason = null;
        runs.clear();
      } else if (change.eventType === 'thread.metadata-updated' ||
        (change.subject === 'project' && change.eventType !== 'project.created')) {
        reason = 'Thread or project metadata changed. The host cannot confirm the checkout for earlier activity.';
        runs.clear();
      } else if (change.subject === 'thread' && change.eventType === 'run.created' && change.entityId) {
        runs.add(change.entityId);
      }
    }
    if (page.completeness === 'complete') {
      if (page.nextSequence !== watermark) break;
      return { runs, reason };
    }
    // Reserve enough reads for a recent suffix when the full log is too
    // long or pruned. Never carry a run across an uncovered interval.
    const remaining = maxPages - i - 1;
    const suffix = watermark - remaining * pageSize;
    const next = page.completeness === 'resync-required'
      ? Math.max(page.prunedThroughSequence, suffix)
      : remaining <= maxPages / 2 ? Math.max(page.nextSequence, suffix) : page.nextSequence;
    if (next <= afterSequence || next >= watermark) break;
    if (next !== page.nextSequence || page.completeness === 'resync-required') {
      reason = missing;
      runs.clear();
    }
    afterSequence = next;
  }
  return { runs: new Set<string>(), reason: missing };
});

function receiptFor(
  row: FeatureEvidencePage['items'][number], threadId: ThreadId, gaps: Set<string>,
): DeliveryReceipt | null {
  const message = row.message;
  if (!message) {
    gaps.add('Message receipts lack provenance for some source records.');
    return null;
  }
  if (message.threadId !== threadId) {
    gaps.add('Message receipts with mismatched recipients were omitted.');
    return null;
  }
  // Provider adapters can stamp a parent thread ID on reconstructed child messages.
  if (message.role !== 'user' || message.createdBy !== 'agent' ||
    (message.creationSource !== 'mcp' && message.creationSource !== 'server')) return null;
  const { senderThreadId, linkedSender, createdAt } = message;
  if (linkedSender !== undefined) {
    if (senderThreadId !== undefined) gaps.add('Message receipts with ambiguous senders were omitted.');
    return null;
  }
  if (senderThreadId === undefined) {
    gaps.add('Message receipts with unknown senders were omitted.');
    return null;
  }
  if (senderThreadId === threadId) return null;
  const at = DateTime.make(createdAt);
  if (Option.isNone(at) || DateTime.formatIso(at.value) !== createdAt) {
    gaps.add('Message receipts with invalid timestamps were omitted.');
    return null;
  }
  return { messageId: row.id, senderThreadId, recipientThreadId: threadId, at: createdAt };
}

// Project changes coalesce. Rebuild from the current revision, never infer
// a lifecycle transition from the absence of a provider notification.
const latestCompaction = Effect.fn('TraceDecay.latestCompaction')(function* (
  source: FeatureEvidence['Service'], revision: string,
) {
  const result = yield* source.query({
    kind: 'turn-item', turnItemFilter: 'compactions', revision, limit: 100,
  }).pipe(Effect.result);
  if (Result.isFailure(result)) {
    if (result.failure.reason === 'invalid-input' || result.failure.reason === 'undeclared') return;
    return yield* result.failure;
  }
  const page = result.success;
  if (page.revision !== revision) return yield* new FeatureEvidenceError({ reason: 'stale' });
  // Pages are ordered by ID. A truncated page cannot establish the latest status.
  if (page.nextCursor !== null || page.completeness !== 'complete') return;
  let latest: ThreadSummary['compaction'];
  let ambiguous = false;
  for (const { turnItemStatus: status, turnItemUpdatedAt: updatedAt } of page.items) {
    if (!status || !updatedAt || !Number.isFinite(Date.parse(updatedAt))) return;
    if (!latest || Date.parse(latest.updatedAt) < Date.parse(updatedAt)) {
      latest = { status, updatedAt };
      ambiguous = false;
    } else if (Date.parse(latest.updatedAt) === Date.parse(updatedAt) && latest.status !== status) ambiguous = true;
  }
  return ambiguous ? undefined : latest;
});

const readDeliveries = Effect.fn('TraceDecay.readDeliveries')(function* (
  source: FeatureEvidence['Service'], threadId: ThreadId, revision: string, gaps: Set<string>,
) {
  const byId = new Map<string, DeliveryReceipt | null>();
  const visited = new Set<string>();
  let cursor: string | null = null;
  for (let i = 0; i < maxMessagePages; i++) {
    const result: Result.Result<FeatureEvidencePage, FeatureEvidenceError> = yield* source.query({
      kind: 'message', messageMetadata: true, revision, limit: messagePageLimit,
      ...(cursor === null ? {} : { cursor }),
    }).pipe(Effect.result);
    if (Result.isFailure(result)) {
      if (result.failure.reason !== 'invalid-input' && result.failure.reason !== 'undeclared')
        return yield* result.failure;
      gaps.add('Message receipts are unavailable from this host.');
      break;
    }
    const page: FeatureEvidencePage = result.success;
    if (page.revision !== revision) return yield* new FeatureEvidenceError({ reason: 'stale' });
    if (page.items.length > messagePageLimit) {
      gaps.add('Message receipts exceeded the source page limit.');
      break;
    }
    for (const row of page.items) {
      const receipt = receiptFor(row, threadId, gaps);
      const previous = byId.get(row.id);
      if (previous === undefined) byId.set(row.id, receipt);
      else if ((previous === null) !== (receipt === null) || (previous && receipt && !sameDelivery(previous, receipt))) {
        byId.set(row.id, null);
        gaps.add('Message receipts with conflicting source identities were omitted.');
      }
    }
    cursor = page.nextCursor;
    if (cursor === null) {
      if (page.completeness === 'more') gaps.add('Message receipts lack a continuation for some source records.');
      break;
    }
    if (!page.items.length || visited.has(cursor) || page.completeness !== 'more') {
      gaps.add('Message receipts lack a continuation for some source records.');
      break;
    }
    visited.add(cursor);
    if (i + 1 === maxMessagePages) gaps.add('Message receipts exceeded the source history limit.');
  }
  const receipts = [...byId.values()].filter(receipt => receipt !== null).sort((a, b) => deliveryOrder(b, a));
  const encoder = new TextEncoder();
  const retained: DeliveryReceipt[] = [];
  let remaining = deliveryBytes - encoder.encode(JSON.stringify({ deliveries: [] })).length;
  for (const receipt of receipts) {
    if (retained.length === maxDeliveries) break;
    const bytes = encoder.encode(JSON.stringify(receipt)).length + (retained.length ? 1 : 0);
    if (bytes > remaining) continue;
    retained.push(receipt);
    remaining -= bytes;
  }
  if (retained.length < receipts.length) gaps.add('Message receipts exceeded the thread metadata limit.');
  return retained.reverse();
});

export const readThread = Effect.fn('TraceDecay.readThread')(function* (
  source: FeatureEvidence['Service'], threadId: ThreadId,
  project?: Pick<FeatureEvidenceWorkspace['scope'], 'environmentId' | 'projectId'>,
) {
  const workspace = yield* source.readWorkspace;
  const { scope, revision, watermark, threadTitle, threadDeleted, projectDeleted, threadArchived } = workspace;
  if (threadDeleted || projectDeleted || threadArchived || scope.threadId !== threadId ||
    (project && (scope.environmentId !== project.environmentId || scope.projectId !== project.projectId))) {
    return yield* new FeatureEvidenceError({ reason: 'invalid-scope' });
  }
  const gaps = new Set<string>();
  let incompleteHistory = false;
  const incompleteActors = new Set<string>();
  const historyGap = (message: string) => { incompleteHistory = true; gaps.add(message); };
  const requestItemType = (item: FeatureEvidenceRecord) => {
    if (item.nextOffset === null) return true;
    const type = turnItemType(item.json);
    return type === undefined || type === 'approval_request' || type === 'user_input_request';
  };
  const jsonFor = Effect.fn('TraceDecay.jsonFor')(function* (
    kind: FeatureEvidenceKind, id: string, select?: (prefix: FeatureEvidenceRecord) => boolean,
  ) {
    let offset: number | null = 0;
    let json = '';
    let characters: number | undefined;
    do {
      const limit: number = offset === 0 && select ? itemHeaderCharacters : 8192;
      const chunk: FeatureEvidenceRecord = yield* source.readRecord({
        kind, id, revision, offset, limit,
      });
      if (chunk.revision !== revision) return yield* new FeatureEvidenceError({ reason: 'stale' });
      characters ??= chunk.characters;
      if (chunk.characters !== characters) return yield* new FeatureEvidenceError({ reason: 'stale' });
      if (offset === 0 && select && !select(chunk)) return null;
      if (chunk.characters > maxRecordCharacters) {
        gaps.add('An oversized source record was omitted.');
        return null;
      }
      const next: number | null = offset + limit < characters ? offset + limit : null;
      if (chunk.nextOffset !== next)
        return yield* new FeatureEvidenceError({ reason: 'internal' });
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
      if (page.revision !== revision) return yield* new FeatureEvidenceError({ reason: 'stale' });
      for (const item of page.items) {
        if (item.characters > maxRecordCharacters) {
          gaps.add('An oversized source record was omitted.');
          continue;
        }
        const json = yield* jsonFor(kind, item.id, kind === 'turn-item' ? requestItemType : undefined);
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
  const readHistory = Effect.fn('TraceDecay.readHistory')(function* <Item extends FileItem | ToolItem>(
    filter: 'file-changes' | 'finished-tools', label: 'file' | 'tool',
    selects: (type: string | undefined) => boolean,
    decode: (json: string) => Result.Result<Item, unknown>,
  ) {
    const records: Item[] = [];
    let cursor: string | null = null;
    let remaining = 200;
    let characters = historyCharacters;
    do {
      const result: Result.Result<FeatureEvidencePage, FeatureEvidenceError> = yield* source.query({
        kind: 'turn-item', turnItemFilter: filter, revision, limit: Math.min(100, remaining),
        ...(cursor === null ? {} : { cursor }),
      }).pipe(Effect.result);
      if (Result.isFailure(result)) {
        if (result.failure.reason !== 'undeclared' && result.failure.reason !== 'invalid-input')
          return yield* result.failure;
        historyGap(`The host did not provide a filtered ${label} history.`);
        return records;
      }
      const page: FeatureEvidencePage = result.success;
      if (page.revision !== revision) return yield* new FeatureEvidenceError({ reason: 'stale' });
      for (const row of page.items) {
        if (row.characters > maxRecordCharacters) {
          historyGap(`Some ${label} records exceeded the source record limit.`);
          continue;
        }
        if (characters < itemHeaderCharacters) {
          historyGap(`Some ${label} history exceeded the source read limit.`);
          return records;
        }
        const body = yield* jsonFor('turn-item', row.id, chunk => {
          const header = Math.min(itemHeaderCharacters, chunk.characters);
          characters -= header;
          if (chunk.characters !== row.characters || !selects(turnItemType(chunk.json))) {
            historyGap(`Some ${label} history records were unavailable from the host filter.`);
            return false;
          }
          const rest = chunk.characters - header;
          if (rest > characters) {
            historyGap(`Some ${label} history exceeded the source read limit.`);
            return false;
          }
          characters -= rest;
          return true;
        }).pipe(Effect.result);
        if (Result.isFailure(body)) {
          if (body.failure.reason !== 'not-found') return yield* body.failure;
          historyGap(`Some ${label} history records were unavailable.`);
          continue;
        }
        if (body.success === null) continue;
        const item = decode(body.success);
        if (Result.isFailure(item)) {
          historyGap(`Some ${label} history records could not be decoded.`);
          continue;
        }
        if (item.success.id !== row.id || item.success.threadId !== threadId || item.success.runId !== row.runId) {
          historyGap(`Some ${label} history records did not match their source identity.`);
          continue;
        }
        records.push(item.success);
      }
      if (page.nextCursor !== null && (page.nextCursor === cursor || page.items.length === 0)) {
        historyGap(`Some ${label} history pages were unavailable.`);
        return records;
      }
      cursor = page.nextCursor;
      remaining -= page.items.length;
    } while (cursor !== null && remaining > 0 && characters > 0);
    if (cursor !== null) historyGap(`A thread has additional ${label} history beyond the display limit.`);
    return records;
  });

  const [thread] = yield* read('thread', OrchestrationV2AppThreadJson, false);
  if (!thread) gaps.add('Thread metadata is unavailable.');
  if (thread && (thread.id !== threadId || thread.projectId !== scope.projectId))
    return yield* new FeatureEvidenceError({ reason: 'invalid-scope' });
  const compaction = yield* latestCompaction(source, revision);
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
  const files = yield* readHistory('file-changes', 'file',
    type => type === 'file_change' || type === 'checkpoint', decodeFileItem);
  const root = threadKey(threadId);
  const byNode = new Map(nodes.map((node) => [node.id, node]));
  const byChild = new Map(children.map((child) => [child.id, child]));
  const aliases = new Map(children.map((child) => [
    child.id, child.childThreadId === null ? JSON.stringify(['node', threadId, child.id]) : threadKey(child.childThreadId),
  ]));
  const decodeNode = Schema.decodeEffect(Schema.fromJsonString(OrchestrationV2ExecutionNodeJson));
  const visited = new Set<string>();
  const readAncestors = Effect.fn('TraceDecay.readAncestors')(function* (
    ids: readonly (typeof nodes[number]['parentNodeId'])[],
  ) {
    let budget = 200;
    for (const start of ids) {
      let id = start;
      while (id !== null && !aliases.has(id) && !byNode.has(id) && !visited.has(id)) {
        if (budget-- === 0) {
          gaps.add('Some ancestors exceed the display limit.');
          return;
        }
        visited.add(id);
        const result = yield* jsonFor('node', id).pipe(Effect.result);
        if (Result.isFailure(result)) {
          if (result.failure.reason === 'not-found') break;
          return yield* result.failure;
        }
        if (result.success === null) break;
        const node = yield* decodeNode(result.success);
        if (node.id !== id || node.threadId !== threadId) break;
        byNode.set(id, node);
        id = node.parentNodeId;
      }
    }
  });
  yield* readAncestors([
    ...pending.map((request) => request.nodeId),
    ...providers.map((provider) => provider.ownerNodeId),
    ...nodes.map((node) => node.parentNodeId),
    ...children.map((child) => child.parentNodeId),
  ]);
  const historyNodes = (items: readonly (FileItem | ToolItem)[]) => items.map(({ nodeId }) => {
    const node = nodeId === null ? undefined : byNode.get(nodeId);
    return node ? node.parentNodeId : nodeId;
  });
  yield* readAncestors(historyNodes(files));
  function owner(nodeId: typeof nodes[number]['parentNodeId'], item?: FileItem | ToolItem): string | null {
    const seen = new Set<string>();
    const exactTool = item !== undefined && isToolItemType(item.type);
    const itemNode = item && nodeId !== null ? byNode.get(nodeId) : undefined;
    if (exactTool && (itemNode?.kind !== 'tool_call' || itemNode.status === 'rolled_back')) return null;
    let delegated: string | null = null;
    while (nodeId !== null && !seen.has(nodeId)) {
      seen.add(nodeId);
      const actor = aliases.get(nodeId);
      const node = byNode.get(nodeId);
      if (actor) {
        const child = byChild.get(nodeId);
        if (!item) return actor;
        if (child?.threadId !== threadId || child.runId !== item.runId) return null;
        if (!exactTool) return actor;
        if (node && (node.kind !== 'subagent' || node.threadId !== threadId || node.runId !== item.runId ||
          node.rootNodeId !== itemNode?.rootNodeId || node.parentNodeId !== child.parentNodeId ||
          node.status === 'rolled_back')) return null;
        delegated ??= actor;
        nodeId = child.parentNodeId;
        continue;
      }
      if (!node || (item && (node.threadId !== threadId || node.runId !== item.runId ||
        node.kind === 'subagent' || node.rootNodeId !== itemNode?.rootNodeId ||
        (exactTool && node.status === 'rolled_back'))))
        return null;
      if (node.kind === 'root_turn')
        return !item || (node.rootNodeId === node.id && node.parentNodeId === null) ? delegated ?? root : null;
      nodeId = node.parentNodeId;
    }
    return null;
  }
  const rootParent = thread?.lineage.relationshipToParent === 'subagent' ? thread.lineage.parentThreadId : null;
  const current = nodes.filter((node) => node.kind === 'root_turn');
  // No current node alone cannot establish idleness. A queued or preparing run can
  // exist before its first node. Check only the active-run header in this case.
  const quiet = !!thread && thread.settledOverride !== 'settled' && nodes.length === 0 &&
    pending.length === 0 && !gaps.size &&
    (yield* source.query({ kind: 'run', activeOnly: true, limit: 1, revision })).items.length === 0;
  const checkout = threadCheckout(workspace);
  const activity = yield* toolActivity(source, threadId, revision, nodes, gaps);
  const tools = yield* readHistory('finished-tools', 'tool', isToolItemType, decodeToolItem);
  const history = checkout && (files.length || tools.length)
    ? yield* checkoutHistory(source, watermark) : undefined;
  const observedCheckout = (actorId: string, item: FileItem | ToolItem) => {
    if (actorId !== root || !checkout || !history) return null;
    if (!history.reason || (item.runId !== null && history.runs.has(item.runId))) return checkout.id;
    gaps.add(history.reason);
    return null;
  };
  const omittedEdits: number[] = [];
  const filesByActor = new Map<string, FileObservation[]>();
  for (const item of files) {
    if (item.type === 'checkpoint' && item.files.length === 0) continue;
    const actorId = owner(item.nodeId, item);
    if (actorId === null) {
      historyGap('Some file observations had no known actor.');
      continue;
    }
    const fileGaps = new Set<string>();
    const checkoutId = observedCheckout(actorId, item);
    const observations = fileObservations(item, workspace, checkoutId, fileGaps);
    for (const gap of fileGaps) gaps.add(gap);
    if (item.type === 'file_change' && fileGaps.size) {
      if (actorId === root && checkout && checkoutId === null) {
        if (!observations.length) omittedEdits.push(DateTime.toEpochMillis(item.completedAt ?? item.updatedAt));
      } else incompleteActors.add(actorId);
    }
    if (observations.length === 0) continue;
    const previous = filesByActor.get(actorId);
    if (previous) previous.push(...observations);
    else filesByActor.set(actorId, observations);
  }
  for (const observations of filesByActor.values()) observations.sort(fileOrder);
  yield* readAncestors(historyNodes(tools));
  const toolsByActor = new Map<string, ToolObservation[]>();
  for (const item of tools) {
    if (isWorkspacePreparation(item, item.nodeId === null ? undefined : byNode.get(item.nodeId))) continue;
    const actorId = owner(item.nodeId, item);
    if (actorId === null) {
      historyGap('Some tool observations had no known actor.');
      continue;
    }
    const observed = toolObservation(item, workspace, observedCheckout(actorId, item), gaps);
    if (!observed) { incompleteActors.add(actorId); continue; }
    const previous = toolsByActor.get(actorId);
    if (previous) previous.push(observed);
    else toolsByActor.set(actorId, [observed]);
  }
  for (const observations of toolsByActor.values()) observations.sort(toolOrder);
  const rootFiles = filesByActor.get(root);
  const rootTools = toolsByActor.get(root);
  if (omittedEdits.length) {
    // An old absolute path outside today's workspace cannot interrupt a later, intact journey.
    const times = [...(rootFiles ?? []), ...(rootTools ?? [])]
      .filter(item => item.checkoutId !== null && item.kind !== 'checkpoint').map(item => Date.parse(item.at));
    const first = Math.min(...times), last = Math.max(...times);
    if (omittedEdits.some(at => at >= first && at <= last)) incompleteActors.add(root);
  }
  const work = thread && threadLinkedWork(thread);
  const actors: Actor[] = [{
    ...(checkout && { checkout }), ...(work?.length && { work }), ...(rootFiles && { files: rootFiles }),
    ...(rootTools && { tools: rootTools }),
    ...((incompleteHistory || incompleteActors.has(root)) && { historyIncomplete: true }),
    id: root, name: threadTitle.slice(0, 120) || threadId, provider: thread?.providerInstanceId ?? 'Unknown provider',
    parentId: rootParent === null ? null : threadKey(rootParent),
    link: rootParent === null ? 'root' : 'linked',
    ...(thread?.settledOverride === 'settled' && { settled: true }), ...(quiet && { quiet }),
    status: current.length === 1 ? current[0]!.status : null,
    startedAt: current.length === 1 ? stamp(current[0]!.startedAt) : null, endedAt: null,
  }];
  const operations: Operation[] = [];
  for (const child of children) {
    const id = aliases.get(child.id)!;
    const parentId = owner(child.parentNodeId);
    const observations = filesByActor.get(id);
    const outcomes = toolsByActor.get(id);
    actors.push({
      ...(observations && { files: observations }),
      ...(outcomes && { tools: outcomes }),
      ...((incompleteHistory || incompleteActors.has(id)) && { historyIncomplete: true }),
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
      ...(activity.get(node.id) ?? { kind: node.kind, label: node.kind === 'hook' ? 'Hook' : 'Tool call' }), status: node.status });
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
  const deliveries = yield* readDeliveries(source, threadId, revision, gaps);
  const latest = yield* source.readWorkspace;
  if (latest.revision !== revision || latest.threadArchived || latest.threadDeleted || latest.projectDeleted ||
    latest.scope.threadId !== threadId || latest.scope.environmentId !== scope.environmentId ||
    latest.scope.projectId !== scope.projectId)
    return yield* new FeatureEvidenceError({ reason: 'stale' });
  return { type: 'thread', threadId, revision, watermark, actors, operations, requests,
    ...(compaction && { compaction }), ...(deliveries.length && { deliveries }), gaps: [...gaps] } satisfies ThreadSummary;
});
