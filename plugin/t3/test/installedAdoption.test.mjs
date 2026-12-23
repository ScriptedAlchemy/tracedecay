import assert from 'node:assert/strict';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import * as Effect from 'effect/Effect';
import { createAdoptionMaintenance } from '../src/adoption/operator.ts';
import { snapshotPlan } from '../src/adoption/pages.ts';
import { preservedHandoff } from '../src/adoption/schema.ts';
import { approve, decision, fixture, message, sha, siblingMessage } from './adoptionFixture.mjs';
import { adoptionHost, hostOptions as options, scope } from './adoptionHost.mjs';

const prepare = request => createAdoptionMaintenance(scope, request);
const installed = {
  ...options,
  skip: options.skip || (!process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE && 'Set T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE to the installed release.'),
};
const retraction = () => approve({ ...fixture, revision: 11, payload: { type: 'retraction', previousRevision: 10 } });
const records = root => {
  const db = new DatabaseSync(root + '/host.sqlite', { readOnly: true });
  try {
    return db.prepare("SELECT COUNT(*) AS n FROM plugin_project_records WHERE collection_id = 'project-adoption'").get().n;
  } finally {
    db.close();
  }
};

// Each host startup has a fresh federation container and loopback manifest.
// Reopen the same SQLite store under the original environment and thread IDs.
const phases = (t, db, data) => (name, request, status, state, revision) => t.test(name, options, async step => {
  assert.equal((await db.invoke(prepare(request))).status, status);
  step.signal.throwIfAborted();
  const host = new Worker(new URL('./adoptionInstalled.mjs', import.meta.url), { workerData: {
    ...data, root: db.root, state, decision, collectionRevision: revision,
  } });
  try {
    const [code] = await once(host, 'exit', { signal: step.signal });
    assert.equal(code, 0);
  } finally {
    await host.terminate();
  }
  assert.equal(db.commits(), revision);
});

test('the installed release reads and delivers only reviewed, currently authorized adoptions', installed, async t => {
  const db = await adoptionHost(t, [message, siblingMessage]);
  const snapshot = await approve(fixture);
  const handoff = await approve(preservedHandoff({ digest: snapshot.approvalDigest, export: fixture }), 'handoff');
  const retracted = await retraction();
  const phase = phases(t, db, { digest: snapshot.approvalDigest, handoffDigest: handoff.approvalDigest,
    retractionDigest: retracted.approvalDigest });
  await phase('an import alone stays hidden', snapshot, 'applied', 'unavailable', 1);
  await phase('handoff enables only scoped reads', handoff, 'handed-off', 'ready', 2);
  await phase('retraction withdraws all content', retracted, 'applied', 'retracted', 3);
});

test('the installed release reassembles a multi-commit paged snapshot in fresh hosts', installed, async t => {
  const db = await adoptionHost(t, [message, siblingMessage]);
  const [owned] = fixture.payload.summaries;
  // Hash-valued rows defeat compression. Only the last summary cites live canonical evidence.
  const summaries = Array.from({ length: 2000 }, (_, i) => ({ ...owned, id: sha('summary' + i), position: String(i + 1),
    sources: [{ ...owned.sources[0], digest: i === 1999 ? owned.sources[0].digest : sha('text' + i) }] }));
  const facts = [fixture.payload.facts[0]];
  const large = { ...fixture, payload: { type: 'snapshot', facts, summaries,
    counts: { facts: facts.length, summaries: summaries.length } } };
  const snapshot = await approve(large);
  const plan = await Effect.runPromise(snapshotPlan({ digest: snapshot.approvalDigest, export: large }));
  assert.ok(plan.commits.length > 1, 'the snapshot must span several host commits');
  const handoff = await approve(preservedHandoff({ digest: snapshot.approvalDigest, export: large }), 'handoff');
  const retracted = await retraction();
  const pages = plan.commits.length;
  const phase = phases(t, db, { digest: snapshot.approvalDigest, handoffDigest: handoff.approvalDigest,
    retractionDigest: retracted.approvalDigest, last: { id: summaries.at(-1).id, offset: summaries.length - 1 } });
  await phase('a complete paged import stays hidden', snapshot, 'applied', 'unavailable', pages);
  assert.equal(records(db.root), plan.parts.length + 1);
  await phase('handoff publishes the last page and recall', handoff, 'handed-off', 'ready', pages + 1);
  assert.equal(records(db.root), plan.parts.length + 1);
  await phase('retraction clears every page', retracted, 'applied', 'retracted', pages + 2);
  assert.equal(records(db.root), 1);
  await phase('a replayed retraction stays withdrawn after restart', retracted, 'applied', 'retracted', pages + 2);
});
