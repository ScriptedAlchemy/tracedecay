import assert from 'node:assert/strict';
import { rs, test, type TestContext } from '@rstest/core';
import { FeatureEvidenceError } from '@t3tools/plugin-api/feature-evidence';
import { FeatureGenerationError } from '@t3tools/plugin-api/feature-generation';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import type { HostedSummaryState } from '../../src/lcm/hostedDefinition.ts';
import { enabledFixture, first, fixture, small } from '../summaryWorkflowFixture.mjs';

type App = ReturnType<typeof fixture>;
const stateOf = (app: App): typeof HostedSummaryState.Type => app.state();
type Job = typeof first;
type Commit = { readonly mutationId: string };
type Panel = { readonly next?: unknown; readonly continuation?: unknown };
const runsOf = (app: App) => Object.values(stateOf(app).runs ?? {});

const long = { tools: 0, repeats: 500 }; // two leaves and a rollup
const three = (t: TestContext) => enabledFixture(t, { toolCount: 0 });
const fail = () => { throw new FeatureEvidenceError({ reason: 'stale' }); };
const refuse = (app: App, after = 0) => Object.assign(app.policy, { code: 'daily-limit', after });
const allow = (app: App) => { app.policy.code = undefined; };
async function rejected(app: App, job: Job) {
  app.beforeSettlement(fail);
  await assert.rejects(app.execute(job), { reason: 'stale' });
  app.beforeSettlement(() => {});
  app.restart();
}
const saved = (app: App) => app.records().filter(r => r.status === 'summary-step' && r.output).length;
const click = ({ next: target, continuation }: Panel) => ({ target, continuation });
const once = (app: App) => assert.equal(new Set(app.requests.map(r => r.request.prompt)).size, app.requests.length);

for (const continued of [false, true]) for (const count of [2, 3]) {
  test('checkpoint before Stop counts step ' + count + (continued ? ' on Continue' : ' on an automatic run'), async t => {
    const app = three(t);
    let job = first;
    if (continued) {
      refuse(app, 1);
      await app.work(job);
      allow(app);
      [job] = app.resume();
    }
    while (app.requests.length < count - 1) [job] = (await app.execute(job)).jobs;
    await rejected(app, job);
    await app.work(app.addRun(2, { ...small, status: 'interrupted' }));
    const report = await app.read();
    assert.equal(saved(app), count);
    assert.deepEqual([report.paused?.savedSteps, report.paused?.nextCalls], [count, count === 3 ? 0 : 2]);
    await app.work(...app.resume(undefined, click(report)));
    assert.equal(app.requests.length, 3);
    once(app);
  });
}

test('publishing a newer single-leaf retry preserves the other active run across a third completion', async t => {
  const app = three(t);
  const newer = app.addRun(2, small);
  await rejected(app, newer);
  const older = (await app.execute(first)).jobs[0];
  assert.equal(runsOf(app).find(r => r.place === 'active')?.runId, 'run');
  await app.execute(newer, 2);
  await app.work(older, app.addRun(3, small));
  const report = await app.read();
  if (report.paused) await app.work(...app.resume(undefined, click(report)));
  assert.equal((await app.history({ runId: 'run' })).state, 'ready');
  assert.equal(app.requests.length, 5);
  once(app);
});

test('two windows cannot turn a zero-call continuation into paid work on another run', async t => {
  const app = enabledFixture(t, { toolCount: 0, textRepeats: 1 });
  refuse(app);
  await app.work(first);
  allow(app);
  await rejected(app, app.resume()[0]);
  await app.work(app.addRun(2, { ...small, status: 'interrupted' }));
  const view = await app.read();
  assert.equal(view.paused.nextCalls, 0);
  const before = app.requests.length;
  await app.work(...app.resume(undefined, click(view)));
  assert.equal(app.requests.length, before);
  refuse(app);
  await app.work(app.addRun(3, { tools: 8, repeats: 500 }));
  allow(app);
  const stale = app.resume(undefined, click(view));
  if (Array.isArray(stale)) await app.work(...stale);
  assert.ok(app.requests.length - before <= view.paused.nextCalls,
    'the old panel permitted ' + view.paused.nextCalls + ' calls, the click sent ' + (app.requests.length - before));
});

test('a ninth stopped run discovered from its marker counts once and retires the oldest', async t => {
  let hang = false;
  const app = enabledFixture(t, { toolCount: 0, generate: (output: unknown, { rows: [row] }: { readonly rows: readonly { readonly statements?: unknown }[] }) => !row?.statements ? Effect.succeed(output)
    : hang ? Effect.never : Effect.fail(new FeatureGenerationError({ code: 'deadline', retryable: true })) });
  for (let i = 1; i <= 8; i++) await app.work(i === 1 ? first : app.addRun(i, long));
  hang = true;
  const second = (await app.execute(app.addRun(9, long))).jobs[0];
  const final = (await app.execute(second)).jobs[0];
  const fiber = Effect.runFork(Effect.scoped(app.effect(final)));
  while (app.requests.length < 27) await new Promise(resolve => setImmediate(resolve));
  await Effect.runPromise(Fiber.interrupt(fiber));
  app.restart();
  const report = await app.read();
  assert.deepEqual([report.stopped.length, report.stopped[0].runId, report.stopped.at(-1).runId, report.unlisted], [8, 'run-2', 'run-9', 1]);
});

