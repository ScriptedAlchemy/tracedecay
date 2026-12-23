import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FeatureGenerationError } from '@t3tools/plugin-api/feature-generation';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Result from 'effect/Result';
import {
  barrier, hostedProject, isMark, isPublish, isRefusedReserve, isReserve, modelSelection, until,
} from './summaryHostedConcurrencyFixture.mjs';

const run = effect => Effect.runPromise(effect);
const gate = () => Effect.runSync(Deferred.make());
const open = deferred => run(Deferred.succeed(deferred, undefined));
const outcomes = entries => entries.map(({ result }) => result);
// The reason a task failed, or its settlement when it returned a plan.
const attempt = effect => run(effect.pipe(Effect.result)).then(result =>
  Result.isSuccess(result) ? result.success : 'failed:' + result.failure.reason);
// Acts once, just before the first commit that matches.
const once = (project, match, act) => {
  let done = false;
  project.intercept(event => {
    if (done || !match(event)) return undefined;
    done = true;
    return act(event);
  });
};
// Holds a request open at the generator. A request that never arrives ends the wait, so
// a task that lost its work fails an assertion in place of stalling the run.
const held = () => {
  const release = gate();
  const hold = {
    release, dispatched: false,
    generate: output => Effect.sync(() => { hold.dispatched = true; }).pipe(
      Effect.andThen(Deferred.await(release)), Effect.as(output)),
  };
  return hold;
};
const allDispatched = async holds => {
  await until(() => Object.values(holds).every(({ dispatched }) => dispatched));
  return Object.fromEntries(Object.entries(holds).map(([id, { dispatched }]) => [id, dispatched]));
};

test('two threads that finish at one project revision are both dispatched once and published', async t => {
  const project = hostedProject();
  const holds = { a: held(), b: held() };
  const threads = ['a', 'b'].map(id => project.thread(id, holds[id]));
  for (const thread of threads) thread.configure(true);
  project.intercept((together => event => isReserve(event) ? together : undefined)(barrier(2)));
  const fibers = threads.map(thread => Effect.runFork(thread.execute()));
  t.after(() => Promise.all(fibers.map(fiber => run(Fiber.interrupt(fiber)))));

  assert.deepEqual(await allDispatched(holds), { a: true, b: true });
  // Each task first recorded its run. Then both asked to reserve against revision 2. The loser read the collection again.
  const reserves = project.commits(isReserve);
  assert.deepEqual(reserves.map(({ expectedRevision, result }) => [expectedRevision, result]),
    [[2, 'committed'], [2, 'conflict'], [3, 'committed']]);
  assert.equal(reserves[1].thread, reserves[2].thread);
  assert.notEqual(reserves[0].thread, reserves[1].thread);

  for (const [index, thread] of threads.entries()) {
    await open(holds[thread.id].release);
    assert.equal(await run(Fiber.join(fibers[index])), 'settled');
    const { state, summary } = await thread.read();
    assert.equal(state, 'ready');
    assert.equal(summary.statements[0].text, 'Summary of ' + thread.id);
    assert.equal(thread.stored().status, 'published');
    assert.deepEqual(thread.requests(), { calls: 1, capabilityChecks: thread.id === reserves[1].thread ? 2 : 1 });
  }
});

test('six threads that finish together each reserve and dispatch exactly once', async t => {
  const project = hostedProject();
  const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
  const holds = Object.fromEntries(ids.map(id => [id, held()]));
  const threads = ids.map(id => project.thread(id, holds[id]));
  for (const thread of threads) thread.configure(true);
  project.intercept((together => event => isReserve(event) ? together : undefined)(barrier(ids.length)));
  const fibers = threads.map(thread => Effect.runFork(thread.execute()));
  t.after(() => Promise.all(fibers.map(fiber => run(Fiber.interrupt(fiber)))));

  assert.deepEqual(await allDispatched(holds), Object.fromEntries(ids.map(id => [id, true])));
  const reserves = project.commits(isReserve);
  assert.equal(reserves.filter(({ result }) => result === 'committed').length, ids.length);
  assert.ok(reserves.some(({ result }) => result === 'conflict'));
  assert.deepEqual(outcomes(reserves).filter(result => result !== 'committed' && result !== 'conflict'), []);
  assert.equal(project.revision(), 2 * ids.length, 'one record and one reservation each');
  for (const thread of threads) assert.equal(thread.stored().status, 'reserved');

  for (const [index, thread] of threads.entries()) {
    await open(holds[thread.id].release);
    assert.equal(await run(Fiber.join(fibers[index])), 'settled');
    assert.equal((await thread.read()).summary.statements[0].text, 'Summary of ' + thread.id);
    assert.equal(thread.requests().calls, 1);
  }
});

