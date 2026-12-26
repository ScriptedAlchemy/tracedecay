import { createHash } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';
import {
  OrchestrationV2AppThreadJson, OrchestrationV2ConversationMessageJson, OrchestrationV2RunJson, OrchestrationV2TurnItemJson,
  type PluginOperationScope, type RunId,
} from '@t3tools/contracts';
import {
  FeatureEvidence, FeatureEvidenceError, type FeatureEvidencePage, type FeatureEvidenceWorkspace,
} from '@t3tools/plugin-api/feature-evidence';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { isRetainableMessage } from '../core/messageText.ts';
import { type RecordReader, recordReader } from '../recordReader.ts';
import type { SummaryCitation } from './projectDefinition.ts';

const maxRows = 512;
const maxPages = 32;
const maxRecordCharacters = 32_768;
const maxRunEvidenceCharacters = 524_288;
const itemHeaderCharacters = 2_048;
const recordDecoder = <S extends Schema.ConstraintDecoder<unknown>>(schema: S) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(schema));
const decodeRun = recordDecoder(OrchestrationV2RunJson);
const decodeThread = recordDecoder(OrchestrationV2AppThreadJson);
const decodeMessage = recordDecoder(OrchestrationV2ConversationMessageJson);
const decodeItem = recordDecoder(OrchestrationV2TurnItemJson);
const itemHeader = Schema.is(Schema.Struct({ type: Schema.String }));
const parseError = () => new FeatureEvidenceError({ reason: 'internal' });
const evidenceLimit = () => new FeatureEvidenceError({ reason: 'invalid-input' });
const stale = () => new FeatureEvidenceError({ reason: 'stale' });

type Message = typeof OrchestrationV2ConversationMessageJson.Type;
type Item = typeof OrchestrationV2TurnItemJson.Type;
type MessageItem = Extract<Item, { type: 'user_message' | 'assistant_message' }>;
export type Source = { readonly citation: typeof SummaryCitation.Type; readonly text: string };
type Provenance<T = Source['citation']> = T extends Source['citation'] ? Pick<T, Extract<keyof T, 'role' | 'provenance' | 'senderThreadId'>> : never;
type Row = FeatureEvidencePage['items'][number];

export const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
type CitationFields<T = Source['citation']> = T extends Source['citation'] ? Omit<T, 'key'> : never;
export const citationKey = (source: CitationFields) => {
  const { messageId, itemId, runId, nodeId, ordinal, role, provenance, digest: textDigest, end } = source;
  return digest([messageId, itemId, runId, nodeId, ordinal, role, provenance, textDigest, end,
    ...(source.role === 'agent' ? [source.senderThreadId] : [])]);
};
export const scopeKey = ({ environmentId, projectId, threadId }: PluginOperationScope) =>
  digest([environmentId, projectId, threadId]);
export const workspaceFor = Effect.fn('TraceDecay.summaryWorkspaceFor')(function* (scope: PluginOperationScope) {
  const evidence = yield* FeatureEvidence;
  const workspace = yield* evidence.readWorkspace;
  if (scopeKey(workspace.scope) !== scopeKey(scope) || workspace.projectArchived || workspace.threadArchived ||
      workspace.projectDeleted || workspace.threadDeleted || workspace.cwd !== (workspace.worktreePath ?? workspace.workspaceRoot) ||
      !isAbsolute(workspace.cwd) || resolve(workspace.cwd) !== workspace.cwd) {
    return yield* new FeatureEvidenceError({ reason: 'invalid-scope' });
  }
  return workspace;
});
export const readWhole = Effect.fn('TraceDecay.readWholeRecord')(function* (reader: RecordReader, id: string) {
  let json = '';
  for (let offset: number | null = 0; offset !== null;) {
    const part: Effect.Success<ReturnType<RecordReader['read']>> = yield* reader.read(id, offset, 8_192);
    if (part.revision !== reader.revision || (part.nextOffset !== null && part.nextOffset <= offset)) return yield* parseError();
    json += part.json;
    offset = part.nextOffset;
  }
  return json;
});