test('a paid step waiting behind eight unpaid runs survives the limit', async t => {
  const app = three(t);
  refuse(app, 1);
  await app.work(first);
  for (let i = 2; i <= 9; i++) await app.work(app.addRun(i, small));
  const { paused } = await app.read();
  assert.deepEqual([paused.runs, paused.dropped, paused.savedSteps, runsOf(app).sort((a, b) => a.ordinal - b.ordinal)[0]?.runId], [8, 1, 1, 'run']);
});

test('a first saved answer is visible immediately after Stop, while still inside the chain timeout', async t => {
  rs.useFakeTimers({ toFake: ['Date'], now: Date.parse(first.payload.completedAt) + 60_000 });
  t.onTestFinished(() => { rs.useRealTimers(); });
  const app = three(t);
  await rejected(app, first);
  await app.work(app.addRun(2, { ...small, status: 'interrupted' }));
  assert.equal(saved(app), 1);
  const report = await app.read();
  assert.equal(report.paused?.savedSteps, 1);
  assert.equal(app.requests.length, 1);
});

test('Stop at the actual reservation boundary leaves an uncertain first request visible after a newer completion', async t => {
  let crash = true;
  const app = enabledFixture(t, { toolCount: 0, onWrite: ({ mutationId }: Commit) => {
    if (crash && mutationId.startsWith('reserve-')) throw Error('power cut');
  } });
  await assert.rejects(app.execute(first));
  assert.equal(app.requests.length, 0);
  crash = false;
  app.restart();
  await app.work(app.addRun(2, { ...small, status: 'interrupted' }), app.addRun(3, small));
  const report = await app.read();
  assert.ok(report.stopped?.some((r: { readonly runId: string; readonly reason: string }) => r.runId === 'run' && r.reason === 'answer-lost'),
    'a bare reservation cannot prove a send or authorize a silent retry');
  assert.equal(app.requests.length, 1);
});

test('two unaccepted first answers plus another completion all remain discoverable', async t => {
  const app = three(t);
  const two = app.addRun(2, long);
  await rejected(app, two);
  await rejected(app, first);
  await app.work(app.addRun(3, small));
  for (let i = 0; i < 3; i++) {
    const report = await app.read();
    if (!report.paused) break;
    const jobs = app.resume(undefined, click(report));
    if (Array.isArray(jobs)) await app.work(...jobs);
  }
  assert.deepEqual(await Promise.all(['run','run-2','run-3'].map(async runId => (await app.history({runId})).state)), ['ready','ready','ready']);
  once(app);
});

test('a single-request opt-in quotes no calls for a completed answer awaiting publication', async t => {
  const app = fixture(t, { toolCount: 0, textRepeats: 1 });
  app.configure(true, false, false);
  await rejected(app, first);
  await app.work(app.addRun(2, { ...small, status: 'interrupted' }));
  const report = await app.read();
  assert.deepEqual([report.paused?.savedSteps, report.paused?.nextCalls], [1, 0]);
  await app.work(...app.resume(undefined, click(report)));
  assert.equal((await app.read()).state, 'ready');
  assert.equal(app.requests.length, 1);
});

test('a newer result preserves an uncertain single-request reservation for explicit restart', async t => {
  let crash = true;
  const options = { toolCount: 0, textRepeats: 1, onWrite: ({ mutationId }: Commit) => {
    if (crash && mutationId.startsWith('reserve-')) throw Error('power cut');
  } };
  const app = fixture(t, options);
  app.configure(true, false, false);
  await assert.rejects(app.execute(first));
  assert.equal((await app.read()).stopped?.[0].reason, 'answer-lost');
  crash = false;
  app.restart();
  await app.work(app.addRun(2, { ...small, status: 'interrupted' }), app.addRun(3, small));
  const report = await app.read();
  assert.equal(app.requests.length, 1);
  assert.equal(report.stopped?.[0].runId, 'run');
  await app.work(...app.resume(undefined, { ...click(report), resend: 'run' }));
  assert.equal((await app.history({ runId: 'run' })).state, 'ready');
  assert.equal(app.requests.length, 2);
});

for (const ids of [[1, 2, 3], [1, 3, 2], [2, 1, 3], [2, 3, 1], [3, 1, 2], [3, 2, 1]]) {
  for (const when of ['before retry', 'after retry', 'after queue']) {
    test(`rejected checkpoint with claim order ${ids.join(', ')} and third completion ${when}`, async t => {
      const app = three(t);
      const jobs = [first, app.addRun(2, small), app.addRun(3, long)];
      const [lost, active, third] = ids.map(i => jobs[i - 1]);
      assert.ok(lost && active && third);
      await rejected(app, lost);
      const pending = [...(await app.execute(active)).jobs];
      if (when === 'before retry') pending.push(...(await app.execute(third)).jobs);
      pending.push(...(await app.execute(lost, 2)).jobs);
      if (when === 'after retry') pending.push(...(await app.execute(third)).jobs);
      await app.work(...pending);
      if (when === 'after queue') await app.work(third);
      for (let i = 0; i < 3; i++) {
        const report = await app.read();
        if (!report.paused?.runs) break;
        await app.work(...app.resume(undefined, click(report)));
      }
      once(app);
      const paid = app.records().filter(row => row.status === 'summary-step' && row.output);
      const unfinished = app.records().filter(row => row.status === 'reserved' && paid.some(step => step.interval === row.interval));
      assert.deepEqual(unfinished.map(row => row.runId), [], 'every checkpointed run must finish after Continue');
      assert.equal((await app.history({ runId: lost.payload.runId })).state, 'ready');
    });
  }
}
