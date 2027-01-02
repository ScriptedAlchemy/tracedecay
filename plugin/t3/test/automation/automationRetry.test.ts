import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from '@rstest/core';
import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';
import type * as Scope from 'effect/Scope';
import {
  AutomationConfig, AutomationError, jobTaskKey,
  type AutomationSettings, type FileJob, type RetryDecision, type RetryRequest, type RunRecord, type SummaryKey,
} from '../../src/automation/contracts.ts';
import { retryFileJob, retrySummary } from '../../src/automation/retry.ts';
import { makeRunLedger, RunLedger, type RunLedgerShape } from '../../src/automation/runLedger.ts';
import { makeSummaryQueue, SummaryQueue, type SummaryQueueShape } from '../../src/automation/summaryQueue.ts';

const scratch = (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'td-automation-retry-'));
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return { queueFile: join(dir, 'queue.sqlite'), ledgerFile: join(dir, 'ledger.sqlite') };
};
const scoped = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(effect));

const settings: AutomationSettings = { enabled: true, backend: 'codex', paidGeneration: 'allowed' };
const nightly: FileJob = { id: 'nightly', enabled: true, schedule: { kind: 'manual' }, output: 'nightly.md', paid: true };
const key = { provider: 'codex', sessionId: 's1' };

/** Fake operator configuration that records every read. Reads yield so concurrent retries interleave. */
function fakeConfig({ current = settings, jobs = { nightly }, consent = true }: {
  current?: AutomationSettings; jobs?: Readonly<Record<string, FileJob>>; consent?: boolean;
} = {}) {
  const calls: { settings: number; job: string[]; consent: SummaryKey[] } = { settings: 0, job: [], consent: [] };
  const service: AutomationConfig['Service'] = {
    settings: Effect.yieldNow.pipe(Effect.andThen(Effect.sync(() => { calls.settings += 1; return current; }))),
    job: id => Effect.sync(() => { calls.job.push(id); return jobs[id] ?? null; }),
    summaryConsent: value => Effect.yieldNow.pipe(Effect.andThen(Effect.sync(() => {
      calls.consent.push({ provider: value.provider, sessionId: value.sessionId });
      return consent;
    }))),
  };
  return { calls, service };
}

const isRequest = <K extends RetryRequest['kind']>(
  request: RetryRequest, kind: K,
): request is Extract<RetryRequest, { kind: K }> => request.kind === kind;

/** Synchronous recording policy. */
function recordingPolicy(decide: (request: RetryRequest) => RetryDecision) {
  const requests: RetryRequest[] = [];
  const authorize = (request: RetryRequest) => {
    requests.push(structuredClone(request));
    return decide(request);
  };
  const request = <K extends RetryRequest['kind']>(kind: K) => {
    const [first] = requests;
    assert.ok(first && isRequest(first, kind));
    return first;
  };
  return { requests, authorize, request };
}

/** Records callback invocations before the returned effect starts. */
function recordingRun(inspect: () => Effect.Effect<void> = () => Effect.void) {
  const calls: { job: FileJob; runId: string }[] = [];
  const run = (job: FileJob, runId: string) => {
    calls.push({ job: structuredClone(job), runId });
    return inspect().pipe(Effect.as({ delivered: runId }));
  };
  return { calls, run };
}

type FakeConfig = ReturnType<typeof fakeConfig>;
const withSummary = (queue: SummaryQueueShape, config: FakeConfig) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(
  Effect.provideService(SummaryQueue, queue), Effect.provideService(AutomationConfig, config.service));
const withJob = (ledger: RunLedgerShape, config: FakeConfig) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(
  Effect.provideService(RunLedger, ledger), Effect.provideService(AutomationConfig, config.service));

/** Drives one summary through a dispatched attempt whose paid outcome is unknown. */
const uncertainSummary = (queue: SummaryQueueShape) => Effect.gen(function* () {
  yield* queue.observe(key, 10);
  const [claim] = yield* queue.claimDue(0, 8);
  assert.ok(claim);
  const dispatched = yield* queue.dispatch(claim, 1, 'approved');
  return yield* queue.settle(dispatched, { state: 'uncertain', code: 'timeout' });
});

