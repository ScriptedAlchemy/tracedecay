import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rs, test, type TestContext } from '@rstest/core';
import { RunId } from '@t3tools/contracts';
import { FeatureDomainPlan } from '@t3tools/plugin-api/feature-domain';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Schema from 'effect/Schema';
import { HostedSummaryState, SummaryRun } from '../../src/lcm/hostedDefinition.ts';
import { projectRuns } from '../../src/lcm/summaryRuns.ts';
import { enabledFixture, first, fixture, small } from '../summaryWorkflowFixture.mjs';

type App = ReturnType<typeof fixture>;
const stateOf = (app: App): typeof HostedSummaryState.Type => app.state();
type Generated = { readonly index: number };
type Panel = { readonly runId: string; readonly reason: string; readonly ordinal: number; readonly confirm: boolean; readonly saved: number };
const decodeRun = Schema.decodeUnknownSync(SummaryRun);

const tick = () => new Promise(resolve => setImmediate(resolve));

/** Runs `first` until its second step is being generated, then returns the open panel and the hung fiber. */
async function stopDuringSecondStep(t: TestContext, app: App, hang: { value: boolean }) {
  const [job] = (await app.execute(first)).jobs;
  assert.ok(job, 'the first run has more steps');
  const running = Effect.runFork(Effect.scoped(app.effect(job)));
  t.onTestFinished(() => Effect.runPromise(Fiber.interrupt(running)));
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

test('a stopped run is not resumed by the next run that finishes', async t => {
  const hang = { value: true };
  const app = enabledFixture(t, { toolCount: 4, textRepeats: 400,
    generate: (output: unknown, { index }: Generated) => index === 1 && hang.value ? Effect.never : Effect.succeed(output) });
  await stopDuringSecondStep(t, app, hang);
  assert.equal(stateOf(app).runs?.run?.place, 'waiting');
  const runSteps = () => app.attempts.filter(({ runId }) => runId === 'run').length;
  const before = runSteps();
  const sent = app.requests.length;
  // The user keeps working and a later turn completes.
  await app.work(app.addRun(2, small));
  assert.equal(app.requests.length, sent);
  assert.equal(runSteps(), before,
    `the stopped run was started again without a click: attempts ${JSON.stringify(app.attempts)}, requests ${sent} -> ${app.requests.length}`);
});

// Same, but Stop lands between two steps: the next task is queued and nothing is in flight.
// Within 30 s of activation the panel shows this run as `current` and offers Stop for it.
test('a run stopped between two steps is not resumed by the next run that finishes', async t => {
  const app = enabledFixture(t, { toolCount: 4, textRepeats: 400 });
  const [queued] = (await app.execute(first)).jobs;
  assert.ok(queued, 'the first run has more steps');
  const active = stateOf(app).runs?.run;
  assert.ok(active);
  assert.equal(active.place, 'active');
  const target = { runId: 'run', ordinal: 1, completedAt: active.completedAt, step: 1, stamp: '0'.repeat(64), revision: '0'.repeat(64) };
  const stopped = app.resume(undefined, { action: 'stop', target, continuation: { key: '0'.repeat(64) } });
  assert.ok(Array.isArray(stopped), `Stop refused: ${stopped}`);
  // T3 cancels the queued job with work.cancel.
  assert.equal(stateOf(app).runs?.run?.place, 'waiting');
  const sent = app.requests.length;
  await app.work(app.addRun(2, small));
  assert.equal(app.requests.length, sent);
  const resumed = app.attempts.filter(({ runId, key }) => runId === 'run' && key !== first.key && key !== queued.key);
  assert.deepEqual(resumed, [],
    `the stopped run was started again without a click; requests ${sent} -> ${app.requests.length}, state ${JSON.stringify(stateOf(app).runs)}`);
});

test('Stop pressed as the shown run hands over to a waiting run still stops the spending', async t => {
  const { promise: gate, resolve: release } = Promise.withResolvers<void>();
  let holding = false;
  const app = enabledFixture(t, { toolCount: 0, generate: (output: unknown) => holding ? Effect.promise(() => gate).pipe(Effect.as(output)) : Effect.succeed(output) });
  Object.assign(app.policy, { code: 'daily-limit', after: 0 });
  await app.work(first);
  assert.equal(stateOf(app).runs?.run?.place, 'waiting', 'run 1 waits after the daily limit');
  app.policy.code = undefined;
  const later = app.addRun(2, small);
  holding = true;
  const running = Effect.runFork(app.effect(later));
  while (app.requests.length < 1) await tick();
  const report = await app.read();
  assert.equal(report.current?.runId, 'run-2', 'the panel offers Stop for run 2');
  holding = false;
  release();
  const plan = Schema.decodeUnknownSync(FeatureDomainPlan)(await Effect.runPromise(Fiber.join(running)));
  assert.equal(plan.jobs.length, 1, 'run 2 published and handed over to run 1');
  assert.equal(stateOf(app).runs?.run?.place, 'active');
  const stopped = app.resume(undefined, { action: 'stop', target: report.current, continuation: report.continuation });
  assert.ok(Array.isArray(stopped), `Stop refused with ${stopped} while run 1 starts spending`);
  assert.equal(stateOf(app).runs?.run?.place, 'waiting');
  assert.equal((await app.read()).suspended.runId, 'run');
  assert.equal(stateOf(app).runs?.['run-2'], undefined, 'the stale target was already published');
  app.restart();
  await app.work(...plan.jobs, app.addRun(3, small));
  assert.equal(app.requests.length, 1);
  await app.work(...app.resume());
  assert.equal(app.requests.length, 4);
});

const at = '2026-12-12T00:02:00.000Z';
const entry = (ordinal: number, place: typeof SummaryRun.Type['place'], extra: Readonly<Record<string, unknown>> = {}) => decodeRun({ runId: 'r' + ordinal, ordinal, completedAt: at, place,
  ...(place === 'waiting' ? { reason: 'daily-limit' } : place === 'stopped' ? { reason: 'answer-lost' } : {}), ...extra });
const listed = (runs: readonly (typeof SummaryRun.Type)[]) => Object.fromEntries(runs.map(run => [run.runId, run]));

test('eight waiting and eight stopped paid runs keep the chosen run returning after a paid step', () => {
  const waitingRuns = Array.from({ length: 8 }, (_, i) => entry(2 + i, 'waiting'));
  const stoppedRuns = Array.from({ length: 8 }, (_, i) => entry(10 + i, 'stopped'));
  const chosen = entry(1, 'active', { ticket: 'a'.repeat(64), at, more: 0, chosen: true });
  const state = { configuration: { enabled: false } as const, runs: listed([...waitingRuns, ...stoppedRuns, chosen]) };
  const progress = new Map([...waitingRuns, ...stoppedRuns].map(run => [run.runId, { step: 1, saved: 1 }]));
  progress.set(RunId.make('r1'), { step: 2, saved: 2 });
  const { state: next, paused, stopped, omitted } = projectRuns(state, progress, [entry(1, 'waiting', { chosen: true })]);
  assert.deepEqual(paused.map(run => run.ordinal), [1, 3, 4, 5, 6, 7, 8, 9]);
  assert.equal(stopped.length, 8);
  assert.deepEqual(omitted, { waiting: 1, stopped: 0, steps: 1 });
  assert.equal(next.runs?.r1?.chosen, undefined, 'protection ends once the action settles');
  assert.equal(next.runs?.r2, undefined);
});

test('an unpaid chosen run is not dropped ahead of another unpaid run', () => {
  const paid = Array.from({ length: 7 }, (_, i) => entry(3 + i, 'waiting'));
  const arrival = entry(10, 'waiting');
  const state = { configuration: { enabled: false } as const, runs: listed([...paid, arrival]) };
  const progress = new Map(paid.map(run => [run.runId, { step: 1, saved: 1 }]));
  progress.set(RunId.make('r1'), { step: 0, saved: 0 });
  progress.set(RunId.make('r10'), { step: 0, saved: 0 });
  // The user clicked Continue on r1; T3 refused before sending, and r10 arrived meanwhile.
  const { paused } = projectRuns(state, progress, [entry(1, 'waiting', { chosen: true })]);
  assert.ok(paused.some(run => run.runId === 'r1'), `the run the user just chose was left out: ${paused.map(run => run.runId)}`);
});

function repository(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'summary-checkout-r2-'));
  t.onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const workspaceRoot = join(root, 'repo');
  const git = (...args: string[]) => execFileSync('git', args, {
    cwd: root, env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1' }, stdio: 'pipe',
  }).toString();
  git('init', '-b', 'main', workspaceRoot);
  git('-C', workspaceRoot, '-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '--allow-empty', '-m', 'initial');
  return { root, workspaceRoot, git };
}

