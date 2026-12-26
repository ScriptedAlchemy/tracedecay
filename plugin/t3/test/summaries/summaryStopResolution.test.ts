import assert from 'node:assert/strict';
import { rs, test } from '@rstest/core';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import type { HostedSummaryState } from '../../src/lcm/hostedDefinition.ts';
import { enabledFixture, first, small } from '../summaryWorkflowFixture.mjs';

type App = ReturnType<typeof enabledFixture>;
const stateOf = (app: App): typeof HostedSummaryState.Type => app.state();
type Named = { readonly runId: string };

const tick = () => new Promise(resolve => setImmediate(resolve));
const anyTarget = { runId: 'run', ordinal: 1, completedAt: first.payload.completedAt, step: 0, stamp: '0'.repeat(64), revision: '0'.repeat(64) };

// The panel still shows an older run, and Stop lands while T3 runs the settlement task of a
// failed run. That task never records a summary run, so nothing can be continued or dismissed.
test('Stop during a task that has no summary run leaves automatic summaries resumable', async t => {
  const app = enabledFixture(t, { toolCount: 0 });
  await app.work(first);
  assert.equal(stateOf(app).publication?.runId, 'run');
  const failed = app.addRun(2, { ...small, status: 'failed' });
  let release: (() => void) | undefined;
  app.beforeAccept(Effect.promise(() => new Promise<void>(resolve => { release = resolve; })));
  const running = Effect.runFork(Effect.scoped(app.effect(failed)));
  t.onTestFinished(() => Effect.runPromise(Fiber.interrupt(running)));
  while (!release) await tick();
  const view = await app.read();
  const stopped = app.resume(undefined, { action: 'stop', target: anyTarget, continuation: view.continuation ?? { key: '0'.repeat(64) } });
  assert.ok(Array.isArray(stopped), `Stop refused: ${stopped}`);
  // T3's work.cancel interrupts the settlement task.
  await Effect.runPromise(Fiber.interrupt(running));
  app.beforeAccept(Effect.void);
  app.restart();
  const report = await app.read();
  const actionable = [...(report.dismissible ?? []), ...(report.next ? [report.next] : [])].map((run: Named) => run.runId);
  assert.ok(report.suspended, 'automatic summaries are paused');
  assert.ok(!report.suspended.held || actionable.includes(report.suspended.runId),
    `held by ${report.suspended.runId}, which the panel cannot continue or dismiss (actionable: ${JSON.stringify(actionable)})`);
});

// The user interrupts the agent while run 1 summarises between two steps, then presses Stop.
// Stop names the interrupted run, which never gets a summary record.
test('Stop pressed while an interrupted turn settles can be resolved by acting on the runs the panel lists', async t => {
  rs.useFakeTimers({ toFake: ['Date'], now: Date.parse(first.payload.completedAt) + 61_000 });
  t.onTestFinished(() => { rs.useRealTimers(); });
  const app = enabledFixture(t, { toolCount: 4, textRepeats: 400 });
  const [queued] = (await app.execute(first)).jobs;
  assert.ok(queued, 'run 1 has more steps');
  // The panel was rendered while run 1 was between steps.
  const view = await app.read();
  assert.equal(view.current?.runId, 'run', 'the panel offers Stop for run 1');
  const interrupted = app.addRun(2, { ...small, status: 'interrupted' });
  let release: (() => void) | undefined;
  app.beforeAccept(Effect.promise(() => new Promise<void>(resolve => { release = resolve; })));
  const running = Effect.runFork(Effect.scoped(app.effect(interrupted)));
  t.onTestFinished(() => Effect.runPromise(Fiber.interrupt(running)));
  while (!release) await tick();
  assert.ok(Array.isArray(app.resume(undefined, { action: 'stop', target: view.current, continuation: view.continuation })));
  await Effect.runPromise(Fiber.interrupt(running));
  app.beforeAccept(Effect.void);
  const stopped = await app.read();
  // Resolve every run the panel lists: continue run 1 to its end.
  assert.equal(stopped.next?.runId, 'run');
  await app.work(...app.resume(undefined, { target: stopped.next, continuation: stopped.continuation }));
  assert.equal(stateOf(app).publication?.runId, 'run');
  const after = await app.read();
  assert.equal(after.next, undefined);
  assert.deepEqual(after.dismissible ?? [], []);
  assert.equal(after.suspended?.held, false,
    `nothing is listed, but "Resume automatic summaries" stays hidden: suspended=${JSON.stringify(after.suspended)}`);
});