/** Writes an older failed run and a newer paid run whose outcome is unknown. */
const indeterminateJob = (ledger: RunLedgerShape) => Effect.gen(function* () {
  const taskKey = jobTaskKey('nightly');
  yield* ledger.reserve({ runId: 'run-0', taskKey, trigger: 'scheduler', backend: 'codex', paid: true, nowMs: 1_000 });
  yield* ledger.settle('run-0', { status: 'failed', billing: 'none', failure: { code: 'provider', retryable: true } }, 1_500);
  yield* ledger.reserve({ runId: 'run-1', taskKey, trigger: 'scheduler', backend: 'codex', paid: true, nowMs: 2_000 });
  return yield* ledger.settle('run-1', {
    status: 'indeterminate', billing: 'uncertain', failure: { code: 'interrupted', retryable: false }, receipt: null,
  }, 2_500);
});

test('a refused summary retry reports the policy reason and leaves the queue file byte-identical', async t => {
  const { queueFile } = scratch(t);
  await scoped(Effect.gen(function* () {
    const queue = yield* makeSummaryQueue(queueFile);
    const uncertain = yield* uncertainSummary(queue);
    const refusedSettings: AutomationSettings = { enabled: true, backend: 'codex', paidGeneration: 'refused' };
    const config = fakeConfig({ current: refusedSettings, consent: false });
    const policy = recordingPolicy(() => ({ action: 'refuse', reason: 'consent-withdrawn' }));
    const before = readFileSync(queueFile);

    const result = yield* retrySummary({
      key, expectedGeneration: uncertain.generation, acknowledgeUncertainBilling: true, authorize: policy.authorize,
    }).pipe(withSummary(queue, config));

    assert.deepEqual(result, { status: 'refused', reason: 'consent-withdrawn' });
    assert.deepEqual(policy.requests, [{
      kind: 'summary', entry: uncertain, expectedGeneration: uncertain.generation,
      acknowledgeUncertainBilling: true, settings: refusedSettings, consent: false,
    }]);
    assert.deepEqual(config.calls.consent, [key]);
    assert.deepEqual(readFileSync(queueFile), before);
    assert.deepEqual(yield* queue.read(key), uncertain);

    // A missing session reaches the policy as `null` and is still refused without a write.
    const missing = { provider: 'codex', sessionId: 'absent' };
    const notFound = recordingPolicy(request => request.kind === 'summary' && request.entry === null
      ? { action: 'refuse', reason: 'not-found' } : { action: 'allow', acknowledge: false });
    const absent = yield* retrySummary({
      key: missing, expectedGeneration: 1, acknowledgeUncertainBilling: false, authorize: notFound.authorize,
    }).pipe(withSummary(queue, config));
    assert.deepEqual(absent, { status: 'refused', reason: 'not-found' });
    assert.equal(notFound.requests.length, 1);
    assert.equal(notFound.request('summary').entry, null);
    assert.deepEqual(readFileSync(queueFile), before);
    assert.equal(yield* queue.read(missing), null);
  }));
});

