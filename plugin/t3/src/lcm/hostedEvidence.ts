import { createHash } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';
import {
  OrchestrationV2ConversationMessageJson, OrchestrationV2RunJson, OrchestrationV2TurnItemJson,
  type PluginOperationScope, type RunId,
} from '@t3tools/contracts';
import {
  FeatureEvidence, FeatureEvidenceError, type FeatureEvidencePage, type FeatureEvidenceWorkspace,
} from '@t3tools/plugin-api/feature-evidence';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { maxSummarySources, type SummaryCitation } from './hostedDefinition.ts';

const maxRows = 512;
const maxPages = 32;
const maxRecordCharacters = 32_768;
const maxRunEvidenceCharacters = 524_288;
const recordDecoder = <S extends Schema.ConstraintDecoder<unknown>>(schema: S) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(schema));
const decodeRun = recordDecoder(OrchestrationV2RunJson);
const decodeMessage = recordDecoder(OrchestrationV2ConversationMessageJson);
const decodeItem = recordDecoder(OrchestrationV2TurnItemJson);
const decodeItemKind = recordDecoder(Schema.Struct({ type: Schema.String }));
const parseError = () => new FeatureEvidenceError({ reason: 'internal' });
const incomplete = () => new FeatureEvidenceError({ reason: 'invalid-input' });
const stale = () => new FeatureEvidenceError({ reason: 'stale' });

type Message = typeof OrchestrationV2ConversationMessageJson.Type;
type Item = typeof OrchestrationV2TurnItemJson.Type;
type MessageItem = Extract<Item, { type: 'user_message' | 'assistant_message' }>;
export type Source = { readonly citation: typeof SummaryCitation.Type; readonly text: string };
type CitationFields = Omit<Extract<Source['citation'], { role: 'tool' }>, 'key'> |
  Omit<Exclude<Source['citation'], { role: 'tool' }>, 'key'>;
type Row = FeatureEvidencePage['items'][number];

export const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const citationKey = (source: CitationFields) => {
  const { messageId, itemId, runId, nodeId, ordinal, role, provenance, digest: textDigest, start, end } = source;
  return digest([messageId, itemId, runId, nodeId, ordinal, role, provenance, textDigest, start, end,
    ...(source.role === 'tool' ? [source.itemType] : []),
  ]);
};
export const scopeKey = ({ environmentId, projectId, threadId }: PluginOperationScope) =>
  digest([environmentId, projectId, threadId]);
export const checkoutKey = ({ workspaceRoot, cwd, worktreePath, branch }: FeatureEvidenceWorkspace) =>
  digest([workspaceRoot, cwd, worktreePath, branch]);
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
export const sameWorkspace = (left: FeatureEvidenceWorkspace, right: FeatureEvidenceWorkspace) =>
  left.revision === right.revision && checkoutKey(left) === checkoutKey(right);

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
      if (row.runId !== runId || rows.has(row.id)) return yield* incomplete();
      rows.set(row.id, row);
    }
    if (rows.size > maxRows) return yield* incomplete();
    const { nextCursor, completeness } = page;
    if (completeness === 'complete' && nextCursor === null) return [...rows.values()];
    if (completeness !== 'more' || nextCursor === null || cursors.has(nextCursor)) return yield* incomplete();
    cursors.add(nextCursor);
    cursor = nextCursor;
  }
  return yield* incomplete();
});

const readJson = Effect.fn('TraceDecay.summaryEvidenceRecord')(function* (
  kind: 'run' | 'message' | 'turn-item', id: string, revision: string, expectedCharacters?: number,
) {
  const evidence = yield* FeatureEvidence;
  if (expectedCharacters !== undefined && expectedCharacters > maxRecordCharacters) return yield* incomplete();
  const chunks: string[] = [];
  let offset = 0;
  let characters = expectedCharacters;
  while (true) {
    const part = yield* evidence.readRecord({ kind, id, revision, offset, limit: 8192 });
    if (part.revision !== revision) return yield* stale();
    characters ??= part.characters;
    let read = 0;
    for (const _ of part.json) read++;
    const end = offset + read;
    if (characters !== part.characters || characters > maxRecordCharacters || read < 1 || read > 8192 || end > characters)
      return yield* incomplete();
    chunks.push(part.json);
    if (part.completeness === 'complete' && part.nextOffset === null && end === characters) return chunks.join('');
    if (part.completeness !== 'more' || part.nextOffset !== end || end === characters) return yield* incomplete();
    // The host offsets use SQLite characters. The citation below uses UTF-16 against sanitized text.
    offset = part.nextOffset;
  }
});

