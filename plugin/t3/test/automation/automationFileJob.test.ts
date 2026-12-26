import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from '@rstest/core';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import type * as Scope from 'effect/Scope';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as TestClock from 'effect/testing/TestClock';
import {
  AutomationConfig, ContentGenerator, FileSink, FileWriteFailure, GenerationFailure, jobTaskKey,
  type AutomationError, type AutomationSettings, type FileJob, type QueuedGateDecision, type RunRecord,
} from '../../src/automation/contracts.ts';
import { runFileJob } from '../../src/automation/fileJob.ts';
import { decideQueued } from '../../src/automation/queuedGate.ts';
import { deliveryReceipt, sha256 } from '../../src/automation/receipt.ts';
import { makeRunLedger, RunLedger, type RunLedgerShape } from '../../src/automation/runLedger.ts';
import { decideJob, type JobDecision } from '../../src/automation/schedule.ts';

const settings: AutomationSettings = { enabled: true, backend: 'codex', paidGeneration: 'allowed' };
const job = {
  id: 'nightly', enabled: true, schedule: { kind: 'interval', everyMs: 3_600_000 }, cooldownMs: 600_000,
  output: 'reports/nightly.md', paid: true,
} satisfies FileJob;
const deliver = (): QueuedGateDecision => ({ action: 'deliver' });
const reason = (decision: JobDecision) => decision.action === 'skip' ? decision.reason : undefined;

const scratch = (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'td-file-job-'));
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'automation.sqlite');
};
const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(effect));
const digests = (relative: string, text: string) => ({ targetDigest: sha256('target:' + relative), contentDigest: sha256(text) });

/**
 * Fake configuration, generator and sink around a real ledger. `afterReserve`
 * replaces what configuration reads return once any reservation is in flight,
 * so a test can change settings or the job between admission and effect, or
 * park the run at its first post-reservation read.
 */
type Input = Parameters<typeof runFileJob>[0];
type Gate = Input['gate'];
type Generated = ReturnType<ContentGenerator['Service']['generate']>;
type Written = ReturnType<FileSink['Service']['write']>;
type View = { readonly settings: AutomationSettings; readonly jobs: ReadonlyMap<string, FileJob> };
type Options = {
  readonly settings?: AutomationSettings;
  readonly jobs?: readonly FileJob[];
  readonly afterReserve?: Partial<View> & { readonly block?: Effect.Effect<unknown> };
  readonly generate?: ((job: FileJob, runId: string, call: number) => Generated) | undefined;
  readonly write?: ((relative: string, text: string) => Written) | undefined;
};
type Calls = {
  readonly generate: { job: FileJob; runId: string }[];
  readonly write: { relative: string; text: string }[];
  readonly gate: Parameters<Gate>[];
};

function makeWorld(ledger: RunLedgerShape, options: Options = {}) {
  const calls: Calls = { generate: [], write: [], gate: [] };
  const world = {
    settings: options.settings ?? settings,
    jobs: new Map((options.jobs ?? [job]).map(entry => [entry.id, entry])),
    afterReserve: options.afterReserve ?? null,
  };
  const view = Effect.gen(function* (): Effect.fn.Return<View, AutomationError> {
    if (!world.afterReserve || (yield* ledger.inFlight()).length === 0) return world;
    if (world.afterReserve.block) yield* world.afterReserve.block;
    return { ...world, ...world.afterReserve };
  });
  const generate = options.generate ??
    ((entry: FileJob, runId: string): Generated => Effect.succeed({ text: `report ${entry.id} ${runId}`, billing: entry.paid ? 'charged' : 'none' }));
  const write = options.write ?? ((relative: string, text: string): Written => Effect.succeed(digests(relative, text)));
  const config: { -readonly [K in keyof AutomationConfig['Service']]: AutomationConfig['Service'][K] } = {
    settings: Effect.map(view, current => current.settings),
    job: id => Effect.map(view, current => current.jobs.get(id) ?? null),
    summaryConsent: () => Effect.succeed(true),
  };
  return {
    calls,
    config,
    generator: {
      generate: (entry: FileJob, runId: string) => Effect.suspend(() => {
        calls.generate.push({ job: entry, runId });
        return generate(entry, runId, calls.generate.length);
      }),
    },
    sink: {
      write: (relative: string, text: string) => Effect.suspend(() => {
        calls.write.push({ relative, text });
        return write(relative, text);
      }),
    },
  };
}

