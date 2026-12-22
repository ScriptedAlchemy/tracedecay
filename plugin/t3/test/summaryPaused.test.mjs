import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FeatureEvidenceError } from '@t3tools/plugin-api/feature-evidence';
import { FeatureGenerationError } from '@t3tools/plugin-api/feature-generation';
import * as Effect from 'effect/Effect';
import { first, fixture } from './summaryWorkflowFixture.mjs';

const small = { tools: 0, repeats: 1 };
const steps = 11;
const allow = app => { app.policy.code = undefined; };
const paidOnce = app => assert.equal(new Set(app.requests.map(({ request }) => request.prompt)).size, app.requests.length,
  'no finished step is requested twice');
const paused = async app => (await app.read()).paused;

test('the uninterrupted control sends one request per step', async t => {
  const app = fixture(t);
  app.configure(true);
  await app.work(first);
  assert.equal(app.requests.length, steps);
  assert.equal((await app.read()).state, 'ready');
  paidOnce(app);
});

for (const [code, reason] of [['background-off', 'background-off'], ['daily-limit', 'daily-limit'], ['a-future-code', 'not-started']]) {
  for (const [position, sent] of [['before the first call', 0], ['between steps', 4], ['on the last step', steps - 1]]) {
    for (const trigger of ['the next completed run', 'the user']) {
      test(`${code} ${position} keeps ${sent} finished steps until ${trigger} continues`, async t => {
        const app = fixture(t);
        app.configure(true);
        Object.assign(app.policy, { code, after: sent });
        await app.work(first);
        assert.equal(app.requests.length, sent);
        // The refusal is handled, so T3 has no failed task to retry and nothing is left in its queue.
        assert.equal(app.attempts.length, sent + 1);
        const waiting = { reason, resuming: false, runs: 1, savedSteps: sent, dropped: 0, nextCalls: sent ? steps - sent : 15 };
        const report = await app.read();
        assert.deepEqual(report.paused, waiting);
        assert.deepEqual([report.state, report.generationIssue, report.latestRun], ['empty', undefined, undefined]);
        app.restart();
        assert.deepEqual(await paused(app), waiting);

        // Still refused: asking again is free and loses nothing.
        await app.work(...app.resume());
        assert.equal(app.requests.length, sent);
        assert.deepEqual(await paused(app), waiting);

        allow(app);
        if (trigger === 'the user') await app.work(...app.resume());
        else await app.work(app.addRun(2, small));
        const total = steps + (trigger === 'the user' ? 0 : 1);
        assert.equal(app.requests.length, total);
        paidOnce(app);
        const done = await app.read();
        assert.equal(done.state, 'ready');
        assert.equal(done.paused, undefined);
        assert.equal(done.summary.runId, trigger === 'the user' ? 'run' : 'run-2');
        assert.equal((await app.history({ runId: 'run', step: steps - 1 })).state, 'ready');
        assert.equal(app.resume(), 'nothing-paused');
      });
    }
  }
}

test('a single-request opt-in pauses and resumes without gaining more requests', async t => {
  const app = fixture(t);
  app.configure(true, false, false);
  app.policy.code = 'daily-limit';
  await app.work(first);
  assert.equal(app.requests.length, 0);
  assert.equal((await paused(app)).reason, 'daily-limit');
  allow(app);
  await app.work(...app.resume());
  assert.equal(app.requests.length, 1);
  const { state, summary } = await app.read();
  assert.deepEqual([state, summary.workflow], ['ready', undefined]);
});

test('a refusal leaves the saved summary and opt-in in place, and only disabling discards paused work', async t => {
  const app = fixture(t);
  app.configure(true);
  await app.work(first);
  const { configuration, enabledSince, optInRevision } = app.state();
  app.policy.code = 'background-off';
  const calls = app.requests.length;
  await app.work(app.addRun(2));
  const report = await app.read();
  assert.deepEqual([report.state, report.summary.runId, report.paused.reason], ['ready', 'run', 'background-off']);
  assert.deepEqual([app.state().configuration, app.state().enabledSince, app.state().optInRevision],
    [configuration, enabledSince, optInRevision]);
  app.configure(false);
  assert.equal(app.resume(), 'nothing-paused');
  app.configure(true);
  assert.equal(await paused(app), undefined);
  assert.equal(app.requests.length, calls);
});