test('an uncertain summary reopens only once authorized and the input billing flag reaches the policy', async t => {
  const { queueFile } = scratch(t);
  await scoped(Effect.gen(function* () {
    const queue = yield* makeSummaryQueue(queueFile);
    const uncertain = yield* uncertainSummary(queue);
    const config = fakeConfig();
    // Mirrors the billing fence: an uncertain paid attempt needs explicit acceptance.
    const policy = recordingPolicy(request => {
      const unresolved = request.kind === 'summary' && request.entry?.state === 'uncertain';
      return unresolved && !request.acknowledgeUncertainBilling
        ? { action: 'refuse', reason: 'uncertain-unacknowledged' } : { action: 'allow', acknowledge: unresolved };
    });
    const retry = (acknowledgeUncertainBilling: boolean) => retrySummary({
      key, expectedGeneration: uncertain.generation, acknowledgeUncertainBilling, authorize: policy.authorize,
    }).pipe(withSummary(queue, config));
    const before = readFileSync(queueFile);

    assert.deepEqual(yield* retry(false), { status: 'refused', reason: 'uncertain-unacknowledged' });
    assert.deepEqual(readFileSync(queueFile), before);
    assert.equal((yield* queue.read(key))?.state, 'uncertain');

    const premature = yield* retrySummary({
      key, expectedGeneration: uncertain.generation, acknowledgeUncertainBilling: false,
      authorize: () => ({ action: 'allow', acknowledge: true }),
    }).pipe(withSummary(queue, config));
    assert.deepEqual(premature, { status: 'refused', reason: 'uncertain-unacknowledged' });
    assert.deepEqual(readFileSync(queueFile), before);

    const queued = yield* retry(true);
    assert.deepEqual(policy.requests.map(request => request.acknowledgeUncertainBilling), [false, true]);
    assert.ok(policy.requests.every(request => request.kind === 'summary' && request.consent === true && request.entry?.generation === uncertain.generation));
    assert.equal(queued.status, 'queued');
    assert.deepEqual(queued.entry, yield* queue.read(key));
    assert.equal(queued.entry.state, 'pending');
    assert.equal(queued.entry.generation, uncertain.generation + 1);
    // Reopening only queues the work; no claim or paid dispatch happens inside the retry.
    assert.equal(queued.entry.claimId, null);
    assert.equal(queued.entry.dispatchedAtMs, null);
    assert.deepEqual(yield* queue.abandonedClaims(), []);
  }));
});

test('two concurrent summary retries at one generation queue once and the other fails stale', async t => {
  const { queueFile } = scratch(t);
  await scoped(Effect.gen(function* () {
    const setup = yield* makeSummaryQueue(queueFile);
    const uncertain = yield* uncertainSummary(setup);
    // Separate connections model two operators retrying from different processes.
    const first = yield* makeSummaryQueue(queueFile);
    const second = yield* makeSummaryQueue(queueFile);
    const policy = recordingPolicy(() => ({ action: 'allow', acknowledge: true }));
    const retry = (queue: SummaryQueueShape) => retrySummary({
      key, expectedGeneration: uncertain.generation, acknowledgeUncertainBilling: true, authorize: policy.authorize,
    }).pipe(withSummary(queue, fakeConfig()), Effect.result);

    const results = yield* Effect.all([retry(first), retry(second)], { concurrency: 2 });

    const queued = results.filter(Result.isSuccess).map(result => result.success);
    const failures = results.filter(Result.isFailure).map(result => result.failure);
    const [winner] = queued;
    const [failure] = failures;
    assert.equal(queued.length, 1);
    assert.equal(winner?.status, 'queued');
    assert.equal(failures.length, 1);
    assert.ok(failure instanceof AutomationError);
    assert.equal(failure.reason, 'stale');
    const latest = yield* setup.read(key);
    assert.ok(latest);
    assert.deepEqual(winner.entry, latest);
    assert.equal(latest.generation, uncertain.generation + 1);
    assert.equal(latest.state, 'pending');
  }));
});