type World = ReturnType<typeof makeWorld>;
const runJob = (ledger: RunLedgerShape, world: World, input: Pick<Input, 'runId'> & Partial<Input>) => runFileJob({
  job, backend: settings.backend, trigger: 'scheduler', nowMs: 1_000_000,
  gate: (...args: Parameters<Gate>) => {
    world.calls.gate.push(args);
    return deliver();
  },
  ...input,
}).pipe(
  Effect.provideService(RunLedger, ledger),
  Effect.provideService(AutomationConfig, world.config),
  Effect.provideService(ContentGenerator, world.generator),
  Effect.provideService(FileSink, world.sink),
);

/** An effect that signals `entered` and then waits until the test releases or interrupts it. */
const parked = <A>(entered: Deferred.Deferred<void>, release: Deferred.Deferred<void>, value: A) =>
  Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)), Effect.as(value));

test('a repeated run id generates and writes once, even after the ledger is reopened', async t => {
  const file = scratch(t);
  let world: World | undefined;
  const first = await run(Effect.gen(function* () {
    const ledger = yield* makeRunLedger(file);
    world = makeWorld(ledger);
    const settled = yield* runJob(ledger, world, { runId: 'run-1' });
    assert.equal(settled.kind, 'settled');
    assert.equal(settled.record.status, 'succeeded');
    const again = yield* runJob(ledger, world, { runId: 'run-1', nowMs: 2_000_000 });
    assert.equal(again.kind, 'duplicate');
    assert.deepEqual(again.record, settled.record);
    return settled;
  }));
  const reopened = await run(Effect.gen(function* () {
    const ledger = yield* makeRunLedger(file);
    const later = makeWorld(ledger);
    const result = yield* runJob(ledger, later, { runId: 'run-1', nowMs: 3_000_000, trigger: 'explicit' });
    assert.deepEqual(later.calls, { generate: [], write: [], gate: [] });
    return result;
  }));
  assert.equal(reopened.kind, 'duplicate');
  assert.deepEqual(reopened.record, first.record);
  assert.ok(world);
  assert.equal(world.calls.generate.length, 1);
  assert.equal(world.calls.write.length, 1);
  assert.equal(world.calls.gate.length, 2);
});

test('a successful run records the delivery receipt derived from the sink digests', async t => {
  const file = scratch(t);
  await run(Effect.gen(function* () {
    const ledger = yield* makeRunLedger(file);
    const world = makeWorld(ledger);
    const result = yield* runJob(ledger, world, { runId: 'run-ok' });
    assert.equal(result.kind, 'settled');
    const text = 'report nightly run-ok';
    assert.deepEqual(world.calls.write, [{ relative: job.output, text }]);
    const expected = deliveryReceipt({
      disposition: 'file-delivered', runId: 'run-ok', taskKey: jobTaskKey(job.id), ...digests(job.output, text),
    });
    assert.deepEqual(result.record.receipt, expected);
    assert.ok(result.record.receipt);
    assert.match(result.record.receipt.manifestDigest, /^sha256:[0-9a-f]{64}$/);
    assert.equal(result.record.status, 'succeeded');
    assert.equal(result.record.billing, 'charged');
    assert.equal(result.record.failure, null);
    assert.equal(result.record.backend, 'codex');
    assert.equal(result.record.taskKey, jobTaskKey(job.id));
    assert.deepEqual(yield* ledger.read('run-ok'), result.record);
    assert.deepEqual(yield* ledger.inFlight(), []);
    // A delivered run starts the interval cadence on the durable record.
    const records = yield* ledger.records(jobTaskKey(job.id));
    const done = result.record.completedAtMs;
    assert.ok(done !== null);
    assert.equal(reason(decideJob(settings, job, records, done + job.schedule.everyMs - 1)), 'interval');
    assert.equal(decideJob(settings, job, records, done + job.schedule.everyMs).action, 'run');
  }));
});

test('disabling the job during generation withholds the file and preserves billing', async t => {
  const file = scratch(t);
  await run(Effect.gen(function* () {
    const ledger = yield* makeRunLedger(file);
    const world = makeWorld(ledger, { generate: () => Effect.sync(() => {
      world.config.job = () => Effect.succeed({ ...job, enabled: false });
      return { text: 'withheld report', billing: 'charged' as const };
    }) });
    const { record } = yield* runJob(ledger, world, { runId: 'run-disabled', gate: decideQueued });
    assert.deepEqual([record.status, record.failure, record.billing], [
      'failed', { code: 'job-disabled', retryable: false }, 'charged',
    ]);
    assert.equal(world.calls.write.length, 0);
  }));
});

