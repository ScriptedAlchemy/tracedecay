import { basename, isAbsolute } from 'node:path';
import { toolActivity } from './toolActivity.ts';
import {
  OrchestrationV2AppThreadJson, OrchestrationV2ExecutionNodeJson,
  OrchestrationV2ProviderThreadJson, OrchestrationV2RunJson, OrchestrationV2RuntimeRequestJson,
  OrchestrationV2SubagentJson, RunId, ThreadId, TurnItemId, type OrchestrationV2Run,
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
import type { Actor, DeliveryReceipt, FileObservation, ToolObservation } from '../../../dashboard/src/workspaces/agents/squad/model.ts';
import { decodeFileItem, fileObservations, namedPaths, refusedEdit, turnItemType, workspacePath, type FileItem } from './fileEvidence.ts';
import { omittedStep, type StepItem, type WorkNode } from './omittedStep.ts';
import { recordReader, type RecordReader } from './recordReader.ts';
import type { ThreadSummary } from './schema.ts';
import { deliveryOrder, fileOrder, runOutcomes, sameDelivery, threadKey, threadMetadataGap, toolOrder } from './projection.ts';
import { decodeToolItem, isToolItemType, isWorkspacePreparation, toolObservation, toolPaths, type ToolItem } from './toolEvidence.ts';
import { checkoutHistory, threadCheckout, threadLinkedWork } from './threadWork.ts';

const itemIdentity = { id: TurnItemId, threadId: ThreadId, runId: Schema.NullOr(RunId) };
const itemInfo = Schema.Union([Schema.Struct({
  ...itemIdentity,
  type: Schema.Literal('approval_request'),
  requestId: Schema.String,
  reason: Schema.optionalKey(Schema.String),
  prompt: Schema.optionalKey(Schema.String),
}), Schema.Struct({
  ...itemIdentity,
  type: Schema.Literal('user_input_request'),
  requestId: Schema.String,
  questions: Schema.Array(Schema.Struct({ question: Schema.String })),
}), Schema.Struct({
  ...itemIdentity,
  type: Schema.String,
})]);
// T3 releases before this field omit it, and their contracts would strip it. A malformed value must not cost the request.
const runtimeRequest = OrchestrationV2RuntimeRequestJson.mapFields(fields => ({
  ...fields, initiatorThreadId: Schema.optional(Schema.Unknown),
}));
const decodeThreadId = Schema.decodeUnknownOption(ThreadId);
const decodeThread = Schema.decodeUnknownOption(Schema.fromJsonString(OrchestrationV2AppThreadJson));
const maxInitiatorDepth = 16;
const stamp = (date: DateTime.Utc | null) => date === null ? null : DateTime.formatIso(date);
const maxRecordCharacters = 131072;
const itemHeaderCharacters = 2048;
const historyCharacters = 524288;
const messagePageLimit = 100;
const maxMessagePages = 100;
const maxChangePages = 4;
const maxDeliveries = 32;
const deliveryBytes = 4096;
export const maxRefusals = 8;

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

const latestCompaction = Effect.fn('TraceDecay.latestCompaction')(function* (
  source: FeatureEvidence['Service'], revision: string, gaps: Set<string>,
) {
  // The release declares this capability, so T3 always binds it.
  if (!source.readLatestCompaction) return yield* new FeatureEvidenceError({ reason: 'undeclared' });
  const result = yield* source.readLatestCompaction({ revision });
  if (result.revision !== revision) return yield* new FeatureEvidenceError({ reason: 'stale' });
  switch (result._tag) {
    case 'absent':
      return;
    case 'unavailable':
    case 'ambiguous':
      gaps.add('The latest compaction status could not be established.');
      return;
    case 'observed': {
      const { status, updatedAt, providerInstanceId } = result;
      return { status, updatedAt, ...(providerInstanceId !== null && { provider: providerInstanceId }) };
    }
  }
});

const maxRunPages = 4;
const decodeRun = Schema.decodeUnknownResult(Schema.fromJsonString(OrchestrationV2RunJson));
const decodeSubagent = Schema.decodeUnknownResult(Schema.fromJsonString(OrchestrationV2SubagentJson));

/**
 * How an idle thread's last run ended. T3 renumbers a queued run that starts after newer ones and keeps its ID, so
 * only the records tell which run is last. A run cancelled before it started ended nothing. A list that is longer
 * than this reads, or a record that cannot be read whole, proves no last run.
 */
const readLastRun = Effect.fn('TraceDecay.readLastRun')(function* (
  source: FeatureEvidence['Service'], threadId: ThreadId, records: RecordReader,
) {
  const { revision } = records;
  const ids: string[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < maxRunPages; i++) {
    const page: FeatureEvidencePage = yield* source.query({ kind: 'run', revision, limit: 100, ...(cursor !== null && { cursor }) });
    if (page.revision !== revision) return yield* new FeatureEvidenceError({ reason: 'stale' });
    ids.push(...page.items.map(({ id }) => id));
    cursor = page.nextCursor;
    if (cursor === null) break;
  }
  if (cursor !== null) return;
  let last: OrchestrationV2Run | undefined, tied = false;
  records.want(ids);
  for (const id of ids) {
    const body = yield* records.read(id, 0, 8192)
      .pipe(Effect.catch(error => error.reason === 'not-found' ? Effect.succeed(null) : Effect.fail(error)));
    if (body === null) return;
    if (body.revision !== revision) return yield* new FeatureEvidenceError({ reason: 'stale' });
    if (body.nextOffset !== null) return;
    const decoded = decodeRun(body.json);
    if (Result.isFailure(decoded)) return;
    const run = decoded.success;
    if (run.id !== id || run.threadId !== threadId) return;
    // T3 itself passes over these, except for a prepared continuation of another run.
    if (run.status === 'cancelled' && run.startedAt === null && run.restartContinuationOfRunId === undefined) continue;
    if (last && run.ordinal <= last.ordinal) tied ||= run.ordinal === last.ordinal;
    else {
      last = run;
      tied = false;
    }
  }
  if (!last || tied || !runOutcomes.has(last.status) || last.completedAt === null) return;
  return { status: last.status as NonNullable<Actor['lastRun']>['status'], at: DateTime.formatIso(last.completedAt) };
});

/** In a saved row, this gap also means that the thread owes another scan. */
export const interruptedScanGap = 'Message receipts changed while they were being read.';

/** The messages of a thread as of `through`. `null` marks one that is not a delivery. */
export type MessageScan = {
  readonly through: number;
  /** False when a change cut the scan short. The caller must read the thread again, because that change can belong to its project. */
  readonly settled: boolean;
  readonly receipts: ReadonlyMap<string, DeliveryReceipt | null>;
  readonly gaps: ReadonlySet<string>;
};

// T3 lists messages by ID, which says nothing about their age. Only a complete scan finds the newest delivery.
const scanMessages = Effect.fn('TraceDecay.scanMessages')(function* (
  source: FeatureEvidence['Service'], threadId: ThreadId, revision: string, through: number,
) {
  const gaps = new Set<string>();
  const receipts = new Map<string, DeliveryReceipt | null>();
  const visited = new Set<string>();
  const stop = (gap?: string, settled = true): MessageScan => {
    if (gap) gaps.add(gap);
    return { through, settled, receipts, gaps };
  };
  let cursor: string | null = null;
  for (let i = 0; i < maxMessagePages; i++) {
    const result: Result.Result<FeatureEvidencePage, FeatureEvidenceError> = yield* source.query({
      kind: 'message', messageMetadata: true, revision, limit: messagePageLimit,
      ...(cursor === null ? {} : { cursor }),
    }).pipe(Effect.result);
    if (Result.isFailure(result) && result.failure.reason !== 'stale') return yield* result.failure;
    if (Result.isFailure(result) || result.success.revision !== revision)
      return stop(interruptedScanGap, false);
    const page: FeatureEvidencePage = result.success;
    if (page.items.length > messagePageLimit) return stop('Message receipts exceeded the source page limit.');
    for (const row of page.items) {
      const receipt = receiptFor(row, threadId, gaps);
      const previous = receipts.get(row.id);
      if (previous === undefined) receipts.set(row.id, receipt);
      else if ((previous === null) !== (receipt === null) || (previous && receipt && !sameDelivery(previous, receipt))) {
        receipts.set(row.id, null);
        gaps.add('Message receipts with conflicting source identities were omitted.');
      }
    }
    cursor = page.nextCursor;
    if (cursor === null)
      return stop(page.completeness === 'more' ? 'Message receipts lack a continuation for some source records.' : undefined);
    if (!page.items.length || visited.has(cursor) || page.completeness !== 'more')
      return stop('Message receipts lack a continuation for some source records.');
    visited.add(cursor);
  }
  return stop('Message receipts exceeded the source history limit.');
});

// T3 keeps every message of a live thread and never changes where one came from. A message that was not a
// delivery therefore stays one, and a settled scan holds until another message arrives. replay.test.mjs checks the origin.
const scanHolds = Effect.fn('TraceDecay.scanHolds')(function* (
  source: FeatureEvidence['Service'], scan: MessageScan, watermark: number,
) {
  if (!scan.settled || scan.through > watermark) return false;
  let afterSequence = scan.through;
  for (let i = 0; afterSequence < watermark; i++) {
    if (i === maxChangePages) return false;
    const read = yield* source.readChanges({ afterSequence, throughSequence: watermark, limit: 100 }).pipe(Effect.result);
    if (Result.isFailure(read)) return false;
    const { items, nextSequence, completeness } = read.success;
    if (completeness === 'resync-required' || nextSequence <= afterSequence) return false;
    for (const { eventType, entityId } of items) {
      if (eventType.endsWith('.invalidated')) return false;
      // Text streams into a known message. A new message, or a changed delivery, needs a scan.
      if (eventType.startsWith('message.') && (entityId === null || scan.receipts.get(entityId) !== null)) return false;
    }
    afterSequence = nextSequence;
  }
  return true;
});

function newestDeliveries(all: Iterable<DeliveryReceipt | null>, gaps: Set<string>) {
  const receipts = [...all].filter(receipt => receipt !== null).sort((a, b) => deliveryOrder(b, a));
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
}

type HistoryRecord<Item> = {
  revision: string;
  characters: number;
  item: Item;
};

type HistorySnapshot = {
  binding: string;
  files: Map<string, HistoryRecord<FileItem>>;
  tools: Map<string, HistoryRecord<ToolItem>>;
};

export type ThreadHistory = {
  current?: HistorySnapshot;
  messages?: MessageScan;
  /** Keep the result of a cut-short scan for now, because its next attempt is not due. */
  holdScan?: boolean;
};

// T3 versions turn items alone. Without a version, a header cannot establish
// that two bodies are equal.
function recordRevision(record: object) {
  return 'recordRevision' in record && typeof record.recordRevision === 'string' && record.recordRevision
    ? record.recordRevision : undefined;
}

export const readThread = Effect.fn('TraceDecay.readThread')(function* (
  source: FeatureEvidence['Service'], threadId: ThreadId,
  project?: Pick<FeatureEvidenceWorkspace['scope'], 'environmentId' | 'projectId'>,
  history?: ThreadHistory,
  /** Reads another thread of the same project. A native subagent's delegation is recorded on its parent. */
  siblingThread?: (id: ThreadId) => Effect.Effect<FeatureEvidence['Service'], FeatureEvidenceError>,
) {
  const workspace = yield* source.readWorkspace;
  const { scope, revision, watermark, threadTitle, threadDeleted, projectDeleted, threadArchived } = workspace;
  if (threadDeleted || projectDeleted || threadArchived || workspace.projectArchived || scope.threadId !== threadId ||
    (project && (scope.environmentId !== project.environmentId || scope.projectId !== project.projectId))) {
    return yield* new FeatureEvidenceError({ reason: 'invalid-scope' });
  }
  const historyBinding = JSON.stringify([scope.environmentId, scope.projectId, scope.threadId,
    workspace.workspaceRoot, workspace.worktreePath, workspace.cwd, workspace.branch]);
  const previousHistory = history?.current?.binding === historyBinding ? history.current : undefined;
  const nextHistory: HistorySnapshot = { binding: historyBinding, files: new Map(), tools: new Map() };
  const gaps = new Set<string>();
  let incompleteHistory = false;
  const incompleteActors = new Set<string>();
  // An edit that cannot be read, owned or located can be newer than every known one. A lookup cannot.
  let missingEdits = false;
  const uncertainEditors = new Set<string>();
  const historyGap = (message: string, edits = false) => {
    incompleteHistory = true;
    missingEdits ||= edits;
    gaps.add(message);
  };
  const requestItemType = (item: FeatureEvidenceRecord) => {
    if (item.nextOffset === null) return true;
    const type = turnItemType(item.json);
    return type === undefined || type === 'approval_request' || type === 'user_input_request';
  };
  const jsonFor = Effect.fn('TraceDecay.jsonFor')(function* (
    records: RecordReader, id: string, select?: (prefix: FeatureEvidenceRecord) => boolean,
    expectedCharacters?: number, expectedRecordRevision?: string,
  ) {
    let offset: number | null = 0;
    let json = '';
    let characters: number | undefined;
    do {
      const limit: number = offset === 0 && select ? itemHeaderCharacters : 8192;
      const chunk: FeatureEvidenceRecord = yield* records.read(id, offset, limit);
      if (chunk.revision !== records.revision || (expectedRecordRevision !== undefined &&
        recordRevision(chunk) !== expectedRecordRevision)) return yield* new FeatureEvidenceError({ reason: 'stale' });
      if (offset === 0 && expectedCharacters !== undefined && chunk.characters !== expectedCharacters) {
        gaps.add(`Some ${records.kind} records did not match their source identity.`);
        return null;
      }
      characters ??= chunk.characters;
      if (chunk.characters !== characters) return yield* new FeatureEvidenceError({ reason: 'stale' });
      if (offset === 0 && select && !select(chunk)) return null;
      if (chunk.characters > maxRecordCharacters) {
        gaps.add('An oversized source record was omitted.');
        return null;
      }
      const next: number | null = offset + limit < characters ? offset + limit : null;
      if (chunk.nextOffset !== next || [...chunk.json].length !== Math.min(limit, characters - offset) ||
          chunk.completeness !== (next === null ? 'complete' : 'more'))
        return yield* new FeatureEvidenceError({ reason: 'internal' });
      json += chunk.json;
      offset = chunk.nextOffset;
    } while (offset !== null);
    return json;
  });
  let truncatedChildren = false;
  // The active roster can overlap both pages of the bounded history. Only
  // share headers inside this revision and its final workspace check.
  const childHeaders = new Map<string, FeatureEvidencePage['items'][number]>();
  const read = Effect.fn('TraceDecay.read')(function* <S extends Schema.ConstraintDecoder<{ readonly id: string }, never>>(
    kind: FeatureEvidenceKind, schema: S, activeOnly: boolean,
  ) {
    const decode = Schema.decodeEffect(Schema.fromJsonString(schema));
    const reader = recordReader(source, kind, revision);
    const records = new Map<string, S['Type']>();
    const cursors = new Set<string>();
    let cursor: string | null = null;
    let remaining = 200;
    do {
      const limit = Math.min(100, remaining);
      const page: FeatureEvidencePage = yield* source.query({
        kind, revision, limit, ...(activeOnly ? { activeOnly: true } : {}),
        ...(cursor === null ? {} : { cursor }),
      });
      if (page.revision !== revision) return yield* new FeatureEvidenceError({ reason: 'stale' });
      if (page.items.length > limit) return yield* new FeatureEvidenceError({ reason: 'internal' });
      reader.want(page.items.filter(item => item.characters <= maxRecordCharacters &&
        !(kind === 'subagent' && childHeaders.has(item.id))).map(item => item.id));
      for (const item of page.items) {
        if (kind === 'subagent') {
          const previous = childHeaders.get(item.id);
          if (previous) {
            if (previous.runId !== item.runId || previous.characters !== item.characters)
              return yield* new FeatureEvidenceError({ reason: 'stale' });
            continue;
          }
          childHeaders.set(item.id, item);
        }
        if (item.characters > maxRecordCharacters) {
          gaps.add('An oversized source record was omitted.');
          continue;
        }
        const json = yield* jsonFor(reader, item.id, kind === 'turn-item' ? requestItemType : undefined,
          kind === 'subagent' ? item.characters : undefined);
        if (json === null) continue;
        const record = yield* decode(json);
        if (record.id !== item.id || ('threadId' in record && record.threadId !== threadId) ||
            ('runId' in record && record.runId !== item.runId)) {
          gaps.add(`Some ${kind} records did not match their source identity.`);
          continue;
        }
        records.set(item.id, record);
      }
      cursor = page.nextCursor;
      if ((page.completeness === 'complete') !== (cursor === null) ||
          (cursor !== null && (!page.items.length || cursors.has(cursor)))) {
        gaps.add(`Some ${kind} records lacked a valid continuation.`);
        if (kind === 'subagent' && !activeOnly) truncatedChildren = true;
        return [...records.values()];
      }
      if (cursor !== null) cursors.add(cursor);
      remaining -= page.items.length;
    } while (cursor !== null && remaining > 0);
    if (cursor !== null) {
      gaps.add('A thread has additional records beyond the display limit.');
      if (kind === 'subagent' && !activeOnly) truncatedChildren = true;
    }
    return [...records.values()];
  });
  const readHistory = Effect.fn('TraceDecay.readHistory')(function* <Item extends FileItem | ToolItem>(
    filter: 'file-changes' | 'finished-tools', label: 'file' | 'tool',
    decode: (json: string) => Result.Result<Item, unknown>,
    previousRecords: ReadonlyMap<string, HistoryRecord<Item>> | undefined,
    nextRecords: Map<string, HistoryRecord<Item>>,
  ) {
    const reader = recordReader(source, 'turn-item', revision);
    const gap = (message: string) => historyGap(message, label === 'file');
    const unchanged = (row: FeatureEvidencePage['items'][number]) => {
      const token = recordRevision(row);
      const cached = token === undefined ? undefined : previousRecords?.get(row.id);
      return cached && cached.revision === token && cached.item.runId === row.runId &&
        cached.characters === row.characters ? cached : undefined;
    };
    const records = new Map<string, Item>();
    const seen = new Map<string, FeatureEvidencePage['items'][number]>();
    const cursors = new Set<string>();
    let cursor: string | null = null;
    let remaining = 200;
    let characters = historyCharacters;
    do {
      const limit = Math.min(100, remaining);
      const page: FeatureEvidencePage = yield* source.query({
        kind: 'turn-item', turnItemFilter: filter, revision, limit,
        ...(cursor === null ? {} : { cursor }),
      });
      if (page.revision !== revision) return yield* new FeatureEvidenceError({ reason: 'stale' });
      if (page.items.length > limit || (page.completeness === 'complete') !== (page.nextCursor === null) ||
          (page.nextCursor !== null && (cursors.has(page.nextCursor) || page.items.length === 0))) {
        gap(`Some ${label} history pages were unavailable.`);
        return [...records.values()];
      }
      reader.want(page.items.filter(row => row.characters <= maxRecordCharacters && !seen.has(row.id) && !unchanged(row))
        .map(row => row.id));
      for (const row of page.items) {
        const previous = seen.get(row.id);
        if (previous) {
          if (previous.runId !== row.runId || previous.characters !== row.characters ||
              recordRevision(previous) !== recordRevision(row)) {
            records.delete(row.id);
            nextRecords.delete(row.id);
            gap(`Some ${label} history records did not match their source identity.`);
          }
          continue;
        }
        seen.set(row.id, row);
        if (row.characters > maxRecordCharacters) {
          gap(`Some ${label} records exceeded the source record limit.`);
          continue;
        }
        if (characters < itemHeaderCharacters) {
          gap(`Some ${label} history exceeded the source read limit.`);
          return [...records.values()];
        }
        const token = recordRevision(row);
        const cached = unchanged(row);
        if (cached && row.characters <= characters) {
          characters -= row.characters;
          records.set(row.id, cached.item);
          nextRecords.set(row.id, cached);
          continue;
        }
        const body = yield* jsonFor(reader, row.id, chunk => {
          const header = Math.min(itemHeaderCharacters, chunk.characters);
          characters -= header;
          if (chunk.characters !== row.characters) {
            gap(`Some ${label} history records did not match their source identity.`);
            return false;
          }
          const rest = chunk.characters - header;
          if (rest > characters) {
            gap(`Some ${label} history exceeded the source read limit.`);
            return false;
          }
          characters -= rest;
          return true;
        }, undefined, token).pipe(Effect.result);
        if (Result.isFailure(body)) {
          if (body.failure.reason !== 'not-found') return yield* body.failure;
          gap(`Some ${label} history records were unavailable.`);
          continue;
        }
        if (body.success === null) continue;
        const item = decode(body.success);
        if (Result.isFailure(item)) {
          gap(`Some ${label} history records could not be decoded.`);
          continue;
        }
        if (item.success.id !== row.id || item.success.threadId !== threadId || item.success.runId !== row.runId) {
          gap(`Some ${label} history records did not match their source identity.`);
          continue;
        }
        records.set(row.id, item.success);
        if (token !== undefined) nextRecords.set(row.id, { revision: token, characters: row.characters, item: item.success });
      }
      cursor = page.nextCursor;
      if (cursor !== null) cursors.add(cursor);
      remaining -= page.items.length;
    } while (cursor !== null && remaining > 0 && characters > 0);
    if (cursor !== null) gap(`A thread has additional ${label} history beyond the display limit.`);
    return [...records.values()];
  });

  const [thread] = yield* read('thread', OrchestrationV2AppThreadJson, false);
  if (!thread) gaps.add(threadMetadataGap);
  if (thread && (thread.id !== threadId || thread.projectId !== scope.projectId))
    return yield* new FeatureEvidenceError({ reason: 'invalid-scope' });
  let compaction = yield* latestCompaction(source, revision, gaps);
  const pending = yield* read('runtime-request', runtimeRequest, true);
  const nodes = yield* read('node', OrchestrationV2ExecutionNodeJson, true);
  const children = yield* read('subagent', OrchestrationV2SubagentJson, false);
  if (truncatedChildren) {
    const live = yield* read('subagent', OrchestrationV2SubagentJson, true);
    children.push(...live);
  }
  const providers = yield* read('provider-thread', OrchestrationV2ProviderThreadJson, true);
  const items = pending.length === 0 ? [] : yield* read('turn-item', itemInfo, false);
  const files = yield* readHistory('file-changes', 'file', decodeFileItem, previousHistory?.files, nextHistory.files);
  const root = threadKey(threadId);
  const byNode = new Map<WorkNode['id'], WorkNode>(nodes.map((node) => [node.id, node]));
  const byChild = new Map(children.map((child) => [child.id, child]));
  const aliases = new Map(children.map((child) => [
    child.id, child.childThreadId === null ? JSON.stringify(['node', threadId, child.id]) : threadKey(child.childThreadId),
  ]));
  const nodeJson = Schema.fromJsonString(OrchestrationV2ExecutionNodeJson);
  const decodeNode = Schema.decodeEffect(nodeJson);
  const decodeAncestor = Schema.decodeUnknownOption(nodeJson);
  const visited = new Set<string>();
  /** Nodes that T3 says it does not hold. */
  const absent = new Set<string>();
  type NodeId = NonNullable<typeof nodes[number]['parentNodeId']>;
  const unread = (id: NodeId | null): id is NodeId => id !== null && !aliases.has(id) && !byNode.has(id) && !visited.has(id);
  const readAncestors = Effect.fn('TraceDecay.readAncestors')(function* (
    ids: readonly (typeof nodes[number]['parentNodeId'])[],
  ) {
    let budget = 200;
    // Each batch holds the next ancestor of every chain, so the calls grow with depth and not with the number of chains.
    const ancestors = recordReader(source, 'node', revision, json => Option.match(decodeAncestor(json), {
      onNone: () => [], onSome: node => [node.parentNodeId, node.rootNodeId].filter(unread),
    }));
    ancestors.want(ids.filter(unread));
    for (const start of ids) {
      let id = start;
      while (unread(id)) {
        if (budget-- === 0) {
          gaps.add('Some ancestors exceed the display limit.');
          return;
        }
        visited.add(id);
        const result = yield* jsonFor(ancestors, id).pipe(Effect.result);
        if (Result.isFailure(result)) {
          if (result.failure.reason !== 'not-found') return yield* result.failure;
          absent.add(id);
          break;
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
  const runReader = recordReader(source, 'run', revision);
  const runRecords = new Map<string, OrchestrationV2Run | null>();
  const readRun = Effect.fn('TraceDecay.readRun')(function* (id: string) {
    const known = runRecords.get(id);
    if (known !== undefined) return known;
    const json = yield* jsonFor(runReader, id).pipe(
      Effect.catch(error => error.reason === 'not-found' ? Effect.succeed(null) : Effect.fail(error)));
    const decoded = json === null ? undefined : decodeRun(json);
    const run = decoded && Result.isSuccess(decoded) && decoded.success.id === id && decoded.success.threadId === threadId
      ? decoded.success : null;
    runRecords.set(id, run);
    return run;
  });
  /** The nodes of those tool calls that T3 left to their items, put back. Call it once `readAncestors` has asked for them. */
  const restoreSteps = Effect.fn('TraceDecay.restoreSteps')(function* (items: readonly StepItem[]) {
    const steps = items.filter(({ nodeId }) => nodeId !== null && absent.has(nodeId));
    runReader.want(steps.flatMap(({ runId }) => runId === null ? [] : [runId]));
    const runs = new Map<string, OrchestrationV2Run | null>();
    for (const { runId } of steps) if (runId !== null && !runs.has(runId)) runs.set(runId, yield* readRun(runId));
    yield* readAncestors([...runs.values()].map(run => run?.rootNodeId ?? null));
    return steps.flatMap(item => {
      const run = item.runId === null ? null : runs.get(item.runId) ?? null;
      const node = item.nodeId !== null && byNode.get(item.nodeId) ||
        omittedStep(item, run, run?.rootNodeId ? byNode.get(run.rootNodeId) : undefined);
      if (node) byNode.set(node.id, node);
      return node ?? [];
    });
  });
  yield* restoreSteps(files.filter(({ type }) => type === 'file_change'));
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
  let quiet = false;
  if (thread && thread.settledOverride !== 'settled' && nodes.length === 0 && pending.length === 0 && !gaps.size) {
    const page = yield* source.query({ kind: 'run', activeOnly: true, limit: 1, revision });
    if (page.revision !== revision) return yield* new FeatureEvidenceError({ reason: 'stale' });
    quiet = page.items.length === 0 && page.completeness === 'complete' && page.nextCursor === null;
  }
  // T3 can leave a node such as a to-do list open after its run. The newest run's own record settles it.
  const lastRun = thread && current.length === 0 && pending.length === 0 ? yield* readLastRun(source, threadId, runReader) : undefined;
  const checkout = threadCheckout(workspace);
  const binding = yield* Effect.cached(checkout ? checkoutHistory(source, workspace).pipe(
    Effect.catch(error => ['invalid-input', 'unavailable'].includes(error.reason)
      ? Effect.succeed(undefined) : Effect.fail(error)),
  ) : Effect.succeed(undefined));
  const observationCheckout = Effect.fn('TraceDecay.observationCheckout')(function* (
    actorId: string, item: { readonly id: string; readonly runId: string | null }, paths: readonly string[], observationGaps: Set<string>,
  ) {
    // A checkout is its folder, so an absolute path inside it proves itself. Where the thread worked before, and
    // whether T3 has renamed it since, matters only for a relative one.
    const local = paths.filter(path => workspacePath(workspace.cwd, path) !== null);
    if (checkout && local.length && local.every(path => isAbsolute(path))) return checkout.id;
    if (actorId !== root) return null;
    const isBound = yield* binding;
    if (checkout && isBound?.(item)) return checkout.id;
    observationGaps.add(isBound?.metadataChanged
      ? 'Thread or project metadata changed. The checkout for earlier activity could not be verified.'
      : 'Checkout history is incomplete. The checkout for some observations could not be verified.');
    return null;
  });
  const originOf = (child: typeof thread) => child?.lineage.relationshipToParent === 'subagent' && child.forkedFrom?.type === 'node'
    ? { parentId: child.lineage.parentThreadId, taskId: child.forkedFrom.nodeId } : undefined;
  const origin = originOf(thread);
  const proven = <A>(evidence: Effect.Effect<A, FeatureEvidenceError>) => evidence.pipe(
    // A busy thread can change between these reads.
    Effect.retry({ times: 2, while: error => error.reason === 'stale' }),
    Effect.catch(error => ['not-found', 'invalid-scope'].includes(error.reason)
      ? Effect.succeed(null) : Effect.fail(error)),
  );
  // The delegation that created a thread, or null if the parent's own record cannot confirm it.
  const delegationOf = (childId: ThreadId, origin: ReturnType<typeof originOf>) => proven(Effect.gen(function* () {
    if (!siblingThread || !origin || origin.parentId === null) return null;
    const parent = yield* siblingThread(origin.parentId);
    const owner = yield* parent.readWorkspace;
    if (owner.scope.threadId !== origin.parentId || owner.scope.environmentId !== scope.environmentId ||
      owner.scope.projectId !== scope.projectId) return null;
    const json = yield* jsonFor(recordReader(parent, 'subagent', owner.revision), origin.taskId);
    const decoded = json === null ? undefined : decodeSubagent(json);
    if (!decoded || Result.isFailure(decoded)) return null;
    const task = decoded.success;
    return task.id === origin.taskId && task.threadId === origin.parentId && task.childThreadId === childId ? task : null;
  }));
  const delegation = yield* Effect.cached(delegationOf(threadId, origin));
  // This thread's own child that the initiator descends from, or null unless every delegation between them is confirmed.
  const childAbove = Effect.fn('TraceDecay.childAbove')(function* (initiator: ThreadId) {
    if (!siblingThread) return null;
    let id = initiator;
    for (let depth = 0; depth < maxInitiatorDepth && id !== threadId; depth++) {
      const current = id;
      const child = yield* proven(Effect.gen(function* () {
        const sibling = yield* siblingThread(current);
        const held = yield* sibling.readWorkspace;
        if (held.scope.threadId !== current || held.scope.environmentId !== scope.environmentId ||
          held.scope.projectId !== scope.projectId || held.threadArchived || held.threadDeleted) return null;
        const json = yield* jsonFor(recordReader(sibling, 'thread', held.revision), current);
        const record = json === null ? undefined : Option.getOrUndefined(decodeThread(json));
        return record?.id === current && record.projectId === scope.projectId ? record : null;
      }));
      const task = child && (yield* delegationOf(current, originOf(child)));
      if (!task) return null;
      if (task.threadId === threadId) return aliases.get(task.id) ?? null;
      id = task.threadId;
    }
    return null;
  });
  // The resident names the provider T3 records now, which can differ from the one that did earlier work.
  // A restart on another provider keeps the run and can keep its provider thread, but always starts a new root
  // node. So a run record speaks only for work under its current root, and earlier attempts stay unknown.
  const earlierProvider = Effect.fn('TraceDecay.earlierProvider')(function* (actorId: string, item: FileItem | ToolItem) {
    // A delegate's own record names its provider. A checkpoint does not identify a writer.
    if (actorId !== root || item.type === 'checkpoint') return undefined;
    // A native subagent's thread has no runs. If another account resumes the subagent, T3 replaces the provider and
    // the start time on the delegation and records nothing here. So the delegation speaks only for work since it started.
    if (item.runId === null && origin) {
      const task = yield* delegation;
      if (task?.origin !== 'app_owned') {
        if (!task?.startedAt || !item.startedAt || DateTime.isLessThan(item.startedAt, task.startedAt)) return null;
        return task.providerInstanceId === thread?.providerInstanceId ? undefined : task.providerInstanceId;
      }
    }
    if ((yield* binding)?.usedCurrentProvider(item)) return undefined;
    const rootNodeId = item.nodeId === null ? undefined : byNode.get(item.nodeId)?.rootNodeId;
    const run = item.runId === null || rootNodeId === undefined ? null : yield* readRun(item.runId);
    if (run === null || run.rootNodeId !== rootNodeId) return null;
    return run.providerInstanceId === thread?.providerInstanceId ? undefined : run.providerInstanceId;
  });
  const { activity, calls } = yield* toolActivity(source, threadId, revision, nodes, gaps, items => Effect.andThen(
    readAncestors(items.map(({ nodeId }) => nodeId)), restoreSteps(items)));
  const tools = yield* readHistory('finished-tools', 'tool', decodeToolItem, previousHistory?.tools, nextHistory.tools);
  runReader.want([...files, ...tools].flatMap(({ runId }) => runId === null ? [] : [runId]));
  const omittedEdits: number[] = [];
  const filesByActor = new Map<string, FileObservation[]>();
  const refusalsByActor = new Map<string, FileObservation[]>();
  for (const item of files) {
    if (refusedEdit(item)) {
      const actorId = owner(item.nodeId, item);
      if (actorId === null) continue;
      // A declined edit is not activity, so it cannot leave a hole in the activity history.
      const unread = new Set<string>();
      const provider = yield* earlierProvider(actorId, item);
      const declined = fileObservations(item, workspace, yield* observationCheckout(actorId, item, namedPaths(item), unread), unread)
        .map(row => ({ ...row, ...(provider !== undefined && { provider }) }));
      refusalsByActor.set(actorId, [...refusalsByActor.get(actorId) ?? [], ...declined]);
      continue;
    }
    if (item.toolNonExecutionKind !== undefined || (item.type === 'checkpoint' && item.files.length === 0)) continue;
    const actorId = owner(item.nodeId, item);
    if (actorId === null) {
      historyGap('Some file observations had no known actor.', true);
      continue;
    }
    const fileGaps = new Set<string>();
    const checkoutId = yield* observationCheckout(actorId, item, namedPaths(item), fileGaps);
    const observations = fileObservations(item, workspace, checkoutId, fileGaps);
    for (const gap of fileGaps) gaps.add(gap);
    if (item.type === 'file_change' && fileGaps.size) {
      // An absolute path elsewhere says where the edit was. Without a usable path it can have been anywhere.
      const paths = namedPaths(item);
      if (item.status === 'completed' && !observations.length && !(paths.length && paths.every(path => isAbsolute(path))))
        uncertainEditors.add(actorId);
      if (actorId === root && checkout && checkoutId === null) {
        if (!observations.length) omittedEdits.push(DateTime.toEpochMillis(item.completedAt ?? item.updatedAt));
      } else incompleteActors.add(actorId);
    }
    if (observations.length === 0) continue;
    const provider = yield* earlierProvider(actorId, item);
    const attributed = observations.map(row => ({ ...row, ...(provider !== undefined && { provider }) }));
    const previous = filesByActor.get(actorId);
    if (previous) previous.push(...attributed);
    else filesByActor.set(actorId, attributed);
  }
  for (const observations of filesByActor.values()) observations.sort(fileOrder);
  const refusals = (actorId: string) => {
    const rows = refusalsByActor.get(actorId)?.sort(fileOrder).slice(-maxRefusals);
    return rows?.length ? { refusals: rows } : {};
  };
  yield* readAncestors(historyNodes(tools));
  yield* restoreSteps(tools);
  const toolsByActor = new Map<string, ToolObservation[]>();
  for (const item of tools) {
    if (item.toolNonExecutionKind !== undefined ||
        isWorkspacePreparation(item, item.nodeId === null ? undefined : byNode.get(item.nodeId))) continue;
    const actorId = owner(item.nodeId, item);
    if (actorId === null) {
      historyGap('Some tool observations had no known actor.');
      continue;
    }
    const toolGaps = new Set<string>();
    const observed = toolObservation(item, workspace, yield* observationCheckout(actorId, item, toolPaths(item) ?? [], toolGaps), toolGaps);
    for (const gap of toolGaps) gaps.add(gap);
    if (!observed || toolGaps.size) incompleteActors.add(actorId);
    if (!observed) continue;
    const provider = yield* earlierProvider(actorId, item);
    const attributed = { ...observed, ...(provider !== undefined && { provider }) };
    const previous = toolsByActor.get(actorId);
    if (previous) previous.push(attributed);
    else toolsByActor.set(actorId, [attributed]);
  }
  for (const observations of toolsByActor.values()) observations.sort(toolOrder);
  const rootFiles = filesByActor.get(root);
  // The display ID includes the environment and registered path. Only T3 can
  // attest to the physical checkout, including when that path is an alias.
  // Navigation needs the current identity before the first file observation.
  const identity = checkout && source.readCheckoutIdentity
    ? yield* source.readCheckoutIdentity(revision).pipe(
      Effect.map(Option.some),
      Effect.catch(error => error.reason === 'unavailable'
        ? Effect.succeed(Option.none()) : Effect.fail(error)),
    )
    : Option.none();
  const rootTools = toolsByActor.get(root);
  if (omittedEdits.length) {
    // An old absolute path outside today's workspace cannot interrupt a later, intact journey.
    const times = [...(rootFiles ?? []), ...(rootTools ?? [])]
      .filter(item => item.checkoutId !== null && item.kind !== 'checkpoint').map(item => Date.parse(item.at));
    const first = Math.min(...times), last = Math.max(...times);
    if (omittedEdits.some(at => at >= first && at <= last)) incompleteActors.add(root);
  }
  const work = thread && threadLinkedWork(thread);
  const actors: ThreadSummary['actors'][number][] = [{
    ...(checkout && { checkout: Option.isSome(identity) ? { ...checkout, digest: identity.value.digest } : checkout }),
    ...(work?.length && { work }), ...(rootFiles && { files: rootFiles }), ...refusals(root),
    ...(rootTools && { tools: rootTools }),
    ...((incompleteHistory || incompleteActors.has(root)) && { historyIncomplete: true }),
    ...((missingEdits || uncertainEditors.has(root)) && { editsIncomplete: true }),
    id: root, name: threadTitle.slice(0, 120) || threadId, provider: thread?.providerInstanceId ?? 'Unknown provider',
    parentId: rootParent === null ? null : threadKey(rootParent),
    link: rootParent === null ? 'root' : 'linked',
    ...(thread?.settledOverride === 'settled' && { settled: true }), ...(quiet && { quiet }), ...(lastRun && { lastRun }),
    status: current.length === 1 ? current[0]!.status : null,
    startedAt: current.length === 1 ? stamp(current[0]!.startedAt) : null, endedAt: null,
  }];
  const operations: ThreadSummary['operations'][number][] = [];
  for (const child of children) {
    const id = aliases.get(child.id)!;
    const parentId = owner(child.parentNodeId);
    const observations = filesByActor.get(id);
    const outcomes = toolsByActor.get(id);
    const membership = child.childThreadId === null ? {} : { childThreadId: child.childThreadId };
    actors.push({
      ...membership,
      ...(observations && { files: observations }), ...refusals(id),
      ...(outcomes && { tools: outcomes }),
      ...((incompleteHistory || incompleteActors.has(id)) && { historyIncomplete: true }),
      ...((missingEdits || uncertainEditors.has(id)) && { editsIncomplete: true }),
      id, parentId, name: child.title?.slice(0, 120) || child.driver,
      provider: child.providerInstanceId, link: parentId === null ? 'missing_parent' : 'linked',
      status: child.status, startedAt: stamp(child.startedAt), endedAt: stamp(child.completedAt),
    });
    if (['pending', 'running', 'waiting'].includes(child.status)) {
      operations.push({ ...membership, id: JSON.stringify([threadId, 'delegate', child.id]), actorId: parentId,
        kind: 'subagent', label: child.title?.slice(0, 120) || 'Delegation', status: child.status });
    }
  }
  for (const node of [...nodes, ...calls]) {
    if (node.kind === 'reasoning' && node.status === 'running') {
      operations.push({ id: JSON.stringify([threadId, 'thought', node.id]), actorId: owner(node.parentNodeId),
        kind: 'thinking', label: 'Thinking', status: node.status });
      continue;
    }
    if (node.kind !== 'tool_call' && node.kind !== 'hook') continue;
    const actorId = owner(node.parentNodeId);
    const { files, ...running } = activity.get(node.id) ?? { kind: node.kind, label: node.kind === 'hook' ? 'Hook' : 'Tool call' };
    const paths = [...new Set(files?.paths.flatMap(path => workspacePath(workspace.cwd, path) ?? []))];
    const [path] = paths;
    const checkoutId = files && path !== undefined && actorId !== null
      ? yield* observationCheckout(actorId, files.item, files.paths, new Set()) : null;
    if (files && path === undefined && running.kind === 'file_change') running.label = 'Editing a file outside this checkout';
    operations.push({ id: JSON.stringify([threadId, 'call', node.id]), actorId, ...running, status: node.status,
      ...(files && path !== undefined && { target: { path, checkoutId, at: files.at, ...(paths.length > 1 && { more: paths.length - 1 }) } }) });
  }
  for (const provider of providers) {
    for (const task of provider.pendingBackgroundTasks ?? []) {
      if (task.kind === 'subagent' && task.childThreadId &&
        children.some((child) => child.childThreadId === task.childThreadId)) continue;
      const actorId = provider.ownerNodeId === null ? root : owner(provider.ownerNodeId);
      operations.push({ id: JSON.stringify(['background', provider.id, task.taskId]),
        ...(task.kind === 'subagent' && task.childThreadId && { childThreadId: task.childThreadId }),
        actorId, kind: task.kind, label: task.description?.slice(0, 120) || task.kind, status: 'pending' });
    }
  }
  const childrenAbove = new Map<ThreadId, string | null>();
  const requests: ThreadSummary['requests'][number][] = [];
  /** The files of the call that waits for a request. T3 puts the request below its call, or gives both one native item. */
  const filesAsked = (nodeId: NodeId): ThreadSummary['requests'][number]['target'] => {
    const asking = byNode.get(nodeId), ref = asking?.nativeItemRef;
    const asked = [...nodes, ...calls].filter(node => node.kind === 'tool_call' && (node.id === asking?.parentNodeId ||
      (ref?.nativeId != null && node.nativeItemRef?.driver === ref.driver && node.nativeItemRef.nativeId === ref.nativeId)));
    const named = asked.length === 1 ? activity.get(asked[0]!.id)?.files?.paths : undefined;
    if (!named?.length) return;
    const local = named.flatMap(path => workspacePath(workspace.cwd, path) ?? []);
    const more = named.length - 1;
    return { kind: 'file', path: local[0] ?? basename(named[0]!), ...(more > 0 && { more }), ...(!local.length && { outside: true }) };
  };
  for (const request of pending) {
    const actorId = owner(request.nodeId);
    // T3 names who asked. Trust it only below the child that the request's own node already names.
    const initiator = Option.getOrUndefined(decodeThreadId(request.initiatorThreadId));
    if (actorId !== null && initiator !== undefined && !childrenAbove.has(initiator))
      childrenAbove.set(initiator, yield* childAbove(initiator));
    const exact = actorId !== null && initiator !== undefined && childrenAbove.get(initiator) === actorId
      ? { actorId: threadKey(initiator), precision: 'exact' as const,
          ...(threadKey(initiator) !== actorId && { childThreadId: initiator, ancestorId: actorId }) } : undefined;
    const item = items.find((entry) => 'requestId' in entry && entry.requestId === request.id);
    const reason = item && 'requestId' in item
      ? item.type === 'approval_request' ? item.reason ?? item.prompt : item.questions[0]?.question
      : null;
    const capability = request.responseCapability;
    const prompt = item?.type === 'approval_request' && 'prompt' in item ? item.prompt?.trim() : undefined;
    const target = request.kind === 'command' ? prompt && { kind: 'command' as const, text: prompt.slice(0, 512) }
      : request.kind === 'file-change' || request.kind === 'file-read' ? filesAsked(request.nodeId) : undefined;
    requests.push({
      at: DateTime.formatIso(request.createdAt), ...(target && { target }),
      owner: { ...scope, requestId: request.id },
      implicated: exact ?? (actorId === null ? null : { actorId, precision: 'ancestor' }),
      kind: request.kind,
      reason: reason?.slice(0, 512) ?? null,
      response: capability.type === 'not_resumable'
        ? { type: capability.type, reason: capability.reason.slice(0, 512) }
        : { type: capability.type },
    });
  }
  if (actors.some((actor) => actor.link === 'missing_parent')) gaps.add('Some delegation links were unavailable.');
  if (operations.some((operation) => operation.actorId === null)) gaps.add('Some operations have no known actor.');
  const latest = yield* source.readWorkspace;
  if (latest.revision !== revision || latest.threadArchived || latest.projectArchived || latest.threadDeleted || latest.projectDeleted ||
    latest.scope.threadId !== threadId || latest.scope.environmentId !== scope.environmentId ||
    latest.scope.projectId !== scope.projectId || latest.cwd !== workspace.cwd ||
    latest.workspaceRoot !== workspace.workspaceRoot || latest.worktreePath !== workspace.worktreePath ||
    latest.branch !== workspace.branch)
    return yield* new FeatureEvidenceError({ reason: 'stale' });
  // Deliveries come after the thread is verified, so a long scan cannot cost a busy thread its other evidence.
  let messages = history?.messages;
  const held = history?.holdScan && messages && !messages.settled;
  if (!messages || (!held && !(yield* scanHolds(source, messages, watermark)))) {
    const scan = yield* scanMessages(source, threadId, revision, watermark);
    if (!scan.settled) {
      const { threadArchived, threadDeleted, projectArchived, projectDeleted } = yield* source.readWorkspace;
      if (threadArchived || threadDeleted || projectArchived || projectDeleted)
        return yield* new FeatureEvidenceError({ reason: 'invalid-scope' });
      if (compaction) {
        gaps.add('The latest compaction status could not be established.');
        compaction = undefined;
      }
    }
    messages = scan.settled ? scan : { ...scan, receipts: new Map([...messages?.receipts ?? [], ...scan.receipts]) };
  }
  for (const gap of messages.gaps) gaps.add(gap);
  const deliveries = newestDeliveries(messages.receipts.values(), gaps);
  if (history) {
    history.current = nextHistory;
    history.messages = { ...messages, through: watermark };
  }
  return { type: 'thread', threadId, revision, watermark, actors, operations, requests,
    ...(compaction && { compaction }), ...(deliveries.length && { deliveries }), gaps: [...gaps] } satisfies ThreadSummary;
});
