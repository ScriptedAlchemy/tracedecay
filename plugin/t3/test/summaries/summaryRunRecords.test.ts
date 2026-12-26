import assert from 'node:assert/strict';
import { rs, test } from '@rstest/core';
import { FeatureEvidenceError } from '@t3tools/plugin-api/feature-evidence';
import { FeatureGenerationError } from '@t3tools/plugin-api/feature-generation';
import * as Context from 'effect/Context';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Schema from 'effect/Schema';
import { type HostedSummaryState, readHostedSummary } from '../../src/lcm/hostedDefinition.ts';
import { hostedProject, isMark } from '../summaryHostedConcurrencyFixture.mjs';
import { enabledFixture, first, fixture, small } from '../summaryWorkflowFixture.mjs';

type App = ReturnType<typeof fixture>;
const stateOf = (app: App): typeof HostedSummaryState.Type => app.state();
type Generated = { readonly index: number };
type View = { readonly continuation?: unknown };
type Event = { readonly op: string; readonly mutationId: string };
// The project fixture provides every service that a summary uses. T3's others are absent here.
const runProvided = Effect.runPromiseWith(Context.makeUnsafe<unknown>(new Map()));
const decodeReport = Schema.decodeUnknownSync(readHostedSummary.output);

const long = { tools: 0, repeats: 500 };
const timeout = () => Effect.fail(new FeatureGenerationError({ code: 'deadline', retryable: true }));
const failSettlement = () => { throw new FeatureEvidenceError({ reason: 'stale' }); };
const once = (app: App) => assert.equal(new Set(app.requests.map(r => r.request.prompt)).size, app.requests.length);
const call = (app: App, view: View, action: string, target: unknown) => app.resume(undefined, { continuation: view.continuation, action, target });

for (const flag of ['threadArchived', 'threadDeleted', 'projectArchived', 'projectDeleted']) {
  test(flag + ' denies reads and dispatch, keeping the paid step', async t => {
    const app = enabledFixture(t, { toolCount: 0 });
    const [next] = (await app.execute(first)).jobs;
    app.checkout({ [flag]: true });
    await assert.rejects(app.execute(next), { reason: 'invalid-scope' });
    assert.equal((await app.read()).state, 'unavailable');
    assert.equal(app.requests.length, 1);
    app.checkout({});
    await app.work(next);
    assert.equal(app.requests.length, 3);
    assert.equal((await app.read()).state, 'ready');
  });
}

for (const scope of ['branch', 'worktree']) test('a changed ' + scope + ' waits for the original checkout without discarding answers', async t => {
  const app = enabledFixture(t, { toolCount: 0 });
  app.checkout({ branch: 'main' });
  Object.assign(app.policy, { code: 'daily-limit', after: 1 });
  await app.work(first);
  app.policy.code = undefined;
  assert.equal((await app.history({ runId: 'run', step: 0 })).state, 'unavailable');
  app.checkout(scope === 'branch' ? { branch: 'other' } : { branch: 'main', cwd: '/other', worktreePath: '/other' });
  const view = await app.read();
  assert.equal(view.paused.checkout, scope === 'branch' ? 'branch main' : 'branch main in worktree /fixture');
  assert.equal(view.paused.savedSteps, 1);
  await app.work(...call(app, view, 'continue', view.next));
  assert.equal(app.requests.length, 1);
  assert.equal((await app.read()).paused.reason, 'checkout-changed');
  app.checkout({ branch: 'main' });
  await app.work(...app.resume());
  assert.equal((await app.read()).state, 'ready');
  assert.equal(app.requests.length, 3);
  once(app);
});

test('Stop interrupts a scoped fresh task after the first checkpoint and before T3 accepts its job', async t => {
  rs.useFakeTimers({ toFake: ['Date'], now: Date.parse(first.payload.completedAt) + 100 });
  t.onTestFinished(() => { rs.useRealTimers(); });
  const app = enabledFixture(t, { toolCount: 0 });
  const checkpoint = Deferred.makeUnsafe<void>();
  app.beforeAccept(Deferred.succeed(checkpoint, undefined).pipe(Effect.andThen(Effect.never)));
  const fiber = Effect.runFork(Effect.scoped(app.effect(first)));
  await Effect.runPromise(Deferred.await(checkpoint));
  const inFlight = await app.read();
  assert.equal(inFlight.current.runId, 'run');
  assert.deepEqual([inFlight.paused.resuming, inFlight.paused.runs, inFlight.paused.savedSteps, inFlight.stopped], [true, 0, 1, undefined]);
  assert.deepEqual(call(app, inFlight, 'stop', inFlight.current), []);
  await Effect.runPromise(Fiber.interrupt(fiber));
  app.beforeAccept(Effect.void);
  app.restart();
  const view = await app.read();
  assert.deepEqual([view.paused.savedSteps, view.paused.resuming, view.paused.nextCalls], [1, false, 3]);
  assert.deepEqual(call(app, inFlight, 'stop', inFlight.current), []);
  assert.equal(app.requests.length, 1);
  await app.work(...app.resume());
  assert.equal(app.requests.length, 3);
  once(app);
});

