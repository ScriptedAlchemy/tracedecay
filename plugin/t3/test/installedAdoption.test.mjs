import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { createAdoptionMaintenance } from '../src/adoption/operator.ts';
import { preservedHandoff } from '../src/adoption/schema.ts';
import { approve, decision, fixture, message, siblingMessage } from './adoptionFixture.mjs';
import { adoptionHost, hostOptions as options, scope } from './adoptionHost.mjs';

const prepare = request => createAdoptionMaintenance(scope, request);

// Each host startup has a fresh federation container and loopback manifest.
// Reopen the same SQLite store under the original environment and thread IDs.
test('the installed release reads and delivers only reviewed, currently authorized adoptions', {
  skip: options.skip || (!process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE && 'Set T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE to the installed release.'),
}, async t => {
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
