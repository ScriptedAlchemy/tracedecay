import * as Schema from 'effect/Schema';
import { readAdoptedDecisions, readAdoptedSummaries } from '../src/adoption/readDefinition.ts';

// Synthetic pages, decoded through the authoritative output schemas so a
// fixture that drifts from the reader contract fails here rather than passing.
const decodeDecisions = Schema.decodeUnknownSync(readAdoptedDecisions.output);
const decodeSummaries = Schema.decodeUnknownSync(readAdoptedSummaries.output);

export const digest = char => char.repeat(64);
export const adoption = (overrides = {}) => ({
  digest: digest('a'), handoffDigest: digest('b'), source: { environmentId: 'source-env', projectId: 'source-project' },
  revision: 3, collectionRevision: 2, ...overrides,
});

export const saved = (id, content, extra = {}) => ({
  status: 'saved', id, revision: 1, content,
  sources: [{ kind: 'message', threadId: 'thread', messageId: `m-${id}`, digest: digest('c') }],
  userSourcePositions: [0], supersedes: null, supersededBy: null, verdict: null, history: [], ...extra,
});
export const forgotten = id => ({
  status: 'forgotten', id, revision: 2, supersedes: null, supersededBy: null, verdict: null,
  history: [{
    sequence: 1, revision: 2, event: 'forgotten', actorKind: 'user', contentDigest: null, content: null, sources: [],
    trustBefore: 0.5, trustAfter: 0, helpful: null, relatedFactId: null, createdAt: '2026-12-01T00:00:00Z',
    reason: 'obsolete', reviewedFactIds: [],
  }],
});
export const summary = (id, extra = {}) => ({
  id, position: id, scrubbed: false,
  sources: [{ kind: 'message', messageId: `m-${id}`, digest: digest('d') }], citations: [['m-' + id]], ...extra,
});

/** @template T @param {T} value @returns {{ ok: true, value: T }} */
export const ok = value => ({ ok: true, value });
export const decisionsPage = (facts, next = null, over = {}) =>
  ok(decodeDecisions({ state: 'ready', adoption: adoption(over), facts, next }));
export const summariesPage = (summaries, next = null, over = {}) =>
  ok(decodeSummaries({ state: 'ready', adoption: adoption(over), summaries, next }));
export const closed = (state, extra = {}) => ok(decodeDecisions({ state, ...extra }));
export const retracted = () => closed('retracted', { revision: 4, digest: digest('e'), collectionRevision: 3 });
export const verified = (summaryId, over = {}) => ok(decodeSummaries({
  state: 'verified', summaryId, revision: 3, digest: digest('a'), evidenceRevision: 'ev-1',
  sources: [{ messageId: `m-${summaryId}`, digest: digest('d') }], ...over,
}));
export const refused = reason => ok(decodeSummaries({ state: 'refused', reason }));

/** Replies to each operation from a queue and records every input it was given. */
export function scriptedReaders(script) {
  const calls = { decisions: [], summaries: [] };
  const take = kind => async (input, signal) => {
    calls[kind].push(input);
    const next = script[kind].shift();
    if (next === undefined) throw new Error(`unexpected ${kind} read ${JSON.stringify(input)}`);
    return typeof next === 'function' ? next(input, signal) : next;
  };
  return { readers: { decisions: take('decisions'), summaries: take('summaries') }, calls };
}
