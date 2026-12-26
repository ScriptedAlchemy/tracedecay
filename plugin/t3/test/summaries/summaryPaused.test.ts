import assert from 'node:assert/strict';
import { rs, test } from '@rstest/core';
import { RunId } from '@t3tools/contracts';
import { FeatureEvidenceError } from '@t3tools/plugin-api/feature-evidence';
import { FeatureGenerationError } from '@t3tools/plugin-api/feature-generation';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import type { HostedSummaryState } from '../../src/lcm/hostedDefinition.ts';
import { projectRuns } from '../../src/lcm/summaryRuns.ts';
import { inThreadTurn, taskEnded, threadBusy } from '../../src/lcm/threadTurn.ts';
import { enabledFixture, first, fixture, small } from '../summaryWorkflowFixture.mjs';

type App = ReturnType<typeof fixture>;
type State = typeof HostedSummaryState.Type;
type Job = typeof first;
type Generated = { readonly index: number };
type Commit = { readonly mutationId: string };
type Outcome = Effect.Effect<unknown, unknown>;
type Turn = Parameters<typeof inThreadTurn>[0];
const stateOf = (app: App): State => app.state();
const runsOf = (app: App) => Object.values(stateOf(app).runs ?? {});
const published = (app: App) => [stateOf(app).publication, ...stateOf(app).previousPublications ?? []]
  .filter(entry => entry !== undefined).map(({ ordinal }) => ordinal);
/** The fixture calls these hooks only while a task runs, after its app exists. */
function appThat(create: (app: () => App) => App) {
  const app: App = create(() => app);
  return app;
}
const stale = () => new FeatureEvidenceError({ reason: 'stale' });
/** Refuses the settlement of any task that pauses a run. */
const refusePause = ({ state }: { readonly state: State }) => {
  if (Object.values(state.runs ?? {}).some(run => run.place === 'waiting')) throw stale();
};
const turnOf = (turn: Omit<Turn, 'runId'> & { readonly runId: string }): Turn => ({ ...turn, runId: RunId.make(turn.runId) });

const steps = 11;
const allow = (app: App) => { app.policy.code = undefined; };
const paidOnce = (app: App) => assert.equal(new Set(app.requests.map(({ request }) => request.prompt)).size, app.requests.length,
  'no finished step is requested twice');
const paused = async (app: App) => (await app.read()).paused;

test('the uninterrupted control sends one request per step', async t => {
  const app = enabledFixture(t);
  await app.work(first);
  assert.equal(app.requests.length, steps);
  assert.equal((await app.read()).state, 'ready');
  paidOnce(app);
});