/** One paid step on `branch` in `cwd`, then the daily limit; afterwards the user is back on main. */
async function pausedOn(t: TestContext, workspaceRoot: string, origin: { readonly branch: string; readonly cwd: string; readonly worktreePath: string | null }) {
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
  assert.deepEqual(report.stopped?.map((run: Panel) => run.reason), undefined, `ended: ${JSON.stringify(report.stopped)}`);
  assert.equal(report.paused?.reason, 'checkout-changed');
});

test('a renamed branch stays paused until the original name returns', async t => {
  const { workspaceRoot, git } = repository(t);
  git('-C', workspaceRoot, 'switch', '-c', 'other');
  const app = await pausedOn(t, workspaceRoot, { branch: 'other', cwd: workspaceRoot, worktreePath: null });
  git('-C', workspaceRoot, 'switch', 'main');
  git('-C', workspaceRoot, 'branch', '-m', 'other', 'renamed');
  app.restart();
  const report = await app.read();
  assert.equal(report.stopped, undefined);
  assert.equal(report.paused.reason, 'checkout-changed');
  assert.equal(report.paused.checkout, 'branch other');
  app.checkout({ workspaceRoot, branch: 'renamed', cwd: workspaceRoot });
  app.policy.code = undefined;
  await app.work(...app.resume(undefined, { target: report.next, continuation: report.continuation }));
  assert.equal(app.requests.length, 1, 'the plan never follows the rename');
  git('-C', workspaceRoot, 'branch', '-m', 'renamed', 'other');
  git('-C', workspaceRoot, 'switch', 'other');
  app.checkout({ workspaceRoot, branch: 'other', cwd: workspaceRoot });
  await app.work(...app.resume());
  assert.equal((await app.read()).state, 'ready');
  assert.equal(app.requests.length, 3);
});