test('a claim T3 kept after a late switch-off never blocks the resumed step', async t => {
  const app = fixture(t);
  app.configure(true);
  Object.assign(app.policy, { code: 'background-off', after: 3, claimed: true, retriesAfterRefusal: true });
  // The first pause fails to settle, so T3 retries the task that already holds its ledger row.
  let failed = false;
  app.beforeSettlement(plan => {
    if (failed || !plan.state.paused) return;
    failed = true;
    allow(app);
    throw new FeatureEvidenceError({ reason: 'stale' });
  });
  await app.work(first);
  assert.equal(failed, true);
  assert.deepEqual(app.attempts.slice(3).map(({ step, attempt }) => [step, attempt]), [[3, 1], [3, 2]]);
  assert.equal(app.requests.length, 3, 'model use is on again, but the claimed task cannot send');
  assert.deepEqual(await paused(app), { reason: 'not-started', resuming: false, runs: 1, savedSteps: 3, dropped: 0, nextCalls: 8 });
  await app.work(...app.resume());
  assert.equal(app.requests.length, steps);
  paidOnce(app);
  assert.equal((await app.read()).state, 'ready');
});

test('a transient read error before the reservation is retried by T3', async t => {
  const app = fixture(t);
  app.configure(true);
  app.failNextRead(new FeatureEvidenceError({ reason: 'unavailable' }));
  await app.work(first);
  assert.deepEqual(app.attempts.slice(0, 2).map(({ step, attempt }) => [step, attempt]), [[0, 1], [0, 2]]);
  assert.equal(app.requests.length, steps);
  assert.equal((await app.read()).state, 'ready');
});

test('a retry never resends a first request whose outcome is unknown', async t => {
  const app = fixture(t, { generate: () => Effect.fail(new FeatureGenerationError({ code: 'deadline', retryable: true })) });
  app.configure(true);
  let failed = false;
  app.beforeSettlement(() => {
    if (failed) return;
    failed = true;
    throw new FeatureEvidenceError({ reason: 'stale' });
  });
  await app.work(first);
  assert.deepEqual(app.attempts.map(({ attempt }) => attempt), [1, 2]);
  assert.equal(app.requests.length, 1);
  assert.equal((await app.read()).generationIssue, 'interrupted');
  assert.equal(app.resume(), 'nothing-paused');
});

test('an unavailable model between steps keeps the finished steps', async t => {
  let app;
  app = fixture(t, { generate: (output, { index }) => Effect.sync(() => {
    if (index === 3) app.failCapabilities('unavailable');
    return output;
  }) });
  app.configure(true);
  await app.work(first);
  assert.deepEqual(await paused(app), { reason: 'model-unavailable', resuming: false, runs: 1, savedSteps: 4, dropped: 0, nextCalls: 7 });
  app.failCapabilities(undefined);
  await app.work(...app.resume());
  assert.equal(app.requests.length, steps);
  paidOnce(app);
  assert.equal((await app.read()).state, 'ready');
});

test('a thread that moves before a later step is sent keeps the finished steps', async t => {
  let app;
  let moved = false;
  app = fixture(t, { prepare: () => {
    if (moved || app.requests.length !== 2) return;
    moved = true;
    app.advanceCore();
  } });
  app.configure(true);
  await app.work(first);
  assert.deepEqual([app.requests.length, app.revalidations()], [2, 1]);
  assert.deepEqual(await paused(app), { reason: 'not-started', resuming: false, runs: 1, savedSteps: 2, dropped: 0, nextCalls: 9 });
  await app.work(app.addRun(2, small));
  assert.equal(app.requests.length, steps + 1);
  paidOnce(app);
});

