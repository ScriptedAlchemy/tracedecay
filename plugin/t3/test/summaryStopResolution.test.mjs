import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import { enabledFixture, first, small } from './summaryWorkflowFixture.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));
const anyTarget = { runId: 'run', ordinal: 1, completedAt: first.payload.completedAt, step: 0, stamp: '0'.repeat(64), revision: '0'.repeat(64) };

// The panel still shows an older run, and Stop lands while T3 runs the settlement task of a
// failed run. That task never records a summary run, so nothing can be continued or dismissed.
test('Stop during a task that has no summary run leaves automatic summaries resumable', async t => {
  const app = enabledFixture(t, { toolCount: 0 });
  await app.work(first);
  assert.equal(app.state().publication.runId, 'run');
  const failed = app.addRun(2, { ...small, status: 'failed' });
  let release;
  app.beforeAccept(Effect.promise(() => new Promise(resolve => { release = resolve; })));
  const running = Effect.runFork(Effect.scoped(app.effect(failed)));
  t.after(() => Effect.runPromise(Fiber.interrupt(running)));
  while (!release) await tick();
  const view = await app.read();
  const stopped = app.resume(undefined, { action: 'stop', target: anyTarget, continuation: view.continuation ?? { key: '0'.repeat(64) } });
  assert.ok(Array.isArray(stopped), `Stop refused: ${stopped}`);
  // T3's work.cancel interrupts the settlement task.
  await Effect.runPromise(Fiber.interrupt(running));
  app.beforeAccept(Effect.void);
  app.restart();
  const report = await app.read();
  const actionable = [...(report.dismissible ?? []), ...(report.next ? [report.next] : [])].map(run => run.runId);
  assert.ok(report.suspended, 'automatic summaries are paused');
  assert.ok(!report.suspended.held || actionable.includes(report.suspended.runId),
    `held by ${report.suspended.runId}, which the panel cannot continue or dismiss (actionable: ${JSON.stringify(actionable)})`);
});

// The user interrupts the agent while run 1 summarises between two steps, then presses Stop.
// Stop names the interrupted run, which never gets a summary record.
test('Stop pressed while an interrupted turn settles can be resolved by acting on the runs the panel lists', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(first.payload.completedAt) + 61_000 });
  const app = enabledFixture(t, { toolCount: 4, textRepeats: 400 });
  const [queued] = (await app.execute(first)).jobs;
  assert.ok(queued, 'run 1 has more steps');
  // The panel was rendered while run 1 was between steps.
  const view = await app.read();
  assert.equal(view.current?.runId, 'run', 'the panel offers Stop for run 1');
  const interrupted = app.addRun(2, { ...small, status: 'interrupted' });
  let release;
  app.beforeAccept(Effect.promise(() => new Promise(resolve => { release = resolve; })));
  const running = Effect.runFork(Effect.scoped(app.effect(interrupted)));
  t.after(() => Effect.runPromise(Fiber.interrupt(running)));
  while (!release) await tick();
  assert.ok(Array.isArray(app.resume(undefined, { action: 'stop', target: view.current, continuation: view.continuation })));
  await Effect.runPromise(Fiber.interrupt(running));
  app.beforeAccept(Effect.void);
  const stopped = await app.read();
  // Resolve every run the panel lists: continue run 1 to its end.
  assert.equal(stopped.next?.runId, 'run');
  await app.work(...app.resume(undefined, { target: stopped.next, continuation: stopped.continuation }));
  assert.equal(app.state().publication.runId, 'run');
  const after = await app.read();
  assert.equal(after.next, undefined);
  assert.deepEqual(after.dismissible ?? [], []);
  assert.equal(after.suspended?.held, false,
    `nothing is listed, but "Resume automatic summaries" stays hidden: suspended=${JSON.stringify(after.suspended)}`);
});

const permutations = items => items.length <= 1 ? [items]
  : items.flatMap((item, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map(rest => [item, ...rest]));

// Quick clicks in every order, each window either stale (one read before all clicks) or fresh.
for (const fresh of [false, true]) for (const order of permutations(['stop', 'continue', 'dismiss', 'automatic'])) {
  test(`${fresh ? 'fresh' : 'stale'} clicks ${order.join(' → ')} never spend without a click or resurrect a dismissal`, async t => {
    const app = enabledFixture(t, { toolCount: 0 });
    Object.assign(app.policy, { code: 'daily-limit', after: 1 });
    await app.work(first);
    app.policy.code = undefined;
    const stale = await app.read();
    const jobs = [];
    const done = {};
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
    if (done.dismiss) assert.notEqual(app.state().publication?.runId, 'run', 'a dismissed run was summarised');
    if (report.suspended) {
      assert.ok(!(done.continue && done.automatic) || sent <= 2, `sent ${sent}`);
      const actionable = [...(report.dismissible ?? []), ...(report.next ? [report.next] : [])].map(run => run.runId);
      assert.ok(!report.suspended.held || actionable.includes(report.suspended.runId) ||
        (report.paused?.runs ?? 0) + (report.stopped?.length ?? 0) > 0, `stuck: ${JSON.stringify(report.suspended)}`);
      assert.equal(app.state().publication?.runId === 'run-2', false, 'run 2 was summarised while stopped');
    }
    t.diagnostic(JSON.stringify({ done, sent, suspended: report.suspended, publication: app.state().publication?.runId }));
  });
}
