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
import { git } from '../core/git.mjs';
import { sanitizeMessage } from '../core/messageText.ts';
import type { SummaryCitation } from './hostedDefinition.ts';
import { workLedger } from './hostedWork.ts';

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
const toolTypes = new Set(['command_execution', 'file_change', 'file_search', 'web_search', 'todo_list', 'proposed_plan']);
const parseError = () => new FeatureEvidenceError({ reason: 'internal' });
const evidenceLimit = () => new FeatureEvidenceError({ reason: 'invalid-input' });
const stale = () => new FeatureEvidenceError({ reason: 'stale' });

type Message = typeof OrchestrationV2ConversationMessageJson.Type;
type Item = typeof OrchestrationV2TurnItemJson.Type;
type MessageItem = Extract<Item, { type: 'user_message' | 'assistant_message' }>;
export type Source = { readonly citation: typeof SummaryCitation.Type; readonly text: string };
type MessageCitation = Exclude<Source['citation'], { role: 'tool' }>;
type Provenance<T = MessageCitation> = T extends MessageCitation ? Pick<T, 'role' | 'provenance' | 'senderThreadId'> : never;
type Row = FeatureEvidencePage['items'][number];

export const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
type CitationFields<T = Source['citation']> = T extends Source['citation'] ? Omit<T, 'key'> : never;
export const citationKey = (source: CitationFields) => {
  const { messageId, itemId, runId, nodeId, ordinal, role, provenance, digest: textDigest, start, end, senderThreadId } = source;
  return digest([messageId, itemId, runId, nodeId, ordinal, role, provenance, textDigest, start, end,
    ...(senderThreadId === undefined ? [] : [senderThreadId]), ...(source.role === 'tool' ? [source.itemType] : [])]);
};
function sourceOf(fields: Omit<CitationFields, 'digest' | 'start' | 'end'>, text: string): Source {
  const cited = { ...fields, digest: digest(text), start: 0, end: text.length } as CitationFields;
  return { citation: { key: citationKey(cited), ...cited } as Source['citation'], text };
}
export const scopeKey = ({ environmentId, projectId, threadId }: PluginOperationScope) =>
  digest([environmentId, projectId, threadId]);
type Origin = Pick<FeatureEvidenceWorkspace, 'workspaceRoot' | 'worktreePath' | 'branch'>;
export const checkoutKey = ({ workspaceRoot, cwd, worktreePath, branch }: Origin & { readonly cwd: string }) =>
  digest([workspaceRoot, cwd, worktreePath, branch]);
// Query only the host's current project root. A saved path is comparison
// data, never a directory to open. Git errors do not prove deletion.
export const checkoutDeleted = Effect.fn('TraceDecay.summaryCheckoutDeleted')(function* (
  workspace: FeatureEvidenceWorkspace, origin: Origin,
) {
  if (workspace.workspaceRoot !== origin.workspaceRoot || !isAbsolute(workspace.workspaceRoot)) return false;
  if (origin.worktreePath && workspace.worktreePath !== origin.worktreePath) {
    const list = yield* git(workspace.workspaceRoot, ['worktree', 'list', '--porcelain', '-z']).pipe(Effect.option);
    if (list._tag === 'Some' && list.value.startsWith('worktree ') &&
        !list.value.split('\0\0').some(entry => entry.split('\0')[0] === 'worktree ' + origin.worktreePath)) return true;
  }
  if (!origin.branch || workspace.branch === origin.branch) return false;
  const ref = 'refs/heads/' + origin.branch;
  const missing = yield* git(workspace.workspaceRoot, ['show-ref', '--verify', '--quiet', ref]).pipe(
    Effect.match({ onSuccess: () => false, onFailure: error => error.code === 1 }));
  if (!missing) return false;
  // Git moves the branch's reflog on rename. Never follow the new name for generation.
  const renamed = 'Branch: renamed ' + ref + ' to ';
  const log = yield* git(workspace.workspaceRoot, ['reflog', 'show', '--all', '--format=%gs',
    '--fixed-strings', '--grep-reflog=' + renamed, '-1']).pipe(Effect.option);
  return log._tag === 'Some' && !log.value.startsWith(renamed);
});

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
  kind: 'thread' | 'run' | 'message' | 'turn-item', id: string, revision: string, expectedCharacters?: number, includeTools = false,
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
      if (header !== undefined && header.type !== 'user_message' && header.type !== 'assistant_message' &&
          !(includeTools && toolTypes.has(header.type) && characters <= maxRecordCharacters)) return { header };
    }
    if (characters > maxRecordCharacters) return yield* evidenceLimit();
    if (kind === 'turn-item' && complete && header === undefined) return yield* parseError();
    if (complete) return chunks.join('');
    // The host offsets use SQLite characters. The citation below uses UTF-16 against sanitized text.
    offset = end;
  }
});

const readJson = Effect.fn('TraceDecay.summaryEvidenceJson')(function* (
  kind: 'thread' | 'run' | 'message', id: string, revision: string, characters?: number,
) {
  const json = yield* readRecord(kind, id, revision, characters);
  return typeof json === 'string' ? json : yield* parseError();
});