test('changed evidence ends a waiting run with a reason and never replaces the newer summary', async t => {
  const app = fixture(t);
  app.configure(true);
  Object.assign(app.policy, { code: 'daily-limit', after: 2 });
  await app.work(first);
  app.redact();
  allow(app);
  await app.work(app.addRun(2, small));
  assert.equal(app.requests.length, 3);
  const report = await app.read();
  assert.deepEqual([report.state, report.summary.runId, report.paused], ['ready', 'run-2', undefined]);
  assert.deepEqual(report.stopped, [{ runId: 'run', saved: 2, reason: 'sources-changed', calls: 15 }]);
});

test('waiting runs stay bounded, keep paid work and each take one click, newest first', async t => {
  const app = fixture(t);
  app.configure(true);
  Object.assign(app.policy, { code: 'background-off', after: 4 });
  await app.work(first);
  for (let ordinal = 2; ordinal <= 10; ordinal++) await app.work(app.addRun(ordinal, small));
  assert.equal(app.requests.length, 4);
  assert.deepEqual(await paused(app), { reason: 'background-off', resuming: false, runs: 8, savedSteps: 4, dropped: 2, nextCalls: 15 });
  allow(app);
  const finished = [];
  for (let left = 7; left >= 0; left--) {
    const before = app.requests.length;
    const { nextCalls } = await paused(app);
    await app.work(...app.resume());
    assert.equal(app.requests.length - before, left ? 1 : steps - 4);
    assert.ok(app.requests.length - before <= nextCalls);
    assert.equal((await paused(app))?.runs ?? 0, left);
    assert.equal((await app.read()).summary.runId, 'run-10', 'an older run never becomes the latest summary');
    finished.push(app.writes.at(-1).changes[0].value.ordinal);
  }
  assert.deepEqual(finished, [10, 9, 8, 7, 6, 5, 4, 1]);
  paidOnce(app);
  assert.deepEqual([app.state().publication, ...app.state().previousPublications].map(({ ordinal }) => ordinal), finished);
  assert.equal(app.resume(), 'nothing-paused');
});

for (const count of [1, 3, 8]) for (const paid of [0, 4]) {
  test(`one completed run resumes one of ${count} waiting runs ${paid ? 'with' : 'without'} paid steps`, async t => {
    const app = fixture(t);
    app.configure(true);
    Object.assign(app.policy, { code: 'daily-limit', after: paid });
    // Newest first, so the run with paid steps is the last to wait.
    for (let ordinal = 1; ordinal <= count; ordinal++) await app.work(ordinal === count
      ? count === 1 ? first : app.addRun(ordinal) : ordinal === 1 ? { ...first, key: 'one' } : app.addRun(ordinal, small));
    t.diagnostic(JSON.stringify(await paused(app)));
    allow(app);
    const calls = [];
    for (let left = (await paused(app)).runs, ordinal = count + 1; left > 0; ordinal++) {
      const before = app.requests.length;
      const { nextCalls, runs } = await paused(app);
      assert.equal(runs, left);
      await app.work(app.addRun(ordinal, small));
      calls.push(app.requests.length - before);
      assert.ok(calls.at(-1) <= 1 + nextCalls, 'its own request and at most one resumed run');
      left = (await paused(app))?.runs ?? 0;
      assert.equal(left, runs - 1);
      assert.equal((await app.read()).summary.runId, 'run-' + ordinal);
    }
    t.diagnostic('calls per completed run: ' + calls);
    paidOnce(app);
    assert.equal(await paused(app), undefined);
    const ordinals = [app.state().publication, ...app.state().previousPublications].map(({ ordinal }) => ordinal);
    assert.deepEqual(ordinals, Array.from({ length: count * 2 }, (_, index) => count * 2 - index));
  });
}

