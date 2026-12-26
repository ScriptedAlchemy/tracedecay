import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from '@rstest/core';
import { FeatureGenerationError } from '@t3tools/plugin-api/feature-generation';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import type { HostedSummaryState } from '../../src/lcm/hostedDefinition.ts';
import { enabledFixture, first, small } from '../summaryWorkflowFixture.mjs';

type App = ReturnType<typeof enabledFixture>;
const stateOf = (app: App): typeof HostedSummaryState.Type => app.state();
type Generated = { readonly index: number };

// T3 keeps one commit receipt per (task, mutationId) across attempts of a task, so a same-task retry cannot
// re-reserve a step. These cases move the thread after the reservation commits and before the send: the
// first attempt writes `not-dispatched`, T3's ledger refuses the retry, and a new task must send the step.
for (const receipts of [false, true]) for (const multiStep of [false, true]) {
  test(`a step not sent after its reservation stays summarized or visible (${multiStep ? 'workflow' : 'single request'}, receipts ${receipts})`, async t => {
    let moved = false;
    const app = enabledFixture(t, { toolCount: small.tools, textRepeats: small.repeats, receipts, onWrite: ({ mutationId }: { readonly mutationId: string }) => {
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

// A user can pay for an older run and hit the daily limit on the very next step.
test('a run the user just paid to resend is not dropped by the action that paid for it', async t => {
  let lose = true;
  const app = enabledFixture(t, { toolCount: 0, generate: (output: unknown, { index }: Generated) => lose && index === 1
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
  assert.ok(stateOf(app).runs?.run, `the resent run was evicted: ${JSON.stringify({ paused: report.paused, omittedSteps: report.omittedSteps })}`);
});

test('Stop of a running paid chain is not refused by another thread committing to the project', async t => {
  let hang = true;
  const app = enabledFixture(t, { generate: (output: unknown, { index }: Generated) => index === 3 && hang ? Effect.never : Effect.succeed(output) });
  let job = first;
  while (app.requests.length < 3) [job] = (await app.execute(job)).jobs;
  const running = Effect.runFork(app.effect(job));
  t.onTestFinished(() => Effect.runPromise(Fiber.interrupt(running)));
  while (app.requests.length < 4) await new Promise(resolve => setImmediate(resolve));
  const report = await app.read();
  assert.equal(report.current?.runId, 'run', 'the panel offers Stop');
  app.otherWrite(); // another thread of this project saves a step
  const stopped = app.resume(undefined, { action: 'stop', target: report.current, continuation: report.continuation });
  hang = false;
  assert.ok(Array.isArray(stopped), `Stop was refused: ${stopped}`);
});

for (const kind of ['branch', 'worktree']) test('a deleted ' + kind + ' keeps a pause and its verified step readable', async t => {
  const root = mkdtempSync(join(tmpdir(), 'summary-checkout-'));
  t.onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const workspaceRoot = join(root, 'repo');
  const git = (...args: string[]) => execFileSync('git', args, {
    cwd: root, env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1' }, stdio: 'pipe',
  });
  git('init', '-b', 'main', workspaceRoot);
  git('-C', workspaceRoot, '-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '--allow-empty', '-m', 'initial');
  const tree = join(root, 'linked');
  if (kind === 'branch') git('-C', workspaceRoot, 'switch', '-c', 'other');
  else git('-C', workspaceRoot, 'worktree', 'add', '-b', 'other', tree);
  const app = enabledFixture(t, { toolCount: 0 });
  app.checkout({ workspaceRoot, branch: 'other', cwd: kind === 'branch' ? workspaceRoot : tree,
    worktreePath: kind === 'branch' ? null : tree });
  Object.assign(app.policy, { code: 'daily-limit', after: 1 });
  await app.work(first);
  if (kind === 'branch') git('-C', workspaceRoot, 'switch', 'main');
  app.checkout({ workspaceRoot, branch: 'main', cwd: workspaceRoot });
  assert.equal((await app.read()).paused.reason, 'checkout-changed');
  if (kind === 'branch') git('-C', workspaceRoot, 'branch', '-d', 'other');
  else git('-C', workspaceRoot, 'worktree', 'remove', tree);
  app.restart();
  const report = await app.read();
  assert.equal(report.stopped, undefined);
  assert.equal(report.paused.reason, 'checkout-changed');
  assert.equal(report.paused.savedSteps, 1);
  assert.equal(report.dismissible[0].checkout, report.paused.checkout);
  assert.equal(report.dismissible[0].confirm, true);
  const before = await app.history({ runId: 'run', step: 0 });
  assert.equal(before.state, 'saved-step');
  assert.deepEqual(before.step.statements, app.records().find(row => row.status === 'summary-step').output.statements);
  app.rewriteLastAnswer();
  assert.equal((await app.history({ runId: 'run', step: 0 })).state, 'unavailable');
  assert.equal(app.requests.length, 1);
});

test('a damaged index is reconstructed without losing an unaccepted paid answer', async t => {
  const app = enabledFixture(t, { toolCount: 0 });
  app.beforeSettlement(() => { throw Error('stop before settlement'); });
  await assert.rejects(app.execute(first));
  app.beforeSettlement(() => {});
  const index = app.rows().find(([key]) => key.startsWith('latest-attempt/'));
  assert.ok(index);
  app.put(index[0], { status: 'latest-attempt', broken: true });
  app.restart();
  assert.equal((await app.read()).paused.savedSteps, 1);
  await app.work(app.addRun(2, small));
  const report = await app.read();
  if (report.next) await app.work(...app.resume());
  assert.equal((await app.history({ runId: 'run', step: 0 })).state, 'ready');
  assert.equal(app.requests.length, 4);
});

test('when every slot is paid the just-resumed older run survives and the oldest other paid run is counted', async t => {
  const app = enabledFixture(t, { toolCount: 0, generate: (answer: unknown, { index }: Generated) => index === 1
    ? Effect.fail(new FeatureGenerationError({ code: 'provider', retryable: false })) : Effect.succeed(answer) });
  await app.work(first);
  for (let ordinal = 2; ordinal <= 9; ordinal++) {
    Object.assign(app.policy, { code: 'daily-limit', after: app.requests.length + 1 });
    await app.work(app.addRun(ordinal, { tools: 0, repeats: 500 }));
  }
  assert.equal((await app.read()).paused.savedSteps, 8);
  app.policy.after = app.requests.length + 1;
  await app.work(...app.resume(undefined, { resend: 'run' }));
  const view = await app.read();
  assert.deepEqual([view.paused.runs, view.paused.savedSteps, view.paused.dropped, view.omittedSteps], [8, 9, 1, 1]);
  assert.equal(stateOf(app).runs?.run?.place, 'waiting');
  assert.equal(stateOf(app).runs?.['run-2'], undefined);
});
