import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from '@rstest/core';
import * as Effect from 'effect/Effect';
import type * as Scope from 'effect/Scope';
import * as Fiber from 'effect/Fiber';
import * as Layer from 'effect/Layer';
import {
  AutomationConfig, type AutomationSettings, type FileJob, type QueuedGateDecision, type RetryDecision, type RetryRequest,
  type RunRecord, type SummaryEntry,
} from '../../src/automation/contracts.ts';
import { makeFileSink } from '../../src/automation/fileWrite.ts';
import { occurrenceId } from '../../src/automation/occurrence.ts';
import { decideQueued } from '../../src/automation/queuedGate.ts';
import { sha256 } from '../../src/automation/receipt.ts';
import { recoverAutomation } from '../../src/automation/recovery.ts';
import { authorizeRetry } from '../../src/automation/retryPolicy.ts';
import { AutomationLeaseOwner, makeRunLedger, RunLedger } from '../../src/automation/runLedger.ts';
import { makeSummaryQueue, SummaryQueue } from '../../src/automation/summaryQueue.ts';

const scratchDir = (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'td-automation-policy-'));
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(effect));
const settings: AutomationSettings = { enabled: true, backend: 'codex', paidGeneration: 'allowed' };
const job: FileJob = { id: 'nightly', enabled: true, schedule: { kind: 'interval', everyMs: 3_600_000 }, output: 'reports/out.md', paid: true };
const record = (patch: Partial<RunRecord> = {}): RunRecord => ({
  runId: 'r1', taskKey: 'user_job:nightly', trigger: 'scheduler', status: 'succeeded', backend: 'codex', startedAtMs: 0,
  completedAtMs: 1, billing: 'charged', failure: null, receipt: null, acknowledgedAtMs: null, ...patch,
});
const reason = (decision: QueuedGateDecision | RetryDecision) => 'reason' in decision ? decision.reason : undefined;

test('the file sink replaces the target atomically and refuses escapes without leaving private files', async t => {
  const root = join(scratchDir(t), 'out');
  const sink = makeFileSink(root);
  const written = await Effect.runPromise(sink.write('reports/out.md', 'first'));
  assert.equal(readFileSync(join(root, 'reports/out.md'), 'utf8'), 'first');
  assert.equal(written.contentDigest, sha256('first'));
  assert.match(written.targetDigest, /^sha256:[0-9a-f]{64}$/);
  assert.equal(lstatSync(join(root, 'reports/out.md')).mode & 0o777, 0o600);
  await Effect.runPromise(sink.write('reports/out.md', 'second'));
  assert.equal(readFileSync(join(root, 'reports/out.md'), 'utf8'), 'second');

  const outside = join(scratchDir(t), 'outside');
  mkdirSync(outside);
  symlinkSync(outside, join(root, 'linked'));
  symlinkSync(join(outside, 'x.md'), join(root, 'reports/link.md'));
  mkdirSync(join(root, 'reports/dir.md'));
  for (const [relative, code] of [['../escape.md', 'unsafe-path'], ['/abs.md', 'unsafe-path'], ['a/./b.md', 'unsafe-path'],
    ['linked/x.md', 'unsafe-path'], ['reports/link.md', 'unsafe-target'], ['reports/dir.md', 'unsafe-target']] as const) {
    const failure = await Effect.runPromise(Effect.flip(sink.write(relative, 'x')));
    assert.deepEqual([failure.code, failure.phase], [code, 'not-started'], relative);
  }
  assert.deepEqual(readdirSync(outside), []);

  // Interrupting a write leaves the old or the new content and no private sibling.
  const fiber = Effect.runFork(sink.write('reports/out.md', 'third'.repeat(1 << 20)));
  await Effect.runPromise(Fiber.interrupt(fiber));
  const content = readFileSync(join(root, 'reports/out.md'), 'utf8');
  assert.ok(content === 'second' || content === 'third'.repeat(1 << 20));
  assert.deepEqual(readdirSync(join(root, 'reports')).filter(name => name.endsWith('.tmp')), []);
});

test('a reserved run is refused at its paid step when consent narrowed after admission', () => {
  const gate = (current: FileJob | null, patch: Partial<AutomationSettings> = {}, backend: string | null = 'codex') =>
    decideQueued(job, current, { ...settings, ...patch }, backend);
  assert.deepEqual(gate(job), { action: 'deliver' });
  assert.equal(reason(gate(job, { enabled: false })), 'automation-disabled');
  assert.equal(reason(gate(job, { backend: 'claude' })), 'backend-changed');
  assert.equal(reason(gate(job, {}, null)), 'backend-changed');
  assert.equal(reason(gate(null)), 'job-removed');
  assert.equal(reason(gate({ ...job, enabled: false })), 'job-disabled');
  assert.equal(reason(gate({ ...job, output: 'elsewhere.md' })), 'destination-changed');
  assert.equal(reason(gate({ ...job, output: '../escape.md' })), 'destination-changed');
  assert.equal(reason(gate(job, { paidGeneration: 'refused' })), 'paid-refused');
  assert.equal(reason(decideQueued({ ...job, paid: false }, job, settings, 'codex')), 'paid-refused');
  assert.equal(reason(gate({ ...job, paid: false })), 'job-changed');
  assert.equal(reason(gate({ ...job, prompt: 'replacement' })), 'job-changed');
  assert.equal(reason(gate({ ...job, schedule: { kind: 'manual' } })), 'job-changed');
});

