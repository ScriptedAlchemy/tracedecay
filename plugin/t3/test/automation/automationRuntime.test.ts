import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from '@rstest/core';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Layer from 'effect/Layer';
import * as TestClock from 'effect/testing/TestClock';
import {
  AutomationConfig, ContentGenerator, GenerationFailure, SummaryGenerator,
  type AutomationSettings, type Billing, type FileJob, type SummaryClaim, type SummaryKey,
} from '../../src/automation/contracts.ts';
import { RunLedger } from '../../src/automation/runLedger.ts';
import {
  automationStoreLayer, automationTick, observeSummarySource, retrySummaryExplicitly,
  runAutomation, runJobExplicitly, withAutomationLease,
} from '../../src/automation/runtime.ts';
import { SummaryQueue } from '../../src/automation/summaryQueue.ts';
import { summaryRequest } from '../summaryRequest.ts';

const hour = 3_600_000;
const job = (id: string, patch: Partial<FileJob> = {}): FileJob => ({ id, enabled: true, schedule: { kind: 'interval', everyMs: hour }, output: id + '.md', paid: true, ...patch });

const records = (jobId: string) => RunLedger.use(ledger => ledger.records('user_job:' + jobId));
const summaryOf = (key: SummaryKey) => SummaryQueue.use(queue => queue.read(key));

type State = { settings: AutomationSettings; jobs: readonly FileJob[]; content: string[]; summaries: string[] };
type Options = {
  readonly jobs: readonly FileJob[];
  readonly onContent?: (item: FileJob, runId: string, state: State) => Effect.Effect<{ text: string; billing: Billing }, GenerationFailure>;
  readonly onSummary?: (claim: SummaryClaim, state: State) => Effect.Effect<{ billing: Billing }, GenerationFailure>;
};

function harness(t: TestContext, {
  jobs, onContent = () => Effect.succeed({ text: 'report', billing: 'charged' }), onSummary = () => Effect.succeed({ billing: 'charged' }),
}: Options) {
  const dir = mkdtempSync(join(tmpdir(), 'td-automation-runtime-'));
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const state: State = { settings: { enabled: true, backend: 'codex', paidGeneration: 'allowed' }, jobs, content: [], summaries: [] };
  const services = Layer.mergeAll(
    automationStoreLayer({ file: join(dir, 'automation.sqlite'), outputRoot: join(dir, 'out') }),
    Layer.succeed(AutomationConfig, {
      settings: Effect.sync(() => state.settings),
      job: id => Effect.sync(() => state.jobs.find(item => item.id === id) ?? null),
      summaryConsent: () => Effect.succeed(true),
    }),
    Layer.succeed(ContentGenerator, { generate: (item, runId) => Effect.suspend(() => {
      state.content.push(item.id);
      return onContent(item, runId, state);
    }) }),
    Layer.succeed(SummaryGenerator, summaryRequest(claim => {
      state.summaries.push(claim.sessionId);
      return onSummary(claim, state);
    })),
  );
  type Services = Layer.Success<typeof services>;
  const run = <A, E>(effect: Effect.Effect<A, E, Services>) => Effect.runPromise(effect.pipe(Effect.provide(services)));
  const leased = <A, E>(effect: Effect.Effect<A, E, Services>) => run(withAutomationLease({ owner: 'cli', leaseTtlMs: 60_000 }, effect));
  const tick = (nowMs: number) => leased(automationTick({ nowMs, jobs: Effect.sync(() => state.jobs), summaryLimit: 8 }));
  return { dir, state, services, run, leased, tick };
}

test('the scheduler honors the opted-in interval on the Effect clock and releases its lease when stopped', async t => {
  const h = harness(t, { jobs: [job('nightly', { paid: false })] });
  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  const io = Effect.promise(() => sleep(25));
  // Advancing the clock before a run settles would count simulated time as attempt duration.
  const settledRuns = (count: number) => Effect.gen(function* () {
    const ledger = yield* RunLedger;
    for (let i = 0; i < 200; i++) {
      const records = yield* ledger.records('user_job:nightly');
      if (records.length === count && records.every(record => record.completedAtMs !== null)) return records;
      yield* Effect.promise(() => sleep(10));
    }
    return assert.fail('runs did not settle');
  });
  await h.run(Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(runAutomation({
      owner: 'daemon', leaseTtlMs: 180_000, tickEveryMs: 60_000, summaryLimit: 8, jobs: Effect.sync(() => h.state.jobs),
    }));
    yield* settledRuns(1);
    assert.deepEqual(h.state.content, ['nightly']);
    assert.equal(readFileSync(join(h.dir, 'out/nightly.md'), 'utf8'), 'report');
    // Another process cannot take authority while the scheduler is alive.
    const ledger = yield* RunLedger;
    assert.equal((yield* Effect.flip(ledger.acquireLease('other', 0, 1_000))).reason, 'busy');
    yield* observeSummarySource({ provider: 'codex', sessionId: 's1' }, 3);
    for (let minute = 1; minute < 60; minute++) {
      yield* TestClock.adjust(60_000);
      yield* io;
    }
    assert.deepEqual(h.state.content, ['nightly']);
    assert.deepEqual(h.state.summaries, ['s1']);
    yield* TestClock.adjust(60_000);
    yield* settledRuns(2);
    assert.deepEqual(h.state.content, ['nightly', 'nightly']);
    yield* Fiber.interrupt(fiber);
    assert.deepEqual(yield* ledger.acquireLease('other', 3_600_001, 1_000), { takeover: true });
  }).pipe(Effect.provide(TestClock.layer())));
});