test('the most calls one action can cause are fifteen for a click and thirty for a completed run', async t => {
  const large = { tools: 14, repeats: 720 };
  const app = fixture(t, { toolCount: large.tools, textRepeats: large.repeats });
  app.configure(true);
  app.policy.code = 'background-off';
  await app.work(first);
  for (const ordinal of [2, 3]) await app.work(app.addRun(ordinal, large));
  allow(app);
  await app.work(...app.resume());
  const click = app.requests.length;
  await app.work(app.addRun(4, large));
  const completed = app.requests.length - click;
  t.diagnostic(JSON.stringify({ click, completed }));
  assert.equal(click, 15);
  assert.equal(completed, 30);
  assert.equal((await paused(app)).runs, 1);
});

test('a lost answer keeps the finished steps, and only the user can request that step again', async t => {
  const app = fixture(t, { generate: (output, { index }) => index === 4
    ? Effect.fail(new FeatureGenerationError({ code: 'stale', retryable: false })) : Effect.succeed(output) });
  app.configure(true);
  Object.assign(app.policy, { code: 'daily-limit', after: 4 });
  await app.work(first);
  allow(app);
  await app.work(...app.resume());
  assert.equal(app.requests.length, 5);
  const lost = [{ runId: 'run', saved: 4, reason: 'answer-lost', calls: steps - 4 }];
  assert.deepEqual([(await app.read()).stopped, await paused(app)], [lost, undefined]);
  // Other work never sends it again.
  await app.work(app.addRun(2, small));
  await app.work({ ...first, key: 'replayed', payload: { ...first.payload, step: 4 } });
  app.restart();
  assert.equal(app.resume(), 'nothing-paused');
  assert.equal(app.resume(undefined, { restart: 'run' }), 'nothing-paused', 'a lost step offers only its own request');
  assert.equal(app.requests.length, 6);
  assert.deepEqual((await app.read()).stopped, lost);

  await app.work(...app.resume(undefined, { resend: 'run' }));
  assert.equal(app.requests.length, 6 + steps - 4);
  const prompts = app.requests.map(({ request }) => request.prompt);
  assert.equal(prompts.length - new Set(prompts).size, 1, 'only the lost request was repeated');
  const report = await app.read();
  assert.deepEqual([report.state, report.summary.runId, report.stopped], ['ready', 'run-2', undefined]);
  assert.equal((await app.history({ runId: 'run' })).state, 'ready');
});

test('a second lost answer needs another choice', async t => {
  const app = fixture(t, { generate: (output, { index }) => index === 4 || index === 5
    ? Effect.fail(new FeatureGenerationError({ code: 'deadline', retryable: true })) : Effect.succeed(output) });
  app.configure(true);
  await app.work(first);
  await app.work(...app.resume(undefined, { resend: 'run' }));
  assert.equal(app.requests.length, 6);
  assert.deepEqual((await app.read()).stopped, [{ runId: 'run', saved: 4, reason: 'answer-lost', calls: steps - 4 }]);
  await app.work(...app.resume(undefined, { resend: 'run' }));
  assert.equal(app.requests.length, steps + 2);
  assert.equal((await app.read()).state, 'ready');
});

test('a run rolled back after its pause was lost is not offered', async t => {
  const app = fixture(t);
  app.configure(true);
  Object.assign(app.policy, { code: 'daily-limit', after: 4, readsFailAfterRefusal: true });
  await app.work(first);
  app.policy.readsFailAfterRefusal = false;
  allow(app);
  assert.equal((await paused(app)).savedSteps, 4);
  app.setRunStatus('run', 'rolled_back');
  assert.equal(await paused(app), undefined);
  await app.work(app.addRun(2, small));
  assert.equal(app.requests.length, 5);
  assert.equal((await app.read()).summary.runId, 'run-2');
});

test('a crash after sending a resumed step is reported as unknown and never resent', async t => {
  let crash = true;
  const app = fixture(t, { generate: output => crash ? Effect.die('crashed') : Effect.succeed(output) });
  app.configure(true);
  app.policy.code = 'daily-limit';
  await app.work(first);
  allow(app);
  const [job] = app.resume();
  await assert.rejects(app.execute(job, 1));
  crash = false;
  await app.execute(job, 2);
  assert.equal(app.requests.length, 1);
  const report = await app.read();
  assert.deepEqual([report.generationIssue, report.paused], ['interrupted', undefined]);
});