test('explicit retries need the exact observed state and an acknowledgement for unknown paid outcomes', () => {
  const entry: SummaryEntry = { provider: 'codex', sessionId: 's', state: 'uncertain', newestSourceId: 5, attemptedSourceId: 5, revision: 1,
    generation: 7, claimId: null, dispatchedAtMs: null, failureCode: 'timeout', failureCount: 1, nextAttemptAtMs: 0, billing: 'uncertain',
    acknowledgedAtMs: null };
  const summary = (patch: Partial<Extract<RetryRequest, { kind: 'summary' }>> = {}) => authorizeRetry({ kind: 'summary', entry, expectedGeneration: 7, acknowledgeUncertainBilling: false,
    settings, consent: true, ...patch });
  assert.equal(reason(summary()), 'uncertain-unacknowledged');
  assert.deepEqual(summary({ acknowledgeUncertainBilling: true }), { action: 'allow', acknowledge: true });
  assert.equal(reason(summary({ expectedGeneration: 6, acknowledgeUncertainBilling: true })), 'stale');
  assert.equal(reason(summary({ consent: false, acknowledgeUncertainBilling: true })), 'consent-withdrawn');
  assert.equal(reason(summary({ settings: { ...settings, paidGeneration: 'refused' }, acknowledgeUncertainBilling: true })), 'paid-refused');
  assert.equal(reason(summary({ entry: null })), 'not-found');
  assert.equal(reason(summary({ entry: { ...entry, state: 'claimed' } })), 'in-flight');
  assert.equal(reason(summary({ entry: { ...entry, state: 'current' } })), 'already-current');
  assert.deepEqual(summary({ entry: { ...entry, state: 'current', newestSourceId: 9 } }), { action: 'allow', acknowledge: false });

  const unknown = record({ runId: 'r2', status: 'indeterminate', billing: 'uncertain' });
  const jobRetry = (patch: Partial<Extract<RetryRequest, { kind: 'job' }>> = {}) => authorizeRetry({ kind: 'job', job, records: [unknown, record()], expectedRunId: 'r2',
    acknowledgeUncertainBilling: false, settings, ...patch });
  assert.equal(reason(jobRetry()), 'uncertain-unacknowledged');
  assert.deepEqual(jobRetry({ acknowledgeUncertainBilling: true }), { action: 'allow', acknowledge: true });
  assert.equal(reason(jobRetry({ expectedRunId: 'r1', acknowledgeUncertainBilling: true })), 'stale');
  assert.equal(reason(jobRetry({ records: [record({ runId: 'r3' }), unknown], expectedRunId: 'r3', acknowledgeUncertainBilling: true })),
    'uncertain-unacknowledged');
  assert.equal(reason(jobRetry({ records: [record({ runId: 'r2', status: 'reserved' })] })), 'in-flight');
  assert.equal(reason(jobRetry({ job: { ...job, enabled: false } })), 'not-retryable');
  assert.equal(reason(jobRetry({ settings: { ...settings, enabled: false } })), 'automation-disabled');
  assert.deepEqual(jobRetry({ records: [], expectedRunId: null }), { action: 'allow', acknowledge: false });
});

test('occurrence ids are stable within a slot and ledger head, and change at the boundary or after a settlement', async () => {
  type Occurrence = Parameters<typeof occurrenceId>[0];
  const id = (input: Pick<Occurrence, 'nowMs'> & Partial<Occurrence>) => Effect.runPromise(occurrenceId({ taskKey: 'user_job:nightly', everyMs: 1_000, records: [], ...input }));
  const first = await id({ nowMs: 5_000 });
  assert.match(first, /^user_job_[0-9a-f]{64}$/);
  assert.equal(await id({ nowMs: 5_999 }), first);
  assert.notEqual(await id({ nowMs: 6_000 }), first);
  assert.notEqual(await id({ nowMs: 4_999 }), first);
  assert.notEqual(await id({ nowMs: 5_000, records: [record()] }), first);
  const invalid: Parameters<typeof id>[0][] = [{ nowMs: -1 }, { nowMs: 1.5 }, { nowMs: 1, everyMs: 0 }, { nowMs: 1, taskKey: '' }];
  for (const bad of invalid)
    assert.equal((await Effect.runPromise(Effect.flip(occurrenceId({ taskKey: 'k', everyMs: 1_000, records: [], ...bad })))).reason, 'invalid-input');
});

