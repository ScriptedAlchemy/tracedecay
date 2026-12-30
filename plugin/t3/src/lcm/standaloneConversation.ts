import { maxMessageCharacters } from '../core/messageText.ts';
import { createHash } from 'node:crypto';
import { toUSVString } from 'node:util';
import * as Data from 'effect/Data';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { planSummaries, summarySourceByteLength } from './plan.ts';
import { makeStandaloneSummaries } from './standalone.ts';

export class ConversationError extends Data.TaggedError('ConversationError')<{
  readonly reason: 'invalid-input' | 'invalid-record' | 'denied' | 'stale' | 'unavailable' | 'conflict';
}> {}

export const conversationId = Schema.String.check(Schema.isTrimmed(), Schema.isNonEmpty(), Schema.isMaxLength(256),
  Schema.isPattern(/^[^\x00-\x1f]+$/u), Schema.makeFilter(value => toUSVString(value) === value));
const text = (max: number) => Schema.String.check(Schema.isBetweenLength(1, max), Schema.isPattern(/\S/u),
  Schema.makeFilter(value => toUSVString(value) === value));
export const conversationDigest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const maxLeafBytes = 32_000;
const messages = Schema.Array(Schema.Struct({
  id: conversationId, role: Schema.Literals(['user', 'assistant']),
  text: text(maxMessageCharacters).check(Schema.makeFilter(value => summarySourceByteLength(value) <= maxLeafBytes)),
})).check(Schema.isMinLength(1), Schema.isMaxLength(24),
  Schema.makeFilter(rows => new Set(rows.map(row => row.id)).size === rows.length),
  Schema.makeFilter(rows => Buffer.byteLength(JSON.stringify(rows)) <= 65_536));
const summary = text(4_800);
export const conversationSession = { provider: conversationId, sessionId: conversationId };
const run = { ...conversationSession, runId: conversationId };
const cited = { ...run, revision: conversationDigest };
export const captureCursor = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }));
const offset = Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)));
const limit = Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5 })));
export const conversationReadRequest = Schema.Union([
  Schema.Struct({ ...cited, operation: Schema.Literal('expand'), offset, textOffset: offset,
    budget: Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 8000 })) }),
  Schema.Struct({ ...conversationSession, operation: Schema.Literal('recall'), query: text(256), limit,
    target: Schema.optionalKey(Schema.Literals(['messages', 'summaries'])) }),
  Schema.Struct({ ...conversationSession, operation: Schema.Literal('handoff'), limit }),
]);
export const exchangeRequest = Schema.Union([
  Schema.Struct({ ...run, operation: Schema.Literal('record'), revision: Schema.NullOr(conversationDigest),
    consentRevision: conversationDigest, cursor: captureCursor, messages }),
  Schema.Struct({ ...run, operation: Schema.Literal('plan') }),
  Schema.Struct({ ...cited, operation: Schema.Literal('publish'), summary }),
  Schema.Struct({ ...cited, operation: Schema.Literal('redact') }),
  ...conversationReadRequest.members,
]);
export type ConversationRequest = typeof exchangeRequest.Type;

const body = Schema.Struct({ previous: Schema.NullOr(conversationDigest), messages, summary: Schema.NullOr(summary) });
export type ConversationBody = typeof body.Type;
export const decodeBody = Schema.decodeUnknownEffect(Schema.fromJsonString(body), { onExcessProperty: 'error' });
export const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export interface CurrentRun {
  readonly runId: string;
  readonly revision: string;
  readonly body: ConversationBody;
}

// A revision binds the entire ordered exchange and its publication to one scope.
// Message IDs are only meaningful within that exchange.
export function citations({ runId, revision, body }: CurrentRun) {
  return body.messages.map(({ id, role }) => ({ runId, revision, id, role }));
}

export const readExchange = Effect.fn('TraceDecay.readExchange')(function* (
  input: Extract<ConversationRequest, { operation: 'plan' | 'expand' }>, current: CurrentRun,
) {
  const { revision, body: { messages, summary } } = current;
  const sources = citations(current);
  if (input.operation === 'plan') {
    const plan = planSummaries({
      closed: true, maxBytes: maxLeafBytes, maxSources: 24, rootDepths: [], fanIn: 2,
      ranges: messages.map(({ role, text }) => ({
        bytes: summarySourceByteLength(text), covered: false, endsReply: role === 'assistant', fragment: false,
      })),
    });
    if (!plan) return yield* new ConversationError({ reason: 'invalid-input' });
    return { revision, sources, leaves: plan.leaves, published: summary !== null };
  }
  const reader = makeStandaloneSummaries(id => Effect.sync(() => {
    const message = messages.find(row => row.id === id);
    return message ? { revision, text: message.text } : null;
  }));
  const page = yield* reader.expand({
    sources, budget: input.budget, offset: input.offset ?? 0, textOffset: input.textOffset ?? 0,
  });
  return { revision, summary, ...page };
});

export const readConversationWindow = Effect.fn('TraceDecay.readConversationWindow')(function* (
  input: Extract<ConversationRequest, { operation: 'recall' | 'handoff' }>,
  recent: readonly CurrentRun[], more: boolean,
) {
  const limit = input.limit ?? 5;
  const searchMessages = input.operation === 'recall' && input.target === 'messages';
  const rows = recent.flatMap(run => {
    const text = searchMessages ? run.body.messages.map(row => row.text).join('\n') : run.body.summary;
    return text === null ? [] : [{ id: run.runId, revision: run.revision, text, sources: citations(run) }];
  });
  const byId = new Map(rows.map(row => [row.id, row]));
  const reader = makeStandaloneSummaries(id => Effect.succeed(byId.get(id) ?? null));
  const coverage = { runs: recent.length, more };
  if (input.operation === 'handoff') {
    const groups = rows.map(({ id, revision }) => [{ id, revision }]).reverse();
    const offers = yield* reader.handoff(groups, limit);
    return { coverage, moreOffers: rows.length > limit, offers: offers.map(([offer]) => byId.get(offer!.ref.id)!) };
  }

  // Compute statistics only from the current, authorized window.
  const terms = [...new Set(input.query.trim().toLowerCase().split(/\s+/u))];
  const documents = rows.map(({ id, revision, text }) => {
    const lower = text.toLowerCase();
    return { id, revision, chars: text.length, frequencies: terms.map(term => lower.split(term).length - 1) };
  });
  const matches = documents.filter(doc => doc.frequencies.every(count => count > 0));
  if (!matches.length) return { coverage, moreMatches: false, hits: [] };
  const weights = terms.map((_, i) => {
    const count = documents.filter(doc => doc.frequencies[i]! > 0).length;
    return Math.log(1 + (documents.length - count + 0.5) / (count + 0.5));
  });
  const averageChars = Math.ceil(documents.reduce((sum, doc) => sum + doc.chars, 0) / documents.length);
  const hits = yield* reader.search({ documents: matches, weights, averageChars });
  return { coverage, moreMatches: hits.length > limit,
    hits: hits.slice(0, limit).map(({ id, revision, score, text }) => ({
      id, revision, score, ...(!searchMessages && { text }), sources: byId.get(id)!.sources,
    })) };
});
