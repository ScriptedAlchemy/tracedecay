import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FeatureGenerationError } from '@t3tools/plugin-api/feature-generation';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import { enabledFixture, first, small } from './summaryWorkflowFixture.mjs';

// T3 keeps one commit receipt per (task, mutationId) across attempts of a task, so a same-task retry cannot
// re-reserve a step. These cases move the thread after the reservation commits and before the send: the
// first attempt writes `not-dispatched`, T3's ledger refuses the retry, and a new task must send the step.
for (const receipts of [false, true]) for (const multiStep of [false, true]) {
  test(`a step not sent after its reservation stays summarized or visible (${multiStep ? 'workflow' : 'single request'}, receipts ${receipts})`, async t => {
    let moved = false;
    const app = enabledFixture(t, { toolCount: small.tools, textRepeats: small.repeats, receipts, onWrite: ({ mutationId }) => {
      if (!moved && mutationId.startsWith('reserve-')) { moved = true; app.advanceCore(); }
    } });
    if (!multiStep) app.configure(true, false);
    await app.work(first);
    assert.ok(moved, 'the reservation committed');
    const report = await app.read();
    const visible = report.state === 'ready' || report.paused || report.stopped?.length || report.latestRun;
    assert.ok(app.requests.length === 1 || visible, `run silently dropped: ${JSON.stringify({ requests: app.requests.length, report })}`);
    // Nothing was sent, so the panel must not warn about a possible charge.
    assert.ok(!['interrupted', 'no-publication'].includes(report.generationIssue), JSON.stringify(report));
  });
}

// Retention is oldest-first. A run the user just explicitly paid to resend can be the oldest entry, so the
// same action that spent the money also drops the run and its saved answers, which are still readable.
test('a run the user just paid to resend is not dropped by the action that paid for it', async t => {
  let lose = true;
  const app = enabledFixture(t, { toolCount: 0, generate: (output, { index }) => lose && index === 1
    ? Effect.fail(new FeatureGenerationError({ code: 'provider', retryable: false })) : Effect.succeed(output) });
  await app.work(first);
  assert.equal((await app.read()).stopped?.[0]?.reason, 'answer-lost');
  lose = false;
  Object.assign(app.policy, { code: 'daily-limit', after: 0 });
  for (let ordinal = 2; ordinal <= 9; ordinal++) await app.work(app.addRun(ordinal, small));
  assert.equal((await app.read()).paused?.runs, 8);
  app.policy.code = undefined;
  const [resend] = app.resume(undefined, { resend: 'run' });
  const before = app.requests.length;
  const { jobs } = await app.execute(resend);
  assert.equal(app.requests.length, before + 1, 'the consented resend was sent and saved');
  Object.assign(app.policy, { code: 'daily-limit', after: app.requests.length });
  await app.work(...jobs);
  const report = await app.read();
  assert.ok(app.state().runs?.run, `the resent run was evicted: ${JSON.stringify({ paused: report.paused, omittedSteps: report.omittedSteps })}`);
});

// Stop only reduces spending, but it carries the same collection fence as Continue. Every thread in the
// project shares that revision, so any other thread's summary commit refuses the user's Stop.
test('Stop of a running paid chain is not refused by another thread committing to the project', async t => {
  let hang = true;
  const app = enabledFixture(t, { generate: (output, { index }) => index === 3 && hang ? Effect.never : Effect.succeed(output) });
  let job = first;
  while (app.requests.length < 3) [job] = (await app.execute(job)).jobs;
  const running = Effect.runFork(app.effect(job));
  t.after(() => Effect.runPromise(Fiber.interrupt(running)));
  while (app.requests.length < 4) await new Promise(resolve => setImmediate(resolve));
  const report = await app.read();
  assert.equal(report.current?.runId, 'run', 'the panel offers Stop');
  app.otherWrite(); // another thread of this project saves a step
  const stopped = app.resume(undefined, { action: 'stop', target: report.current, continuation: report.continuation });
  hang = false;
  assert.ok(Array.isArray(stopped), `Stop was refused: ${stopped}`);
});
