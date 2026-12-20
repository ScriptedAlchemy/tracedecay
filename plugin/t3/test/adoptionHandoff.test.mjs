import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { test } from 'node:test';
import { AuthOrchestrationReadScope } from '@t3tools/contracts';
import * as Effect from 'effect/Effect';
import { featureHostCompatibility } from '@t3tools/plugin-api/feature-sharing';
import { createAdoptionMaintenance } from '../src/adoption/operator.ts';
import { adoptedDecisions, adoptedSummaries } from '../src/adoption/read.ts';
import { readAdoptedDecisions, readAdoptedSummaries } from '../src/adoption/readDefinition.ts';
import { preservedHandoff } from '../src/adoption/schema.ts';
import { adoptionCollection, reviewAdoption, reviewAdoptionHandoff } from '../src/adoption/store.ts';
import { searchBackgroundConsumers } from '../src/backgroundConsumerSearch.ts';
import { inspectBoat } from '../src/impactHost.ts';
import { traceDecayRelease } from '../src/release.ts';
import { identity } from '../src/schema.ts';
import { adoptionHost, hostOptions as options, now, other, scope, sibling, source, target } from './adoptionHost.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const text = 'Canonical source text only.';
const siblingText = 'Sibling canonical source only.';
const message = { id: 'canonical-message', threadId: scope.threadId, runId: null, nodeId: null,
  role: 'assistant', createdBy: 'agent', creationSource: 'provider', text, attachments: [], streaming: false,
  createdAt: now, updatedAt: now };
const siblingMessage = { ...message, id: 'sibling-message', threadId: sibling.threadId, text: siblingText };
const reference = (row, threadId = row.threadId) =>
  ({ projectId: target.projectId, threadId, messageId: row.id, digest: sha(row.text) });