test('a stale Continue is fenced while Stop follows the same run across windows', async t => {
  const app = enabledFixture(t, { toolCount: 0 });
  Object.assign(app.policy, { code: 'daily-limit' });
  await app.work(first);
  app.policy.code = undefined;
  const old = await app.read();
  const [late] = call(app, old, 'continue', old.next);
  assert.equal(call(app, old, 'continue', old.next), 'stale-view');
  const current = await app.read();
  assert.deepEqual(call(app, current, 'stop', current.current), []);
  const [replacement] = app.resume();
  assert.deepEqual(call(app, current, 'stop', current.current), []);
  await app.work(late, replacement);
  assert.equal(app.requests.length, 0);
  await app.work(...app.resume());
  assert.equal(app.requests.length, 3);
});

test('a changed answer fences retry, even on an unchanged domain', async t => {
  const app = enabledFixture(t, { toolCount: 0, generate: timeout });
  await app.work(first);
  const old = await app.read();
  const step = app.rows().find(([, row]) => row.status === 'summary-step');
  assert.ok(step);
  const [key, marker] = step;
  app.put(key, { ...marker, outcome: 'completed' });
  assert.equal(call(app, old, 'resend', old.choices[0]), 'stale-view');
  assert.equal(app.requests.length, 1);
});

for (const multi of [true, false]) test('a first timeout in ' + (multi ? 'a workflow' : 'a single call') + ' needs a fresh choice on every retry', async t => {
  const options = { toolCount: 0, textRepeats: 1, generate: (out: unknown, { index }: Generated) => index < 2 ? timeout() : Effect.succeed(out) };
  const app = fixture(t, options);
  app.configure(true, multi, false);
  await app.work(first);
  app.restart();
  const original = await app.read();
  const request = () => app.records().find(r => r.status === (multi ? 'summary-step' : 'reserved')).requestId;
  const id = request();
  assert.match(id, /^[a-f0-9]{64}$/u);
  assert.equal(original.stopped[0].reason, 'answer-lost');
  await app.work(first, app.addRun(2, { ...small, status: 'interrupted' }));
  assert.equal(app.requests.length, 1);
  const v = await app.read();
  await app.work(...call(app, v, 'resend', v.choices[0]));
  assert.notEqual(request(), id);
  assert.equal(call(app, v, 'resend', v.choices[0]), 'stale-view');
  assert.equal(app.requests.length, 2);
  const second = await app.read();
  assert.equal(second.stopped[0].reason, 'answer-lost');
  await app.work(...call(app, second, 'resend', second.choices[0]));
  assert.equal(app.requests.length, 3);
  assert.equal((await app.read()).state, 'ready');
});

test('loss of the task claim after payment and before the checkpoint reports uncertainty without a second call', async () => {
  const project = hostedProject();
  const thread = project.thread('lost-claim');
  thread.configure(true);
  project.intercept((e: Event) => isMark(e) ? Effect.die('process ended before the checkpoint transaction') : undefined);
  await assert.rejects(runProvided(thread.execute()));
  await runProvided(thread.execute());
  assert.equal(thread.requests().calls, 1);
  const report = decodeReport(await thread.read());
  assert.ok(report.state === 'empty', report.state);
  assert.equal(report.stopped?.[0]?.reason, 'answer-lost');
});

test('eight conflicts registering a run fail closed before transport', async () => {
  const project = hostedProject();
  const thread = project.thread('busy');
  thread.configure(true);
  const start = (e: Event) => e.op === 'commit' && e.mutationId.startsWith('start-');
  project.intercept((e: Event) => { if (start(e)) project.foreignCommit(); });
  const failure = await runProvided(Effect.flip(thread.execute()));
  assert.equal(failure.reason, 'conflict');
  assert.equal(project.commits().filter(entry => start({ op: 'commit', ...entry })).length, 8);
  assert.equal(thread.requests().calls, 0);
});

test('an answer survives a missing intent pointer and a pointer without its answer never authorizes a send', async t => {
  const app = enabledFixture(t, { toolCount: 0 });
  app.beforeSettlement(failSettlement);
  await assert.rejects(app.execute(first));
  app.beforeSettlement(() => {});
  const reservation = app.rows().find(([, row]) => row.status === 'reserved');
  assert.ok(reservation);
  const [key, record] = reservation;
  const { requestId, ...unlinked } = record;
  const answer = app.rows().find(([, row]) => row.status === 'summary-step');
  assert.ok(answer);
  const [answerKey, answerRow] = answer;
  assert.equal(answerRow.requestId, requestId);
  app.put(key, unlinked);
  assert.equal((await app.read()).paused.savedSteps, 1);
  app.put(key, record);
  app.remove(answerKey);
  assert.equal((await app.read()).stopped[0].reason, 'answer-lost');
  await app.work(first);
  assert.equal(app.requests.length, 1);
  app.put(answerKey, answerRow);
  await app.work(...app.resume());
  assert.equal(app.requests.length, 3);
  once(app);
});

