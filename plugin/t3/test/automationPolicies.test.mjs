import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Layer from 'effect/Layer';
import { AutomationConfig } from '../src/automation/contracts.ts';
import { makeFileSink } from '../src/automation/fileWrite.ts';
import { occurrenceId } from '../src/automation/occurrence.ts';
import { decideQueued } from '../src/automation/queuedGate.ts';
import { sha256 } from '../src/automation/receipt.ts';
import { recoverAutomation } from '../src/automation/recovery.ts';
import { authorizeRetry } from '../src/automation/retryPolicy.ts';
import { AutomationLeaseOwner, makeRunLedger, RunLedger } from '../src/automation/runLedger.ts';
import { makeSummaryQueue, SummaryQueue } from '../src/automation/summaryQueue.ts';

const scratchDir = t => {
  const dir = mkdtempSync(join(tmpdir(), 'td-automation-policy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const run = effect => Effect.runPromise(Effect.scoped(effect));
const settings = { enabled: true, backend: 'codex', paidGeneration: 'allowed' };
const job = { id: 'nightly', enabled: true, schedule: { kind: 'interval', everyMs: 3_600_000 }, output: 'reports/out.md', paid: true };
const record = patch => ({
  runId: 'r1', taskKey: 'user_job:nightly', trigger: 'scheduler', status: 'succeeded', backend: 'codex', startedAtMs: 0,
  completedAtMs: 1, billing: 'charged', failure: null, receipt: null, acknowledgedAtMs: null, ...patch,
});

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
    ['linked/x.md', 'unsafe-path'], ['reports/link.md', 'unsafe-target'], ['reports/dir.md', 'unsafe-target']]) {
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
  const gate = (current, patch = {}, backend = 'codex') => decideQueued(job, current, { ...settings, ...patch }, backend);
  assert.deepEqual(gate(job), { action: 'deliver' });
  assert.equal(gate(job, { enabled: false }).reason, 'automation-disabled');
  assert.equal(gate(job, { backend: 'claude' }).reason, 'backend-changed');
  assert.equal(gate(job, {}, null).reason, 'backend-changed');
  assert.equal(gate(null).reason, 'job-removed');
  assert.equal(gate({ ...job, enabled: false }).reason, 'job-disabled');
  assert.equal(gate({ ...job, output: 'elsewhere.md' }).reason, 'destination-changed');
  assert.equal(gate({ ...job, output: '../escape.md' }).reason, 'destination-changed');
  assert.equal(gate(job, { paidGeneration: 'refused' }).reason, 'paid-refused');
  assert.equal(decideQueued({ ...job, paid: false }, job, settings, 'codex').reason, 'paid-refused');
  assert.equal(gate({ ...job, paid: false }).reason, 'job-changed');
  assert.equal(gate({ ...job, prompt: 'replacement' }).reason, 'job-changed');
  assert.equal(gate({ ...job, schedule: { kind: 'manual' } }).reason, 'job-changed');
});

test('explicit retries need the exact observed state and an acknowledgement for unknown paid outcomes', () => {
  const entry = { provider: 'codex', sessionId: 's', state: 'uncertain', newestSourceId: 5, attemptedSourceId: 5, revision: 1,
    generation: 7, claimId: null, dispatchedAtMs: null, failureCode: 'timeout', failureCount: 1, nextAttemptAtMs: 0, billing: 'uncertain' };
  const summary = patch => authorizeRetry({ kind: 'summary', entry, expectedGeneration: 7, acknowledgeUncertainBilling: false,
    settings, consent: true, ...patch });
  assert.equal(summary().reason, 'uncertain-unacknowledged');
  assert.deepEqual(summary({ acknowledgeUncertainBilling: true }), { action: 'allow', acknowledge: true });
  assert.equal(summary({ expectedGeneration: 6, acknowledgeUncertainBilling: true }).reason, 'stale');
  assert.equal(summary({ consent: false, acknowledgeUncertainBilling: true }).reason, 'consent-withdrawn');
  assert.equal(summary({ settings: { ...settings, paidGeneration: 'refused' }, acknowledgeUncertainBilling: true }).reason, 'paid-refused');
  assert.equal(summary({ entry: null }).reason, 'not-found');
  assert.equal(summary({ entry: { ...entry, state: 'claimed' } }).reason, 'in-flight');
  assert.equal(summary({ entry: { ...entry, state: 'current' } }).reason, 'already-current');
  assert.deepEqual(summary({ entry: { ...entry, state: 'current', newestSourceId: 9 } }), { action: 'allow', acknowledge: false });

  const unknown = record({ runId: 'r2', status: 'indeterminate', billing: 'uncertain' });
  const jobRetry = patch => authorizeRetry({ kind: 'job', job, records: [unknown, record()], expectedRunId: 'r2',
    acknowledgeUncertainBilling: false, settings, ...patch });
  assert.equal(jobRetry().reason, 'uncertain-unacknowledged');
  assert.deepEqual(jobRetry({ acknowledgeUncertainBilling: true }), { action: 'allow', acknowledge: true });
  assert.equal(jobRetry({ expectedRunId: 'r1', acknowledgeUncertainBilling: true }).reason, 'stale');
  assert.equal(jobRetry({ records: [record({ runId: 'r3' }), unknown], expectedRunId: 'r3', acknowledgeUncertainBilling: true }).reason,
    'uncertain-unacknowledged');
  assert.equal(jobRetry({ records: [record({ runId: 'r2', status: 'reserved' })] }).reason, 'in-flight');
  assert.equal(jobRetry({ job: { ...job, enabled: false } }).reason, 'not-retryable');
  assert.equal(jobRetry({ settings: { ...settings, enabled: false } }).reason, 'automation-disabled');
  assert.deepEqual(jobRetry({ records: [], expectedRunId: null }), { action: 'allow', acknowledge: false });
});