const history = (sequence, factId, revision, event, fields = {}) => ({
  sequence, factId, revision, event, actorKind: 'person', contentDigest: null, content: null, sources: [],
  trustBefore: null, trustAfter: 0.5, helpful: null, relatedFactId: null, createdAt: '2026-11-0' + sequence + 'T00:00:00Z',
  reason: null, reviewedFactIds: [], ...fields,
});
const decision = 'Adopted private decision only.';
// Original IDs and revisions, a two-revision edit with set and cleared
// feedback, a supersession pair, a verdict, and a forgotten tombstone.
const fixture = { format: 'tracedecay-project-adoption-v1', source, target, revision: 10, payload: {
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
const prepare = (request, targetThread = scope) => createAdoptionMaintenance(targetThread, request);
const refused = reason => ({ status: 'refused', reason });
const approve = async (value, action = 'apply') => {
  const json = JSON.stringify(value);
  const review = action === 'apply' ? reviewAdoption(json) : reviewAdoptionHandoff(json);
  return { action, json, approvalDigest: (await Effect.runPromise(review)).digest };
};

// The ordinary release by itself: same plugin identity and collection, with
// only its read declarations. No writer for the adoption collection exists.
const ordinary = {
  ...identity, ...featureHostCompatibility, format: 29, evidence: { version: '3' }, contributions: [],
  projectStorage: [adoptionCollection.declaration],
  operations: [readAdoptedDecisions, readAdoptedSummaries].map(({ localId, version, scope, access }) =>
    ({ localId, version, scope, access })),
  artifacts: { node: { entry: 'http://127.0.0.1:1/mf-manifest.json', expose: './feature' } },
};
const ordinaryPlugin = { ...identity, target: 'node', projectStorage: [adoptionCollection],
  activate: Effect.succeed([adoptedDecisions, adoptedSummaries]) };
const rollbackRelease = {
  ...ordinary, releaseId: 'fixture-without-adoption',
  operations: [{ localId: 'boat-checks', version: '1', scope: 'thread', access: 'read' }],
};
const rollbackPlugin = { ...ordinaryPlugin, releaseId: rollbackRelease.releaseId, activate: Effect.succeed([inspectBoat]) };

test('the ordinary release declares read-only adopted operations and no adoption writer or recall tool', () => {
  const release = traceDecayRelease('http://127.0.0.1:1/node.json', 'http://127.0.0.1:1/web.json');
  for (const id of ['adopted-decisions', 'adopted-summaries']) {
    assert.deepEqual(release.operations.find(operation => operation.localId === id),
      { localId: id, version: '1', scope: 'thread', access: 'read' });
    assert.equal(release.tools.some(tool => tool.operationId === id), false);
  }
  assert.equal(release.domains.some(domain => domain.localId === 'adoption-maintenance'), false);
  assert.ok(release.projectStorage.some(collection => collection.localId === 'project-adoption'));
});

test('a reviewed handoff exposes the adopted snapshot to the ordinary release under source scope', options, async t => {
  const db = await adoptionHost(t, [message, siblingMessage]);
  const read = (operation, input = {}, readScope = scope, principal) =>
    db.read(ordinary, ordinaryPlugin, operation, input, readScope, principal);
  const checkRollback = async () => {
    for (const operation of ['adopted-decisions', 'adopted-summaries']) {
      await assert.rejects(db.read(rollbackRelease, rollbackPlugin, operation, {}), { code: 'incompatible' });
    }
  };
  const search = (term, readScope = scope) => searchBackgroundConsumers({
    query: 'adopted: ' + term, scope: readScope, signal: new AbortController().signal, limit: 10,
    invoke: async (operation, input) => ({ ok: true, value: await read(operation.localId, input, readScope) }),
  });
  const snapshot = await approve(fixture);
  const handoffValue = preservedHandoff({ digest: snapshot.approvalDigest, export: fixture });
  assert.deepEqual(handoffValue.mapping, {
    projects: [{ source: target.projectId, target: target.projectId }],
    threads: [scope, sibling].map(({ threadId }) => ({ source: threadId, target: threadId })).sort((a, b) => a.source < b.source ? -1 : 1),
  });
  const handoff = await approve(handoffValue, 'handoff');

  // Before import, and after an import without handoff, ordinary reads see nothing.
  assert.deepEqual(await read('adopted-decisions'), { state: 'unavailable' });
  assert.deepEqual(await db.invoke(prepare(handoff)), refused('stale-handoff'));
  assert.deepEqual(await db.invoke(prepare(snapshot)), { status: 'applied', collectionRevision: 1, replayed: false });
  assert.deepEqual(await read('adopted-decisions'), { state: 'unavailable' });
  assert.deepEqual(await read('adopted-summaries'), { state: 'unavailable' });

  assert.deepEqual(await search('decision'), { results: [] });

  // Unsupported identity mappings, stale bindings and changed bytes fail closed.
  const renamed = structuredClone(handoffValue);
  renamed.mapping.threads[0].target = 'renamed-thread';
  const missing = structuredClone(handoffValue);
  missing.mapping.threads.pop();
  const extra = structuredClone(handoffValue);
  extra.mapping.projects.push({ source: 'second-project', target: 'second-project' });
  for (const value of [renamed, missing, extra])
    assert.deepEqual(await db.invoke(prepare(await approve(value, 'handoff'))), refused('unsupported-mapping'));
  const staleRevision = structuredClone(handoffValue);
  staleRevision.adoption.revision = 9;
  const staleDigest = structuredClone(handoffValue);
  staleDigest.adoption.digest = '0'.repeat(64);
  for (const value of [staleRevision, staleDigest])
    assert.deepEqual(await db.invoke(prepare(await approve(value, 'handoff'))), refused('stale-handoff'));
  assert.deepEqual(await db.invoke(prepare({ ...handoff, approvalDigest: snapshot.approvalDigest })), refused('review-changed'));
  assert.deepEqual(await db.invoke(prepare(await approve({ ...handoffValue, target: { ...target, projectId: other.projectId } },
    'handoff'), other), other), refused('stale-handoff'));
  assert.deepEqual(await db.invoke(prepare(snapshot)), { status: 'applied', collectionRevision: 1, replayed: true });

  // An interrupted handoff task exposes nothing; a fresh invocation completes it.
  await db.invoke(prepare(handoff), scope, { interrupt: true });
  assert.deepEqual(await read('adopted-decisions'), { state: 'unavailable' });
  assert.equal(db.commits(), 1);
  assert.deepEqual(await db.invoke(prepare(handoff)), { status: 'handed-off', collectionRevision: 2, replayed: false });
  assert.deepEqual(await db.invoke(prepare(handoff)), { status: 'handed-off', collectionRevision: 2, replayed: true });
  assert.deepEqual(await db.invoke(prepare(snapshot)), { status: 'applied', collectionRevision: 2, replayed: true });
  assert.deepEqual(await db.invoke(prepare({ action: 'inspect' })), { status: 'inspected', stored: {
    type: 'snapshot', digest: snapshot.approvalDigest, revision: 10, collectionRevision: 2, handoffDigest: handoff.approvalDigest,
  } });
  // A second distinct snapshot or another handoff cannot replace the reviewed binding.
  const competing = structuredClone(fixture);
  competing.payload.facts[0].content = 'Competing decision.';
  assert.deepEqual(await db.invoke(prepare(await approve(competing))), refused('conflict'));
  const competingHandoff = { ...handoffValue, adoption: { ...handoffValue.adoption, digest: 'f'.repeat(64) } };
  assert.deepEqual(await db.invoke(prepare(await approve(competingHandoff, 'handoff'))), refused('conflict'));
  assert.equal(db.commits(), 2);

  // The ordinary release, selected alone, reads original records.
  const adoption = { digest: snapshot.approvalDigest, handoffDigest: handoff.approvalDigest, source, revision: 10,
    collectionRevision: 2 };
  const decisions = await read('adopted-decisions');
  assert.equal(decisions.state, 'ready');
  assert.deepEqual(decisions.adoption, adoption);
  assert.equal(decisions.next, null);
  assert.deepEqual(decisions.facts.map(fact => [fact.id, fact.status, fact.revision]),
    [['fact-edited', 'saved', 3], ['fact-old', 'saved', 2], ['fact-new', 'saved', 1], ['fact-erased', 'forgotten', 2]]);
  const [edited, old, replacement, erased] = decisions.facts;
  assert.equal(edited.content, decision);
  assert.deepEqual(edited.sources, [{ kind: 'message', threadId: scope.threadId, messageId: message.id, digest: sha(text) }]);
  assert.deepEqual(edited.verdict, { value: 'standing', by: 'person', at: '2026-11-04T00:00:00Z' });
  assert.deepEqual(edited.history.map(row => [row.sequence, row.revision, row.event, row.helpful]),
    [[1, 1, 'created', null], [2, 2, 'edited', null], [3, 3, 'feedback', true], [4, 3, 'feedback', null]]);
  assert.deepEqual(edited.history[0].sources, [{ kind: 'message', threadId: scope.threadId, messageId: message.id,
    digest: sha(text) }]);
  assert.deepEqual([old.supersededBy, replacement.supersedes], ['fact-new', 'fact-old']);
  assert.deepEqual(erased, { status: 'forgotten', id: 'fact-erased', revision: 2, supersedes: null, supersededBy: null,
    verdict: null, history: [{ sequence: 8, revision: 2, event: 'forgotten', actorKind: 'person', contentDigest: null,
      content: null, sources: [], trustBefore: null, trustAfter: 0.5, helpful: null, relatedFactId: null,
      createdAt: '2026-11-08T00:00:00Z', reason: null, reviewedFactIds: [] }] });
  assert.deepEqual(await read('adopted-decisions', { offset: 1, digest: '0'.repeat(64) }), { state: 'stale' });
  assert.deepEqual((await read('adopted-decisions', { offset: 3, digest: snapshot.approvalDigest })).facts.map(fact => fact.id),
    ['fact-erased']);

  // The palette gets only the current match's identity. Opening it repeats
  // the evidence check using the exact snapshot digest and array position.
  const key = 'decision:adopted:' + adoption.digest + ':0';
  assert.deepEqual(await search('PRIVATE DECISION'), { results: [{
    id: key, title: 'Adopted · fact-edited · revision 3', destination: { pageId: 'tracedecay/workspace/squad', resultKey: key },
  }] });
  const selected = { recall: { digest: adoption.digest, index: 0 } };
  const hit = await read('adopted-decisions', selected);
  assert.equal(hit.state, 'recalled');
  assert.deepEqual(hit.adoption, adoption);
  assert.deepEqual([hit.id, hit.revision, hit.content, hit.sources], [edited.id, edited.revision, decision, edited.sources]);
  assert.ok(hit.evidenceRevision);
  assert.equal('history' in hit, false);
  assert.deepEqual(await read('adopted-decisions', { recall: { digest: '0'.repeat(64), index: 0 } }), { state: 'stale' });
  for (const term of ['First wording', 'Earlier rule', 'Replacement rule', 'fact-erased'])
    assert.deepEqual(await search(term), { results: [] });
  for (const index of [1, 2, 3, 4])
    assert.deepEqual(await read('adopted-decisions', { recall: { digest: adoption.digest, index } }), { state: 'unavailable' });
  assert.deepEqual(await read('adopted-decisions', selected, sibling), { state: 'unavailable' });
  assert.deepEqual(await search('decision', other), { results: [] });
  assert.equal((await search('Replacement rule', sibling)).results[0].title, 'Adopted · fact-new · revision 1');
  await assert.rejects(read('adopted-decisions', selected, scope, { sessionId: 'no-read', scopes: [] }), { code: 'forbidden' });

  // Summaries are visible and verifiable only from the thread that owns them.
  const summaries = await read('adopted-summaries');
  assert.deepEqual(summaries.summaries, [{ id: 'summary', position: '1', scrubbed: false,
    sources: [{ kind: 'message', messageId: message.id, digest: sha(text) }], citations: [[message.id]] }]);
  const verified = await read('adopted-summaries', { summaryId: 'summary' });
  assert.equal(verified.state, 'verified');
  assert.deepEqual([verified.digest, verified.revision, verified.sources], [snapshot.approvalDigest, 10,
    [{ messageId: message.id, digest: sha(text) }]]);
  assert.deepEqual(await read('adopted-summaries', { summaryId: 'sibling-summary' }), { state: 'refused', reason: 'not-found' });
  assert.deepEqual((await read('adopted-summaries', {}, sibling)).summaries.map(summary => summary.id), ['sibling-summary']);
  assert.equal((await read('adopted-summaries', { summaryId: 'sibling-summary' }, sibling)).state, 'verified');
  // A foreign project sees nothing; a session without read scope is refused by the host.
  assert.deepEqual(await read('adopted-decisions', {}, other), { state: 'unavailable' });
  await assert.rejects(read('adopted-decisions', {}, scope, { sessionId: 'no-read', scopes: [] }), { code: 'forbidden' });
  // Ordinary reads never write the collection.
  assert.equal(db.commits(), 2);

  // Changed canonical evidence refuses verification without hiding the record.
  await db.update({ ...message, text: 'Edited canonical source.' });
  assert.deepEqual(await read('adopted-summaries', { summaryId: 'summary' }), { state: 'refused', reason: 'evidence-unavailable' });
  assert.equal((await read('adopted-decisions')).facts[0].content, decision);

  assert.deepEqual(await search('decision'), { results: [] });
  assert.deepEqual(await read('adopted-decisions', selected), { state: 'unavailable' });
  await db.update({ ...message, threadId: sibling.threadId });
  assert.deepEqual(await read('adopted-summaries', { summaryId: 'summary' }),
    { state: 'refused', reason: 'evidence-unavailable' });
  assert.equal((await read('adopted-summaries')).summaries[0].id, 'summary');
  assert.deepEqual(await read('adopted-decisions', selected), { state: 'unavailable' });
  await db.update(message);
  assert.equal((await read('adopted-decisions', selected)).state, 'recalled');

  await checkRollback();
  assert.deepEqual(await read('adopted-decisions'), decisions);
  assert.equal((await read('adopted-summaries', { summaryId: 'summary' })).state, 'verified');
  assert.equal(db.commits(), 2);

  // A separately reviewed retraction removes contents from ordinary reads and fences stale input.
  const retraction = await approve({ ...fixture, revision: 11, payload: { type: 'retraction', previousRevision: 10 } });
  assert.deepEqual(await db.invoke(prepare(retraction)), { status: 'applied', collectionRevision: 3, replayed: false });
  const retracted = { state: 'retracted', revision: 11, digest: retraction.approvalDigest, collectionRevision: 3 };
  assert.deepEqual(await read('adopted-decisions'), retracted);
  assert.deepEqual(await read('adopted-decisions', selected), retracted);
  assert.deepEqual(await search('decision'), { results: [] });
  assert.deepEqual(await read('adopted-summaries', { summaryId: 'summary' }), retracted);
  assert.deepEqual(await db.invoke(prepare(handoff)), refused('retracted'));
  assert.deepEqual(await db.invoke(prepare(snapshot)), refused('retracted'));
  assert.deepEqual(await db.invoke(prepare(retraction)), { status: 'applied', collectionRevision: 3, replayed: true });
  await checkRollback();
  assert.deepEqual(await read('adopted-decisions'), retracted);
  assert.deepEqual(await read('adopted-summaries', { summaryId: 'summary' }), retracted);
  assert.equal(db.commits(), 3);
});

test('a handoff refuses a snapshot without reconciliation identities it cannot map', options, async t => {
  const db = await adoptionHost(t, [message]);
  const clean = { format: 'tracedecay-project-adoption-v1', source: target, target, revision: 4, payload: {
    type: 'snapshot', counts: { facts: 1, summaries: 0 },
    facts: [{ status: 'saved', id: 'clean-decision', revision: 1, content: 'Clean decision.', sources: [] }], summaries: [],
  } };
  const snapshot = await approve(clean);
  assert.deepEqual(await db.invoke(prepare(snapshot)), { status: 'applied', collectionRevision: 1, replayed: false });
  const value = preservedHandoff({ digest: snapshot.approvalDigest, export: clean });
  assert.deepEqual(value.mapping, { projects: [{ source: target.projectId, target: target.projectId }], threads: [] });
  const unmapped = { ...value, mapping: { ...value.mapping, threads: [{ source: 'orphan', target: 'orphan' }] } };
  assert.deepEqual(await db.invoke(prepare(await approve(unmapped, 'handoff'))), refused('unsupported-mapping'));
  assert.deepEqual(await db.invoke(prepare(await approve(value, 'handoff'))),
    { status: 'handed-off', collectionRevision: 2, replayed: false });
  const reader = { sessionId: 'reader', scopes: [AuthOrchestrationReadScope] };
  const decisions = await db.read(ordinary, ordinaryPlugin, 'adopted-decisions', {}, scope, reader);
  const noSource = await db.read(ordinary, ordinaryPlugin, 'adopted-decisions',
    { recall: { query: 'clean', limit: 5 } }, scope, reader);
  assert.deepEqual(noSource, { state: 'matches', adoption: decisions.adoption, matches: [] });
  assert.deepEqual(decisions.facts, [{ status: 'saved', id: 'clean-decision', revision: 1, content: 'Clean decision.',
    sources: [], userSourcePositions: [], supersedes: null, supersededBy: null, verdict: null, history: [] }]);
});

// Each host startup has a fresh federation container and loopback manifest.
// Reopen the same SQLite store under the original environment and thread IDs.
if (process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE) {
  test('the installed release sees only reviewed, currently authorized adoptions', { skip: options.skip }, async t => {
    const db = await adoptionHost(t, [message, siblingMessage]);
    const snapshot = await approve(fixture);
    const handoff = await approve(preservedHandoff({ digest: snapshot.approvalDigest, export: fixture }), 'handoff');
    const retraction = await approve({ ...fixture, revision: 11, payload: { type: 'retraction', previousRevision: 10 } });
    const phase = (name, request, status, state, revision) => t.test(name, options, async step => {
      assert.equal((await db.invoke(prepare(request))).status, status);
      step.signal.throwIfAborted();
      const host = new Worker(new URL('./adoptionInstalled.mjs', import.meta.url), { workerData: {
        root: db.root, state, decision, digest: snapshot.approvalDigest, handoffDigest: handoff.approvalDigest,
        retractionDigest: retraction.approvalDigest,
      } });
      try {
        const [code] = await once(host, 'exit', { signal: step.signal });
        assert.equal(code, 0);
      } finally {
        await host.terminate();
      }
      assert.equal(db.commits(), revision);
    });
    await phase('an import alone stays hidden', snapshot, 'applied', 'unavailable', 1);
    await phase('handoff enables only scoped reads', handoff, 'handed-off', 'ready', 2);
    await phase('retraction withdraws all content', retraction, 'applied', 'retracted', 3);
  });
}