test('a refused job retry runs nothing and leaves the ledger file byte-identical', async t => {
  const { ledgerFile } = scratch(t);
  await scoped(Effect.gen(function* () {
    const ledger = yield* makeRunLedger(ledgerFile);
    yield* indeterminateJob(ledger);
    const records = yield* ledger.records(jobTaskKey('nightly'));
    const refusedSettings: AutomationSettings = { enabled: true, backend: 'codex', paidGeneration: 'refused' };
    const config = fakeConfig({ current: refusedSettings });
    const policy = recordingPolicy(request => request.kind === 'job' && request.job?.paid && request.settings.paidGeneration === 'refused'
      ? { action: 'refuse', reason: 'paid-refused' } : { action: 'allow', acknowledge: true });
    const rerun = recordingRun();
    const before = readFileSync(ledgerFile);

    // The billing flag is set, so only the refusal keeps the acknowledgement from being written.
    const result = yield* retryFileJob({
      jobId: 'nightly', expectedRunId: 'run-1', acknowledgeUncertainBilling: true, runId: 'run-2', nowMs: 9_000,
      authorize: policy.authorize, run: rerun.run,
    }).pipe(withJob(ledger, config));

    assert.deepEqual(result, { status: 'refused', reason: 'paid-refused' });
    assert.deepEqual(policy.requests, [{
      kind: 'job', job: nightly, records, expectedRunId: 'run-1', acknowledgeUncertainBilling: true, settings: refusedSettings,
    }]);
    assert.deepEqual(policy.request('job').records.map(record => record.runId), ['run-1', 'run-0']);
    assert.deepEqual(rerun.calls, []);
    assert.deepEqual(readFileSync(ledgerFile), before);
    assert.equal((yield* ledger.read('run-1'))?.acknowledgedAtMs, null);

    // A removed job reaches the policy as `null` together with its surviving history.
    const removed = recordingPolicy(request => request.kind === 'job' && request.job === null
      ? { action: 'refuse', reason: 'not-found' } : { action: 'allow', acknowledge: false });
    const gone = yield* retryFileJob({
      jobId: 'nightly', expectedRunId: 'run-1', acknowledgeUncertainBilling: false, runId: 'run-3', nowMs: 9_500,
      authorize: removed.authorize, run: rerun.run,
    }).pipe(withJob(ledger, fakeConfig({ jobs: {} })));
    assert.deepEqual(gone, { status: 'refused', reason: 'not-found' });
    assert.equal(removed.request('job').job, null);
    assert.deepEqual(removed.request('job').records.map(record => record.runId), ['run-1', 'run-0']);
    assert.deepEqual(rerun.calls, []);
    assert.deepEqual(readFileSync(ledgerFile), before);
  }));
});

test('an authorized job acknowledgement is durable before the rerun starts with the new run id', async t => {
  const { ledgerFile } = scratch(t);
  await scoped(Effect.gen(function* () {
    const ledger = yield* makeRunLedger(ledgerFile);
    yield* indeterminateJob(ledger);
    // A second connection proves the acknowledgement was committed, not merely held in a transaction.
    const observer = yield* makeRunLedger(ledgerFile);
    const config = fakeConfig();
    const policy = recordingPolicy(request => request.acknowledgeUncertainBilling
      ? { action: 'allow', acknowledge: true } : { action: 'refuse', reason: 'uncertain-unacknowledged' });
    const seen: (RunRecord | null)[] = [];
    const rerun = recordingRun(() => {
      seen.push(Effect.runSync(observer.read('run-1')));
      return Effect.void;
    });
    const retry = (acknowledgeUncertainBilling: boolean) => retryFileJob({
      jobId: 'nightly', expectedRunId: 'run-1', acknowledgeUncertainBilling, runId: 'run-2', nowMs: 7_000,
      authorize: policy.authorize, run: rerun.run,
    }).pipe(withJob(ledger, config));
    const before = readFileSync(ledgerFile);

    assert.deepEqual(yield* retry(false), { status: 'refused', reason: 'uncertain-unacknowledged' });
    assert.deepEqual(readFileSync(ledgerFile), before);
    assert.deepEqual(rerun.calls, []);

    const result = yield* retry(true);
    assert.deepEqual(result, { status: 'ran', result: { delivered: 'run-2' } });
    assert.deepEqual(policy.requests.map(request => request.acknowledgeUncertainBilling), [false, true]);
    assert.deepEqual(rerun.calls, [{ job: nightly, runId: 'run-2' }]);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.status, 'indeterminate');
    assert.equal(seen[0]?.acknowledgedAtMs, 7_000);
    assert.equal((yield* ledger.read('run-1'))?.acknowledgedAtMs, 7_000);
  }));
});