function compatibleMessage(message: Message, item: MessageItem, row: Row, delegatedParent?: string): Provenance | undefined {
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
      item.inputIntent !== 'turn_start' || item.senderThreadId !== message.senderThreadId || item.linkedSender !== undefined ||
      item.context !== undefined || item.scheduledTaskId !== undefined || item.workflowScript || item.idleCompaction !== undefined) return;
  if (message.createdBy === 'user' && message.senderThreadId === undefined &&
      (message.creationSource === 'web' || message.creationSource === 'mobile')) {
    return { role: 'user', provenance: message.creationSource };
  }
  if (message.createdBy === 'agent' && message.creationSource === 'mcp' && message.senderThreadId !== undefined &&
      message.senderThreadId === delegatedParent) return { role: 'agent', provenance: 'delegated-mcp', senderThreadId: message.senderThreadId };
}

// Commentary is the provider's narration between tool calls. A partial answer carries part
// of the reply itself, so leaving it out is a gap a handoff may not paper over.
function isProgress(item: MessageItem, { message }: Row) {
  return item.type === 'assistant_message' && item.phase === 'commentary' && item.delivery === undefined &&
    item.status === 'completed' && !item.streaming && item.parentItemId === null && item.deferredWork === undefined &&
    !item.attachments?.length && message?.role === 'assistant' && message.createdBy === 'agent' &&
    message.creationSource === 'provider' && message.senderThreadId === undefined && message.linkedSender === undefined;
}

export const readSummaryRun = Effect.fn('TraceDecay.summaryRun')(function* (
  { scope, revision }: FeatureEvidenceWorkspace, runId: RunId,
) {
  const run = yield* decodeRun(yield* readJson('run', runId, revision)).pipe(Effect.mapError(parseError));
  if (run.id !== runId || run.threadId !== scope.threadId) return yield* parseError();
  return run;
});

function publicToolEvidence(item: Item) {
  if ((item.status !== 'completed' && item.status !== 'failed') || item.completedAt === null ||
      item.parentItemId !== null || item.deferredWork !== undefined || item.toolNonExecutionKind !== undefined) return null;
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

export const readRunSources = Effect.fn('TraceDecay.summaryRunSources')(function* (
  { scope, revision }: FeatureEvidenceWorkspace, run: Effect.Success<ReturnType<typeof readSummaryRun>>, includeTools = false,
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
  const messageIds = new Set(messageRows.map(row => row.id));
  const work = workLedger(run);
  const sources: Source[] = [];
  let otherItems = 0;
  let characters = 0;
  for (const row of itemRows) {
    const json = yield* readRecord('turn-item', row.id, revision, row.characters, includeTools);
    if (typeof json !== 'string') {
      // T3 records a checkpoint after the run settles. Counting it would retire every summary
      // published before the capture finished.
      if (work.item(json.header, row.id)) otherItems++;
      continue;
    }
    characters += row.characters;
    if (characters > maxRunEvidenceCharacters) return yield* evidenceLimit();
    const item = yield* decodeItem(json).pipe(Effect.mapError(parseError));
    if (item.id !== row.id || item.runId !== runId || item.threadId !== scope.threadId) return yield* parseError();
    if (item.type !== 'user_message' && item.type !== 'assistant_message') {
      if (work.item(item, row.id)) otherItems++;
      if (!includeTools || !toolTypes.has(item.type) || item.ordinal === undefined) continue;
      const body = publicToolEvidence(item);
      if (body === null) continue;
      const fields = { itemId: item.id, runId, nodeId: item.nodeId, ordinal: item.ordinal,
        role: 'tool' as const, provenance: 'provider' as const, itemType: body.type };
      sources.push(sourceOf(fields, body.text));
      continue;
    }
    if (items.has(item.messageId)) return yield* parseError();
    if (!messageIds.has(item.messageId)) {
      otherItems++;
      work.refuse();
    }
    items.set(item.messageId, item);
  }
  let excludedMessages = 0;
  for (const row of messageRows) {
    const item = items.get(row.id);
    if (row.message?.threadId !== scope.threadId) return yield* parseError();
    if (!item || (item.type === 'assistant_message' && (item.delivery !== undefined ||
        (item.phase !== undefined && item.phase !== 'final_answer')))) {
      if (row.id === run.userMessageId) return null;
      excludedMessages++;
      if (item && isProgress(item, row)) work.progress();
      else work.refuse();
      continue;
    }
    characters += row.characters;
    if (characters > maxRunEvidenceCharacters) return yield* evidenceLimit();
    const message = yield* decodeMessage(yield* readJson('message', row.id, revision, row.characters)).pipe(Effect.mapError(parseError));
    const provenance = compatibleMessage(message, item, row, row.id === run.userMessageId ? delegatedParent : undefined);
    if (!provenance) {
      if (row.id === run.userMessageId) return null;
      excludedMessages++;
      work.refuse();
      continue;
    }
    const text = sanitizeMessage(message.text);
    if (text === null) return null;
    const fields = {
      messageId: message.id, itemId: item.id, runId, nodeId: message.nodeId, ordinal: item.ordinal,
      ...provenance,
    };
    sources.push(sourceOf(fields, text));
  }
  const finalAnswer = sources.reduce((ordinal, { citation }) =>
    citation.role === 'assistant' ? Math.max(ordinal, citation.ordinal) : ordinal, -1);
  const ordered = sources.filter(({ citation }) => citation.role !== 'tool' || citation.ordinal < finalAnswer);
  ordered.sort((a, b) => a.citation.ordinal - b.citation.ordinal);
  if (ordered[0]?.citation.messageId !== run.userMessageId || ordered[0].citation.role === 'assistant' ||
      ordered.at(-1)?.citation.role !== 'assistant' ||
      ordered.some(({ citation }, index) => index > 0 && citation.ordinal === ordered[index - 1]?.citation.ordinal)) return null;
  return { sources: ordered, excludedMessages, otherItems, work: work.result() };
});