test('a second claim for one run that loses the reservation does not dispatch', async () => {
  const project = hostedProject();
  const thread = project.thread('a');
  thread.configure(true);
  project.intercept((together => event => isReserve(event) ? together : undefined)(barrier(2)));
  const settled = await Promise.all(['claim-one', 'claim-two'].map(taskId => attempt(thread.execute(taskId))));
  assert.deepEqual(outcomes(project.commits(isReserve)), ['committed', 'conflict']);
  assert.equal(thread.requests().calls, 1);
  assert.ok(settled.includes('settled'));
});

test('a conflict is not tried again once the run can no longer be summarized', async t => {
  const refused = {
    'the evidence changed': {
      change: thread => thread.changeEvidence(), settlement: 'fenced', record: undefined,
    },
    'the thread was archived': {
      change: thread => thread.archive(), settlement: 'failed:invalid-scope', record: undefined,
    },
    'summaries were disabled': {
      change: thread => thread.configure(false), settlement: 'failed:stale', record: undefined, reserves: ['conflict', 'stale'],
    },
    'the consented generator is no longer offered': {
      capabilities: checks => checks === 1 ? undefined :
        Effect.fail(new FeatureGenerationError({ code: 'unavailable', retryable: true })),
      settlement: 'settled', record: undefined, issue: 'generator-unavailable',
    },
  };
  for (const [name, scenario] of Object.entries(refused)) {
    await t.test(name, async () => {
      const project = hostedProject();
      const thread = project.thread('a', {
        capabilities: checks => scenario.capabilities?.(checks) ?? Effect.succeed({
          tools: ['none'], history: ['isolated'], workspace: ['none'], userInstructions: ['none'],
          maxPromptBytes: 65_536, maxOutputTokens: 4096, maxTimeoutMs: 30_000,
        }),
      });
      thread.configure(true);
      // Another thread commits first. The run changes after this task learns of the conflict.
      let step = 0;
      project.intercept(event => {
        if (step === 0 && isReserve(event)) step = 1, project.foreignCommit();
        else if (step === 1 && isRefusedReserve(event)) step = 2, scenario.change?.(thread);
      });
      assert.equal(await attempt(thread.execute()), scenario.settlement);
      assert.deepEqual(outcomes(project.commits(isReserve)), scenario.reserves ?? ['conflict']);
      assert.equal(thread.requests().calls, 0);
      assert.equal(thread.stored(), scenario.record);
      if (scenario.issue) assert.deepEqual(await thread.read(),
        { state: 'empty', modelSelection, generationIssue: scenario.issue, latestCompletedAt: '2026-12-12T00:02:00.000Z', latestRun: thread.failed });
    });
  }
});

