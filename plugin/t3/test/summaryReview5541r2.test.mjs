import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import { enabledFixture, first, small } from './summaryWorkflowFixture.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));

/** Runs `first` until its second step is being generated, then returns the open panel and the hung fiber. */
async function stopDuringSecondStep(t, app, hang) {
  const [job] = (await app.execute(first)).jobs;
  assert.ok(job, 'the first run has more steps');
  const running = Effect.runFork(app.effect(job));
  t.after(() => Effect.runPromise(Fiber.interrupt(running)));
  while (app.requests.length < 2) await tick();
  const report = await app.read();
  assert.equal(report.current?.runId, 'run', 'the panel offers Stop');
  const stopped = app.resume(undefined, { action: 'stop', target: report.current, continuation: report.continuation });
  assert.ok(Array.isArray(stopped), `Stop refused: ${stopped}`);
  // T3's work.cancel interrupts the in-flight task.
  hang.value = false;
  await Effect.runPromise(Fiber.interrupt(running));
  return report;
}

// Item 1: after Stop, nothing more may be sent for the stopped run without a click.
test('a stopped run is not resumed by the next run that finishes', async t => {
  const hang = { value: true };
  const app = enabledFixture(t, { toolCount: 4, textRepeats: 400,
    generate: (output, { index }) => index === 1 && hang.value ? Effect.never : Effect.succeed(output) });
  await stopDuringSecondStep(t, app, hang);
  assert.equal(app.state().runs?.run?.place, 'waiting');
  const runSteps = () => app.attempts.filter(({ runId }) => runId === 'run').length;
  const before = runSteps();
  const sent = app.requests.length;
  // The user keeps working and a later turn completes.
  await app.work(app.addRun(2, small));
  assert.equal(runSteps(), before,
    `the stopped run was started again without a click: attempts ${JSON.stringify(app.attempts)}, requests ${sent} -> ${app.requests.length}`);
});

// Same, but Stop lands between two steps: the next task is queued and nothing is in flight.
// Within 30 s of activation the panel shows this run as `current` and offers Stop for it.
test('a run stopped between two steps is not resumed by the next run that finishes', async t => {
  const app = enabledFixture(t, { toolCount: 4, textRepeats: 400 });
  const [queued] = (await app.execute(first)).jobs;
  assert.ok(queued, 'the first run has more steps');
  const active = app.state().runs.run;
  assert.equal(active.place, 'active');
  const target = { runId: 'run', ordinal: 1, completedAt: active.completedAt, step: 1, stamp: '0'.repeat(64), revision: '0'.repeat(64) };
  const stopped = app.resume(undefined, { action: 'stop', target, continuation: { key: '0'.repeat(64) } });
  assert.ok(Array.isArray(stopped), `Stop refused: ${stopped}`);
  // T3 cancels `queued` (work.cancel), so it never runs.
  assert.equal(app.state().runs.run.place, 'waiting');
  const sent = app.requests.length;
  await app.work(app.addRun(2, small));
  const resumed = app.attempts.filter(({ runId, key }) => runId === 'run' && key !== first.key && key !== queued.key);
  assert.deepEqual(resumed, [],
    `the stopped run was started again without a click; requests ${sent} -> ${app.requests.length}, state ${JSON.stringify(app.state().runs)}`);
});

// Author's point 1: Stop pressed while work hands over to another waiting run.
test('Stop pressed as the shown run hands over to a waiting run still stops the spending', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let holding = false;
  const app = enabledFixture(t, { toolCount: 0, generate: output => holding ? Effect.promise(() => gate).pipe(Effect.as(output)) : Effect.succeed(output) });
  Object.assign(app.policy, { code: 'daily-limit', after: 0 });
  await app.work(first);
  assert.equal(app.state().runs?.run?.place, 'waiting', 'run 1 waits after the daily limit');
  app.policy.code = undefined;
  const later = app.addRun(2, small);
  holding = true;
  const running = Effect.runFork(app.effect(later));
  while (app.requests.length < 1) await tick();
  const report = await app.read();
  assert.equal(report.current?.runId, 'run-2', 'the panel offers Stop for run 2');
  holding = false;
  release();
  const plan = await Effect.runPromise(Fiber.join(running));
  assert.equal(plan.jobs.length, 1, 'run 2 published and handed over to run 1');
  assert.equal(app.state().runs?.run?.place, 'active');
  const stopped = app.resume(undefined, { action: 'stop', target: report.current, continuation: report.continuation });
  assert.ok(Array.isArray(stopped), `Stop refused with ${stopped} while run 1 starts spending`);
  assert.notEqual(app.state().runs?.run?.place, 'active', 'the handed-over run keeps its ticket');
});