test('the lease admits one live owner and recovery closes open work without re-running it', async t => {
  const file = join(scratchDir(t), 'automation.sqlite');
  const config = (jobs: Readonly<Record<string, FileJob>>) => Layer.succeed(AutomationConfig, {
    settings: Effect.succeed(settings), job: id => Effect.succeed(jobs[id] ?? null), summaryConsent: () => Effect.succeed(true),
  });
  await run(Effect.gen(function* () {
    const ledger = yield* makeRunLedger(file);
    const queue = yield* makeSummaryQueue(file);
    assert.deepEqual(yield* ledger.acquireLease('a', 0, 1_000), { takeover: false });
    assert.equal((yield* Effect.flip(ledger.acquireLease('b', 999, 1_000))).reason, 'busy');
    yield* ledger.renewLease('a', 500, 1_000);
    assert.equal((yield* Effect.flip(ledger.acquireLease('b', 1_499, 1_000))).reason, 'busy');
    assert.deepEqual(yield* ledger.acquireLease('b', 1_500, 1_000), { takeover: true });
    assert.equal((yield* Effect.flip(ledger.renewLease('a', 1_600, 1_000))).reason, 'stale');

    const base = { trigger: 'scheduler', backend: 'codex', paid: true, nowMs: 10 } as const;
    yield* ledger.reserve({ ...base, runId: 'paid-run', taskKey: 'user_job:paid' });
    yield* ledger.reserve({ ...base, paid: false, runId: 'free-run', taskKey: 'user_job:free' });
    yield* ledger.reserve({ ...base, runId: 'gone-run', taskKey: 'user_job:gone' });
    yield* queue.observe({ provider: 'codex', sessionId: 'sent' }, 1);
    yield* queue.observe({ provider: 'codex', sessionId: 'held' }, 1);
    const claims = yield* queue.claimDue(0, 8);
    const sent = claims.find(claim => claim.sessionId === 'sent');
    assert.ok(sent);
    yield* queue.dispatch(sent, 1, 'approved');

    const services = Layer.mergeAll(Layer.succeed(RunLedger, ledger), Layer.succeed(SummaryQueue, queue),
      config({ paid: { ...job, id: 'paid', paid: false }, free: { ...job, id: 'free', paid: false } }));
    const recover = recoverAutomation({ nowMs: 20 }).pipe(Effect.provide(services));
    assert.deepEqual(yield* recover, { runs: 3, claims: 2 });
    const billing = Object.fromEntries((yield* Effect.forEach(['paid-run', 'free-run', 'gone-run'], ledger.read))
      .map(entry => {
        assert.ok(entry);
        return [entry.runId, [entry.status, entry.billing]];
      }));
    assert.deepEqual(billing, {
      'paid-run': ['indeterminate', 'uncertain'], 'free-run': ['indeterminate', 'none'], 'gone-run': ['indeterminate', 'uncertain'],
    });
    assert.equal((yield* queue.read({ provider: 'codex', sessionId: 'sent' }))?.state, 'uncertain');
    assert.equal((yield* queue.read({ provider: 'codex', sessionId: 'held' }))?.state, 'pending');
    // A holder that lost the lease while it slept cannot close the work of its successor.
    yield* ledger.reserve({ ...base, runId: 'live-run', taskKey: 'user_job:live' });
    yield* queue.observe({ provider: 'codex', sessionId: 'live' }, 1);
    const [live] = yield* queue.claimDue(0, 8).pipe(Effect.map(found => found.filter(claim => claim.sessionId === 'live')));
    assert.ok(live);
    const now = Date.now();
    yield* ledger.acquireLease('successor', now, 60_000);
    const as = (owner: string) => <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.provideService(effect, AutomationLeaseOwner, owner);
    for (const late of [Effect.asVoid(recover), Effect.asVoid(ledger.recover(20)), Effect.asVoid(queue.recover())])
      assert.equal((yield* Effect.flip(as('b')(late))).reason, 'stale');
    assert.equal((yield* ledger.read('live-run'))?.status, 'reserved');
    assert.equal((yield* queue.read(live))?.claimId, live.claimId);
    const { claims: own, runs } = yield* recover.pipe(as('successor'));
    assert.deepEqual([runs, own >= 1], [1, true]);
    // A restarted scheduler minting the same occurrence id reuses the closed reservation.
    assert.equal((yield* ledger.reserve({ ...base, runId: 'paid-run', taskKey: 'user_job:paid' })).kind, 'existing');
    assert.deepEqual(yield* recover, { runs: 0, claims: 0 });
  }));
});