function compatibleMessage(message: Message, item: MessageItem, row: Row) {
  const { message: metadata } = row;
  if (!metadata || message.id !== row.id || message.runId !== row.runId || message.threadId !== metadata.threadId ||
      message.role !== metadata.role || message.createdBy !== metadata.createdBy || message.creationSource !== metadata.creationSource ||
      DateTime.toEpochMillis(message.createdAt) !== Date.parse(metadata.createdAt) ||
      message.senderThreadId !== undefined || metadata.senderThreadId !== undefined ||
      message.linkedSender !== undefined || metadata.linkedSender !== undefined ||
      item.nodeId !== message.nodeId || item.runId !== message.runId || item.text !== message.text ||
      item.status !== 'completed' || item.parentItemId !== null || item.deferredWork !== undefined ||
      message.streaming || message.workflowScript || message.notification || message.scheduledTaskId ||
      message.idleCompaction || message.delegatedCompletion || message.context || message.attachments.length || item.attachments?.length) {
    return false;
  }
  if (item.type === 'assistant_message') {
    return message.role === 'assistant' && message.createdBy === 'agent' && message.creationSource === 'provider' &&
      !item.streaming && item.delivery === undefined && (item.phase === undefined || item.phase === 'final_answer');
  }
  return message.role === 'user' && message.createdBy === 'user' &&
    (message.creationSource === 'web' || message.creationSource === 'mobile') &&
    item.createdBy === message.createdBy && item.creationSource === message.creationSource &&
    item.inputIntent === 'turn_start' && item.senderThreadId === undefined && item.linkedSender === undefined &&
    item.context === undefined && item.scheduledTaskId === undefined && !item.workflowScript && item.idleCompaction === undefined;
}

function sanitizeMessage(text: string) {
  if (text.length > 24_000 || !text.trim() ||
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ufffd]/u.test(text) ||
      /\bdata:[^\s,]*,|[A-Za-z0-9+/_=-]{1024}|\[(?:(?:binary )?payload omitted|redacted|omitted)\]/iu.test(text)) return null;
  return text.replace(/\r\n?/g, '\n');
}

function publicToolEvidence(item: Item) {
  if (!['completed', 'failed', 'cancelled', 'interrupted'].includes(item.status) || item.completedAt === null) return null;
  let body;
  switch (item.type) {
    case 'command_execution':
      if (item.outputOmitted || item.monitor || item.completionWake) return null;
      body = { input: item.input, output: item.output, exitCode: item.exitCode, outputIndicatesFailure: item.outputIndicatesFailure };
      break;
    case 'file_change':
      body = { fileName: item.fileName, additions: item.additions, deletions: item.deletions,
        diffStr: item.diffStr, oldStr: item.oldStr, newStr: item.newStr, changes: item.changes };
      break;
    case 'file_search': body = { pattern: item.pattern, results: item.results }; break;
    case 'web_search': body = { patterns: item.patterns, results: item.results }; break;
    case 'todo_list': body = { steps: item.steps, explanation: item.explanation }; break;
    case 'proposed_plan':
      if (item.streaming) return null;
      body = { markdown: item.markdown };
      break;
    default: return null;
  }
  // The digest covers the public payload and status, not native references or
  // private reasoning. Redacted/omitted and oversized evidence is never covered.
  const plain = (value: unknown): boolean => typeof value === 'string'
    ? value === '' || sanitizeMessage(value) !== null
    : Array.isArray(value) ? value.every(plain)
    : value !== null && typeof value === 'object' ? Object.values(value).every(plain) : true;
  if (!plain(body)) return null;
  const text = sanitizeMessage(JSON.stringify({ type: item.type, status: item.status, ...body }));
  return text === null ? null : { type: item.type, text };
}