test('multiple lost answers stay visible after newer work, including a later step with paid predecessors', async t => {
  const app = enabledFixture(t, { toolCount: 0, generate: (output: unknown, { index }: Generated) => [1, 3].includes(index) ? timeout() : Effect.succeed(output) });
  await app.work(first);
  await app.work(app.addRun(2, long));
  await app.work(app.addRun(3, small));
  app.restart();
  const report = await app.read();
  assert.deepEqual(report.stopped.map((r: { readonly runId: string; readonly saved: number; readonly reason: string }) => [r.runId, r.saved, r.reason]), [['run', 1, 'answer-lost'], ['run-2', 1, 'answer-lost']]);
  assert.equal(report.summary.runId, 'run-3');
  assert.equal(app.requests.length, 5);
});

test('stopped omissions and paid totals survive draining the entire list', async t => {
  let fail = true;
  const app = enabledFixture(t, { toolCount: 0, generate: (out: unknown, { index }: Generated) => fail && index % 2 ? timeout() : Effect.succeed(out) });
  for (let i = 1; i <= 9; i++) await app.work(i === 1 ? first : app.addRun(i, long));
  fail = false;
  for (let i = 9; i > 1; i--) {
    const report = await app.read();
    assert.deepEqual([report.stopped.length, report.unlisted, report.omittedSteps], [i - 1, 1, 1]);
    await app.work(...call(app, report, 'resend', report.choices.at(-1)));
  }
  const end = await app.read();
  assert.deepEqual([end.stopped, end.unlisted, end.omittedSteps], [undefined, 1, 1]);
});

test('a failed turn does not replace an active summary with a waiting one', async t => {
  const app = enabledFixture(t, { toolCount: 0 });
  app.occupy(true);
  await app.work(first);
  app.occupy();
  const { jobs: [next] } = await app.execute(app.addRun(2, long));
  assert.equal(next.payload.runId, 'run-2');
  const failed = await app.execute(app.addRun(3, { ...small, status: 'failed' }));
  assert.deepEqual(failed.jobs, []);
  const active = stateOf(app).runs?.['run-2'];
  assert.ok(active?.place === 'active');
  assert.equal(active.ticket, next.payload.ticket);
  await app.work(next);
  assert.equal((await app.history({ runId: 'run' })).state, 'ready');
  assert.equal((await app.history({ runId: 'run-2' })).state, 'ready');
  once(app);
});

test('a late publication remains searchable behind 24 newer summaries', async t => {
  const app = enabledFixture(t, { toolCount: 0 });
  app.checkout({ branch: 'old' });
  Object.assign(app.policy, { code: 'daily-limit', after: 1 });
  await app.work(first);
  app.policy.code = undefined;
  app.checkout({ branch: 'new' });
  const newer = await app.execute(app.addRun(2, small));
  assert.deepEqual(newer.jobs, [], 'a publication must not start a waiting summary from another checkout');
  for (let i = 3; i <= 25; i++) await app.work(app.addRun(i, small));
  assert.equal(app.requests.length, 25);
  app.checkout({ branch: 'old' });
  await app.work(...app.resume());
  assert.equal(stateOf(app).publication?.ordinal, 25);
  assert.equal(stateOf(app).previousPublications?.length, 23);
  assert.equal(stateOf(app).previousPublications?.at(-1)?.ordinal, 1);
  assert.equal((await app.history({ runId: 'run' })).state, 'ready');
  assert.equal(app.requests.length, 27);
  once(app);
});

test('Stop revokes an unaccepted first task even if T3 replays its start after restart', async t => {
  const app = enabledFixture(t, { toolCount: 0 });
  Object.assign(app.policy, { code: 'background-off' });
  const refused = Deferred.makeUnsafe<void>();
  app.beforeAccept(Deferred.succeed(refused, undefined).pipe(Effect.andThen(Effect.never)));
  const fiber = Effect.runFork(Effect.scoped(app.effect(first)));
  await Effect.runPromise(Deferred.await(refused));
  const view = await app.read();
  assert.deepEqual(call(app, view, 'stop', view.current), []);
  await Effect.runPromise(Fiber.interrupt(fiber));
  app.beforeAccept(Effect.void);
  app.policy.code = undefined;
  app.restart();
  const replay = await app.execute(first, 2);
  assert.equal(app.requests.length, 0);
  assert.deepEqual(replay.jobs, []);
  await app.work(...app.resume());
  assert.equal(app.requests.length, 3);
});

test('Continue follows the displayed run through another run pausing, but cannot repeat a refused click', async t => {
  const app = enabledFixture(t, { toolCount: 0 });
  Object.assign(app.policy, { code: 'daily-limit' });
  await app.work(first);
  const view = await app.read();
  await app.work(app.addRun(2, small));
  assert.equal((await app.read()).next.runId, 'run-2');
  const jobs = call(app, view, 'continue', view.next);
  assert.equal(jobs[0].payload.runId, 'run');
  await app.work(...jobs);
  assert.equal(call(app, view, 'continue', view.next), 'stale-view');
  assert.equal(app.requests.length, 0);
});