const readRows = Effect.fn('TraceDecay.summaryRows')(function* (
  kind: 'message' | 'turn-item', runId: RunId, revision: string,
) {
  const evidence = yield* FeatureEvidence;
  const rows = new Map<string, Row>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
    const page = yield* evidence.query({
      kind, runId, revision, limit: 100,
      ...(kind === 'message' && { messageMetadata: true }),
      ...(cursor !== undefined && { cursor }),
    });
    if (page.revision !== revision) return yield* stale();
    for (const row of page.items) {
      if (row.runId !== runId || rows.has(row.id)) return yield* parseError();
      rows.set(row.id, row);
    }
    if (rows.size > maxRows) return yield* evidenceLimit();
    const { nextCursor, completeness } = page;
    if (completeness === 'complete' && nextCursor === null) return [...rows.values()];
    if (completeness !== 'more' || nextCursor === null || cursors.has(nextCursor)) return yield* parseError();
    cursors.add(nextCursor);
    cursor = nextCursor;
  }
  return yield* evidenceLimit();
});

function headerOf(json: string) {
  // A prefix ending after a top-level type forms a complete object when closed.
  // A nested field or text containing a lookalike cannot satisfy that parse.
  for (const match of json.matchAll(/[{,]\s*"type"\s*:\s*"[a-z_]+"(?=\s*[,}])/gu)) {
    const end = match.index + match[0].length;
    try {
      const header: unknown = JSON.parse(json.slice(0, end) + '}');
      if (itemHeader(header)) return header;
    } catch { /* The candidate was inside a nested object or string. */ }
  }
}

const readRecord = Effect.fn('TraceDecay.summaryEvidenceRecord')(function* (
  kind: 'thread' | 'run' | 'message' | 'turn-item', id: string, revision: string, expectedCharacters?: number,
) {
  const evidence = yield* FeatureEvidence;
  const chunks: string[] = [];
  let offset = 0;
  let characters = expectedCharacters;
  let header: ReturnType<typeof headerOf>;
  while (true) {
    const limit = kind === 'turn-item' && offset === 0 ? itemHeaderCharacters : 8192;
    const part = yield* evidence.readRecord({ kind, id, revision, offset, limit });
    if (part.revision !== revision) return yield* stale();
    characters ??= part.characters;
    let read = 0;
    for (const _ of part.json) read++;
    const end = offset + read;
    if (characters !== part.characters || read < 1 || read > limit || end > characters)
      return yield* parseError();
    chunks.push(part.json);
    const complete = part.completeness === 'complete' && part.nextOffset === null && end === characters;
    if (!complete && (part.completeness !== 'more' || part.nextOffset !== end || end === characters)) return yield* parseError();
    if (kind === 'turn-item' && header === undefined && (offset === 0 || complete)) {
      header = headerOf(complete ? chunks.join('') : part.json);
      // Only a message is read past its header. Any other item is known by the fields before its body.
      if (header !== undefined && header.type !== 'user_message' && header.type !== 'assistant_message') return null;
    }
    if (characters > maxRecordCharacters) return yield* evidenceLimit();
    if (kind === 'turn-item' && complete && header === undefined) return yield* parseError();
    if (complete) return chunks.join('');
    // The host offsets use SQLite characters. The citation below uses UTF-16 against the unchanged text.
    offset = end;
  }
});

const readJson = Effect.fn('TraceDecay.summaryEvidenceJson')(function* (
  kind: 'thread' | 'run', id: string, revision: string, characters?: number,
) {
  return (yield* readRecord(kind, id, revision, characters)) ?? (yield* parseError());
});