test('a job retry allowed without acknowledgement reruns without touching the ledger', async t => {
  const { ledgerFile } = scratch(t);
  await scoped(Effect.gen(function* () {
    const ledger = yield* makeRunLedger(ledgerFile);
    const taskKey = jobTaskKey('nightly');
    yield* ledger.reserve({ runId: 'run-0', taskKey, trigger: 'scheduler', backend: 'codex', paid: true, nowMs: 1_000 });
    yield* ledger.settle('run-0', { status: 'failed', billing: 'none', failure: { code: 'provider', retryable: true } }, 1_500);
    const before = readFileSync(ledgerFile);
    const policy = recordingPolicy(() => ({ action: 'allow', acknowledge: false }));
    const unchangedAtRun: boolean[] = [];
    const rerun = recordingRun(() => Effect.sync(() => { unchangedAtRun.push(readFileSync(ledgerFile).equals(before)); }));

    const result = yield* retryFileJob({
      jobId: 'nightly', expectedRunId: 'run-0', acknowledgeUncertainBilling: false, runId: 'run-1', nowMs: 3_000,
      authorize: policy.authorize, run: rerun.run,
    }).pipe(withJob(ledger, fakeConfig()));

    assert.deepEqual(result, { status: 'ran', result: { delivered: 'run-1' } });
    assert.deepEqual(policy.request('job').records.map(record => record.runId), ['run-0']);
    assert.deepEqual(unchangedAtRun, [true]);
    assert.equal((yield* ledger.read('run-0'))?.acknowledgedAtMs, null);
  }));
});

test('a stale acknowledgement fails typed and prevents the rerun', async t => {
  const { ledgerFile } = scratch(t);
  await scoped(Effect.gen(function* () {
    const ledger = yield* makeRunLedger(ledgerFile);
    yield* indeterminateJob(ledger);
    const policy = recordingPolicy(() => ({ action: 'allow', acknowledge: true }));
    const rerun = recordingRun();
    const retry = (expectedRunId: string) => retryFileJob({
      jobId: 'nightly', expectedRunId, acknowledgeUncertainBilling: true, runId: 'run-2', nowMs: 8_000,
      authorize: policy.authorize, run: rerun.run,
    }).pipe(withJob(ledger, fakeConfig()), Effect.flip);

    // A prior acknowledgement must make the ledger reject another one, even after an allow decision.
    const other = yield* makeRunLedger(ledgerFile);
    yield* other.acknowledge('run-1', 7_500);
    const acknowledged = readFileSync(ledgerFile);
    const stale = yield* retry('run-1');
    assert.ok(stale instanceof AutomationError);
    assert.equal(stale.reason, 'stale');
    assert.deepEqual(rerun.calls, []);
    assert.deepEqual(readFileSync(ledgerFile), acknowledged);
    assert.equal((yield* ledger.read('run-1'))?.acknowledgedAtMs, 7_500);

    // A settled run that was never indeterminate cannot be acknowledged either.
    const notIndeterminate = yield* retry('run-0');
    assert.ok(notIndeterminate instanceof AutomationError);
    assert.equal(notIndeterminate.reason, 'stale');
    assert.deepEqual(rerun.calls, []);
    assert.deepEqual(readFileSync(ledgerFile), acknowledged);
  }));
});

test('a billing acknowledgement needs the explicit flag even when the policy asks for one', async t => {
  const { ledgerFile } = scratch(t);
  await scoped(Effect.gen(function* () {
    const ledger = yield* makeRunLedger(ledgerFile);
    yield* indeterminateJob(ledger);
    const before = readFileSync(ledgerFile);
    const policy = recordingPolicy(() => ({ action: 'allow', acknowledge: true }));
    const rerun = recordingRun();

    const outcome = yield* retryFileJob({
      jobId: 'nightly', expectedRunId: 'run-1', acknowledgeUncertainBilling: false, runId: 'run-2', nowMs: 8_000,
      authorize: policy.authorize, run: rerun.run,
    }).pipe(withJob(ledger, fakeConfig()));

    assert.equal(policy.request('job').acknowledgeUncertainBilling, false);
    assert.deepEqual(outcome, { status: 'refused', reason: 'uncertain-unacknowledged' });
    assert.deepEqual(rerun.calls, []);
    assert.deepEqual(readFileSync(ledgerFile), before);
    assert.equal((yield* ledger.read('run-1'))?.acknowledgedAtMs, null);
  }));
});