export const readRunSources = Effect.fn('TraceDecay.summaryRunSources')(function* (
  workspace: FeatureEvidenceWorkspace, runId: RunId, includeTools = false,
) {
  const { scope, revision } = workspace;
  const run = yield* decodeRun(yield* readJson('run', runId, revision)).pipe(Effect.mapError(parseError));
  if (run.id !== runId || run.threadId !== scope.threadId) return yield* incomplete();
  // The eligible subset has a completed run and completed ordinary messages. This rules out
  // the timeline's rolled-back and held queued inputs, and excludes inherited and interrupt items.
  if (run.status !== 'completed' || run.completedAt === null || run.startedAt === null) return null;
  const messageRows = yield* readRows('message', runId, revision);
  if (messageRows.length < 2 || messageRows.length > maxSummarySources) return null;
  const itemRows = yield* readRows('turn-item', runId, revision);
  if ([...messageRows, ...itemRows].reduce((total, row) => total + row.characters, 0) > maxRunEvidenceCharacters) return null;
  const items = new Map<string, MessageItem>();
  const toolSources: Source[] = [];
  let uncovered = 0;
  for (const row of itemRows) {
    // A large unsupported item has no public type metadata. Refuse this run if its kind can't be established.
    const json = yield* readJson('turn-item', row.id, revision, row.characters);
    const { type } = yield* decodeItemKind(json).pipe(Effect.mapError(parseError));
    if (type !== 'user_message' && type !== 'assistant_message') {
      if (type === 'reasoning') {
        const item = yield* decodeItem(json).pipe(Effect.mapError(parseError));
        if (item.id !== row.id || item.runId !== runId || item.threadId !== scope.threadId) return yield* incomplete();
        // Private reasoning is outside both public-evidence policies.
        if (item.type !== 'reasoning' || item.streaming || item.status !== 'completed') uncovered++;
        continue;
      }
      if (!includeTools) { uncovered++; continue; }
      const item = yield* decodeItem(json).pipe(Effect.mapError(parseError));
      if (item.id !== row.id || item.runId !== runId || item.threadId !== scope.threadId) return yield* incomplete();
      const body = publicToolEvidence(item);
      if (body === null) { uncovered++; continue; }
      const fields = { itemId: item.id, runId, nodeId: item.nodeId, ordinal: item.ordinal,
        role: 'tool' as const, provenance: 'provider' as const, itemType: body.type,
        digest: digest(body.text), start: 0 as const, end: body.text.length };
      toolSources.push({ citation: { key: citationKey(fields), ...fields }, text: body.text });
      continue;
    }
    const item = yield* decodeItem(json).pipe(Effect.mapError(parseError));
    if (item.id !== row.id || item.runId !== runId || item.threadId !== scope.threadId ||
        (item.type !== 'user_message' && item.type !== 'assistant_message') || items.has(item.messageId)) return yield* incomplete();
    items.set(item.messageId, item);
  }
  if (items.size !== messageRows.length) return null;
  const sources: Source[] = [...toolSources];
  for (const row of messageRows) {
    const item = items.get(row.id);
    if (!item || row.message?.threadId !== scope.threadId) return null;
    const message = yield* decodeMessage(yield* readJson('message', row.id, revision, row.characters)).pipe(Effect.mapError(parseError));
    if (!compatibleMessage(message, item, row) || message.role === 'system' ||
        (message.creationSource !== 'web' && message.creationSource !== 'mobile' && message.creationSource !== 'provider')) return null;
    const text = sanitizeMessage(message.text);
    if (text === null) return null;
    const fields = {
      messageId: message.id, itemId: item.id, runId, nodeId: message.nodeId, ordinal: item.ordinal,
      role: message.role, provenance: message.creationSource, digest: digest(text), start: 0 as const, end: text.length,
    };
    sources.push({ citation: { key: citationKey(fields), ...fields }, text });
  }
  sources.sort((a, b) => a.citation.ordinal - b.citation.ordinal);
  if (sources.length > maxSummarySources || sources[0]?.citation.messageId !== run.userMessageId || sources[0].citation.role !== 'user' ||
      !sources.some(source => source.citation.role === 'assistant') ||
      sources.some(({ citation }, index) => index > 0 && citation.ordinal === sources[index - 1]?.citation.ordinal)) return null;
  return { run, sources, hasOtherItems: uncovered > 0 };
});