// Item 2: both lists full, plus the user's chosen run returning to waiting after a paid step.
import { projectRuns } from '../src/lcm/summaryRuns.ts';
const at = '2026-12-12T00:02:00.000Z';
const entry = (ordinal, place, extra = {}) => ({ runId: 'r' + ordinal, ordinal, completedAt: at, place,
  ...(place === 'waiting' ? { reason: 'daily-limit' } : place === 'stopped' ? { reason: 'answer-lost' } : {}), ...extra });
const listed = runs => Object.fromEntries(runs.map(run => [run.runId, run]));

test('eight waiting and eight stopped paid runs keep the chosen run returning after a paid step', () => {
  const waitingRuns = Array.from({ length: 8 }, (_, i) => entry(2 + i, 'waiting'));
  const stoppedRuns = Array.from({ length: 8 }, (_, i) => entry(10 + i, 'stopped'));
  const chosen = entry(1, 'active', { ticket: 'a'.repeat(64), at, more: 0, chosen: true });
  const state = { configuration: { enabled: false }, runs: listed([...waitingRuns, ...stoppedRuns, chosen]) };
  const progress = new Map([...waitingRuns, ...stoppedRuns].map(run => [run.runId, { step: 1, saved: 1 }]));
  progress.set('r1', { step: 2, saved: 2 });
  const { state: next, paused, stopped, omitted } = projectRuns(state, progress, [entry(1, 'waiting', { chosen: true })]);
  assert.deepEqual(paused.map(run => run.ordinal), [1, 3, 4, 5, 6, 7, 8, 9]);
  assert.equal(stopped.length, 8);
  assert.deepEqual(omitted, { waiting: 1, stopped: 0, steps: 1 });
  assert.equal(next.runs.r1.chosen, undefined, 'protection ends once the action settles');
  assert.equal(next.runs.r2, undefined);
});

test('an unpaid chosen run is not dropped ahead of another unpaid run', () => {
  const paid = Array.from({ length: 7 }, (_, i) => entry(3 + i, 'waiting'));
  const arrival = entry(10, 'waiting');
  const state = { configuration: { enabled: false }, runs: listed([...paid, arrival]) };
  const progress = new Map(paid.map(run => [run.runId, { step: 1, saved: 1 }]));
  progress.set('r1', { step: 0, saved: 0 });
  progress.set('r10', { step: 0, saved: 0 });
  // The user clicked Continue on r1; T3 refused before sending, and r10 arrived meanwhile.
  const { paused } = projectRuns(state, progress, [entry(1, 'waiting', { chosen: true })]);
  assert.ok(paused.some(run => run.runId === 'r1'), `the run the user just chose was left out: ${paused.map(run => run.runId)}`);
});

