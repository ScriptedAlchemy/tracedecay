// A fresh host per phase of the installed handoff test.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { workerData } from 'node:worker_threads';
import { AuthOrchestrationReadScope } from '@t3tools/contracts';
import * as Effect from 'effect/Effect';
import { adoptedRecallCommand } from '../src/adoption/readDefinition.ts';
import { identity } from '../src/schema.ts';
import { now, other, scope, sibling, target } from './adoptionHost.mjs';
import { writeTurn } from './contextTurn.mjs';
import { currentFixtureHost } from './fixtureHost.mjs';

// `last` names the final summary of a paged snapshot; the reviewed fixture omits it.
const { root, state, decision, digest, handoffDigest, retractionDigest, collectionRevision, last } = workerData;
assert.ok(process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE);
const host = await currentFixtureHost(undefined, target.projectId, root);
const { run, Runtime, environmentId } = host;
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
  const check = { summaryId: last?.id ?? 'summary' };
  const history = yield* read('adopted-decisions');
  const fact = yield* read('adopted-decisions', selected);
  const summary = yield* read('adopted-summaries', check);
  // The installed contributor renders into the prompt T3 would send for this turn.
  const deliver = (text, readScope = scope) => Effect.gen(function* () {
    const id = randomUUID();
    const turn = { projectId: readScope.projectId, threadId: readScope.threadId, messageId: 'message-' + id, runId: 'run-' + id,
      attemptId: 'attempt-' + id, providerThreadId: 'provider-' + readScope.threadId, phase: 'start', text };
    yield* writeTurn(host, turn, now);
    const request = { turn, budgetBytes: 65536, isCurrent: Effect.succeed(true) };
    const coordinator = yield* host.ContextCoordinator;
    return { request, rendered: yield* coordinator.deliver(request, Effect.succeed, () => 'uncertain') };
  });
  const recall = adoptedRecallCommand('fact-edited');
  const { request, rendered } = yield* deliver(recall);
  if (state !== 'ready') {
    assert.equal(rendered, '');
    for (const result of [history, fact, summary]) assert.deepEqual(result, state === 'unavailable'
      ? { state } : { state: 'retracted', revision: 11, digest: retractionDigest, collectionRevision });
    return;
  }
  assert.equal(history.state, 'ready');
  assert.deepEqual([history.adoption.digest, history.adoption.handoffDigest, history.adoption.collectionRevision],
    [digest, handoffDigest, collectionRevision]);
  assert.equal(fact.content, decision);
  assert.equal(summary.state, 'verified');
  assert.deepEqual([summary.summaryId, summary.digest], [check.summaryId, digest]);
  const delivered = JSON.parse(rendered.split('\n').at(-1));
  assert.equal(delivered.fact.content, decision);
  assert.deepEqual([delivered.adoption.digest, delivered.adoption.handoffDigest], [digest, handoffDigest]);
  const repeated = yield* (yield* host.ContextCoordinator).deliver(request, () => assert.fail('duplicate delivery'),
    () => 'uncertain').pipe(Effect.flip);
  assert.equal(repeated.reason, 'already-delivered');
  for (const [text, readScope] of [['What did we decide?'], [recall, sibling], [adoptedRecallCommand('fact-old')],
    [adoptedRecallCommand('fact-erased')]]) {
    assert.equal((yield* deliver(text, readScope)).rendered, '', text);
  }
  if (last) {
    const first = yield* read('adopted-summaries');
    assert.equal(first.state, 'ready');
    assert.ok(first.next > 0 && first.next <= last.offset);
    const page = yield* read('adopted-summaries', { offset: last.offset, digest });
    assert.deepEqual([page.summaries.map(row => row.id), page.next], [[last.id], null]);
    assert.deepEqual(yield* read('adopted-summaries', { offset: last.offset, digest: retractionDigest }), { state: 'stale' });
  } else {
    assert.equal(history.facts[3].status, 'forgotten');
  }
  assert.deepEqual(yield* read('adopted-summaries', check, sibling), { state: 'refused', reason: 'not-found' });
  assert.deepEqual(yield* read('adopted-decisions', selected, other), { state: 'unavailable' });
  assert.equal((yield* Effect.flip(read('adopted-decisions', selected, scope, { ...reader, scopes: [] }))).code, 'forbidden');
  assert.equal((yield* Effect.flip(read('adopted-decisions', selected, scope, reader, randomUUID()))).code, 'incompatible');
}));