function compatibleMessage(message: Message, item: MessageItem, row: Row, startsRun: boolean, delegatedParent?: string): Provenance | undefined {
  const { message: metadata } = row;
  if (!metadata || message.id !== row.id || message.runId !== row.runId || message.threadId !== metadata.threadId ||
      message.role !== metadata.role || message.createdBy !== metadata.createdBy || message.creationSource !== metadata.creationSource ||
      DateTime.toEpochMillis(message.createdAt) !== Date.parse(metadata.createdAt) ||
      message.senderThreadId !== metadata.senderThreadId ||
      message.linkedSender !== undefined || metadata.linkedSender !== undefined ||
      item.nodeId !== message.nodeId || item.runId !== message.runId || item.text !== message.text ||
      item.status !== 'completed' || item.parentItemId !== null || item.deferredWork !== undefined ||
      message.streaming || message.workflowScript || message.notification || message.scheduledTaskId ||
      message.idleCompaction || message.delegatedCompletion || message.context || message.attachments.length || item.attachments?.length) {
    return;
  }
  if (item.type === 'assistant_message') {
    if (message.role === 'assistant' && message.createdBy === 'agent' && message.creationSource === 'provider' &&
        message.senderThreadId === undefined && !item.streaming && item.delivery === undefined &&
        (item.phase === undefined || item.phase === 'final_answer')) return { role: 'assistant', provenance: 'provider' };
    return;
  }
  if (message.role !== 'user' || item.createdBy !== message.createdBy || item.creationSource !== message.creationSource ||
      item.senderThreadId !== message.senderThreadId || item.linkedSender !== undefined ||
      item.context !== undefined || item.scheduledTaskId !== undefined || item.workflowScript || item.idleCompaction !== undefined) return;
  // T3 keeps queued_turn after dispatch. Only the run's initiating human message can use it.
  if (item.inputIntent !== 'turn_start' &&
      !(startsRun && item.inputIntent === 'queued_turn' && message.createdBy === 'user')) return;
  if (message.createdBy === 'user' && message.senderThreadId === undefined &&
      (message.creationSource === 'web' || message.creationSource === 'mobile')) {
    return { role: 'user', provenance: message.creationSource };
  }
  if (startsRun && message.createdBy === 'agent' && message.creationSource === 'mcp' && message.senderThreadId !== undefined &&
      message.senderThreadId === delegatedParent) return { role: 'agent', provenance: 'delegated-mcp', senderThreadId: message.senderThreadId };
}

export const readSummaryRun = Effect.fn('TraceDecay.summaryRun')(function* (
  { scope, revision }: FeatureEvidenceWorkspace, runId: RunId,
) {
  const run = yield* decodeRun(yield* readJson('run', runId, revision)).pipe(Effect.mapError(parseError));
  if (run.id !== runId || run.threadId !== scope.threadId) return yield* parseError();
  return run;
});

/** What the thread is doing. `working`: a run writes to it, so T3 would refuse a request, and T3 records the
 * end of that run even after a crash. `pending`: a run waits for an approval, or a queued one has not
 * started. It can stay like that for any time. Messages that T3 holds for the user do not count. */
export const threadActivity = Effect.fn('TraceDecay.threadActivity')(function* (workspace: FeatureEvidenceWorkspace) {
  const evidence = yield* FeatureEvidence;
  const { revision } = workspace;
  const active = Effect.fn('TraceDecay.activeRecords')(function* (kind: 'run' | 'runtime-request', cursor?: string) {
    const page = yield* evidence.query({ kind, activeOnly: true, limit: 100, revision, ...(cursor !== undefined && { cursor }) });
    return page.revision === revision ? page : yield* stale();
  });
  let activity: 'working' | 'pending' | 'quiet' = 'quiet';
  let cursor: string | undefined;
  for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
    const page = yield* active('run', cursor);
    for (const { id } of page.items) {
      // A record too large to read still counts as a run that may start.
      const run = yield* readSummaryRun(workspace, id as RunId).pipe(
        Effect.catchIf(({ reason }) => reason === 'invalid-input' || reason === 'internal', () => Effect.succeed({ status: 'waiting' as const, queueHeld: undefined })));
      if (['preparing', 'starting', 'running'].includes(run.status)) {
        const asking = (yield* active('runtime-request')).items.length > 0;
        if (!asking) return 'working' as const;
        activity = 'pending';
      } else if (run.status !== 'queued' || run.queueHeld !== true) activity = 'pending';
    }
    if (page.nextCursor === null) return activity;
    cursor = page.nextCursor;
  }
  return 'pending' as const;
});