// Item 7 and the author's point 2, against real Git repositories.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function repository(t) {
  const root = mkdtempSync(join(tmpdir(), 'summary-checkout-r2-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspaceRoot = join(root, 'repo');
  const git = (...args) => execFileSync('git', args, {
    cwd: root, env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1' }, stdio: 'pipe',
  }).toString();
  git('init', '-b', 'main', workspaceRoot);
  git('-C', workspaceRoot, '-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '--allow-empty', '-m', 'initial');
  return { root, workspaceRoot, git };
}

/** One paid step on `branch` in `cwd`, then the daily limit; afterwards the user is back on main. */
async function pausedOn(t, workspaceRoot, origin) {
  const app = enabledFixture(t, { toolCount: 0 });
  app.checkout({ workspaceRoot, ...origin });
  Object.assign(app.policy, { code: 'daily-limit', after: 1 });
  await app.work(first);
  app.checkout({ workspaceRoot, branch: 'main', cwd: workspaceRoot });
  assert.equal((await app.read()).paused.reason, 'checkout-changed');
  return app;
}

test('a linked worktree that is only temporarily unavailable does not end a paid run', async t => {
  const { root, workspaceRoot, git } = repository(t);
  const tree = join(root, 'linked');
  git('-C', workspaceRoot, 'worktree', 'add', '-b', 'other', tree);
  const app = await pausedOn(t, workspaceRoot, { branch: 'other', cwd: tree, worktreePath: tree });
  // The disk or network share holding the worktree is unmounted. Git still lists it, as prunable.
  renameSync(tree, tree + '-unmounted');
  assert.match(git('-C', workspaceRoot, 'worktree', 'list', '--porcelain'), /prunable/);
  app.restart();
  const report = await app.read();
  assert.deepEqual(report.stopped?.map(run => run.reason), undefined, `ended: ${JSON.stringify(report.stopped)}`);
  assert.equal(report.paused?.reason, 'checkout-changed');
});

test('documents: a renamed branch is reported as deleted and its paid run can no longer continue', async t => {
  const { workspaceRoot, git } = repository(t);
  git('-C', workspaceRoot, 'switch', '-c', 'other');
  const app = await pausedOn(t, workspaceRoot, { branch: 'other', cwd: workspaceRoot, worktreePath: null });
  git('-C', workspaceRoot, 'switch', 'main');
  git('-C', workspaceRoot, 'branch', '-m', 'other', 'renamed');
  app.restart();
  const report = await app.read();
  // Documents the author's observation; flip the assertion when renames are recognised.
  assert.deepEqual(report.stopped?.map(run => run.reason), ['checkout-deleted']);
  assert.equal(report.next, undefined, 'no Continue');
});

test('a run ended while its worktree was unmounted stays ended after the worktree returns', async t => {
  const { root, workspaceRoot, git } = repository(t);
  const tree = join(root, 'linked');
  git('-C', workspaceRoot, 'worktree', 'add', '-b', 'other', tree);
  const app = await pausedOn(t, workspaceRoot, { branch: 'other', cwd: tree, worktreePath: tree });
  app.policy.code = undefined;
  renameSync(tree, tree + '-unmounted');
  // Another run of the thread completes while the share is away; its task settles the projection.
  await app.work(app.addRun(2, small));
  renameSync(tree + '-unmounted', tree);
  assert.doesNotMatch(git('-C', workspaceRoot, 'worktree', 'list', '--porcelain'), /prunable/);
  app.checkout({ workspaceRoot, branch: 'other', cwd: tree, worktreePath: tree });
  const report = await app.read();
  assert.deepEqual(report.stopped?.map(run => run.reason), undefined, `still ended after remount: ${JSON.stringify(report.stopped)}`);
});

// Item 6: storage reads per idle refresh with a few hundred records.
import { fixture } from './summaryWorkflowFixture.mjs';
const countReads = () => {
  const seen = { read: 0, list: 0, keys: new Set() };
  return { seen, onStorageRead: (kind, key) => { seen[kind]++; seen.keys.add(key); } };
};

test('an idle settled thread reads a bounded number of records per refresh with 300 other records', async t => {
  const { seen, onStorageRead } = countReads();
  const app = fixture(t, { toolCount: 0, onStorageRead });
  app.configure(true);
  await app.work(first);
  // 300 records of other threads and runs in the project.
  for (let i = 0; i < 300; i++) app.put('run/' + String(i).padStart(64, '0'), { status: 'latest-attempt', runId: 'x' + i });
  for (let i = 2; i <= 300; i++) app.addRun(i, { ...small, status: 'failed' });
  await app.read();
  seen.read = seen.list = 0; seen.keys.clear();
  const started = performance.now();
  await app.read();
  const ms = performance.now() - started;
  console.log('settled idle refresh', JSON.stringify({ reads: seen.read, lists: seen.list, ms: Math.round(ms) }));
  assert.equal(seen.list, 0);
  assert.ok(seen.read < 20, `${seen.read} reads`);
});

test('an idle thread still in the beta.142 shape re-reads one record per thread run on every refresh', async t => {
  const { seen, onStorageRead } = countReads();
  const app = fixture(t, { toolCount: 0, onStorageRead });
  app.configure(true);
  await app.work(first);
  for (let i = 2; i <= 300; i++) app.addRun(i, { ...small, status: 'failed' });
  const { configuration, enabledSince, optInRevision, publication } = app.state();
  app.setState({ configuration, enabledSince, optInRevision, publication });
  await app.read();
  const totals = [];
  for (let refresh = 0; refresh < 3; refresh++) {
    seen.read = seen.list = 0;
    const started = performance.now();
    await app.read();
    totals.push({ reads: seen.read, lists: seen.list, ms: Math.round(performance.now() - started) });
  }
  console.log('beta-shape idle refresh', JSON.stringify(totals));
  assert.ok(totals.every(({ reads }) => reads >= 300), 'documents the repeated thread-local scan');
});

// Item 3: a completion whose beta.142 terminal task T3 cancelled at the release change.
function betaThreadWithUnstartedRun(t) {
  const app = enabledFixture(t, { toolCount: 0 });
  const { configuration, enabledSince, optInRevision } = app.state();
  app.addRun(2, small); // its beta.142 task was cancelled before plugin code ran: no record
  // beta.142 aggregate: no `runs`, no `through`; run 1 was the latest settled result.
  app.setState({ configuration, enabledSince, optInRevision, latestRun: { runId: 'run', ordinal: 1, status: 'skipped', reason: 'prompt-limit' } });
  return app;
}

test('a recovered unstarted run is shown and starts by itself only on a later completion under the opt-in', async t => {
  const app = betaThreadWithUnstartedRun(t);
  const view = await app.read();
  assert.deepEqual([view.next?.runId, view.paused?.reason, app.requests.length], ['run-2', 'not-started', 0]);
  await app.work(app.addRun(3, small));
  const prompts = app.requests.map(({ rows }) => rows.map(row => row.key ? row.itemId ?? '' : '').join());
  // Run 3 summarised, then its completion started recovered run 2 without a click.
  assert.equal(app.requests.length, 2, `requests: ${app.requests.length}`);
  assert.equal((await app.read()).paused, undefined);
  // Recovery never repeats once the state is settled.
  await app.work(app.addRun(4, small));
  assert.equal(app.requests.length, 3);
});

test('a recovered unstarted run does not start after the user disables summaries', async t => {
  const app = betaThreadWithUnstartedRun(t);
  assert.equal((await app.read()).next?.runId, 'run-2');
  app.configure(false);
  await app.work(app.addRun(3, small));
  assert.equal(app.requests.length, 0);
});

test('an unwanted recovered run can be dismissed without disabling summaries', async t => {
  const app = betaThreadWithUnstartedRun(t);
  const view = await app.read();
  const result = app.resume(undefined, { action: 'stop', target: view.next, continuation: view.continuation });
  assert.ok(Array.isArray(result), `no way to dismiss the recovered run: Stop on it returns ${result}`);
});

// Item 5: two windows show the same paused run; one Continue pays one step, then the run waits again.
test('a second window cannot repeat a Continue after the run paid a step and waits again', async t => {
  const app = enabledFixture(t, { toolCount: 4, textRepeats: 400 });
  Object.assign(app.policy, { code: 'daily-limit', after: 1 });
  await app.work(first);
  const stale = await app.read();
  assert.equal(stale.paused.reason, 'daily-limit');
  app.policy.after = 2;
  await app.work(...app.resume(undefined, { target: stale.next, continuation: stale.continuation }));
  assert.equal(app.requests.length, 2);
  assert.equal((await app.read()).paused.reason, 'daily-limit');
  app.policy.code = undefined;
  assert.equal(app.resume(undefined, { target: stale.next, continuation: stale.continuation }), 'stale-view');
  // Unrelated project writes do not refuse the current window.
  app.otherWrite();
  const fresh = await app.read();
  app.otherWrite();
  assert.ok(Array.isArray(app.resume(undefined, { target: fresh.next, continuation: fresh.continuation })));
});