test('a second request to continue is refused while one is running and allowed once it is lost', async t => {
  const app = fixture(t);
  app.configure(true);
  app.policy.code = 'background-off';
  await app.work(first);
  allow(app);
  const minutes = count => Date.now() - count * 60_000;
  assert.equal(app.resume(minutes(10)).length, 1);
  assert.equal(app.resume(minutes(9)), 'already-resuming');
  assert.deepEqual(await paused(app), { reason: 'stalled', resuming: false, runs: 1, savedSteps: 0, dropped: 0, nextCalls: 15 });
  const jobs = app.resume();
  assert.equal((await paused(app)).resuming, true);
  await app.work(...jobs);
  assert.equal(app.requests.length, steps);
});

test('a run that completes between steps waits so the older summary publishes first', async t => {
  const app = fixture(t);
  app.configure(true);
  const { jobs } = await app.execute();
  await app.work(...jobs, app.addRun(2, small));
  assert.equal(app.requests.length, steps + 1);
  paidOnce(app);
  assert.deepEqual([app.state().publication, ...app.state().previousPublications].map(({ ordinal }) => ordinal), [2, 1]);
  assert.equal(await paused(app), undefined);
});

for (const trigger of ['the next completed run', 'the user']) {
  for (const [sent, failure] of [[1, 'commit'], [4, 'commit'], [steps - 1, 'commit'], [4, 'read']]) {
    test(`a pause lost to a failed ${failure} after ${sent} steps ends the task, and ${trigger} still continues`, async t => {
      const app = fixture(t);
      app.configure(true);
      Object.assign(app.policy, { code: 'daily-limit', after: sent });
      if (failure === 'read') app.policy.readsFailAfterRefusal = true;
      else app.beforeSettlement(plan => { if (plan.state.paused) throw new FeatureEvidenceError({ reason: 'stale' }); });
      await app.work(first);
      assert.equal(app.attempts.length, sent + 1, 'T3 does not retry after a refusal');
      assert.equal(app.state().paused, undefined);
      app.policy.readsFailAfterRefusal = false;
      app.beforeSettlement(() => {});
      app.restart();
      const { unfinished, ...shown } = await paused(app);
      assert.deepEqual(shown, { reason: 'stalled', resuming: false, runs: 1, savedSteps: sent, dropped: 0, nextCalls: steps - sent });
      assert.deepEqual([unfinished.runId, unfinished.step], ['run', sent]);
      allow(app);
      if (trigger === 'the user') {
        assert.equal(app.resume(Date.parse(unfinished.completedAt) + 60_000, { unfinished }), 'already-resuming',
          'a chain that may still be running is left alone');
        await app.work(...app.resume(undefined, { unfinished }));
      } else await app.work(app.addRun(2, small));
      assert.equal(app.requests.length, steps + (trigger === 'the user' ? 0 : 1));
      paidOnce(app);
      assert.equal((await app.history({ runId: 'run' })).state, 'ready');
      assert.equal(await paused(app), undefined);
    });
  }
}

test('a request to continue from an outdated view follows the records and never repeats a step', async t => {
  const app = fixture(t);
  app.configure(true);
  Object.assign(app.policy, { code: 'daily-limit', after: 5 });
  app.beforeSettlement(plan => { if (plan.state.paused) throw new FeatureEvidenceError({ reason: 'stale' }); });
  await app.work(first);
  app.beforeSettlement(() => {});
  const { unfinished } = await paused(app);
  allow(app);
  await app.work(...app.resume(undefined, { unfinished: { ...unfinished, step: 2, saved: 2 } }));
  assert.equal(app.requests.length, steps);
  paidOnce(app);
  assert.equal((await app.read()).state, 'ready');
});