test('opting out or closing the billing fence mid-pass stops the next paid step', async t => {
  const h = harness(t, {
    jobs: [job('first'), job('second')],
    onContent: (item, _runId, state) => Effect.sync(() => {
      state.settings = { ...state.settings, paidGeneration: 'refused' };
      return { text: item.id, billing: 'charged' };
    }),
  });
  await h.tick(Date.now() + hour);
  assert.deepEqual(h.state.content, ['first']);
  const [second] = await h.run(records('second'));
  assert.deepEqual([second?.status, second?.failure?.code], ['skipped', 'paid-refused']);
  assert.equal(existsSync(join(h.dir, 'out/second.md')), false);

  // The summary worker re-reads opt-in before each dispatch, not once per pass.
  h.state.settings = { enabled: true, backend: 'codex', paidGeneration: 'allowed' };
  h.state.jobs = [];
  const summaries = harness(t, {
    jobs: [],
    onSummary: (_claim, state) => Effect.sync(() => {
      state.settings = { ...state.settings, enabled: false };
      return { billing: 'charged' };
    }),
  });
  for (const sessionId of ['a', 'b']) await summaries.run(observeSummarySource({ provider: 'codex', sessionId }, 1));
  await summaries.tick(Date.now());
  assert.deepEqual(summaries.state.summaries, ['a']);
  // The opt-out arrived while the first request was out, so its paid answer is not published.
  const a = await summaries.run(summaryOf({ provider: 'codex', sessionId: 'a' }));
  assert.deepEqual([a?.state, a?.failureCode, a?.billing], ['unavailable', 'automation-disabled', 'charged']);
  const b = await summaries.run(summaryOf({ provider: 'codex', sessionId: 'b' }));
  assert.deepEqual([b?.state, b?.dispatchedAtMs, b?.billing], ['pending', null, 'none']);
});

test('an ambiguous paid dispatch parks until an operator explicitly accepts the possible charge', async t => {
  let fail = true;
  const unknown = () => new GenerationFailure({ code: 'timeout-after-send', sent: 'unknown', retryable: true });
  const h = harness(t, {
    jobs: [job('nightly')],
    onContent: () => fail ? Effect.fail(unknown()) : Effect.succeed({ text: 'ok', billing: 'charged' }),
    onSummary: () => fail ? Effect.fail(unknown()) : Effect.succeed({ billing: 'charged' }),
  });
  const key = { provider: 'codex', sessionId: 's1' };
  const base = Date.now();
  await h.run(observeSummarySource(key, 4));
  await h.tick(base);
  const [run] = await h.run(records('nightly'));
  assert.deepEqual([run?.status, run?.billing], ['indeterminate', 'uncertain']);
  assert.ok(run);
  assert.equal((await h.run(summaryOf(key)))?.state, 'uncertain');

  // Time, new source and later passes never retry it automatically, even once the provider recovers.
  fail = false;
  await h.run(observeSummarySource(key, 9));
  for (let hours = 1; hours <= 12; hours++) await h.tick(base + hours * hour);
  assert.deepEqual([h.state.content.length, h.state.summaries.length], [1, 1]);

  const { runId } = run;
  assert.deepEqual(await h.leased(runJobExplicitly({ jobId: 'nightly', expectedRunId: runId, acknowledgeUncertainBilling: false })),
    { status: 'refused', reason: 'uncertain-unacknowledged' });
  const ran = await h.leased(runJobExplicitly({ jobId: 'nightly', expectedRunId: runId, acknowledgeUncertainBilling: true }));
  assert.equal(ran.status, 'ran');
  assert.equal(ran.result.record.trigger, 'explicit');
  assert.equal(ran.result.record.status, 'succeeded');
  const after = await h.run(records('nightly'));
  assert.equal(typeof after.find(record => record.runId === runId)?.acknowledgedAtMs, 'number');
  assert.equal(readFileSync(join(h.dir, 'out/nightly.md'), 'utf8'), 'ok');

  const entry = await h.run(summaryOf(key));
  assert.ok(entry);
  assert.deepEqual(await h.leased(retrySummaryExplicitly({ key, expectedGeneration: entry.generation, acknowledgeUncertainBilling: false })),
    { status: 'refused', reason: 'uncertain-unacknowledged' });
  assert.equal((await h.leased(retrySummaryExplicitly({ key, expectedGeneration: entry.generation, acknowledgeUncertainBilling: true }))).status,
    'queued');
  await h.tick(base + 13 * hour);
  const converged = await h.run(summaryOf(key));
  assert.deepEqual([converged?.state, converged?.attemptedSourceId], ['current', 9]);
  assert.equal(h.state.summaries.length, 2);
});

test('a restarted authority recovers a lost run instead of repeating it', async t => {
  const h = harness(t, { jobs: [job('nightly')] });
  const base = Date.now();
  await h.run(Effect.gen(function* () {
    const ledger = yield* RunLedger;
    // A previous process reserved and died while holding a lease that has since lapsed.
    yield* ledger.acquireLease('dead', base - 10_000, 1_000);
    yield* ledger.reserve({ runId: 'lost', taskKey: 'user_job:nightly', trigger: 'scheduler', backend: 'codex', paid: true, nowMs: base - 9_000 });
  }));
  for (let hours = 0; hours < 3; hours++) await h.tick(base + hours * hour);
  assert.deepEqual(h.state.content, []);
  const runs = await h.run(records('nightly'));
  assert.deepEqual(runs.map(record => [record.runId, record.status, record.billing]), [['lost', 'indeterminate', 'uncertain']]);
});