test('a retryable generation failure imposes the job cooldown on the actual ledger records', async t => {
  const file = scratch(t);
  await run(Effect.gen(function* () {
    const ledger = yield* makeRunLedger(file);
    const world = makeWorld(ledger, {
      generate: (_job, _runId, call) => call === 1
        ? TestClock.adjust(60_000).pipe(Effect.andThen(
          Effect.fail(new GenerationFailure({ code: 'provider-unavailable', sent: 'no', retryable: true })),
        ))
        : Effect.succeed({ text: 'recovered', billing: 'charged' }),
    });
    const failed = yield* runJob(ledger, world, { runId: 'run-fail' });
    assert.equal(failed.kind, 'settled');
    assert.equal(failed.record.status, 'failed');
    assert.equal(failed.record.billing, 'none');
    assert.deepEqual(failed.record.failure, { code: 'provider-unavailable', retryable: true });
    assert.equal(failed.record.receipt, null);
    assert.equal(world.calls.write.length, 0);

    const done = failed.record.completedAtMs;
    assert.ok(done !== null);
    assert.equal(done, failed.record.startedAtMs + 60_000);
    const records = yield* ledger.records(jobTaskKey(job.id));
    assert.deepEqual(records.map(record => record.runId), ['run-fail']);
    assert.equal(reason(decideJob(settings, job, records, done + job.cooldownMs - 1)), 'cooldown');
    assert.equal(decideJob(settings, job, records, done + job.cooldownMs).action, 'run');

    const retried = yield* runJob(ledger, world, { runId: 'run-retry', nowMs: done + job.cooldownMs });
    assert.equal(retried.record.status, 'succeeded');
    assert.ok(retried.record.completedAtMs !== null);
    const after = yield* ledger.records(jobTaskKey(job.id));
    assert.equal(reason(decideJob(settings, job, after, retried.record.completedAtMs + job.cooldownMs)), 'interval');
  }).pipe(Effect.provide(TestClock.layer())));
});

test('generation and write failures settle with the billing and retryability they prove', async t => {
  const file = scratch(t);
  const generationFails = (sent: 'no' | 'yes' | 'unknown', retryable: boolean) => () => Effect.fail(new GenerationFailure({ code: `gen-${sent}`, sent, retryable }));
  const writeFails = (phase: FileWriteFailure['phase']) => () => Effect.fail(new FileWriteFailure({ code: `write-${phase}`, phase }));
  const cases: (Pick<Options, 'generate' | 'write'> & Pick<RunRecord, 'status' | 'billing'> & {
    readonly id: string; readonly paid: boolean; readonly writes: number;
  } & ({ readonly failure: RunRecord['failure'] } | { readonly code: string }))[] = [
    { id: 'gen-no', paid: true, generate: generationFails('no', false), status: 'failed', billing: 'none', failure: { code: 'gen-no', retryable: false }, writes: 0 },
    { id: 'gen-yes-paid', paid: true, generate: generationFails('yes', true), status: 'failed', billing: 'charged', failure: { code: 'gen-yes', retryable: true }, writes: 0 },
    { id: 'gen-yes-free', paid: false, generate: generationFails('yes', true), status: 'failed', billing: 'none', failure: { code: 'gen-yes', retryable: true }, writes: 0 },
    { id: 'gen-unknown-paid', paid: true, generate: generationFails('unknown', true), status: 'indeterminate', billing: 'uncertain', code: 'gen-unknown', writes: 0 },
    { id: 'gen-unknown-free', paid: false, generate: generationFails('unknown', true), status: 'indeterminate', billing: 'none', code: 'gen-unknown', writes: 0 },
    { id: 'write-not-started', paid: true, write: writeFails('not-started'), status: 'failed', billing: 'charged', failure: { code: 'write-not-started', retryable: false }, writes: 1 },
    { id: 'write-unknown', paid: true, write: writeFails('unknown'), status: 'indeterminate', billing: 'charged', code: 'write-unknown', writes: 1 },
    { id: 'write-unknown-free', paid: false, write: writeFails('unknown'), status: 'indeterminate', billing: 'none', code: 'write-unknown', writes: 1 },
  ];
  await run(Effect.gen(function* () {
    const ledger = yield* makeRunLedger(file);
    for (const entry of cases) {
      const caseJob: FileJob = { ...job, id: entry.id, paid: entry.paid };
      const world = makeWorld(ledger, { jobs: [caseJob], generate: entry.generate, write: entry.write });
      const result = yield* runJob(ledger, world, { job: caseJob, runId: `run-${entry.id}` });
      const message = entry.id;
      assert.equal(result.kind, 'settled', message);
      assert.equal(result.record.status, entry.status, message);
      assert.equal(result.record.billing, entry.billing, message);
      assert.equal(result.record.receipt, null, message);
      if ('failure' in entry) assert.deepEqual(result.record.failure, entry.failure, message);
      else assert.equal(result.record.failure?.code, entry.code, message);
      assert.equal(world.calls.generate.length, 1, message);
      assert.equal(world.calls.write.length, entry.writes, message);
      assert.deepEqual(yield* ledger.read(result.record.runId), result.record, message);
    }
    assert.deepEqual(yield* ledger.inFlight(), []);
    // An unknown paid generation blocks scheduling until an operator acknowledges it.
    const unknown = yield* ledger.records(jobTaskKey('gen-unknown-paid'));
    assert.equal(reason(decideJob(settings, { ...job, id: 'gen-unknown-paid' }, unknown, 9e12)), 'indeterminate-unacknowledged');
  }));
});