test('a reservation that keeps losing the project revision stops without dispatching', async () => {
  const project = hostedProject();
  const thread = project.thread('a');
  thread.configure(true);
  project.intercept(event => { if (isReserve(event)) project.foreignCommit(); });
  assert.equal(await attempt(thread.execute()), 'failed:conflict');
  const reserves = project.commits(isReserve);
  assert.equal(reserves.length, 8);
  assert.deepEqual(new Set(outcomes(reserves)), new Set(['conflict']));
  // Each attempt asked for the revision it had just read.
  assert.deepEqual(reserves.map(({ expectedRevision }) => expectedRevision), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual([thread.requests().calls, thread.stored()], [0, undefined]);
  const { paused: { runs, savedSteps }, next } = await thread.read();
  assert.deepEqual([runs, savedSteps, next.runId], [1, 0, 'run-a'], 'the user can continue it');
});

test('a reservation whose reply is lost is never tried again or dispatched', async () => {
  const project = hostedProject();
  const thread = project.thread('a');
  thread.configure(true);
  once(project, isReserve, () => Effect.succeed({ loseReply: true }));
  assert.equal(await attempt(thread.execute()), 'failed:storage');
  assert.deepEqual(outcomes(project.commits(isReserve)), ['committed']);
  assert.equal(thread.stored().status, 'reserved');
  // The request may have been sent as far as any later task can tell.
  const interrupted = { state: 'empty', modelSelection, generationIssue: 'interrupted', latestRun: thread.failed };
  {
    const { stopped, choices, continuation, dismissible, ...result } = await thread.read();
    assert.deepEqual(dismissible.map(item => [item.runId, item.confirm]), [['run-a', true]]);
    assert.deepEqual(result, interrupted);
    assert.deepEqual(stopped, [{ runId: 'run-a', saved: 0, reason: 'answer-lost', calls: 2 }]);
    assert.equal(choices[0].runId, 'run-a');
    assert.ok(continuation.key);
  }
  assert.equal(await attempt(thread.execute('later-claim')), 'settled');
  assert.deepEqual(outcomes(project.commits(isReserve)), ['committed']);
  assert.equal(thread.requests().calls, 0);
  {
    const { stopped, choices, continuation, dismissible, ...result } = await thread.read();
    assert.deepEqual(dismissible.map(item => [item.runId, item.confirm]), [['run-a', true]]);
    assert.deepEqual(result, interrupted);
    assert.deepEqual(stopped, [{ runId: 'run-a', saved: 0, reason: 'answer-lost', calls: 2 }]);
    assert.equal(choices[0].runId, 'run-a');
    assert.ok(continuation.key);
  }
});

test('another thread that commits while a request ends does not cost the summary', async t => {
  await t.test('once', async () => {
    const project = hostedProject();
    const thread = project.thread('a');
    thread.configure(true);
    once(project, isMark, () => { project.foreignCommit(); });
    assert.equal(await attempt(thread.execute()), 'settled');
    assert.deepEqual(outcomes(project.commits(isMark)), ['conflict', 'committed']);
    assert.equal((await thread.read()).state, 'ready');
    assert.equal(thread.requests().calls, 1);
  });
  await t.test('on every attempt to note the result', async () => {
    const project = hostedProject();
    const thread = project.thread('a');
    thread.configure(true);
    project.intercept(event => { if (isMark(event)) project.foreignCommit(); });
    assert.equal(await attempt(thread.execute()), 'settled');
    assert.deepEqual(outcomes(project.commits(isMark)), Array(8).fill('conflict'));
    assert.deepEqual(outcomes(project.commits(isPublish)), ['committed']);
    assert.equal((await thread.read()).state, 'ready');
    assert.equal(thread.requests().calls, 1);
  });
  await t.test('the generator refuses preflight before a reservation', async () => {
    const project = hostedProject();
    const thread = project.thread('a', {
      preflight: Effect.fail(new FeatureGenerationError({ code: 'unsupported', retryable: false })),
      generate: () => Effect.die('The refused generator must never dispatch'),
    });
    thread.configure(true);
    assert.equal(await attempt(thread.execute()), 'settled');
    assert.deepEqual(project.commits(isReserve), []);
    assert.deepEqual(project.commits(isMark), []);
    assert.equal(thread.stored(), undefined);
    assert.equal(thread.requests().calls, 0);
    assert.deepEqual(await thread.read(),
      { state: 'empty', modelSelection, generationIssue: 'generator-unavailable', latestCompletedAt: '2026-12-12T00:02:00.000Z', latestRun: thread.failed });
  });
});

test('a lost storage acknowledgement after a known reply only retries publication', async () => {
  const project = hostedProject();
  const thread = project.thread('a');
  thread.configure(true);
  once(project, isMark, () => Effect.succeed({ loseReply: true }));
  assert.equal(await attempt(thread.execute()), 'failed:storage');
  assert.deepEqual(outcomes(project.commits(isMark)), ['committed']);
  assert.equal(await attempt(thread.execute('later-claim')), 'settled');
  assert.equal(thread.requests().calls, 1);
  assert.equal((await thread.read()).state, 'ready');
});

test('a legacy store can retry a stale publication without adding a model request', async () => {
  const project = hostedProject();
  const first = project.thread('a');
  const second = project.thread('b');
  first.configure(true);
  second.configure(true);
  // The second thread reserves after the first task returned its plan and before T3 settles it.
  let other;
  once(project, event => event.op === 'settle' && event.thread === 'a', () => {
    other = Effect.runFork(second.execute());
    return Effect.promise(() => until(() => second.stored() !== undefined));
  });
  assert.equal(await attempt(first.execute()), 'conflict');
  assert.equal(await run(Fiber.join(other)), 'settled');
  assert.deepEqual(outcomes(project.commits(isPublish)), ['conflict', 'committed']);
  assert.equal((await second.read()).state, 'ready');
  assert.deepEqual([first.stored().status, first.stored().outcome], ['reserved', 'completed']);
  const { paused: { runs, savedSteps }, generationIssue } = await first.read();
  assert.deepEqual([runs, savedSteps, generationIssue], [1, 1, undefined], 'its paid answer is saved and can still be published');
  assert.equal(await attempt(first.execute('later-claim')), 'settled');
  assert.equal(first.requests().calls, 1);
  assert.equal((await first.read()).state, 'ready');
});