test('a paid run can continue after the worktree returns even after another settlement', async t => {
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
  assert.equal(report.stopped, undefined);
  assert.equal(report.paused.savedSteps, 1);
  await app.work(...app.resume());
  assert.equal((await app.history({ runId: 'run' })).state, 'ready');
  assert.equal(app.requests.length, 4);
});

const countReads = () => {
  const seen = { read: 0, list: 0, keys: new Set<string>() };
  return { seen, onStorageRead: (kind: 'read' | 'list', key: string) => { seen[kind]++; seen.keys.add(key); } };
};

test('an idle settled thread reads a bounded number of records per refresh with 300 other records', async t => {
  const { seen, onStorageRead } = countReads();
  const options = { toolCount: 0, onStorageRead };
  const app = fixture(t, options);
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

test('an idle beta.142 thread discovers reservations once per snapshot', async t => {
  const { seen, onStorageRead } = countReads();
  const options = { toolCount: 0, onStorageRead };
  const app = fixture(t, options);
  app.configure(true);
  await app.work(first);
  for (let i = 2; i <= 300; i++) app.addRun(i, { ...small, status: 'failed' });
  const { configuration, enabledSince, optInRevision, publication } = stateOf(app);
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
  assert.ok(totals.every(({ reads, lists }) => reads < 20 && lists === 0));
  app.setRunStatus('run-300', 'completed');
  assert.equal((await app.read()).next.runId, 'run-300', 'new evidence invalidates discovery');
  seen.read = 0;
  await app.read();
  assert.ok(seen.read < 20, 'a pending run is also bounded');
});

function betaThreadWithUnstartedRun(t: TestContext) {
  const app = enabledFixture(t, { toolCount: 0 });
  const { configuration, enabledSince, optInRevision } = stateOf(app);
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
  const [target] = view.dismissible;
  assert.equal(target.confirm, false);
  assert.deepEqual(app.resume(undefined, { action: 'dismiss', target, continuation: view.continuation }), []);
  app.restart();
  assert.equal((await app.read()).next, undefined);
  await app.work(app.addRun(3, small));
  assert.equal(app.requests.length, 1);
  assert.equal(stateOf(app).publication?.runId, 'run-3');
});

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

test('a paid dismissal needs confirmation, removes only that run and survives replay', async t => {
  const app = enabledFixture(t, { toolCount: 0 });
  Object.assign(app.policy, { code: 'daily-limit', after: 1 });
  await app.work(first);
  app.policy.after = 2;
  await app.work(app.addRun(2, { tools: 0, repeats: 500 }));
  const { continuation, dismissible } = await app.read();
  const [target, other] = dismissible;
  assert.deepEqual(dismissible.map((run: Panel) => [run.runId, run.confirm, run.saved]), [['run', true, 1], ['run-2', true, 1]]);
  const dismiss = { action: 'dismiss', continuation, target };
  assert.equal(app.resume(undefined, dismiss), 'stale-view');
  assert.equal(app.requests.length, 2);
  assert.deepEqual(app.resume(undefined, { ...dismiss, confirmed: true }), []);
  assert.equal(app.resume(undefined, { ...dismiss, confirmed: true }), 'stale-view');
  app.policy.code = undefined;
  app.restart();
  await app.work(first);
  const report = await app.read();
  assert.equal(report.next.runId, other.runId);
  assert.equal(report.paused.savedSteps, 1);
  assert.equal(report.dismissible.length, 1);
  assert.equal(app.requests.length, 2);
  await app.work(...app.resume());
  assert.equal(app.requests.length, 4);
  assert.equal((await app.read()).summary.runId, 'run-2');
});

test('a stopped summary with an unclear charge can be dismissed without resending', async t => {
  const app = enabledFixture(t, { toolCount: 0, generate: () => Effect.succeed({ statements: [] }) });
  await app.work(first);
  const { continuation, dismissible: [target], stopped } = await app.read();
  assert.equal(stopped[0].reason, 'answer-unusable');
  assert.equal(target.confirm, true);
  const input = { action: 'dismiss', target, continuation };
  assert.equal(app.resume(undefined, input), 'stale-view');
  assert.deepEqual(app.resume(undefined, { ...input, confirmed: true }), []);
  app.restart();
  assert.equal((await app.read()).stopped, undefined);
  assert.equal((await app.read()).generationIssue, undefined);
  assert.equal(app.requests.length, 1);
});

test('a stale unpaid dismissal cannot remove a paid step, even with confirmation', async t => {
  const app = enabledFixture(t, { toolCount: 0 });
  Object.assign(app.policy, { code: 'daily-limit', after: 0 });
  await app.work(first);
  const { continuation, dismissible: [target] } = await app.read();
  assert.equal(target.confirm, false);
  app.policy.after = 1;
  await app.work(...app.resume());
  assert.equal(app.resume(undefined, { action: 'dismiss', target, continuation, confirmed: true }), 'stale-view');
  assert.equal((await app.read()).paused.savedSteps, 1);
});

test('Stop covers new completions until explicitly resumed, and an old window cannot release a new Stop', async t => {
  rs.useFakeTimers({ toFake: ['Date'], now: Date.parse(first.payload.completedAt) + 61_000 });
  t.onTestFinished(() => { rs.useRealTimers(); });
  const app = enabledFixture(t, { toolCount: 0 });
  const [queued] = (await app.execute(first)).jobs;
  const { continuation, current } = await app.read();
  assert.deepEqual(app.resume(undefined, { action: 'stop', continuation, target: current }), []);
  app.restart();
  await app.work(queued, app.addRun(2, small));
  const stopped = await app.read();
  assert.equal(stopped.suspended.runId, 'run');
  assert.equal(app.requests.length, 1);
  const automatic = (target: unknown) => app.resume(undefined, { action: 'automatic', target, continuation });
  assert.equal(automatic(stopped.suspended), 'stale-view');
  await app.work(...app.resume());
  assert.equal(app.requests.length, 3);
  await app.work(app.addRun(3, small));
  assert.equal(app.requests.length, 3);
  const after = await app.read();
  assert.equal(after.suspended.held, false);
  assert.deepEqual(app.resume(undefined, { action: 'stop', continuation, target: current }), []);
  assert.equal(automatic(after.suspended), 'stale-view');
  assert.deepEqual(automatic((await app.read()).suspended), []);
  await app.work(app.addRun(4, small));
  assert.equal(app.requests.length, 4);
});

test('a damaged run record can be dismissed with confirmation and cannot be replayed', async t => {
  const app = enabledFixture(t, { toolCount: 0 });
  Object.assign(app.policy, { code: 'daily-limit', after: 1 });
  await app.work(first);
  const reservation = app.rows().find(([, value]) => value.status === 'reserved');
  assert.ok(reservation);
  const [key] = reservation;
  app.put(key, { status: 'reserved', broken: true });
  const { stopped, continuation, dismissible: [target] } = await app.read();
  assert.equal(stopped[0].reason, 'records-unreadable');
  assert.equal(target.confirm, true);
  assert.deepEqual(app.resume(undefined, { action: 'dismiss', target, continuation, confirmed: true }), []);
  app.policy.code = undefined;
  app.restart();
  await app.work(first);
  assert.equal((await app.read()).dismissible, undefined);
  assert.equal(app.requests.length, 1);
});

test('a stopped active run stays actionable when parked behind eight paid runs', async t => {
  const app = enabledFixture(t, { toolCount: 0 });
  Object.assign(app.policy, { code: 'daily-limit', after: 1 });
  await app.work(first);
  for (let i = 2; i <= 9; i++) {
    app.policy.after = app.requests.length + 1;
    await app.work(app.addRun(i, { tools: 0, repeats: 500 }));
  }
  // Run 1 had an active ticket while the other eight paid runs waited.
  const owner = entry(1, 'active', { runId: 'run', at: new Date().toISOString(), ticket: 'e'.repeat(64), more: 1 });
  const { omitted, ...state } = stateOf(app);
  assert.equal(omitted?.steps, 1);
  app.setState({ ...state, runs: { ...state.runs, run: owner } });
  const { current, continuation } = await app.read();
  assert.equal(current.runId, 'run');
  assert.deepEqual(app.resume(undefined, { action: 'stop', target: current, continuation }), []);
  const panel = await app.read();
  assert.equal(panel.next.runId, panel.suspended.runId);
  assert.equal(panel.omittedSteps, 1);
  assert.deepEqual(panel.dismissible.map((run: Panel) => run.ordinal), [1, 3, 4, 5, 6, 7, 8, 9]);
});

test('a renamed branch stays paused in a repository that keeps no reflog', async t => {
  const { workspaceRoot, git } = repository(t);
  git('-C', workspaceRoot, 'config', 'core.logAllRefUpdates', 'false');
  git('-C', workspaceRoot, 'switch', '-c', 'other');
  const app = await pausedOn(t, workspaceRoot, { branch: 'other', cwd: workspaceRoot, worktreePath: null });
  git('-C', workspaceRoot, 'switch', 'main');
  git('-C', workspaceRoot, 'branch', '-m', 'other', 'renamed');
  git('-C', workspaceRoot, 'reflog', 'expire', '--expire=now', '--all');
  assert.equal(git('-C', workspaceRoot, 'reflog', 'show', '--all').trim(), '', 'no reflog is kept');
  app.restart();
  // Another run of the thread completes and its task commits the projection.
  app.policy.code = undefined;
  await app.work(app.addRun(2, small));
  // Renaming back must still let the user continue the paid run.
  git('-C', workspaceRoot, 'branch', '-m', 'renamed', 'other');
  git('-C', workspaceRoot, 'switch', 'other');
  app.checkout({ workspaceRoot, branch: 'other', cwd: workspaceRoot });
  app.restart();
  const back = await app.read();
  assert.deepEqual(back.stopped?.map((run: Panel) => run.reason), undefined, `the paid run ended for good: ${JSON.stringify(back.stopped)}`);
  assert.equal(back.next?.runId, 'run');
  assert.equal(back.paused?.savedSteps, 1);
});

test('a deleted branch keeps a paid run waiting, even after an unrelated rename', async t => {
  const { workspaceRoot, git } = repository(t);
  git('-C', workspaceRoot, 'switch', '-c', 'other');
  const app = await pausedOn(t, workspaceRoot, { branch: 'other', cwd: workspaceRoot, worktreePath: null });
  git('-C', workspaceRoot, 'switch', 'main');
  git('-C', workspaceRoot, 'branch', 'spare');
  git('-C', workspaceRoot, 'branch', '-m', 'spare', 'kept');
  git('-C', workspaceRoot, 'branch', '-D', 'other');
  app.restart();
  const report = await app.read();
  assert.equal(report.paused.reason, 'checkout-changed');
  assert.equal(report.paused.savedSteps, 1);
  assert.equal(report.stopped, undefined);
  git('-C', workspaceRoot, 'switch', '-c', 'other');
  app.checkout({ workspaceRoot, branch: 'other', cwd: workspaceRoot });
  app.policy.code = undefined;
  await app.work(...app.resume());
  assert.equal((await app.read()).state, 'ready');
  assert.equal(app.requests.length, 3);
});

test('a removed linked worktree keeps a paid run dismissible', async t => {
  const { root, workspaceRoot, git } = repository(t);
  const tree = join(root, 'linked');
  git('-C', workspaceRoot, 'worktree', 'add', '-b', 'other', tree);
  const app = await pausedOn(t, workspaceRoot, { branch: 'other', cwd: tree, worktreePath: tree });
  git('-C', workspaceRoot, 'worktree', 'remove', tree);
  git('-C', workspaceRoot, 'branch', '-D', 'other');
  app.restart();
  const report = await app.read();
  assert.equal(report.paused.reason, 'checkout-changed');
  const { continuation, dismissible: [target] } = report;
  assert.equal(target.saved, 1);
  assert.deepEqual(app.resume(undefined, { action: 'dismiss', continuation, target, confirmed: true }), []);
  assert.equal((await app.read()).paused, undefined);
  assert.equal(app.requests.length, 1);
});

test('a stopped run on another checkout does not block continuing a paid run here', async t => {
  const { root, workspaceRoot, git } = repository(t);
  const tree = join(root, 'linked');
  git('-C', workspaceRoot, 'worktree', 'add', '-b', 'other', tree);
  const linked = { workspaceRoot, branch: 'other', cwd: tree, worktreePath: tree };
  const main = { workspaceRoot, branch: 'main', cwd: workspaceRoot };
  rs.useFakeTimers({ toFake: ['Date'], now: Date.parse(first.payload.completedAt) + 61_000 });
  t.onTestFinished(() => { rs.useRealTimers(); });
  const app = enabledFixture(t, { toolCount: 4, textRepeats: 400 });
  // Run 1 pays one step in the linked worktree, then hits the daily limit.
  app.checkout(linked);
  Object.assign(app.policy, { code: 'daily-limit', after: 1 });
  await app.work(first);
  app.policy.code = undefined;
  // Run 2 starts on main, and the user stops it between steps.
  app.checkout(main);
  const [job] = (await app.execute(app.addRun(2, { tools: 4, repeats: 400 }))).jobs;
  assert.ok(job, 'run 2 has more steps');
  const view = await app.read();
  assert.equal(view.current?.runId, 'run-2');
  assert.ok(Array.isArray(app.resume(undefined, { action: 'stop', target: view.current, continuation: view.continuation })));
  // Back in the linked worktree, run 2's checkout is the missing one.
  app.checkout(linked);
  const back = await app.read();
  assert.equal(back.suspended?.runId, 'run-2');
  assert.equal(back.next?.runId, 'run', `Continue offers ${back.next?.runId}, whose checkout is not here`);
  assert.equal(back.paused.checkout, undefined, 'Continue is available');
  const sent = app.requests.length;
  await app.work(...app.resume(undefined, { target: back.next, continuation: back.continuation }));
  assert.ok(app.requests.length > sent);
  assert.equal((await app.history({ runId: 'run' })).state, 'ready');
});
