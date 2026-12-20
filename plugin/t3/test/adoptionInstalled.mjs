// A fresh host per phase of the installed handoff test.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { workerData } from 'node:worker_threads';
import { AuthOrchestrationReadScope } from '@t3tools/contracts';
import * as Effect from 'effect/Effect';
import { identity } from '../src/schema.ts';
import { other, scope, sibling, target } from './adoptionHost.mjs';
import { currentFixtureHost } from './fixtureHost.mjs';

const { root, state, decision, digest, handoffDigest, retractionDigest } = workerData;
assert.ok(process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE);
const { run, Runtime, environmentId } = await currentFixtureHost(undefined, target.projectId, root);
assert.equal(environmentId, scope.environmentId);
await run(Effect.gen(function* () {
  const runtime = yield* Runtime.FeatureRuntime;
  const [active] = runtime.catalog;
  assert.equal(active.available, true);
  assert.equal(active.releaseId, identity.releaseId);
  assert.equal(active.domains.some(domain => domain.localId === 'adoption-maintenance'), false);
  const reader = { sessionId: 'reader', scopes: [AuthOrchestrationReadScope] };
  const read = (operationId, input = {}, readScope = scope, principal = reader, generation = active.generation) =>
    runtime.invoke({ ...identity, generation, operationId, operationVersion: '1', requestId: randomUUID(),
      scope: readScope, input }, principal).pipe(Effect.map(result => result.value));
  const selected = { recall: { digest, index: 0 } };
  const check = { summaryId: 'summary' };
  const history = yield* read('adopted-decisions');
  const fact = yield* read('adopted-decisions', selected);
  const summary = yield* read('adopted-summaries', check);
  if (state !== 'ready') {
    for (const result of [history, fact, summary]) assert.deepEqual(result, state === 'unavailable'
      ? { state } : { state: 'retracted', revision: 11, digest: retractionDigest, collectionRevision: 3 });
    return;
  }
  assert.equal(history.state, 'ready');
  assert.equal(history.adoption.handoffDigest, handoffDigest);
  assert.equal(history.facts[3].status, 'forgotten');
  assert.equal(fact.content, decision);
  assert.equal(summary.state, 'verified');
  assert.deepEqual(yield* read('adopted-summaries', check, sibling), { state: 'refused', reason: 'not-found' });
  assert.deepEqual(yield* read('adopted-decisions', selected, other), { state: 'unavailable' });
  assert.equal((yield* Effect.flip(read('adopted-decisions', selected, scope, { ...reader, scopes: [] }))).code, 'forbidden');
  assert.equal((yield* Effect.flip(read('adopted-decisions', selected, scope, reader, randomUUID()))).code, 'incompatible');
}));
