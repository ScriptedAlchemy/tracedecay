import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from '@rstest/core';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Layer from 'effect/Layer';
import * as Logger from 'effect/Logger';
import {
  AutomationConfig, ContentGenerator, SummaryGenerator, type FileJob,
} from '../../src/automation/contracts.ts';
import { makeAutomationControl } from '../../src/automation/control.ts';
import { makeRunLedger, RunLedger, type RunLedgerShape } from '../../src/automation/runLedger.ts';
import { automationStoreLayer, runAutomation } from '../../src/automation/runtime.ts';
import { SummaryQueue } from '../../src/automation/summaryQueue.ts';

const reserve = (ledger: RunLedgerShape, runId: string) => ledger.reserve({ runId, taskKey: 'user_job:' + runId, trigger: 'explicit', backend: 'codex', paid: true, nowMs: 1 });

// Another process reading the store holds a shared lock, which blocks COMMIT.
function reader(file: string) {
  const db = new DatabaseSync(file);
  db.exec('BEGIN');
  db.prepare('SELECT count(*) FROM automation_runs').get();
  return { release: () => { db.exec('COMMIT'); db.close(); } };
}

test('a write that meets a reader waits without blocking the process and then commits whole', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'td-automation-locks-'));
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'automation.sqlite');
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const ledger = yield* makeRunLedger(file);
    const lock = reader(file);
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 5);
    setTimeout(() => lock.release(), 120);
    const reserved = yield* reserve(ledger, 'a');
    clearInterval(timer);
    assert.equal(reserved.kind, 'reserved');
    // The event loop kept running while the commit waited.
    assert.ok(ticks >= 5, `event loop stalled (${ticks} ticks)`);
    assert.equal((yield* ledger.read('a'))?.status, 'reserved');
  })));
});

for (const readOnly of [false, true]) {
  test(`opening a store to ${readOnly ? 'read' : 'write'} waits for another process to finish its commit`, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'td-automation-locks-'));
    t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'automation.sqlite');
    await Effect.runPromise(Effect.scoped(makeRunLedger(file)));
    // A commit in another process holds this lock for a moment.
    const writer = new DatabaseSync(file);
    t.onTestFinished(() => { if (writer.isOpen) writer.close(); });
    writer.exec('BEGIN EXCLUSIVE');
    setTimeout(() => writer.close(), 120);
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const ledger = yield* makeRunLedger(file, readOnly);
      assert.deepEqual(yield* ledger.inFlight(), []);
    })));
  });
}

test('a commit refused past the retry budget leaves nothing behind and the connection usable', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'td-automation-locks-'));
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'automation.sqlite');
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const ledger = yield* makeRunLedger(file);
    const lock = reader(file);
    const refused = yield* Effect.flip(reserve(ledger, 'a'));
    lock.release();
    assert.equal(refused.reason, 'busy');
    assert.equal(yield* ledger.read('a'), null);
    // Not stranded inside the refused transaction: the next write commits.
    assert.equal((yield* reserve(ledger, 'b')).kind, 'reserved');
    assert.equal((yield* ledger.inFlight()).length, 1);
  })));
});

// The store refuses the outcome and then its cleanup, so the pass ends with its work still open.
for (const [moment, expected] of [
  ['a summary before its dispatch', { state: 'current', failureCode: null }],
  ['a summary after its answer', { state: 'uncertain', failureCode: 'interrupted' }],
  ['a file job after its delivery', { status: 'indeterminate', code: 'interrupted' }],
] as const) for (const entrance of ['commands', 'the foreground scheduler']) {
  test(`a lock that outlasts a pass strands ${moment} only until the next pass of ${entrance}`, { timeout: 30_000 }, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'td-automation-locks-'));
    t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'automation.sqlite');
    const key = { provider: 'codex', sessionId: 'locked' };
    const isJob = moment.startsWith('a file job');
    const jobs: FileJob[] = isJob ? [{ id: 'daily', enabled: true, schedule: { kind: 'interval', everyMs: 3_600_000 }, output: 'daily.md', paid: true }] : [];
    let lock: ReturnType<typeof reader> | undefined;
    let sent = 0;
    const hold = () => { lock ??= reader(file); };
    const send = Effect.sync(() => { sent++; if (moment !== 'a summary before its dispatch') hold(); return { text: 'Written', billing: 'charged' as const }; });
    const services = Layer.mergeAll(
      automationStoreLayer({ file, outputRoot: join(dir, 'out') }),
      Layer.succeed(AutomationConfig, {
        settings: Effect.succeed({ enabled: true, backend: 'codex', paidGeneration: 'allowed' as const }),
        job: () => Effect.succeed(jobs[0] ?? null), summaryConsent: () => Effect.succeed(true),
      }),
      Layer.succeed(ContentGenerator, { generate: () => send }),
      Layer.succeed(SummaryGenerator, { prepare: () => Effect.succeed({
        binding: 'approved', publish: () => Effect.void,
        assertCurrent: Effect.sync(() => { if (moment === 'a summary before its dispatch') hold(); }),
        dispatch: ({ beforeDispatch }) => beforeDispatch.pipe(Effect.andThen(send)),
      }) }),
    );
    const found = isJob
      ? RunLedger.use(ledger => ledger.records('user_job:daily')).pipe(Effect.map(([run]) => ({ status: run?.status, code: run?.failure?.code })))
      : SummaryQueue.use(queue => queue.read(key)).pipe(Effect.map(entry => ({ state: entry?.state, failureCode: entry?.failureCode })));
    const outcome = (value: Effect.Success<typeof found> | typeof expected) => 'status' in value ? value.status : value.state;
    const options = { owner: 'holder', leaseTtlMs: 60_000, summaryLimit: 8, jobs: Effect.succeed(jobs) };
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      if (!isJob) yield* SummaryQueue.use(queue => queue.observe(key, 4));
      if (entrance === 'commands') {
        const control = yield* makeAutomationControl(options);
        assert.equal((yield* Effect.flip(control.execute({ operation: 'tick' }))).reason, 'busy');
        assert.ok(lock);
        lock.release();
        assert.deepEqual(yield* found, isJob ? { status: 'reserved', code: undefined } : { state: 'claimed', failureCode: null });
        yield* control.execute({ operation: 'tick' });
      } else {
        const release = Logger.make(({ message }) => { if (String(message).includes('tick failed')) lock?.release(); });
        const scheduler = yield* runAutomation({ ...options, tickEveryMs: 50 }).pipe(
          Effect.provideService(Logger.CurrentLoggers, new Set([release])), Effect.forkChild);
        for (let i = 0; i < 400 && outcome(yield* found) !== outcome(expected); i++) yield* Effect.sleep(20);
        yield* Fiber.interrupt(scheduler);
      }
      assert.deepEqual(yield* found, expected);
      assert.equal(sent, 1);
    })).pipe(Effect.provide(services)));
  });
}