test('the gate re-reads settings and the job after reservation and a skip spends nothing', async t => {
  const file = scratch(t);
  await run(Effect.gen(function* () {
    const ledger = yield* makeRunLedger(file);
    const moved: FileJob = { ...job, output: 'elsewhere/nightly.md' };
    const replaced: AutomationSettings = { ...settings, backend: 'claude' };
    const world = makeWorld(ledger, { afterReserve: { settings: replaced, jobs: new Map([[job.id, moved]]) } });
    const seen: {
      admitted: FileJob; current: FileJob | null; currentSettings: AutomationSettings; admittedBackend: string | null; record: RunRecord | null;
    }[] = [];
    const result = yield* runJob(ledger, world, {
      runId: 'run-gated',
      gate: (admitted, current, currentSettings, admittedBackend) => {
        // The gate runs over a durable reservation, before any effect.
        seen.push({ admitted, current, currentSettings, admittedBackend, record: Effect.runSync(ledger.read('run-gated')) });
        return current?.output !== admitted.output
          ? { action: 'skip', reason: 'destination-changed' }
          : { action: 'deliver' };
      },
    });
    assert.equal(seen.length, 1);
    const [observed] = seen;
    assert.ok(observed);
    assert.deepEqual(observed.admitted, job);
    assert.deepEqual(observed.current, moved);
    assert.deepEqual(observed.currentSettings, replaced);
    assert.equal(observed.admittedBackend, 'codex');
    assert.equal(observed.record?.status, 'reserved');
    assert.equal(observed.record?.backend, 'codex');

    assert.equal(result.kind, 'settled');
    assert.equal(result.record.status, 'skipped');
    assert.equal(result.record.billing, 'none');
    assert.deepEqual(result.record.failure, { code: 'destination-changed', retryable: true });
    assert.equal(result.record.receipt, null);
    assert.equal(result.record.backend, 'codex');
    assert.equal(world.calls.generate.length, 0);
    assert.equal(world.calls.write.length, 0);
    // A skipped reservation is not cadence evidence.
    assert.equal(decideJob(settings, job, yield* ledger.records(jobTaskKey(job.id)), 9e12).action, 'run');

    const removed = makeWorld(ledger, { afterReserve: { jobs: new Map() } });
    const gone = yield* runJob(ledger, removed, {
      runId: 'run-removed',
      gate: (_admitted, current) => current === null ? { action: 'skip', reason: 'job-removed' } : { action: 'deliver' },
    });
    assert.deepEqual([gone.record.status, gone.record.failure], ['skipped', { code: 'job-removed', retryable: true }]);
    assert.equal(removed.calls.generate.length, 0);
  }));
});

test('interruption before generation skips the reservation without calling the generator', { timeout: 10_000 }, async t => {
  const file = scratch(t);
  await run(Effect.gen(function* () {
    const ledger = yield* makeRunLedger(file);
    const entered = yield* Deferred.make<void>();
    const world = makeWorld(ledger, { afterReserve: { block: Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)) } });
    const fiber = yield* Effect.forkChild(runJob(ledger, world, { runId: 'run-early' }));
    yield* Deferred.await(entered);
    yield* Fiber.interrupt(fiber);
    assert.ok(Exit.hasInterrupts(yield* Fiber.await(fiber)));
    const record = yield* ledger.read('run-early');
    assert.ok(record);
    assert.equal(record.status, 'skipped');
    assert.equal(record.billing, 'none');
    assert.equal(record.failure?.code, 'interrupted');
    assert.equal(world.calls.generate.length, 0);
    assert.equal(world.calls.write.length, 0);
    assert.deepEqual(yield* ledger.inFlight(), []);
  }));
});

