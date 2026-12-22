// A reviewed adoption with an edited, a replaced and an erased decision, cited from two threads.
import { createHash } from 'node:crypto';
import * as Effect from 'effect/Effect';
import { reviewAdoption, reviewAdoptionHandoff } from '../src/adoption/store.ts';
import { now, scope, sibling, source, target } from './adoptionHost.mjs';

export const sha = value => createHash('sha256').update(value).digest('hex');
export const text = 'Canonical source text only.';
export const siblingText = 'Sibling canonical source only.';
export const message = { id: 'canonical-message', threadId: scope.threadId, runId: null, nodeId: null,
  role: 'assistant', createdBy: 'agent', creationSource: 'provider', text, attachments: [], streaming: false,
  createdAt: now, updatedAt: now };
export const siblingMessage = { ...message, id: 'sibling-message', threadId: sibling.threadId, text: siblingText };
export const reference = (row, threadId = row.threadId) =>
  ({ projectId: target.projectId, threadId, messageId: row.id, digest: sha(row.text) });
export const history = (sequence, factId, revision, event, fields = {}) => ({
  sequence, factId, revision, event, actorKind: 'person', contentDigest: null, content: null, sources: [],
  trustBefore: null, trustAfter: 0.5, helpful: null, relatedFactId: null, createdAt: '2026-11-0' + sequence + 'T00:00:00Z',
  reason: null, reviewedFactIds: [], ...fields,
});
export const decision = 'Adopted private decision only.';
// Original IDs and revisions, a two-revision edit with set and cleared
// feedback, a supersession pair, a verdict, and a forgotten tombstone.
export const fixture = { format: 'tracedecay-project-adoption-v1', source, target, revision: 10, payload: {
  type: 'snapshot', counts: { facts: 4, summaries: 2 },
  facts: [
    { status: 'saved', id: 'fact-edited', revision: 3, content: decision, sources: [reference(message)] },
    { status: 'saved', id: 'fact-old', revision: 2, content: 'Earlier rule.', sources: [reference(message)] },
    { status: 'saved', id: 'fact-new', revision: 1, content: 'Replacement rule.', sources: [reference(siblingMessage)] },
    { status: 'forgotten', id: 'fact-erased', revision: 2 },
  ],
  summaries: [
    { id: 'summary', threadId: scope.threadId, position: '1', scrubbed: false,
      sources: [{ kind: 'message', ...reference(message) }], citations: [[message.id]] },
    { id: 'sibling-summary', threadId: sibling.threadId, position: '1', scrubbed: false,
      sources: [{ kind: 'message', ...reference(siblingMessage) }], citations: [[siblingMessage.id]] },
  ],
  fork: {
    sourceSha256: sha('historical export'),
    counts: { facts: 4, history: 8, commands: 0, deliveries: 0, views: 0, summaries: 2 },
    facts: [
      { factId: 'fact-edited', supersedes: null, supersededBy: null,
        verdict: { value: 'standing', by: 'person', at: '2026-11-04T00:00:00Z' }, userSourcePositions: [] },
      { factId: 'fact-old', supersedes: null, supersededBy: 'fact-new', verdict: null, userSourcePositions: [] },
      { factId: 'fact-new', supersedes: 'fact-old', supersededBy: null, verdict: null, userSourcePositions: [] },
      { factId: 'fact-erased', supersedes: null, supersededBy: null, verdict: null, userSourcePositions: [] },
    ],
    history: [
      history(1, 'fact-edited', 1, 'created', { content: 'First wording.', sources: [reference(message)] }),
      history(2, 'fact-edited', 2, 'edited', { content: decision, contentDigest: sha(decision) }),
      history(3, 'fact-edited', 3, 'feedback', { helpful: true }),
      history(4, 'fact-edited', 3, 'feedback', { helpful: null }),
      history(5, 'fact-old', 1, 'created', { content: 'Earlier rule.', sources: [reference(message)] }),
      history(6, 'fact-old', 2, 'superseded', { relatedFactId: 'fact-new' }),
      history(7, 'fact-new', 1, 'created', { content: 'Replacement rule.' }),
      history(8, 'fact-erased', 2, 'forgotten'),
    ],
  },
} };
export const approve = async (value, action = 'apply') => {
  const json = JSON.stringify(value);
  const review = action === 'apply' ? reviewAdoption(json) : reviewAdoptionHandoff(json);
  return { action, json, approvalDigest: (await Effect.runPromise(review)).digest };
};