/** The messages of a finished turn that a summary may cite, in order. Null without a verified exchange. */
export const readRunSources = Effect.fn('TraceDecay.summaryRunSources')(function* (
  { scope, revision }: FeatureEvidenceWorkspace, run: Effect.Success<ReturnType<typeof readSummaryRun>>,
) {
  if (run.status !== 'completed' || run.completedAt === null || run.startedAt === null) return null;
  const runId = run.id;
  const messageRows = yield* readRows('message', runId, revision);
  if (messageRows.length < 2) return null;
  const itemRows = yield* readRows('turn-item', runId, revision);
  const start = messageRows.find(row => row.id === run.userMessageId)?.message;
  let delegatedParent: string | undefined;
  if (start?.role === 'user' && start.createdBy === 'agent' && start.creationSource === 'mcp' && start.senderThreadId !== undefined) {
    const thread = yield* decodeThread(yield* readJson('thread', scope.threadId, revision)).pipe(Effect.mapError(parseError));
    if (thread.id !== scope.threadId || thread.projectId !== scope.projectId || thread.archivedAt !== null || thread.deletedAt !== null ||
        thread.createdBy !== 'agent' || thread.creationSource !== 'mcp' || thread.lineage.relationshipToParent !== 'subagent' ||
        thread.forkedFrom?.type !== 'node' ||
        thread.lineage.parentThreadId !== start.senderThreadId || start.senderThreadId === scope.threadId) return null;
    delegatedParent = start.senderThreadId;
  }
  const items = new Map<string, MessageItem>();
  let characters = 0;
  for (const row of itemRows) {
    // A tool call, its output and the model's reasoning are never read past the fields that name their type.
    const json = yield* readRecord('turn-item', row.id, revision, row.characters);
    if (json === null) continue;
    characters += row.characters;
    if (characters > maxRunEvidenceCharacters) return yield* evidenceLimit();
    const item = yield* decodeItem(json).pipe(Effect.mapError(parseError));
    if (item.id !== row.id || item.runId !== runId || item.threadId !== scope.threadId ||
        (item.type !== 'user_message' && item.type !== 'assistant_message') || items.has(item.messageId)) return yield* parseError();
    items.set(item.messageId, item);
  }
  const eligible = messageRows.flatMap(row => {
    const item = items.get(row.id);
    return !item || (item.type === 'assistant_message' && (item.delivery !== undefined ||
      (item.phase !== undefined && item.phase !== 'final_answer'))) ? [] : [{ row, item }];
  });
  characters += eligible.reduce((sum, { row }) => sum + row.characters, 0);
  if (characters > maxRunEvidenceCharacters || eligible.some(({ row }) => row.characters > maxRecordCharacters)) return yield* evidenceLimit();
  const messages = recordReader(yield* FeatureEvidence, 'message', revision);
  messages.want(eligible.map(({ row }) => row.id));
  const sources: Source[] = [];
  for (const { row, item } of eligible) {
    const message = yield* decodeMessage(yield* readWhole(messages, row.id)).pipe(Effect.mapError(parseError));
    if (row.message?.threadId !== scope.threadId) return yield* parseError();
    const provenance = compatibleMessage(message, item, row, row.id === run.userMessageId, delegatedParent);
    if (!provenance) {
      if (row.id === run.userMessageId) return null;
      continue;
    }
    // A citation's digest and end must refer to the same unchanged host text.
    const { text } = message;
    if (!isRetainableMessage(text)) return null;
    const cited = { messageId: message.id, itemId: item.id, runId, nodeId: message.nodeId, ordinal: item.ordinal,
      ...provenance, digest: digest(text), end: text.length } as CitationFields;
    sources.push({ citation: { key: citationKey(cited), ...cited } as Source['citation'], text });
  }
  sources.sort((a, b) => a.citation.ordinal - b.citation.ordinal);
  if (sources[0]?.citation.messageId !== run.userMessageId || sources[0].citation.role === 'assistant' ||
      sources.at(-1)?.citation.role !== 'assistant' ||
      sources.some(({ citation }, index) => index > 0 && citation.ordinal === sources[index - 1]?.citation.ordinal)) return null;
  return sources;
});