test('interruption mid-generation settles indeterminate and blocks scheduling until acknowledged', { timeout: 10_000 }, async t => {
  const file = scratch(t);
  await run(Effect.gen(function* () {
    const ledger = yield* makeRunLedger(file);
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const world = makeWorld(ledger, { generate: () => parked(entered, release, { text: 'late', billing: 'charged' as const }) });
    const fiber = yield* Effect.forkChild(runJob(ledger, world, { runId: 'run-cut' }));
    yield* Deferred.await(entered);
    assert.equal((yield* ledger.read('run-cut'))?.status, 'reserved');
    yield* Fiber.interrupt(fiber);
    assert.ok(Exit.hasInterrupts(yield* Fiber.await(fiber)));

    const record = yield* ledger.read('run-cut');
    assert.ok(record);
    assert.equal(record.status, 'indeterminate');
    assert.equal(record.billing, 'uncertain');
    assert.equal(record.receipt, null);
    assert.equal(record.failure?.code, 'interrupted');
    assert.equal(typeof record.completedAtMs, 'number');
    assert.equal(world.calls.write.length, 0);
    assert.deepEqual(yield* ledger.inFlight(), []);

    const records = yield* ledger.records(jobTaskKey(job.id));
    assert.equal(reason(decideJob(settings, job, records, 9e12)), 'indeterminate-unacknowledged');
    assert.ok(record.completedAtMs !== null);
    yield* ledger.acknowledge('run-cut', record.completedAtMs + 1);
    assert.equal(decideJob(settings, job, yield* ledger.records(jobTaskKey(job.id)), 9e12).action, 'run');
  }));
});

test('interruption during the write settles indeterminate with the generation billing', { timeout: 10_000 }, async t => {
  const file = scratch(t);
  await run(Effect.gen(function* () {
    const ledger = yield* makeRunLedger(file);
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const world = makeWorld(ledger, { write: (relative, text) => parked(entered, release, digests(relative, text)) });
    const fiber = yield* Effect.forkChild(runJob(ledger, world, { runId: 'run-write-cut' }));
    yield* Deferred.await(entered);
    yield* Fiber.interrupt(fiber);
    assert.ok(Exit.hasInterrupts(yield* Fiber.await(fiber)));
    const record = yield* ledger.read('run-write-cut');
    assert.ok(record);
    assert.equal(record.status, 'indeterminate');
    assert.equal(record.billing, 'charged');
    assert.equal(record.failure?.code, 'interrupted');
    assert.equal(world.calls.generate.length, 1);
    assert.equal(world.calls.write.length, 1);
    assert.deepEqual(yield* ledger.inFlight(), []);
  }));
});

test('a competing reservation from another connection is busy and spends nothing', { timeout: 10_000 }, async t => {
  const file = scratch(t);
  await run(Effect.gen(function* () {
    const ledgerA = yield* makeRunLedger(file);
    const ledgerB = yield* makeRunLedger(file);
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const worldA = makeWorld(ledgerA, { generate: () => parked(entered, release, { text: 'first', billing: 'charged' as const }) });
    const fiber = yield* Effect.forkChild(runJob(ledgerA, worldA, { runId: 'run-a' }));
    yield* Deferred.await(entered);

    const worldB = makeWorld(ledgerB);
    const busy = yield* Effect.flip(runJob(ledgerB, worldB, { runId: 'run-b', nowMs: 1_000_001 }));
    assert.equal(busy._tag, 'AutomationError');
    assert.equal(busy.reason, 'busy');
    assert.equal(yield* ledgerB.read('run-b'), null);
    // The same occurrence from the other connection is recognized while it is still in flight.
    const duplicate = yield* runJob(ledgerB, worldB, { runId: 'run-a', nowMs: 1_000_002 });
    assert.equal(duplicate.kind, 'duplicate');
    assert.equal(duplicate.record.status, 'reserved');
    assert.deepEqual(worldB.calls, { generate: [], write: [], gate: [] });

    yield* Deferred.succeed(release, undefined);
    const first = yield* Fiber.join(fiber);
    assert.equal(first.record.status, 'succeeded');
    assert.deepEqual(worldA.calls.write, [{ relative: job.output, text: 'first' }]);
    // Once the first run settles, the task admits the next occurrence.
    const next = yield* runJob(ledgerB, worldB, { runId: 'run-b', nowMs: 2_000_000 });
    assert.equal(next.record.status, 'succeeded');
  }));
});