test('occurrence ids are stable within a slot and ledger head, and change at the boundary or after a settlement', async () => {
  const id = input => Effect.runPromise(occurrenceId({ taskKey: 'user_job:nightly', everyMs: 1_000, records: [], ...input }));
  const first = await id({ nowMs: 5_000 });
  assert.match(first, /^user_job_[0-9a-f]{64}$/);
  assert.equal(await id({ nowMs: 5_999 }), first);
  assert.notEqual(await id({ nowMs: 6_000 }), first);
  assert.notEqual(await id({ nowMs: 4_999 }), first);
  assert.notEqual(await id({ nowMs: 5_000, records: [record()] }), first);
  for (const bad of [{ nowMs: -1 }, { nowMs: 1.5 }, { nowMs: 1, everyMs: 0 }, { nowMs: 1, taskKey: '' }])
    assert.equal((await Effect.runPromise(Effect.flip(occurrenceId({ taskKey: 'k', everyMs: 1_000, records: [], ...bad })))).reason, 'invalid-input');
});

test('the lease admits one live owner and recovery closes open work without re-running it', async t => {
  const file = join(scratchDir(t), 'automation.sqlite');
  const config = jobs => Layer.succeed(AutomationConfig, {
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

    const base = { trigger: 'scheduler', backend: 'codex', paid: true, nowMs: 10 };
    yield* ledger.reserve({ ...base, runId: 'paid-run', taskKey: 'user_job:paid' });
    yield* ledger.reserve({ ...base, paid: false, runId: 'free-run', taskKey: 'user_job:free' });
    yield* ledger.reserve({ ...base, runId: 'gone-run', taskKey: 'user_job:gone' });
    yield* queue.observe({ provider: 'codex', sessionId: 'sent' }, 1);
    yield* queue.observe({ provider: 'codex', sessionId: 'held' }, 1);
    const claims = yield* queue.claimDue(0, 8);
    yield* queue.dispatch(claims.find(claim => claim.sessionId === 'sent'), 1);

    const services = Layer.mergeAll(Layer.succeed(RunLedger, ledger), Layer.succeed(SummaryQueue, queue),
      config({ paid: { ...job, id: 'paid', paid: false }, free: { ...job, id: 'free', paid: false } }));
    const recover = recoverAutomation({ nowMs: 20 }).pipe(Effect.provide(services));
    assert.deepEqual(yield* recover, { runs: 3, claims: 2 });
    const billing = Object.fromEntries((yield* Effect.forEach(['paid-run', 'free-run', 'gone-run'], ledger.read))
      .map(entry => [entry.runId, [entry.status, entry.billing]]));
    assert.deepEqual(billing, {
      'paid-run': ['indeterminate', 'uncertain'], 'free-run': ['indeterminate', 'none'], 'gone-run': ['indeterminate', 'uncertain'],
    });
    assert.equal((yield* queue.read({ provider: 'codex', sessionId: 'sent' })).state, 'uncertain');
    assert.equal((yield* queue.read({ provider: 'codex', sessionId: 'held' })).state, 'pending');
    // A holder that lost the lease while it slept cannot close the work of its successor.
    yield* ledger.reserve({ ...base, runId: 'live-run', taskKey: 'user_job:live' });
    yield* queue.observe({ provider: 'codex', sessionId: 'live' }, 1);
    const [live] = yield* queue.claimDue(0, 8).pipe(Effect.map(found => found.filter(claim => claim.sessionId === 'live')));
    const now = Date.now();
    yield* ledger.acquireLease('successor', now, 60_000);
    const as = owner => effect => Effect.provideService(effect, AutomationLeaseOwner, owner);
    for (const late of [recover, ledger.recover(20), queue.recover()])
      assert.equal((yield* Effect.flip(late.pipe(as('b')))).reason, 'stale');
    assert.equal((yield* ledger.read('live-run')).status, 'reserved');
    assert.equal((yield* queue.read(live)).claimId, live.claimId);
    const { claims: own, runs } = yield* recover.pipe(as('successor'));
    assert.deepEqual([runs, own >= 1], [1, true]);
    // A restarted scheduler minting the same occurrence id reuses the closed reservation.
    assert.equal((yield* ledger.reserve({ ...base, runId: 'paid-run', taskKey: 'user_job:paid' })).kind, 'existing');
    assert.deepEqual(yield* recover, { runs: 0, claims: 0 });
  }));
});
