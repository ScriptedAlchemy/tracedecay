import { OrchestrationV2ConversationMessageJson, OrchestrationV2TurnItemJson, type RunId, type ThreadId } from '@t3tools/contracts';
import { type FeatureEvidence, type FeatureEvidencePage, FeatureEvidenceError, FeatureProjectEvidence } from '@t3tools/plugin-api/feature-evidence';
import type { FeatureProjectWorker } from '@t3tools/plugin-api/feature-project-workers';
import { implementFeatureOperation } from '@t3tools/plugin-api/feature-server';
import { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import { formatThreadLink } from '@t3tools/shared/threadLinks';
import * as Clock from 'effect/Clock';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { jsonDigest } from '../core/digest.ts';
import { isRetainableMessage, maxMessageCharacters } from '../core/messageText.ts';
import { recordReader } from '../recordReader.ts';
import { readWhole } from './turnEvidence.ts';
import { summaryExcerpt } from './turnSelection.ts';
import { personContinuation, personRevisionHolds } from './personPage.ts';
import { recallPersonMessages } from './personRecallDefinition.ts';
import { personMatcher, personTyped } from './personWords.ts';

type Position = NonNullable<typeof recallPersonMessages.input.Type.cursor>;
type Match = Extract<typeof recallPersonMessages.output.Type, { state: 'ready' }>['matches'][number];
type Worktrees = FeatureProjectWorker['Service']['worktrees'];
const decodeMessage = Schema.decodeEffect(Schema.fromJsonString(OrchestrationV2ConversationMessageJson));
const decodeItem = Schema.decodeEffect(Schema.fromJsonString(OrchestrationV2TurnItemJson));
const unavailable = { state: 'unavailable' } as const;
const conflict = { state: 'conflict' } as const;
const stale = () => new FeatureEvidenceError({ reason: 'stale' });
const messagePageSize = 100;
const excerptSize = 1_200;

/** Resolve the real timeline item, rather than constructing an ID from a message ID. */
const sourceItem = Effect.fn('TraceDecay.personRecallSource')(function* (
  evidence: FeatureEvidence['Service'], revision: string, threadId: ThreadId, runId: RunId | null, messageId: string,
) {
  const records = recordReader(evidence, 'turn-item', revision);
  let cursor: string | null = null;
  // The run filter leaves only the timeline messages of this turn, not its tools or reasoning.
  for (let i = 0; i < 16; i++) {
    const page: FeatureEvidencePage = yield* evidence.query({ kind: 'turn-item', revision, turnItemFilter: 'messages', limit: 100,
      ...(runId && { runId }), ...(cursor && { cursor }) });
    records.want(page.items.map(({ id }) => id));
    for (const { id } of page.items) {
      const item = yield* decodeItem(yield* readWhole(records, id));
      if (item.type === 'user_message' && item.threadId === threadId && item.messageId === messageId) return item.id;
    }
    cursor = page.nextCursor;
    if (cursor === null) break;
  }
});

/** A bounded on-demand traversal of T3's evidence, not another copy of its message store. */
export const personRecall = (worktreesFor: (scope: { environmentId: string; projectId: string }) => Worktrees | undefined) =>
  implementFeatureOperation(recallPersonMessages, ({ query, threadId: only, limit = 10, cursor }) => Effect.gen(function* () {
    const matcher = personMatcher(query);
    if (!matcher) return { state: 'invalid-query' } as const;
    const { scope } = yield* FeatureServiceInvocation;
    if (scope.type !== 'project') return unavailable;
    const project = yield* FeatureProjectEvidence;
    const worktrees = worktreesFor(scope);
    if (!only && !worktrees) return unavailable;
    const binding = jsonDigest([scope.environmentId, scope.projectId, only, query]);
    if (cursor && cursor.binding !== binding) return conflict;
    let { phase, afterThreadId, page: position }: Position = cursor ?? { binding, phase: 'literal' };
    let roster: readonly ThreadId[] = [];
    let rosterEnded = false;
    const matches: Match[] = [];
    let skipped = 0;
    const answer = (next: Position | null) => ({ state: 'ready' as const, next, matches, skipped });
    const next = (): Position => ({ binding, phase, ...(afterThreadId && { afterThreadId }), ...(position && { page: position }) });
    const deadline = (yield* Clock.currentTimeMillis) + 4_000;
    for (let scanned = 0; scanned < 40 && (yield* Clock.currentTimeMillis) < deadline; scanned++) {
      if (!roster.length && !rosterEnded) {
        if (only) {
          roster = afterThreadId ? [] : [only];
          rosterEnded = true;
        } else if (worktrees) {
          const page = yield* worktrees({ checkouts: false, limit: 32, ...(afterThreadId && { afterThreadId }) });
          roster = page.items.map(item => item.threadId);
          rosterEnded = page.complete;
          if (!roster.length && !rosterEnded) return unavailable;
        }
      }
      const threadId = roster[0];
      if (position && threadId !== position.threadId) return conflict;
      if (!threadId) {
        if (phase === 'related' || /^"[^"]+"$/u.test(query)) return answer(null);
        phase = 'related';
        afterThreadId = undefined;
        rosterEnded = false;
        continue;
      }
      const evidence = yield* project.thread(threadId);
      const workspace = yield* evidence.readWorkspace;
      const { revision } = workspace;
      if (workspace.scope.threadId !== threadId || workspace.scope.projectId !== scope.projectId ||
          workspace.scope.environmentId !== scope.environmentId || workspace.threadDeleted || workspace.projectDeleted ||
          !personRevisionHolds(position?.revision, revision)) return conflict;
      const start = position?.offset ?? 0;
      const page = yield* evidence.query({ kind: 'message', revision, messageMetadata: true, limit: messagePageSize,
        ...(position?.cursor && { cursor: position.cursor }) });
      const eligible = page.items.slice(start).filter(row => row.message?.threadId === threadId && personTyped(row.message));
      const reader = recordReader(evidence, 'message', revision);
      const tooLarge = (row: { readonly characters: number }) => row.characters > maxMessageCharacters * 6 + 8_192;
      reader.want(eligible.filter(row => !tooLarge(row)).map(({ id }) => id));
      let offset = start;
      const fromPage: Match[] = [];
      for (; offset < page.items.length; offset++) {
        if ((yield* Clock.currentTimeMillis) >= deadline) break;
        const row = page.items[offset]!;
        if (!row.message) { skipped++; continue; }
        if (row.message.threadId !== threadId || !personTyped(row.message)) continue;
        if (tooLarge(row)) { skipped++; continue; }
        const message = yield* decodeMessage(yield* readWhole(reader, row.id));
        if (message.id !== row.id || message.threadId !== threadId || !personTyped(message)) return conflict;
        if (message.streaming || !isRetainableMessage(message.text) || matcher(message.text) !== phase) continue;
        const itemId = yield* sourceItem(evidence, revision, threadId, row.runId, message.id);
        if (!itemId) { skipped++; continue; }
        const text = summaryExcerpt(message.text, excerptSize);
        fromPage.push({ threadId, itemId, messageId: message.id, match: phase, text, truncated: text.length < message.text.length,
          link: formatThreadLink({ environmentId: scope.environmentId, threadId }, workspace.threadTitle),
          createdAt: DateTime.formatIso(message.createdAt) });
        if (matches.length + fromPage.length === limit) { offset++; break; }
      }
      if (fromPage.length && (yield* evidence.readWorkspace).revision !== revision) return yield* stale();
      matches.push(...fromPage);
      const resumed = personContinuation(position?.cursor ?? null, page.nextCursor, offset, page.items.length);
      if (resumed) {
        position = { threadId, revision, offset: resumed.offset, ...(resumed.cursor !== null && { cursor: resumed.cursor }) };
      } else {
        position = undefined;
        afterThreadId = threadId;
        roster = roster.slice(1);
      }
      if (matches.length === limit) break;
    }
    return answer(next());
  }).pipe(Effect.catch(error => Effect.succeed(error instanceof FeatureEvidenceError && error.reason === 'stale' ? conflict : unavailable))));