for (const [code, reason] of [['background-off', 'background-off'], ['daily-limit', 'daily-limit'], ['a-future-code', 'not-started']] as const) {
  for (const [position, sent] of [['before the first call', 0], ['between steps', 4], ['on the last step', steps - 1]] as const) {
    for (const trigger of ['the next completed run', 'the user']) {
      test(`${code} ${position} keeps ${sent} finished steps until ${trigger} continues`, async t => {
        const app = enabledFixture(t);
        Object.assign(app.policy, { code, after: sent });
        await app.work(first);
        assert.equal(app.requests.length, sent);
        // The refusal is handled, so T3 has no failed task to retry and nothing is left in its queue.
        assert.equal(app.attempts.length, sent + 1);
        const waiting = { reason, resuming: false, runs: 1, savedSteps: sent, dropped: 0, nextCalls: sent ? steps - sent + 1 : 16 };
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
  Object.assign(app.policy, { code: 'daily-limit' });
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
  const app = enabledFixture(t);
  await app.work(first);
  const { configuration, enabledSince, optInRevision } = stateOf(app);
  Object.assign(app.policy, { code: 'background-off' });
  const calls = app.requests.length;
  await app.work(app.addRun(2));
  const report = await app.read();
  assert.deepEqual([report.state, report.summary.runId, report.paused.reason], ['ready', 'run', 'background-off']);
  assert.deepEqual([stateOf(app).configuration, stateOf(app).enabledSince, stateOf(app).optInRevision],
    [configuration, enabledSince, optInRevision]);
  app.configure(false);
  assert.equal(app.resume(), 'nothing-paused');
  app.configure(true);
  assert.equal(await paused(app), undefined);
  assert.equal(app.requests.length, calls);
});

test('a claim T3 kept after a late switch-off moves the step to a new task', async t => {
  const app = enabledFixture(t);
  Object.assign(app.policy, { code: 'background-off', after: 3, claimed: true, retriesAfterRefusal: true });
  // The first pause fails to settle, so T3 retries the task that already holds its ledger row.
  let failed = false;
  app.beforeSettlement(({ state }: { readonly state: State }) => {
    if (failed || !Object.values(state.runs ?? {}).some(run => run.place === 'waiting')) return;
    failed = true;
    allow(app);
    throw stale();
  });
  await app.work(first);
  assert.equal(failed, true);
  assert.deepEqual(app.attempts.slice(3, 6).map(({ step, attempt }) => [step, attempt]), [[3, 1], [3, 2], [3, 1]],
    'the claimed task cannot send, so a new task takes the step');
  assert.equal(await paused(app), undefined);
  assert.equal(app.requests.length, steps);
  paidOnce(app);
  assert.equal((await app.read()).state, 'ready');
});

test('a transient read error before the reservation is retried by T3', async t => {
  const app = enabledFixture(t);
  app.failNextRead(new FeatureEvidenceError({ reason: 'unavailable' }));
  await app.work(first);
  assert.deepEqual(app.attempts.slice(0, 2).map(({ step, attempt }) => [step, attempt]), [[0, 1], [0, 2]]);
  assert.equal(app.requests.length, steps);
  assert.equal((await app.read()).state, 'ready');
});

test('a retry never resends a first request whose outcome is unknown', async t => {
  const app = enabledFixture(t, { generate: () => Effect.fail(new FeatureGenerationError({ code: 'deadline', retryable: true })) });
  let failed = false;
  app.beforeSettlement(() => {
    if (failed) return;
    failed = true;
    throw stale();
  });
  await app.work(first);
  assert.deepEqual(app.attempts.map(({ attempt }) => attempt), [1, 2]);
  assert.equal(app.requests.length, 1);
  assert.equal((await app.read()).generationIssue, 'interrupted');
  assert.equal(app.resume(), 'nothing-paused');
});

test('an unavailable model between steps keeps the finished steps', async t => {
  const app = appThat(running => enabledFixture(t, { generate: (output: unknown, { index }: Generated) => Effect.sync(() => {
    if (index === 3) running().failCapabilities('unavailable');
    return output;
  }) }));
  await app.work(first);
  assert.deepEqual(await paused(app), { reason: 'model-unavailable', resuming: false, runs: 1, savedSteps: 4, dropped: 0, nextCalls: 8 });
  app.failCapabilities(undefined);
  await app.work(...app.resume());
  assert.equal(app.requests.length, steps);
  paidOnce(app);
  assert.equal((await app.read()).state, 'ready');
});

test('a thread that moves before a later step is sent continues without the user', async t => {
  let moved = false;
  const app = appThat(running => enabledFixture(t, { prepare: () => {
    if (moved || running().requests.length !== 2) return;
    moved = true;
    running().advanceCore();
  } }));
  await app.work(first);
  assert.equal(app.requests.length, steps);
  paidOnce(app);
  assert.deepEqual([(await app.read()).state, await paused(app)], ['ready', undefined]);
});

const movements: Record<string, (app: () => App) => object> = {
  'while a saved answer is checked': app => {
    let armed = false;
    return { generate: (output: unknown, { index }: Generated) => Effect.sync(() => { armed = index === 2 || index === steps - 1; return output; }),
      onRead: () => { if (armed) { armed = false; app().advanceCore(); } } };
  },
  'after a step is reserved': app => {
    let armed = true;
    return { onWrite: ({ changes: [change] }: { readonly changes: readonly { readonly value: Readonly<Record<string, unknown>> }[] }) => {
      const value = change?.value;
      if (armed && value?.status === 'summary-step' && value.index === 2 && value.outcome === undefined) { armed = false; app().advanceCore(); }
    } };
  },
};
for (const [moment, options] of Object.entries(movements)) test(`a thread that moves ${moment} never ends the summary or repeats a step`, async t => {
  const app = appThat(running => enabledFixture(t, options(running)));
  await app.work(first);
  const { state, stopped, latestRun } = await app.read();
  assert.deepEqual([state, await paused(app), stopped, latestRun], ['ready', undefined, undefined, undefined]);
  assert.equal(app.requests.length, steps);
  paidOnce(app);
});

test('a thread that never stops moving uses a bounded number of tasks and keeps the finished steps', async t => {
  let moving = true;
  const app = appThat(running => enabledFixture(t, { prepare: () => { if (moving && running().requests.length === 2) running().advanceCore(); } }));
  await app.work(first);
  assert.equal(app.requests.length, 2);
  assert.ok(app.attempts.length <= 2 + 3 * 2, `${app.attempts.length} attempts`);
  assert.ok(app.recorded() <= 2 + 2, `T3 counted ${app.recorded()} requests`);
  assert.deepEqual(await paused(app), { reason: 'thread-changed', resuming: false, runs: 1, savedSteps: 2, dropped: 0, nextCalls: 10 });
  moving = false;
  await app.work(...app.resume());
  assert.equal(app.requests.length, steps);
  paidOnce(app);
});

for (const status of ['completed', 'interrupted', 'failed', 'cancelled']) for (const sent of [0, 4]) {
  test(`a summary with ${sent} finished steps waits for the active run and ${status === 'completed' || status === 'failed' ? 'continues' : 'then for the user'} when it is ${status}`, async t => {
    const app = appThat(running => enabledFixture(t, { generate: (output: unknown, { index }: Generated) => Effect.sync(() => {
      if (index === sent - 1) running().occupy(true);
      return output;
    }) }));
    if (sent === 0) app.occupy(true);
    await app.work(first);
    assert.deepEqual([app.requests.length, app.recorded()], [sent, sent], 'nothing is asked of T3 while it would refuse');
    assert.deepEqual(await paused(app), { reason: 'thread-busy', resuming: false, runs: 1, savedSteps: sent, dropped: 0, nextCalls: sent ? steps - sent + 1 : 16 });
    app.occupy(false);
    await app.work(app.addRun(2, { ...small, status }));
    const own = status === 'completed' ? 1 : 0;
    if (status === 'interrupted' || status === 'cancelled') {
      // The user stopped it, or a restart ended it. Neither may start paid work.
      assert.deepEqual([app.requests.length, app.recorded()], [sent, sent]);
      const { reason, resuming, savedSteps } = await paused(app);
      assert.deepEqual([reason, resuming, savedSteps], ['waiting', false, sent]);
      await app.work(...app.resume());
    }
    assert.deepEqual([app.requests.length, app.recorded(), await paused(app)], [steps + own, steps + own, undefined]);
    paidOnce(app);
    assert.equal((await app.history({ runId: 'run' })).state, 'ready');
  });
}

// What the thread does while one run waits: whether its end is certain, so Continue can wait for it, whether a
// click starts the run, and how many waiting runs start when a run fails and the thread stays like this.
type Other = true | { readonly status?: string; readonly asking?: true; readonly queueHeld?: true };
type Expected = { readonly certain: boolean; readonly click: boolean; readonly failed: number };
const held: Other = { status: 'queued', queueHeld: true };
const activities: readonly (readonly [name: string, others: readonly Other[], expected: Expected])[] = [
  ['nothing', [], { certain: false, click: true, failed: 2 }],
  ['a run works', [true], { certain: true, click: false, failed: 0 }],
  ['a run is about to work', [{ status: 'starting' }], { certain: true, click: false, failed: 0 }],
  ['a run waits for approval', [{ asking: true }], { certain: false, click: true, failed: 0 }],
  ['a run waits for its background work', [{ status: 'waiting' }], { certain: false, click: true, failed: 0 }],
  ['a queued message has not started', [{ status: 'queued' }], { certain: false, click: true, failed: 0 }],
  ['T3 holds one message', [held], { certain: false, click: true, failed: 2 }],
  ['T3 holds several messages', [held, held, held], { certain: false, click: true, failed: 2 }],
  ['a run works behind held messages', [held, held, held, true], { certain: true, click: false, failed: 0 }],
];
for (const [name, others, { certain, click, failed }] of activities) test(`a waiting summary can always continue while ${name}`, async t => {
  const start = async () => {
    const app = enabledFixture(t);
    app.occupy(true);
    await app.work({ ...first, key: 'one' });
    await app.work(app.addRun(2, small));
    app.occupy(...others);
    return app;
  };
  const app = await start();
  const report = await paused(app);
  assert.deepEqual([report.reason, report.runs, report.resuming], [certain ? 'thread-busy' : 'waiting', 2, false]);
  await app.work(...app.resume());
  assert.deepEqual([app.requests.length, (await paused(app)).runs], click ? [1, 1] : [0, 2]);
  assert.equal(app.recorded(), app.requests.length, 'a click that cannot start anything costs nothing');

  for (const status of ['interrupted', 'cancelled', 'failed']) {
    const starts = status === 'failed' ? failed : 0;
    const after = await start();
    await after.work(after.addRun(3, { ...small, status }));
    assert.equal(after.requests.length, starts === 2 ? steps + 1 : 0, status);
    // Whatever happened, the next run that completes in a quiet thread gets its summary, and so does one more.
    after.occupy();
    await after.work(after.addRun(4, small));
    assert.equal((await after.read()).summary.runId, 'run-4');
    assert.equal((await paused(after))?.runs ?? 0, starts === 2 ? 0 : 1);
  }
});

const full = { tools: 14, repeats: 720 };
for (const count of [1, 2, 3, 8]) for (const [size, each] of [[small, 1], [full, 15]] as const) for (const status of ['failed', 'completed']) {
  test(`${count} runs of ${each} calls that finish in a busy thread start at most two when it is quiet after a ${status} run`, async t => {
    const app = enabledFixture(t, { toolCount: size.tools, textRepeats: size.repeats });
    const event = async (act: () => Promise<void>) => {
      const [calls, counted] = [app.requests.length, app.recorded()];
      await act();
      const used = app.requests.length - calls;
      assert.ok(used <= 30 && app.recorded() - counted <= 32, `one event used ${used} calls`);
      return used;
    };
    app.occupy(true);
    for (let ordinal = 1; ordinal <= count; ordinal++) await app.work(ordinal === 1 ? first : app.addRun(ordinal, size));
    assert.deepEqual([app.requests.length, (await paused(app)).runs, (await paused(app)).reason], [0, count, 'thread-busy']);

    app.occupy(false);
    const own = status === 'completed' ? 1 : 0;
    let waiting = Math.max(0, count - (2 - own));
    assert.equal(await event(() => app.work(app.addRun(count + 1, { ...size, status }))), (own + count - waiting) * each);
    const report = await paused(app);
    assert.deepEqual([report?.runs ?? 0, report?.dropped ?? 0, report?.reason], [waiting, 0, waiting ? 'waiting' : undefined]);
    assert.deepEqual([(await app.read()).stopped, (await app.read()).summary.runId], [undefined, count + own === 1 ? 'run' : `run-${count + own}`]);

    if (waiting) {
      assert.equal(await event(() => app.work(...app.resume())), each, 'a click starts one run');
      waiting--;
    }
    app.occupy(true);
    await app.work(app.addRun(count + 2, size));
    app.occupy(false);
    assert.equal(await event(() => app.work(app.addRun(count + 3, size))), 2 * each, 'the thread is quiet again');
    assert.equal((await paused(app))?.runs ?? 0, waiting);
    while (waiting-- > 0) await event(() => app.work(...app.resume()));
    paidOnce(app);
    assert.equal(await paused(app), undefined);
    const summarized = Array.from({ length: count + 3 }, (_, index) => count + 3 - index).filter(ordinal => own || ordinal !== count + 1);
    assert.deepEqual(published(app), summarized);
  });
}

for (const status of ['interrupted', 'cancelled']) test(`a summary between two requests waits for the user after another run is ${status}`, async t => {
  const app = enabledFixture(t);
  const { jobs: [next] } = await app.execute();
  await app.work(app.addRun(2, { ...small, status }));
  assert.deepEqual(await paused(app), { reason: 'waiting', resuming: false, runs: 1, savedSteps: 1, dropped: 0, nextCalls: steps });
  await app.work(next);
  assert.deepEqual([app.requests.length, app.recorded()], [1, 1], 'the task that was already scheduled sends nothing');
  await app.work(...app.resume());
  assert.equal(app.requests.length, steps);
  paidOnce(app);
  assert.equal(await paused(app), undefined);
  assert.deepEqual([(await app.read()).state, (await app.read()).latestRun.status], ['ready', status]);
});

test('a stopped run keeps the reason why summaries are paused', async t => {
  const app = enabledFixture(t);
  Object.assign(app.policy, { code: 'daily-limit', after: 3 });
  await app.work(first);
  await app.work(app.addRun(2, { ...small, status: 'interrupted' }));
  assert.equal((await paused(app)).reason, 'daily-limit');
});

test('a replay after a crash still ends the wait of the runs behind it', async t => {
  let crash = true;
  const app = enabledFixture(t, { generate: (output: unknown) => crash ? Effect.die('crashed') : Effect.succeed(output) });
  app.occupy(true);
  await app.work({ ...first, key: 'one' });
  app.occupy();
  const job = app.addRun(2, small);
  await assert.rejects(app.execute(job, 1));
  crash = false;
  assert.deepEqual([(await paused(app)).reason, (await paused(app)).resuming], ['waiting', false], 'Continue is available before the replay');
  await app.work(job);
  // The replay never repeats its own request, and the event still allows one waiting run.
  assert.equal(app.requests.length, 1 + steps);
  assert.equal(await paused(app), undefined);
  assert.equal((await app.history({ runId: 'run' })).state, 'ready');
  assert.equal((await app.read()).generationIssue ?? 'interrupted', 'interrupted');
});

test('a summary task that Stop cancelled leaves the runs behind it able to continue', async t => {
  const app = enabledFixture(t);
  app.occupy(true);
  await app.work({ ...first, key: 'one' });
  app.occupy();
  app.addRun(2, small); // T3 cancelled its task, so it never runs.
  assert.deepEqual([(await paused(app)).reason, (await paused(app)).resuming, app.requests.length], ['waiting', false, 0]);
  await app.work(...app.resume());
  assert.equal(app.requests.length, steps);
  assert.equal(await paused(app), undefined);
});

for (const [name, choice, most] of [['Continue', {}, 1], ['Request the missing step', { resend: 'run' }, steps - 4], ['Start again', { restart: 'run' }, steps]] as const) {
  test(`one click on ${name} sends the chosen run and no other of eight`, async t => {
    let lose = name !== 'Continue';
    const app = enabledFixture(t, { generate: (output: unknown, { index }: Generated) => lose && index === 4
      ? Effect.fail(new FeatureGenerationError({ code: 'deadline', retryable: true })) : Effect.succeed(output) });
    if (name !== 'Continue') await app.work(first);
    if (name === 'Start again') app.setState({ ...stateOf(app), runs: { run: { ...stateOf(app).runs?.run, reason: 'text-changed' } } });
    lose = false;
    app.occupy(true);
    for (let ordinal = 2; ordinal <= 9; ordinal++) await app.work(app.addRun(ordinal, small));
    app.occupy();
    // The active run has its own slot, even with eight waiting. No work is evicted by the click.
    assert.equal((await paused(app)).runs, 8);
    const [from, counted] = [app.requests.length, app.recorded()];
    const waiting = (await paused(app)).runs;
    await app.work(...app.resume(undefined, choice));
    assert.deepEqual([app.requests.length - from, app.recorded() - counted], [most, most]);
    assert.equal((await paused(app)).runs, name === 'Continue' ? waiting - 1 : waiting);
  });
}

// T3 can drop a task that never started, for example after Stop. The state then still names its run.
for (const [name, waitingRuns] of [['alone', 0], ['before another waiting run', 1]] as const) test(`a run whose next task T3 dropped, ${name}, can continue after 30 seconds`, async t => {
  const app = enabledFixture(t);
  const { jobs: [dropped] } = await app.execute();
  if (waitingRuns) await app.work(app.addRun(2, small));
  const active = runsOf(app).find(r => r.place === 'active');
  assert.ok(active);
  const at = Date.parse(active.at);
  assert.equal(app.resume(at + 29_000), 'already-resuming');
  const report = await paused(app);
  assert.deepEqual([report.reason, report.resuming, report.runs, report.savedSteps], [waitingRuns ? 'waiting' : 'stalled', false, 1 + waitingRuns, 1]);
  await app.work(...app.resume(at + 31_000));
  // The task was only late after all. Its ticket is outdated, so it sends nothing.
  const calls = app.requests.length;
  await app.work({ ...dropped, key: 'late' });
  assert.equal(app.requests.length, calls);
  if (waitingRuns) await app.work(...app.resume());
  assert.equal(app.requests.length, steps + waitingRuns);
  paidOnce(app);
  assert.equal(await paused(app), undefined);
  assert.equal((await app.history({ runId: 'run' })).state, 'ready');
});

test('a run that waits after its first answer shows only the calls it still needs', async t => {
  const app = appThat(running => enabledFixture(t, { generate: (output: unknown) => Effect.sync(() => { running().occupy(true); return output; }) }));
  await app.work(first);
  assert.deepEqual(await paused(app), { reason: 'thread-busy', resuming: false, runs: 1, savedSteps: 1, dropped: 0, nextCalls: steps });
});

test('completed queued turns share the same Continue budget and history as immediate turns', async t => {
  const app = enabledFixture(t);
  app.occupy(true);
  for (let ordinal = 2; ordinal <= 5; ordinal++) {
    await app.work(app.addRun(ordinal, { ...small, intent: 'queued_turn' }));
  }
  assert.equal(app.requests.length, 0);
  assert.equal((await paused(app)).runs, 4);
  app.occupy(false);
  await app.work(...app.resume());
  assert.equal(app.requests.length, 1);
  assert.equal((await paused(app)).runs, 3);
  await continueAll(app);
  assert.equal(app.requests.length, 4);
  for (let ordinal = 2; ordinal <= 5; ordinal++) {
    assert.equal((await app.history({ runId: 'run-' + ordinal })).state, 'ready');
  }
});

for (const event of ['a failed run', 'a completed run', 'a click']) test(`waiting runs that cannot be summarized respect the authorization of ${event}`, async t => {
  const app = enabledFixture(t);
  app.occupy(true);
  await app.work({ ...first, key: 'one' });
  // A steer is never the start of a turn. Skipping one must not transfer its authorization.
  for (let ordinal = 2; ordinal <= 5; ordinal++) await app.work(app.addRun(ordinal, { ...small, intent: 'steer' }));
  assert.equal((await paused(app)).runs, 5);
  app.occupy();
  await app.work(...event === 'a click' ? app.resume() : [app.addRun(6, { ...small, status: event === 'a failed run' ? 'failed' : 'completed' })]);
  if (event === 'a click') {
    assert.equal(app.requests.length, 0, 'a click cannot authorize a different run even if the chosen run is skipped');
    assert.equal((await paused(app)).runs, 4);
    await continueAll(app);
  }
  assert.equal(app.requests.length, steps + (event === 'a completed run' ? 1 : 0));
  assert.equal(await paused(app), undefined);
  assert.equal((await app.history({ runId: 'run' })).state, 'ready');
});

test('a refusal while runs wait for their turn still pauses all of them', async t => {
  const app = enabledFixture(t);
  app.occupy(true);
  await app.work({ ...first, key: 'one' });
  await app.work(app.addRun(2, small));
  app.occupy(false);
  Object.assign(app.policy, { code: 'daily-limit' });
  await app.work(app.addRun(3, small));
  assert.equal(app.requests.length, 0);
  const report = await paused(app);
  assert.deepEqual([report.reason, report.runs], ['daily-limit', 3]);
  allow(app);
  await app.work(...app.resume());
  assert.deepEqual([app.requests.length, (await paused(app)).runs], [1, 2], 'one click resumes one run');
});

test('a step T3 refuses after counting it gets one new task per action, within the calls shown', async t => {
  let refusals = 2;
  // The thread moves after T3 records the request, so T3 counts it and TraceDecay's last check stops it.
  const app = appThat(running => enabledFixture(t, { prepare: () => {
    if (running().requests.length >= 2 && refusals > 0 && running().attempts.at(-1)?.attempt === 1) { refusals--; running().advanceCore(); }
  } }));
  await app.work(first);
  assert.deepEqual([app.requests.length, app.recorded()], [2, 4], 'one new task, then the run waits');
  const report = await paused(app);
  assert.deepEqual(report, { reason: 'thread-changed', resuming: false, runs: 1, savedSteps: 2, dropped: 0, nextCalls: 10 });
  refusals = 1;
  await app.work(...app.resume());
  assert.equal(app.requests.length, steps);
  assert.equal(app.recorded() - 4, report.nextCalls, 'the number shown is the most one click can count');
  paidOnce(app);
  assert.equal((await app.read()).state, 'ready');
});

test('a turn kept for a T3 retry that never comes is given up', async t => {
  rs.useFakeTimers({ toFake: ['Date'], now: Date.now() });
  t.onTestFinished(() => { rs.useRealTimers(); });
  const turn = { thread: 'abandoned', runId: RunId.make('run'), ticket: 'ticket', activation: 'one', revision: 1, retries: true };
  await assert.rejects(Effect.runPromise(inThreadTurn(turn, Effect.fail(new FeatureEvidenceError({ reason: 'stale' })))));
  assert.deepEqual([threadBusy('abandoned'), taskEnded('abandoned', 'ticket')], [true, true]);
  rs.advanceTimersByTime(10_001);
  assert.equal(threadBusy('abandoned'), false, 'the user can continue');
  assert.equal(await Effect.runPromise(inThreadTurn({ ...turn, runId: RunId.make('run-2'), ticket: undefined, retries: false }, Effect.succeed('ran'))), 'ran');
});

test('an active replacement releases exactly the previous owner, including a paid run', () => {
  const active = (ordinal: number) => ({ runId: RunId.make('run-' + ordinal), ordinal, completedAt: first.payload.completedAt,
    place: 'active' as const, at: first.payload.completedAt, ticket: String(ordinal).repeat(64), more: 1 });
  const progress = new Map([[RunId.make('run-1'), { step: 1, saved: 2 }]]);
  const initial = projectRuns({ configuration: { enabled: false } }, progress, [active(1)]);
  const next = projectRuns(initial.state, progress, [active(2), active(3)]);
  assert.deepEqual(next.paused.map(({ runId, saved }) => [runId, saved]), [['run-1', 2], ['run-2', 0]]);
  assert.deepEqual(next.active?.runId, 'run-3');
  assert.equal(Object.values(next.state.runs ?? {}).filter(r => r.place === 'active').length, 1);
});

test('a task that read the thread before the last commit fails before it asks T3 for anything', async () => {
  let ran = 0;
  const work = (runId: string, revision: number, result: Outcome = Effect.sync(() => { ran++; }), activation = 'one') => Effect.runPromise(Effect.scoped(
    inThreadTurn(turnOf({ thread: 'late', runId, ticket: undefined, activation, revision, retries: true }), result)));
  await work('run', 4);
  await assert.rejects(work('run-2', 4), { reason: 'stale' });
  assert.equal(ran, 1);
  await work('run-2', 5);
  await assert.rejects(work('run', 6, Effect.fail(new FeatureEvidenceError({ reason: 'unavailable' }))), { reason: 'unavailable' });
  await work('run', 6);
  assert.equal(ran, 3, 'a task T3 did not commit makes no other task outdated');
  await work('run-2', 1, undefined, 'two');
  assert.equal(ran, 4, 'a restarted plugin starts over');
});

test('a task that saved nothing does not hide the last commit from a task that missed it', async () => {
  const ran: string[] = [];
  const work = (runId: string, revision: number, { retries = true, result = Effect.sync(() => { ran.push(runId); }) }: {
    readonly retries?: boolean; readonly result?: Outcome;
  } = {}) => Effect.runPromise(Effect.scoped(
    inThreadTurn(turnOf({ thread: 'hidden', runId, ticket: undefined, activation: 'one', revision, retries }), result)));
  await work('run', 5);
  // The last attempt keeps no turn for a retry.
  await assert.rejects(work('run-2', 6, { retries: false, result: Effect.fail(new FeatureEvidenceError({ reason: 'unavailable' })) }), { reason: 'unavailable' });
  await assert.rejects(work('run-3', 5), { reason: 'stale' });
  await work('run-3', 6);
  assert.deepEqual(ran, ['run', 'run-3']);
});

test('a run whose task T3 starts after the next one is still summarized, behind the newer summary', async t => {
  const app = enabledFixture(t, { toolCount: small.tools, textRepeats: small.repeats });
  await app.work(app.addRun(2, small));
  assert.equal((await app.read()).summary.runId, 'run-2');
  await app.work(first);
  assert.equal(app.requests.length, 2);
  assert.equal((await app.read()).summary.runId, 'run-2', 'an older run never becomes the latest summary');
  assert.deepEqual(stateOf(app).previousPublications?.map(({ runId }) => runId), ['run']);
  // A failed one has nothing to add behind a newer summary.
  await app.work(app.addRun(4, small), app.addRun(3, { ...small, status: 'failed' }));
  assert.equal(stateOf(app).latestRun, undefined);
});

test('T3 retries a failed task after a growing pause, and Stop does not wait for it', async () => {
  const failure = Effect.fail(stale());
  const timed = async (attempt: number, retries: boolean, result: Outcome = failure) => {
    const from = performance.now();
    await Effect.runPromiseExit(Effect.scoped(
      inThreadTurn(turnOf({ thread: 'spaced', runId: 'run', ticket: undefined, activation: 'one', revision: 1, attempt, retries }), result)));
    return performance.now() - from;
  };
  assert.ok(await timed(1, true) >= 450);
  assert.ok(await timed(2, true) >= 2_900);
  assert.ok(await timed(3, false) < 400, 'nothing follows the last attempt');
  assert.ok(await timed(1, true, Effect.void) < 400);
  const moments: Record<string, Outcome> = { 'the task': Effect.sleep('1 minute'), 'the pause': failure };
  for (const [moment, work] of Object.entries(moments)) {
    const thread = 'stopped during ' + moment;
    const from = performance.now();
    const fiber = Effect.runFork(Effect.scoped(
      inThreadTurn(turnOf({ thread, runId: 'run', ticket: undefined, activation: 'one', revision: 1, attempt: 2, retries: true }), work)));
    await Effect.runPromise(Effect.sleep('100 millis').pipe(Effect.andThen(Fiber.interrupt(fiber))));
    assert.ok(performance.now() - from < 1_500, thread);
    assert.equal(threadBusy(thread), false, thread);
  }
});

test('an outdated task never sends after its work was paused', async t => {
  const app = enabledFixture(t);
  const { jobs: [step] } = await app.execute();
  Object.assign(app.policy, { code: 'background-off' });
  await app.work(step);
  allow(app);
  await app.work({ ...step, key: 'leftover' });
  assert.equal(app.requests.length, 1);
  assert.equal((await paused(app)).savedSteps, 1);
});

const lostAnswers: readonly (readonly [kind: string, answer: () => Outcome, reason: string, issue: string])[] = [
  ['an unusable answer', () => Effect.succeed({ statements: [{ text: 'Foreign.', sourceKeys: ['f'.repeat(64)] }] }), 'answer-unusable', 'no-publication'],
  ['a lost answer', () => Effect.fail(new FeatureGenerationError({ code: 'provider', retryable: false })), 'answer-lost', 'interrupted'],
];
for (const [kind, answer, reason, issue] of lostAnswers) {
  test(`${kind} at a later step keeps the finished steps through newer runs`, async t => {
    const app = enabledFixture(t, { generate: (output: unknown, { index }: Generated) => index === 4 ? answer() : Effect.succeed(output) });
    await app.work(first);
    const stopped = [{ runId: 'run', saved: 4, reason, calls: steps - 4 + 1 }];
    assert.deepEqual([(await app.read()).stopped, (await app.read()).generationIssue], [stopped, issue]);
    await app.work(app.addRun(2, small));
    assert.equal(app.requests.length, 6);
    assert.deepEqual((await app.read()).stopped, stopped, 'a newer run does not hide it');
    await app.work(...app.resume(undefined, { resend: 'run' }));
    assert.equal(app.requests.length, 6 + steps - 4);
    assert.deepEqual([(await app.read()).stopped, (await app.read()).summary.runId], [undefined, 'run-2']);
    assert.equal((await app.history({ runId: 'run' })).state, 'ready');
  });
}

for (const trigger of ['the next completed run', 'the user']) {
  test(`Stop during a later request keeps the finished steps, and ${trigger} never resends it unasked`, async t => {
    let hang = true;
    const app = enabledFixture(t, { generate: (output: unknown, { index }: Generated) => index === 3 && hang ? Effect.never : Effect.succeed(output) });
    let job = first;
    while (app.requests.length < 3) [job] = (await app.execute(job)).jobs;
    // T3 interrupts the task and does not run it again.
    const running = Effect.runFork(app.effect(job));
    while (app.requests.length < 4) await new Promise(resolve => setImmediate(resolve));
    await Effect.runPromise(Fiber.interrupt(running));
    hang = false;
    const stopped = [{ runId: 'run', saved: 3, reason: 'answer-lost', calls: steps - 3 + 1 }];
    const report = await app.read();
    assert.deepEqual([report.stopped, report.paused], [stopped, undefined]);
    if (trigger === 'the next completed run') {
      await app.work(app.addRun(2, small));
      assert.equal(app.requests.length, 5);
      assert.deepEqual((await app.read()).stopped, stopped);
    }
    await app.work(...app.resume(undefined, { resend: 'run' }));
    assert.equal(app.requests.length, steps + 1 + (trigger === 'the user' ? 0 : 1));
    assert.equal((await app.read()).stopped, undefined);
    assert.equal((await app.history({ runId: 'run' })).state, 'ready');
  });
}

test('stopped runs that no longer fit in the list are counted', async t => {
  let fail = true;
  const app = enabledFixture(t, { toolCount: 0, generate: (output: unknown, { rows: [row] }: { readonly rows: readonly { readonly statements?: unknown }[] }) => fail && row?.statements
    ? Effect.fail(new FeatureGenerationError({ code: 'provider', retryable: false })) : Effect.succeed(output) });
  await app.work(first);
  for (let ordinal = 2; ordinal <= 10; ordinal++) await app.work(app.addRun(ordinal, { tools: 0, repeats: 500 }));
  const { stopped, unlisted } = await app.read();
  assert.deepEqual([stopped.length, unlisted], [8, 2]);
  assert.ok(stopped.every(({ saved }: { readonly saved: number }) => saved > 0), 'runs with paid steps are counted too');
  assert.equal(stopped.at(-1).runId, 'run-10');
});

test('waiting runs with paid steps that no longer fit in the list are counted', async t => {
  const app = enabledFixture(t, { toolCount: 0 });
  for (let ordinal = 1; ordinal <= 10; ordinal++) {
    // Each run pays for one step before T3 refuses the next.
    Object.assign(app.policy, { code: 'daily-limit', after: app.requests.length + 1 });
    await app.work(ordinal === 1 ? first : app.addRun(ordinal, { tools: 0, repeats: 500 }));
  }
  assert.equal(app.requests.length, 10);
  const { runs, savedSteps, dropped } = await paused(app);
  assert.deepEqual([runs, savedSteps, dropped], [8, 8, 2]);
});

test('changed evidence ends a waiting run with a reason and never replaces the newer summary', async t => {
  const app = enabledFixture(t);
  Object.assign(app.policy, { code: 'daily-limit', after: 2 });
  await app.work(first);
  app.redact();
  allow(app);
  await app.work(app.addRun(2, small));
  assert.equal(app.requests.length, 3);
  const report = await app.read();
  assert.deepEqual([report.state, report.summary.runId, report.paused], ['ready', 'run-2', undefined]);
  assert.deepEqual(report.stopped, [{ runId: 'run', saved: 2, reason: 'sources-changed', calls: 16 }]);
});

test('waiting runs stay bounded, keep paid work and each take one click, newest first', async t => {
  const app = enabledFixture(t);
  Object.assign(app.policy, { code: 'background-off', after: 4 });
  await app.work(first);
  for (let ordinal = 2; ordinal <= 10; ordinal++) await app.work(app.addRun(ordinal, small));
  assert.equal(app.requests.length, 4);
  assert.deepEqual(await paused(app), { reason: 'background-off', resuming: false, runs: 8, savedSteps: 4, dropped: 2, nextCalls: 16 });
  allow(app);
  const finished: number[] = [];
  for (let left = 7; left >= 0; left--) {
    const before: number = app.requests.length;
    const { nextCalls } = await paused(app);
    await app.work(...app.resume());
    assert.equal(app.requests.length - before, left ? 1 : steps - 4);
    assert.ok(app.requests.length - before <= nextCalls);
    assert.equal((await paused(app))?.runs ?? 0, left);
    assert.equal((await app.read()).summary.runId, 'run-10', 'an older run never becomes the latest summary');
    finished.push(app.writes.at(-1)?.changes[0].value.ordinal);
  }
  assert.deepEqual(finished, [10, 9, 8, 7, 6, 5, 4, 1]);
  const drained = await app.read();
  assert.deepEqual([drained.paused.runs, drained.paused.dropped, drained.omittedSteps], [0, 2, undefined]);
  paidOnce(app);
  assert.deepEqual(published(app), finished);
  assert.equal(app.resume(), 'nothing-paused');
});

for (const count of [1, 3, 8]) for (const paid of [0, 4]) {
  test(`one completed run resumes one of ${count} waiting runs ${paid ? 'with' : 'without'} paid steps`, async t => {
    const app = enabledFixture(t);
    Object.assign(app.policy, { code: 'daily-limit', after: paid });
    // Newest first, so the run with paid steps is the last to wait.
    for (let ordinal = 1; ordinal <= count; ordinal++) await app.work(ordinal === count
      ? count === 1 ? first : app.addRun(ordinal) : ordinal === 1 ? { ...first, key: 'one' } : app.addRun(ordinal, small));
    console.log(JSON.stringify(await paused(app)));
    allow(app);
    const calls: number[] = [];
    for (let left: number = (await paused(app)).runs, ordinal = count + 1; left > 0; ordinal++) {
      const before = app.requests.length;
      const { nextCalls, runs } = await paused(app);
      assert.equal(runs, left);
      await app.work(app.addRun(ordinal, small));
      const used = app.requests.length - before;
      calls.push(used);
      assert.ok(used <= 1 + nextCalls, 'its own request and at most one resumed run');
      left = (await paused(app))?.runs ?? 0;
      assert.equal(left, runs - 1);
      assert.equal((await app.read()).summary.runId, 'run-' + ordinal);
    }
    console.log('calls per completed run: ' + calls);
    paidOnce(app);
    assert.equal(await paused(app), undefined);
    const ordinals = published(app);
    assert.deepEqual(ordinals, Array.from({ length: count * 2 }, (_, index) => count * 2 - index));
  });
}

test('the most calls one action can cause are fifteen for a click and thirty for a completed run', async t => {
  const large = { tools: 14, repeats: 720 };
  const app = enabledFixture(t, { toolCount: large.tools, textRepeats: large.repeats });
  Object.assign(app.policy, { code: 'background-off' });
  await app.work(first);
  for (const ordinal of [2, 3]) await app.work(app.addRun(ordinal, large));
  allow(app);
  await app.work(...app.resume());
  const click = app.requests.length;
  await app.work(app.addRun(4, large));
  const completed = app.requests.length - click;
  console.log(JSON.stringify({ click, completed }));
  assert.equal(click, 15);
  assert.equal(completed, 30);
  assert.equal((await paused(app)).runs, 1);
});

test('a lost answer keeps the finished steps, and only the user can request that step again', async t => {
  const app = enabledFixture(t, { generate: (output: unknown, { index }: Generated) => index === 4
    ? Effect.fail(new FeatureGenerationError({ code: 'stale', retryable: false })) : Effect.succeed(output) });
  Object.assign(app.policy, { code: 'daily-limit', after: 4 });
  await app.work(first);
  allow(app);
  await app.work(...app.resume());
  assert.equal(app.requests.length, 5);
  const lost = [{ runId: 'run', saved: 4, reason: 'answer-lost', calls: steps - 4 + 1 }];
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
  const app = enabledFixture(t, { generate: (output: unknown, { index }: Generated) => index === 4 || index === 5
    ? Effect.fail(new FeatureGenerationError({ code: 'deadline', retryable: true })) : Effect.succeed(output) });
  await app.work(first);
  await app.work(...app.resume(undefined, { resend: 'run' }));
  assert.equal(app.requests.length, 6);
  assert.deepEqual((await app.read()).stopped, [{ runId: 'run', saved: 4, reason: 'answer-lost', calls: steps - 4 + 1 }]);
  await app.work(...app.resume(undefined, { resend: 'run' }));
  assert.equal(app.requests.length, steps + 2);
  assert.equal((await app.read()).state, 'ready');
});

test('a run rolled back after its pause was lost is not offered', async t => {
  const app = enabledFixture(t);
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
  const app = enabledFixture(t, { generate: (output: unknown) => crash ? Effect.die('crashed') : Effect.succeed(output) });
  Object.assign(app.policy, { code: 'daily-limit' });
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

for (const trigger of ['the user', 'the next completed run']) {
  test(`a run whose first result T3 never accepts is shown until ${trigger} continues it`, async t => {
    const app = enabledFixture(t);
    let rejects = true;
    app.beforeSettlement(() => { if (rejects) throw stale(); });
    app.occupy(true);
    await app.work(first);
    app.occupy();
    assert.deepEqual([app.attempts.length, app.requests.length], [3, 0]);
    const report = await paused(app);
    assert.deepEqual(report, { reason: 'stalled', resuming: false, runs: 1, savedSteps: 0, dropped: 0, nextCalls: 16 });
    app.restart();
    assert.equal((await app.read()).next.runId, 'run');
    rejects = false;
    if (trigger === 'the user') await app.work(...app.resume(Date.parse(first.payload.completedAt) + 1_000));
    else await app.work(app.addRun(2, small));
    assert.equal(app.requests.length, steps + (trigger === 'the user' ? 0 : 1));
    paidOnce(app);
    assert.equal(await paused(app), undefined);
    assert.equal((await app.history({ runId: 'run', step: steps - 1 })).state, 'ready');
  });
}

/** Runs whose summaries fail on every attempt: T3 rejects each result, or the thread cannot be read. */
async function loseRuns(app: App, jobs: readonly Job[], unreadable = false) {
  const before = app.requests.length;
  for (const job of jobs) {
    if (unreadable) app.failReads(true);
    else {
      app.occupy(true);
      app.beforeSettlement(() => { throw stale(); });
    }
    await app.work(job);
    app.failReads(false);
    app.beforeSettlement(() => {});
    if (!unreadable) app.occupy();
  }
  assert.equal(app.requests.length, before);
}
/** Presses Continue until nothing waits. */
async function continueAll(app: App) {
  for (let click = 0; click < 12; click++) {
    const { runs, nextCalls } = await paused(app) ?? { runs: 0 };
    if (runs === 0) return;
    const before = app.requests.length;
    await app.work(...app.resume());
    assert.ok(app.requests.length - before <= nextCalls, 'a click stays within the number shown');
  }
  assert.fail('Continue must finish every waiting run');
}

for (const cause of ['whose results T3 never accepts', 'whose thread cannot be read']) {
  for (const count of [2, 3]) for (const trigger of ['the user', 'the next completed run']) {
    test(`${count} runs in a row ${cause} are all listed until ${trigger} continues them`, async t => {
      const app = enabledFixture(t);
      await loseRuns(app, [first, ...Array.from({ length: count - 1 }, (_, index) => app.addRun(index + 2, small))], cause.endsWith('read'));
      app.restart();
      const report = await paused(app);
      assert.deepEqual(report, { reason: 'stalled', resuming: false, runs: count, savedSteps: 0, dropped: 0, nextCalls: 16 });
      assert.equal((await app.read()).next.ordinal, count, 'the newest run is offered first');
      const next = trigger === 'the user' ? 0 : 1;
      if (next) await app.work(app.addRun(count + 1, small));
      await continueAll(app);
      assert.deepEqual(published(app), Array.from({ length: count + next }, (_, index) => count + next - index));
      paidOnce(app);
      assert.equal(app.requests.length, steps + count - 1 + next);
      assert.equal(await paused(app), undefined);
    });
  }
}

for (const moment of ['before it reads the thread', 'between two attempts', 'while it waits for its turn']) {
  test(`Stop during a new summary, ${moment}, leaves its run listed`, async t => {
    const { promise: answered, resolve: release } = Promise.withResolvers<void>();
    const app = enabledFixture(t, { generate: (output: unknown) => Effect.promise(() => answered).pipe(Effect.as(output)) });
    let earlier: ReturnType<App['execute']> | undefined;
    let job = first;
    if (moment === 'between two attempts') {
      app.occupy(true);
      app.beforeSettlement(() => { throw stale(); });
      await assert.rejects(app.execute(job, 1));
      app.beforeSettlement(() => {});
      app.occupy();
    } else {
      if (moment === 'while it waits for its turn') {
        earlier = app.execute(first);
        while (app.requests.length < 1) await new Promise(resolve => setImmediate(resolve));
        job = app.addRun(2, small);
      } else app.holdReads(true);
      const task = Effect.runFork(app.effect(job));
      await new Promise(resolve => setTimeout(resolve, 100));
      // T3 interrupts the task and does not run it again.
      await Effect.runPromise(Fiber.interrupt(task));
      app.holdReads(false);
    }
    release();
    await app.work(...(await earlier)?.jobs ?? []);
    const { paused: waiting, next } = await app.read();
    assert.deepEqual([waiting?.runs, next?.runId], [1, job.payload.runId]);
    await continueAll(app);
    assert.equal(published(app).length, earlier ? 2 : 1);
    paidOnce(app);
  });
}

for (const [name, paid] of [['a first request that was not sent', 0], ['a first answer whose result T3 rejected', 1]] as const) {
  for (const newer of ['nothing else', 'a newer run that is stopped too', 'a newer completed run']) {
    test(`Stop after ${name} leaves the run listed, with ${newer}`, async t => {
      let moves = !paid;
      const app = enabledFixture(t, { onWrite: ({ mutationId }: Commit) => {
        if (moves && mutationId.startsWith('reserve-')) { moves = false; app.advanceCore(); }
      } });
      if (paid) app.beforeSettlement(() => { throw stale(); });
      // Stop cancels the retry during the pause before it.
      const task = Effect.runFork(Effect.scoped(app.effect(first)));
      await new Promise(resolve => setTimeout(resolve, 200));
      await Effect.runPromise(Fiber.interrupt(task));
      app.beforeSettlement(() => {});
      assert.equal(app.requests.length, paid);
      if (newer === 'a newer run that is stopped too') await app.work(app.addRun(2, { ...small, status: 'interrupted' }));
      if (newer === 'a newer completed run') await app.work(app.addRun(2, small));
      else {
        const { runs, savedSteps } = await paused(app) ?? {};
        assert.deepEqual([runs, savedSteps], [1, paid]);
      }
      await continueAll(app);
      assert.ok(published(app).includes(1));
      assert.equal(app.requests.length, steps + (newer === 'a newer completed run' ? 1 : 0));
      paidOnce(app);
    });
  }
}

for (const outcome of ['goes on', 'is refused']) {
  test(`a retry after a restart that ${outcome} keeps the paid step of another active run`, async t => {
    let moves = true;
    const app = enabledFixture(t, { onWrite: ({ mutationId }: Commit) => {
      if (moves && mutationId.startsWith('reserve-')) { moves = false; app.advanceCore(); }
    } });
    // The newer run's task starts first. The server ends after its first step is reserved and before it is sent.
    const newer = app.addRun(2);
    const task = Effect.runFork(Effect.scoped(app.effect(newer)));
    await new Promise(resolve => setTimeout(resolve, 200));
    await Effect.runPromise(Fiber.interrupt(task));
    assert.equal(app.requests.length, 0);
    const { jobs } = await app.execute(first);
    assert.equal(runsOf(app).find(r => r.place === 'active')?.runId, 'run');
    if (outcome === 'is refused') Object.assign(app.policy, { code: 'daily-limit' });
    const { jobs: retried } = await app.execute({ ...newer, key: 'retried' }, 2);
    assert.equal((await paused(app))?.savedSteps ?? 0, outcome === 'goes on' ? 2 : 1, 'the panel counts the paid steps');
    allow(app);
    await app.work(...jobs, ...retried);
    await continueAll(app);
    assert.deepEqual(published(app), [2, 1]);
    assert.equal(app.requests.length, 2 * steps);
    paidOnce(app);
  });
}

for (const event of ['a busy thread', 'the user']) {
  test(`a waiting run whose paid answer T3 never recorded is not the first one ${event} leaves out`, async t => {
    const app = enabledFixture(t);
    Object.assign(app.policy, { code: 'background-off' });
    await app.work(first);
    allow(app);
    // The answer is saved, T3 rejects the result, and Stop cancels the retry.
    const [job] = app.resume();
    app.beforeSettlement(() => { throw stale(); });
    await assert.rejects(app.execute(job, 1));
    app.beforeSettlement(() => {});
    assert.equal(app.requests.length, 1);
    assert.equal((await paused(app)).savedSteps, 1, 'the panel counts it');
    app.occupy(true);
    const busy = event === 'a busy thread' ? 9 : 8;
    for (let ordinal = 2; ordinal <= busy; ordinal++) await app.work(app.addRun(ordinal, small));
    app.occupy();
    if (event === 'the user') await loseRuns(app, [app.addRun(9, small)]);
    const { runs, dropped, savedSteps } = await paused(app);
    assert.deepEqual([runs, dropped, savedSteps], [8, 1, 1]);
    await continueAll(app);
    assert.deepEqual(published(app), [9, 8, 7, 6, 5, 4, 3, 1], 'an unpaid run is left out instead');
    paidOnce(app);
  });
}

test('a run lost while others wait is listed with them', async t => {
  const app = enabledFixture(t);
  Object.assign(app.policy, { code: 'background-off' });
  await app.work(first, app.addRun(2, small));
  allow(app);
  await loseRuns(app, [app.addRun(3, small)]);
  const { reason, runs } = await paused(app);
  assert.deepEqual([reason, runs], ['stalled', 3]);
  await continueAll(app);
  assert.deepEqual(published(app), [3, 2, 1]);
  paidOnce(app);
});

test('a run lost behind a summary with paid steps hides neither', async t => {
  const app = enabledFixture(t);
  Object.assign(app.policy, { code: 'daily-limit', after: 4 });
  app.beforeSettlement(refusePause);
  await app.work(first);
  allow(app);
  app.restart();
  await loseRuns(app, [app.addRun(2, small)]);
  const { runs, savedSteps } = await paused(app);
  assert.deepEqual([runs, savedSteps], [2, 4]);
  await continueAll(app);
  assert.deepEqual(published(app), [2, 1]);
  paidOnce(app);
  assert.equal(app.requests.length, steps + 1);
});

for (const trigger of ['the user', 'the next completed run']) {
  test(`lost runs past the limit are counted, also after ${trigger} continues`, async t => {
    const app = enabledFixture(t, { toolCount: 0, textRepeats: 1 });
    await loseRuns(app, [first, ...Array.from({ length: 9 }, (_, index) => app.addRun(index + 2, small))]);
    const report = await paused(app);
    assert.deepEqual(report, { reason: 'stalled', resuming: false, runs: 8, savedSteps: 0, dropped: 2, nextCalls: 16 });
    assert.equal((await app.read()).next.ordinal, 10);
    if (trigger === 'the user') await app.work(...app.resume());
    else await app.work(app.addRun(11, small));
    const { runs, dropped } = await paused(app);
    // The active run has a separate slot. Neither ordering revives an evicted run.
    assert.deepEqual([runs, dropped], [7, 2]);
    await continueAll(app);
    assert.deepEqual(published(app), trigger === 'the user' ? [10, 9, 8, 7, 6, 5, 4, 3] : [11, 10, 9, 8, 7, 6, 5, 4, 3]);
  });
}

test('a last attempt that skips its run does not list it again after a newer result', async t => {
  const app = enabledFixture(t);
  await app.execute(app.addRun(2, { ...small, intent: 'steer' }), 3);
  assert.equal((await app.read()).latestRun.reason, 'no-verified-exchange');
  await app.work(app.addRun(3, small));
  assert.deepEqual([await paused(app), published(app)], [undefined, [3]]);
});

for (const order of ['before', 'after']) {
  test(`a run stopped during step 2, whose task starts ${order} step 3, pays for each step once`, async t => {
    const { promise: answered, resolve: release } = Promise.withResolvers<void>();
    const app = enabledFixture(t, { generate: (output: unknown, { index }: Generated) => index === 1 ? Effect.promise(() => answered).pipe(Effect.as(output)) : Effect.succeed(output) });
    const { jobs: [second] } = await app.execute();
    const running = app.execute(second);
    while (app.requests.length < 2) await new Promise(resolve => setImmediate(resolve));
    const stopped = app.addRun(2, { ...small, status: 'interrupted' });
    release();
    const { jobs: [third] } = await running;
    if (order === 'before') await app.work(stopped, third);
    else {
      const extra = app.execute(third);
      const late = assert.rejects(app.execute(stopped), { reason: 'stale' });
      const { jobs: [fourth] } = await extra;
      await late;
      await app.execute(stopped, 2);
      await app.work(fourth);
    }
    assert.equal(app.requests.length, order === 'before' ? 2 : 3, 'at most the step that had already started is sent');
    await continueAll(app);
    assert.equal(app.requests.length, steps);
    paidOnce(app);
    assert.equal((await app.read()).state, 'ready');
  });
}

test('a run T3 never accepted is not offered after the user withdraws and renews the opt-in', async t => {
  const app = enabledFixture(t);
  app.beforeSettlement(() => { throw stale(); });
  app.occupy(true);
  await app.work(first);
  app.occupy();
  assert.equal((await paused(app)).runs, 1);
  app.setState({ ...stateOf(app), enabledSince: new Date().toISOString() });
  assert.equal(await paused(app), undefined);
});

test('a last attempt that succeeds leaves no second report of its run', async t => {
  const app = enabledFixture(t);
  const { jobs } = await app.execute(first, 3);
  assert.equal((await paused(app)).runs, 1);
  await app.work(...jobs);
  assert.equal(app.requests.length, steps);
  assert.equal((await app.read()).state, 'ready');
  assert.equal(await paused(app), undefined);
});

test('a second request to continue is refused while one is running and allowed once it is lost', async t => {
  const app = enabledFixture(t);
  Object.assign(app.policy, { code: 'background-off' });
  await app.work(first);
  allow(app);
  const seconds = (count: number) => Date.now() - count * 1_000;
  assert.equal(app.resume(seconds(60)).length, 1);
  assert.equal(app.resume(seconds(31)), 'already-resuming');
  assert.deepEqual(await paused(app), { reason: 'stalled', resuming: false, runs: 1, savedSteps: 0, dropped: 0, nextCalls: 16 });
  const jobs = app.resume();
  assert.equal((await paused(app)).resuming, true);
  await app.work(...jobs);
  assert.equal(app.requests.length, steps);
});

test('a run that completes between steps waits so the older summary publishes first', async t => {
  const app = enabledFixture(t);
  const { jobs } = await app.execute();
  await app.work(...jobs, app.addRun(2, small));
  assert.equal(app.requests.length, steps + 1);
  paidOnce(app);
  assert.deepEqual(published(app), [2, 1]);
  assert.equal(await paused(app), undefined);
});

for (const trigger of ['the next completed run', 'the user']) {
  for (const [sent, failure] of [[1, 'commit'], [4, 'commit'], [steps - 1, 'commit'], [4, 'read']] as const) {
    test(`a pause lost to a failed ${failure} after ${sent} steps ends the task, and ${trigger} still continues`, async t => {
      const app = enabledFixture(t);
      Object.assign(app.policy, { code: 'daily-limit', after: sent });
      if (failure === 'read') app.policy.readsFailAfterRefusal = true;
      else app.beforeSettlement(refusePause);
      await app.work(first);
      assert.equal(app.attempts.length, sent + 1, 'T3 does not retry after a refusal');
      assert.equal(runsOf(app).find(r => r.place === 'waiting'), undefined);
      app.policy.readsFailAfterRefusal = false;
      app.beforeSettlement(() => {});
      app.restart();
      assert.deepEqual(await paused(app), { reason: 'stalled', resuming: false, runs: 1, savedSteps: sent, dropped: 0, nextCalls: sent === steps ? 0 : steps - sent + 1 });
      const { next } = await app.read();
      assert.deepEqual([next.runId, next.step], ['run', sent]);
      const run = stateOf(app).runs?.run;
      assert.ok(run);
      assert.equal('step' in run, false, 'progress belongs to the answer records');
      allow(app);
      if (trigger === 'the user') {
        await app.work(...app.resume());
      } else await app.work(app.addRun(2, small));
      assert.equal(app.requests.length, steps + (trigger === 'the user' ? 0 : 1));
      paidOnce(app);
      assert.equal((await app.history({ runId: 'run' })).state, 'ready');
      assert.equal(await paused(app), undefined);
    });
  }
}

test('a request to continue survives a write in another thread and never repeats a step', async t => {
  const app = enabledFixture(t);
  Object.assign(app.policy, { code: 'daily-limit', after: 5 });
  app.beforeSettlement(refusePause);
  await app.work(first);
  app.beforeSettlement(() => {});
  const { next: target, continuation } = await app.read();
  assert.equal(target.step, 5);
  app.otherWrite();
  const jobs = app.resume(undefined, { target, continuation });
  assert.equal(jobs.length, 1);
  assert.equal(app.requests.length, 5);
  allow(app);
  await app.work(...jobs);
  assert.equal(app.requests.length, steps);
  paidOnce(app);
  assert.equal((await app.read()).state, 'ready');
});