const permutations = <Item>(items: readonly Item[]): (readonly Item[])[] => items.length <= 1 ? [items]
  : items.flatMap((item, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map(rest => [item, ...rest]));

// Quick clicks in every order, each window either stale (one read before all clicks) or fresh.
for (const fresh of [false, true]) for (const order of permutations(['stop', 'continue', 'dismiss', 'automatic'] as const)) {
  test(`${fresh ? 'fresh' : 'stale'} clicks ${order.join(' → ')} never spend without a click or resurrect a dismissal`, async t => {
    const app = enabledFixture(t, { toolCount: 0 });
    Object.assign(app.policy, { code: 'daily-limit', after: 1 });
    await app.work(first);
    app.policy.code = undefined;
    const stale = await app.read();
    const jobs = [];
    const done: { -readonly [Action in typeof order[number]]?: true } = {};
    for (const action of order) {
      const view = fresh ? await app.read() : stale;
      const target = action === 'stop' ? view.current ?? view.next ?? stale.next : action === 'continue' ? view.next
        : action === 'dismiss' ? view.dismissible?.[0] : view.suspended;
      if (!target) continue;
      const result = app.resume(undefined, { action, target, continuation: view.continuation ?? stale.continuation, confirmed: true });
      if (Array.isArray(result)) { done[action] = true; jobs.push(...result); }
    }
    await app.work(...jobs);
    // Later completions with no click.
    await app.work(app.addRun(2, small));
    const report = await app.read();
    const sent = app.requests.length - 1;
    if (done.dismiss) assert.notEqual(stateOf(app).publication?.runId, 'run', 'a dismissed run was summarised');
    if (report.suspended) {
      assert.ok(!(done.continue && done.automatic) || sent <= 2, `sent ${sent}`);
      const actionable = [...(report.dismissible ?? []), ...(report.next ? [report.next] : [])].map((run: Named) => run.runId);
      assert.ok(!report.suspended.held || actionable.includes(report.suspended.runId) ||
        (report.paused?.runs ?? 0) + (report.stopped?.length ?? 0) > 0, `stuck: ${JSON.stringify(report.suspended)}`);
      assert.equal(stateOf(app).publication?.runId === 'run-2', false, 'run 2 was summarised while stopped');
    }
    console.log(JSON.stringify({ done, sent, suspended: report.suspended, publication: stateOf(app).publication?.runId }));
  });
}

test('Stop names a verified first summary before settlement, even from a stale panel', async t => {
  const app = enabledFixture(t, { toolCount: 0 });
  let atCommit = false;
  app.beforeAccept(Effect.sync(() => { atCommit = true; }).pipe(Effect.andThen(Effect.never)));
  const running = Effect.runFork(Effect.scoped(app.effect(first)));
  t.onTestFinished(() => Effect.runPromise(Fiber.interrupt(running)));
  while (!atCommit) await tick();
  assert.equal(stateOf(app).runs, undefined);
  const { continuation } = await app.read();
  const stale = { ...anyTarget, runId: 'previous' };
  assert.deepEqual(app.resume(undefined, { action: 'stop', target: stale, continuation }), []);
  await Effect.runPromise(Fiber.interrupt(running));
  app.restart();
  const view = await app.read();
  assert.equal(view.suspended.runId, 'run');
  assert.equal(view.next.runId, 'run');
  assert.equal(view.paused.savedSteps, 1);
  assert.equal(app.resume(undefined, { action: 'automatic', target: view.suspended, continuation }), 'stale-view');
  assert.deepEqual(app.resume(undefined, { action: 'dismiss', target: view.dismissible[0], continuation, confirmed: true }), []);
  const after = await app.read();
  assert.equal(after.suspended.held, false);
  assert.deepEqual(app.resume(undefined, { action: 'automatic', target: after.suspended, continuation }), []);
  assert.equal(app.requests.length, 1);
});

test('an obsolete Stop label cannot hold a thread with or without other waiting work', async t => {
  const app = enabledFixture(t, { toolCount: 0 });
  Object.assign(app.policy, { code: 'daily-limit', after: 1 });
  await app.work(first);
  const { enabledSince, ...state } = stateOf(app);
  for (const runs of [state.runs, {}]) {
    app.setState({ ...state, runs, suspended: { since: enabledSince, runId: 'interrupted', revision: 1 } });
    const { suspended, continuation } = await app.read();
    assert.equal(suspended.runId, undefined);
    assert.equal(suspended.held, false);
    assert.deepEqual(app.resume(undefined, { action: 'automatic', target: suspended, continuation }), []);
  }
  assert.equal(app.requests.length, 1);
});

test('Dismiss cannot change the thread while another task is settling', async t => {
  const app = enabledFixture(t, { toolCount: 0 });
  Object.assign(app.policy, { code: 'daily-limit', after: 1 });
  await app.work(first);
  const { dismissible: [target], continuation } = await app.read();
  let atCommit = false;
  app.beforeAccept(Effect.sync(() => { atCommit = true; }).pipe(Effect.andThen(Effect.never)));
  const failed = app.addRun(2, { ...small, status: 'failed' });
  const running = Effect.runFork(Effect.scoped(app.effect(failed)));
  t.onTestFinished(() => Effect.runPromise(Fiber.interrupt(running)));
  while (!atCommit) await tick();
  assert.equal(app.resume(undefined, { action: 'dismiss', target, continuation, confirmed: true }), 'already-resuming');
  assert.equal((await app.read()).paused.savedSteps, 1);
});

test('a dismissed first step never returns from an unconsumed start record', async t => {
  const app = enabledFixture(t, { toolCount: 0 });
  app.beforeSettlement(() => { throw Error('lost settlement'); });
  await assert.rejects(app.execute(first), /lost settlement/);
  const { dismissible: [target], continuation } = await app.read();
  const dismiss = { action: 'dismiss', continuation };
  assert.equal(target.saved, 1);
  assert.equal(app.resume(undefined, { ...dismiss, target: { ...target, confirm: false, saved: 0 } }), 'stale-view');
  assert.deepEqual(app.resume(undefined, { ...dismiss, target, confirmed: true }), []);
  app.restart();
  assert.equal((await app.read()).dismissible, undefined);
  assert.equal(app.requests.length, 1);
});

test('a confirmed dismissal of an unreadable reservation cannot overwrite a published summary', async t => {
  const app = enabledFixture(t, { toolCount: 0 });
  Object.assign(app.policy, { code: 'daily-limit', after: 1 });
  await app.work(first);
  const reservation = app.rows().find(([, value]) => value.status === 'reserved');
  assert.ok(reservation);
  const [key] = reservation;
  app.put(key, { broken: true });
  const { continuation, dismissible: [target] } = await app.read();
  assert.equal(target.unreadable, true);
  // A different release restored the publication pointer without changing
  // the damaged row or the paused entry on which the window's stamp depends.
  const pointer = { runId: target.runId, ordinal: target.ordinal, revision: 'b'.repeat(64) };
  const state = stateOf(app);
  for (const publication of [{ publication: pointer }, { previousPublications: [pointer] }]) {
    app.setState({ ...state, ...publication });
    assert.equal(app.resume(undefined, { action: 'dismiss', target, continuation, confirmed: true }), 'stale-view');
    assert.ok(stateOf(app).runs?.run);
    assert.deepEqual(app.rows().find(([id]) => id === key)?.[1], { broken: true });
  }
});

test('Continue while suspended gives exactly the named turn a ticket and no handoff', async t => {
  const app = enabledFixture(t, { toolCount: 0, textRepeats: 1 });
  Object.assign(app.policy, { code: 'daily-limit', after: 0 });
  await app.work(first, app.addRun(2, small), app.addRun(3, small));
  const { next, continuation } = await app.read();
  assert.equal(next.ordinal, 3);
  const [cancelled] = app.resume(undefined, { target: next, continuation });
  assert.deepEqual(app.resume(undefined, { action: 'stop', target: next, continuation }), []);
  app.restart();
  app.policy.code = undefined;
  await app.work(cancelled);
  const parked = await app.read();
  assert.equal(parked.next.runId, next.runId);
  assert.equal(parked.paused.runs, 3);
  const [chosen] = app.resume(undefined, { target: parked.next, continuation });
  assert.equal(chosen.payload.runId, next.runId);
  const plan = await app.execute(chosen);
  assert.deepEqual(plan.jobs, [], 'a click cannot queue another summary');
  assert.equal(plan.state.publication.runId, next.runId);
  const after = await app.read();
  assert.equal(after.suspended.held, false);
  assert.equal(after.paused.runs, 2);
  assert.equal(app.requests.length, 1);
});

test('Stop before an authorized resend keeps its second-charge warning until a fresh choice', async t => {
  const app = enabledFixture(t, { toolCount: 0, textRepeats: 1, generate: () => Effect.succeed({ statements: [] }) });
  await app.work(first);
  const initial = await app.read();
  assert.equal(initial.stopped[0].reason, 'answer-unusable');
  const [retry] = app.resume(undefined, { resend: 'run' });
  assert.deepEqual(app.resume(undefined, { action: 'stop', target: initial.choices[0], continuation: initial.continuation }), []);
  app.restart();
  await app.work(retry, app.addRun(2, small));
  const stopped = await app.read();
  assert.equal(stopped.stopped?.[0]?.reason, 'answer-unusable');
  assert.equal(stopped.next, undefined);
  assert.equal(stopped.dismissible[0].confirm, true);
  assert.equal(app.requests.length, 1);
});

// A run named by Stop whose in-flight step may have been charged keeps automatic summaries held until
// the user resolves it, even after another explicit Continue commits the projection.
test('a stopped run whose answer was lost keeps Resume automatic summaries unavailable until resolved', async t => {
  const hang = { value: true };
  const app = enabledFixture(t, { toolCount: 4, textRepeats: 400,
    generate: (output: unknown, { index }: { readonly index: number }) => index === 1 && hang.value ? Effect.never : Effect.succeed(output) });
  const [job] = (await app.execute(first)).jobs;
  assert.ok(job, 'run 1 has a second step');
  await app.work(app.addRun(2, small));
  const running = Effect.runFork(Effect.scoped(app.effect(job)));
  t.onTestFinished(() => Effect.runPromise(Fiber.interrupt(running)));
  while (app.requests.length < 2) await tick();
  const view = await app.read();
  assert.equal(view.current?.runId, 'run');
  assert.ok(Array.isArray(app.resume(undefined, { action: 'stop', target: view.current, continuation: view.continuation })));
  // T3's work.cancel interrupts the request already under way; its answer is lost.
  hang.value = false;
  await Effect.runPromise(Fiber.interrupt(running));
  const sent = app.requests.length;
  const stopped = await app.read();
  assert.equal(stopped.suspended?.runId, 'run');
  assert.equal(stopped.next?.runId, 'run-2');
  // The user continues the other waiting run. Its task commits run 1 as possibly charged.
  await app.work(...app.resume(undefined, { target: stopped.next, continuation: stopped.continuation }));
  assert.equal(stateOf(app).runs?.run?.place, 'stopped', JSON.stringify(stateOf(app).runs));
  const after = await app.read();
  assert.ok(after.stopped?.some((run: Named & { readonly reason: string }) => run.runId === 'run' && run.reason === 'answer-lost'));
  assert.equal(after.suspended?.held, true, 'the stopped run still needs a decision');
  assert.notDeepEqual(app.resume(undefined, { action: 'automatic', target: after.suspended, continuation: after.continuation }), [],
    'automatic summaries cannot be re-enabled past an unresolved stopped run');
  assert.ok(app.requests.length > sent, 'run 2 was summarised on request');
});
