import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from '@rstest/core';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as Layer from 'effect/Layer';
import * as Scope from 'effect/Scope';
import * as TestClock from 'effect/testing/TestClock';
import {
  AutomationConfig, ContentGenerator, GenerationFailure, SummaryGenerator,
  type AutomationSettings, type Billing, type FileJob, type RunRecord, type SummaryClaim,
} from '../../src/automation/contracts.ts';
import {
  decodeAutomationRequest, executeAutomationRequest, makeAutomationControl,
  type AutomationCommand, type AutomationControlOptions, type AutomationRequest, type AutomationResponse,
} from '../../src/automation/control.ts';
import { deliveryReceipt } from '../../src/automation/receipt.ts';
import { RunLedger } from '../../src/automation/runLedger.ts';
import { automationStoreLayer } from '../../src/automation/runtime.ts';
import { summaryRequest } from '../summaryRequest.ts';

const hour = 3_600_000;
const job = (id: string, patch: Partial<FileJob> = {}): FileJob => ({ id, enabled: true, schedule: { kind: 'interval', everyMs: hour }, output: id + '.md', paid: true, ...patch });
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function scratch(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'td-automation-control-'));
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

type Answering<Response, Operation> = Response extends { readonly operation: infer Answered }
  ? Operation extends Answered ? Response : never : never;
const answers = <O extends AutomationRequest['operation']>(
  response: AutomationResponse, operation: O,
): response is AutomationResponse & Answering<AutomationResponse, O> => response.operation === operation;
const answer = <R extends AutomationRequest, E, S>(request: R, work: Effect.Effect<AutomationResponse, E, S>) =>
  Effect.map(work, response => {
    const operation: R['operation'] = request.operation;
    assert.ok(answers(response, operation));
    return response;
  });

const execute = <const R extends AutomationRequest>(request: R, options: AutomationControlOptions) =>
  answer(request, executeAutomationRequest(request, options));
const openControl = (options: AutomationControlOptions) => Effect.map(makeAutomationControl(options), control => ({
  execute: <const R extends AutomationCommand>(command: R) => answer(command, control.execute(command)),
}));

type State = {
  settings: AutomationSettings; jobs: readonly FileJob[]; consent: Set<string>; readonly content: string[]; readonly summaries: string[];
};
type Hooks = {
  readonly owner?: string;
  readonly content?: (item: FileJob, runId: string) => Effect.Effect<{ text: string; billing: Billing }, GenerationFailure> | undefined;
  readonly summary?: (claim: SummaryClaim) => Effect.Effect<{ billing: Billing }, GenerationFailure>;
  readonly listed?: () => readonly FileJob[];
};

// One "process": its own SQLite connections over the shared store file.
function world(dir: string, state: State, hooks: Hooks = {}) {
  const layer = Layer.mergeAll(
    automationStoreLayer({ file: join(dir, 'automation.sqlite'), outputRoot: join(dir, 'out') }),
    Layer.succeed(AutomationConfig, {
      settings: Effect.sync(() => state.settings),
      job: id => Effect.sync(() => state.jobs.find(item => item.id === id) ?? null),
      summaryConsent: key => Effect.sync(() => state.consent.has(key.sessionId)),
    }),
    Layer.succeed(ContentGenerator, { generate: (item, runId) => Effect.suspend(() => {
      state.content.push(item.id);
      return hooks.content?.(item, runId) ?? Effect.succeed({ text: 'report ' + item.id, billing: 'charged' });
    }) }),
    Layer.succeed(SummaryGenerator, summaryRequest(claim => {
      state.summaries.push(claim.sessionId);
      return hooks.summary?.(claim) ?? Effect.succeed({ billing: 'charged' });
    })),
  );
  const options = (patch: Partial<AutomationControlOptions> = {}): AutomationControlOptions => ({
    owner: hooks.owner ?? 'holder', leaseTtlMs: 60_000, summaryLimit: 8, jobs: Effect.sync(() => hooks.listed?.() ?? state.jobs), ...patch,
  });
  const run = <A, E>(effect: Effect.Effect<A, E, Layer.Success<typeof layer>>) => Effect.runPromise(effect.pipe(Effect.provide(layer)));
  return { options, run };
}

const newState = (jobs: readonly FileJob[] = []): State => ({
  settings: { enabled: true, backend: 'codex', paidGeneration: 'allowed' }, jobs, consent: new Set(), content: [], summaries: [],
});

const records = (id: string) => RunLedger.use(ledger => ledger.records('user_job:' + id));

async function waitFor(check: () => boolean, label: string) {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await sleep(10);
  }
  assert.fail(label);
}

test('a second holder is refused busy and writes nothing while reads still answer', async t => {
  const dir = scratch(t);
  const state = newState([job('nightly')]);
  const a = world(dir, state, { owner: 'a' });
  const b = world(dir, state, { owner: 'b' });
  await a.run(Effect.gen(function* () {
    const scope = yield* Scope.make();
    yield* Scope.provide(scope)(openControl(a.options()));
    const refused = yield* Effect.flip(Effect.promise(() => b.run(Effect.exit(
      execute({ operation: 'run-job', jobId: 'nightly', expectedRunId: null }, b.options()),
    ))).pipe(Effect.flatMap(exit => exit)));
    assert.equal(refused.reason, 'busy');
    assert.deepEqual(yield* records('nightly'), []);
    assert.deepEqual(state.content, []);
    const status = yield* Effect.promise(() => b.run(execute({ operation: 'status' }, b.options())));
    assert.deepEqual(status.jobs.map(item => [item.job.id, item.latest, item.next]), [['nightly', null, { action: 'run' }]]);
    yield* Scope.close(scope, Exit.void);
  }));
  // Released on close: the other process may now take the store.
  const ran = await b.run(execute({ operation: 'run-job', jobId: 'nightly', expectedRunId: null }, b.options()));
  assert.equal(ran.record.status, 'succeeded');
});

test('explicit commands and scheduler passes in one holder take turns', async t => {
  const dir = scratch(t);
  let active = 0;
  let peak = 0;
  const state = newState([job('first'), job('second', { schedule: { kind: 'manual' } })]);
  const h = world(dir, state, {
    content: item => Effect.promise(async () => {
      peak = Math.max(peak, ++active);
      await sleep(40);
      active--;
      return { text: item.id, billing: 'charged' as const };
    }),
  });
  await h.run(Effect.scoped(Effect.gen(function* () {
    const control = yield* openControl(h.options());
    const [tick, explicit] = yield* Effect.all([
      control.execute({ operation: 'tick' }),
      control.execute({ operation: 'run-job', jobId: 'second', expectedRunId: null }),
    ], { concurrency: 'unbounded' });
    assert.equal(tick.ran, 1);
    assert.equal(explicit.record.status, 'succeeded');
  })));
  assert.equal(peak, 1);
  assert.deepEqual(state.content.toSorted(), ['first', 'second']);
});

test('losing the lease interrupts the running command, settles it, and refuses later commands stale', async t => {
  const dir = scratch(t);
  const state = newState([job('nightly')]);
  const h = world(dir, state, { content: () => Effect.never });
  const thief = world(dir, state, { owner: 'thief' });
  await h.run(Effect.scoped(Effect.gen(function* () {
    const control = yield* openControl(h.options({ leaseTtlMs: 300 }));
    const running = yield* Effect.forkChild(control.execute({ operation: 'run-job', jobId: 'nightly', expectedRunId: null }));
    yield* Effect.promise(() => waitFor(() => state.content.length === 1, 'generation did not start'));
    // Another process finds the lease lapsed (its clock is past expiry) and takes it.
    yield* Effect.promise(() => thief.run(RunLedger.use(ledger => ledger.acquireLease('thief', Date.now() + hour, hour))));
    const lost = yield* Effect.flip(Fiber.join(running));
    assert.equal(lost.reason, 'stale');
    const [record] = yield* records('nightly');
    assert.ok(record);
    assert.deepEqual([record.status, record.billing, record.failure?.code], ['indeterminate', 'uncertain', 'interrupted']);
    assert.equal((yield* Effect.flip(control.execute({ operation: 'tick' }))).reason, 'stale');
    assert.equal(state.content.length, 1);
  })));
  // The thief still holds the lease; the stopped holder's release did not take it back.
  const busy = await h.run(Effect.flip(RunLedger.use(ledger => ledger.acquireLease('holder', Date.now(), 1_000))));
  assert.equal(busy.reason, 'busy');
});

test('closing the holder settles the running command before the lease is released', async t => {
  const dir = scratch(t);
  const state = newState(['a', 'b', 'c'].map(id => job(id)));
  let aborted = false;
  const h = world(dir, state, {
    content: item => item.id === 'b' ? Effect.callback(() => Effect.sync(() => { aborted = true; })) : undefined,
  });
  const other = world(dir, state, { owner: 'other' });
  await h.run(Effect.gen(function* () {
    const scope = yield* Scope.make();
    const control = yield* Scope.provide(scope)(openControl(h.options()));
    const running = yield* Effect.forkChild(control.execute({ operation: 'tick' }));
    yield* Effect.promise(() => waitFor(() => state.content.includes('b'), 'generation did not start'));
    yield* Scope.close(scope, Exit.void);
    assert.equal(aborted, true);
    // Settled before release, so no other process ever recovers a run that was still settling.
    const [record] = yield* records('b');
    assert.ok(record);
    assert.deepEqual([record.status, record.failure?.code], ['indeterminate', 'interrupted']);
    assert.equal((yield* Effect.flip(Fiber.join(running))).reason, 'stale');
    assert.deepEqual(state.content, ['a', 'b']);
    assert.deepEqual(yield* records('c'), []);
  }));
  assert.deepEqual(await other.run(RunLedger.use(ledger => ledger.acquireLease('other', Date.now(), 1_000))), { takeover: true });
});

test('a rejected reservation leaves its siblings delivered and can recover across a restart', async t => {
  const dir = scratch(t);
  const target = join(dir, 'out/b.md');
  mkdirSync(target, { recursive: true });
  const state = newState(['a', 'b', 'c'].map(id => job(id, { paid: false, cooldownMs: 1_000 })));
  const content = (item: FileJob) => Effect.succeed({ text: item.id, billing: 'none' as const });
  const initial = world(dir, state, { owner: 'initial', content });
  const tick = { operation: 'tick' } as const;
  const readRuns = Effect.all([records('a'), records('b'), records('c')]);
  const original = await initial.run(Effect.scoped(Effect.gen(function* () {
    yield* TestClock.setTime(hour);
    const control = yield* openControl(initial.options());
    const db = new DatabaseSync(join(dir, 'automation.sqlite'));
    try {
      db.exec(
        "CREATE TRIGGER reject_b BEFORE INSERT ON automation_runs WHEN NEW.taskKey = 'user_job:b' " +
        "BEGIN SELECT RAISE(ABORT, 'fixture write refusal'); END",
      );
      assert.deepEqual(yield* control.execute(tick), { operation: 'tick', ran: 2, failed: 1, skipped: {}, converged: true });
      assert.deepEqual(yield* control.execute(tick), {
        operation: 'tick', ran: 0, failed: 1, skipped: { interval: 2 }, converged: true,
      });
      const [a, b, c] = yield* readRuns;
      assert.deepEqual(state.content, ['a', 'c']);
      assert.deepEqual(b, []);
      for (const [id, runs] of [['a', a], ['c', c]] as const) {
        assert.equal(runs.length, 1);
        assert.equal(runs[0]?.receipt?.disposition, 'file-delivered');
        assert.equal(readFileSync(join(dir, 'out', id + '.md'), 'utf8'), id);
      }
      return [a, c];
    } finally {
      db.exec('DROP TRIGGER IF EXISTS reject_b');
      db.close();
    }
  })).pipe(Effect.provide(TestClock.layer())));

  const restarted = world(dir, state, { owner: 'restarted', content });
  await restarted.run(Effect.scoped(Effect.gen(function* () {
    yield* TestClock.setTime(hour + 100);
    const control = yield* openControl(restarted.options());
    assert.deepEqual(yield* control.execute(tick), {
      operation: 'tick', ran: 0, failed: 1, skipped: { interval: 2 }, converged: true,
    });
    const [failed] = yield* records('b');
    assert.ok(failed && failed.completedAtMs !== null);
    assert.deepEqual([failed.status, failed.failure, failed.receipt], [
      'failed', { code: 'unsafe-target', retryable: true }, null,
    ]);
    rmdirSync(target);
    yield* TestClock.setTime(failed.completedAtMs + 999);
    assert.deepEqual((yield* control.execute(tick)).skipped, { interval: 2, cooldown: 1 });
    yield* TestClock.setTime(failed.completedAtMs + 1_000);
    assert.deepEqual(yield* control.execute(tick), {
      operation: 'tick', ran: 1, failed: 0, skipped: { interval: 2 }, converged: true,
    });
    assert.deepEqual((yield* control.execute(tick)).skipped, { interval: 3 });
    const [a, b, c] = yield* readRuns;
    assert.deepEqual([a, c], original);
    assert.equal(b.length, 2);
    assert.deepEqual(b[1], failed);
    assert.notEqual(b[0]?.runId, failed.runId);
    assert.equal(b[0]?.receipt?.disposition, 'file-delivered');
    assert.equal(readFileSync(target, 'utf8'), 'b');
    assert.deepEqual(state.content, ['a', 'c', 'b', 'b']);
  })).pipe(Effect.provide(TestClock.layer())));
});

test('an unavailable ledger aborts the tick before admitting a job', async t => {
  const dir = scratch(t);
  const state = newState(['a', 'b', 'c'].map(id => job(id)));
  let lockDuringTick = true;
  let db: DatabaseSync | undefined;
  const h = world(dir, state, { listed: () => {
    if (lockDuringTick) {
      assert.ok(db);
      db.exec('BEGIN EXCLUSIVE');
    }
    return state.jobs;
  } });
  await h.run(Effect.scoped(Effect.gen(function* () {
    const control = yield* openControl(h.options());
    db = new DatabaseSync(join(dir, 'automation.sqlite'));
    try {
      const unavailable = yield* Effect.flip(control.execute({ operation: 'tick' }));
      assert.equal(unavailable.reason, 'busy');
    } finally {
      db.close();
    }
    lockDuringTick = false;
    assert.deepEqual(state.content, []);
    assert.deepEqual(yield* Effect.forEach(['a', 'b', 'c'], records), [[], [], []]);
    assert.equal((yield* control.execute({ operation: 'tick' })).ran, 3);
    assert.deepEqual(state.content, ['a', 'b', 'c']);
  })));
});

test('a replaced writer cannot reach a later sibling before lease renewal', async t => {
  const dir = scratch(t);
  const state = newState(['a', 'b', 'c'].map(id => job(id)));
  const started = Deferred.makeUnsafe<void>();
  const resume = Deferred.makeUnsafe<void>();
  const h = world(dir, state, {
    content: item => Effect.andThen(item.id === 'b'
      ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(resume))) : Effect.void,
    Effect.succeed({ text: item.id, billing: 'charged' as const })),
  });
  const next = world(dir, state, { owner: 'next' });
  await h.run(Effect.scoped(Effect.gen(function* () {
    yield* TestClock.setTime(hour);
    const control = yield* openControl(h.options());
    const tick = yield* Effect.forkChild(control.execute({ operation: 'tick' }));
    yield* Deferred.await(started);
    yield* Effect.promise(() => next.run(RunLedger.use(ledger => ledger.acquireLease('next', hour + 60_000, hour))));
    yield* Deferred.succeed(resume, undefined);
    const lost = yield* Effect.flip(Fiber.join(tick));
    assert.equal(lost.reason, 'stale');
    assert.deepEqual(state.content, ['a', 'b']);
    assert.equal(existsSync(join(dir, 'out/b.md')), false);
    assert.deepEqual(yield* records('c'), []);
    const [b] = yield* records('b');
    assert.ok(b);
    assert.deepEqual([b.status, b.billing, b.receipt], ['indeterminate', 'charged', null]);
  })).pipe(Effect.provide(TestClock.layer())));
  await next.run(Effect.gen(function* () {
    yield* TestClock.setTime(hour + 60_000);
    const report = yield* execute({ operation: 'tick' }, next.options());
    assert.deepEqual(report, {
      operation: 'tick', ran: 1, failed: 0, skipped: { interval: 1, 'indeterminate-unacknowledged': 1 }, converged: true,
    });
    assert.deepEqual(state.content, ['a', 'b', 'c']);
  }).pipe(Effect.provide(TestClock.layer())));
});

test('status and tick keep the scheduled or recovered interval beyond the run history page', async t => {
  for (const recovery of [false, true]) {
    const dir = scratch(t);
    const state = newState([job('nightly', { schedule: { kind: 'interval', everyMs: 60_000 } })]);
    const anchor = recovery ? 63_000 : 1_000;
    await world(dir, state).run(Effect.gen(function* () {
      const ledger = yield* RunLedger;
      const taskKey = 'user_job:nightly';
      const complete = (runId: string, trigger: RunRecord['trigger'], nowMs: number, failure?: NonNullable<RunRecord['failure']>) => Effect.gen(function* () {
        yield* ledger.reserve({ runId, taskKey, trigger, backend: state.settings.backend, paid: true, nowMs });
        const receipt = deliveryReceipt({ runId, taskKey, disposition: 'file-delivered', targetDigest: 't', contentDigest: 'c' });
        yield* ledger.settle(runId, failure ? { status: 'failed', billing: 'charged', failure }
          : { status: 'succeeded', billing: 'charged', receipt }, nowMs);
      });
      yield* complete('scheduled', 'scheduler', 1_000);
      if (recovery) {
        yield* complete('failed', 'explicit', 62_000, { code: 'write-failed', retryable: false });
        yield* complete('recovery', 'explicit', anchor);
      }
      for (let i = 1; i <= 64; i++) yield* complete('manual-' + i, 'explicit', anchor + 900 * i);
    }));
    const h = world(dir, state);
    await h.run(Effect.scoped(Effect.gen(function* () {
      const page = yield* records('nightly');
      assert.equal(page.length, 64);
      assert.equal(page.at(-1)?.runId, 'manual-1');
      yield* TestClock.setTime(anchor + 59_999);
      const control = yield* openControl(h.options());
      const status = execute({ operation: 'status' }, h.options());
      assert.deepEqual((yield* status).jobs[0]?.next, { action: 'skip', reason: 'interval' });
      assert.deepEqual((yield* control.execute({ operation: 'tick' })).skipped, { interval: 1 });
      yield* TestClock.setTime(anchor + 60_000);
      const [due] = (yield* status).jobs;
      assert.ok(due);
      assert.equal(due.latest?.runId, 'manual-64');
      assert.deepEqual(due.next, { action: 'run' });
      assert.equal((yield* control.execute({ operation: 'tick' })).ran, 1);
      assert.deepEqual(state.content, ['nightly']);
    })).pipe(Effect.provide(TestClock.layer())));
  }
});

test('a charge outside the history page still blocks ticks and cannot be acknowledged by naming a newer run', async t => {
  const state = newState([job('nightly')]);
  const h = world(scratch(t), state);
  await h.run(Effect.scoped(Effect.gen(function* () {
    const ledger = yield* RunLedger;
    const taskKey = 'user_job:nightly';
    const reserve = (runId: string, nowMs: number) => ledger.reserve({ taskKey, runId, trigger: 'explicit', backend: 'codex', paid: true, nowMs });
    yield* reserve('unknown', 1);
    yield* ledger.settle('unknown', {
      status: 'indeterminate', receipt: null, billing: 'uncertain', failure: { code: 'interrupted', retryable: false },
    }, 1);
    for (let i = 1; i <= 64; i++) {
      const runId = 'manual-' + i;
      yield* reserve(runId, i + 1);
      const receipt = deliveryReceipt({ runId, taskKey, disposition: 'file-delivered', targetDigest: 't', contentDigest: 'c' });
      yield* ledger.settle(runId, { status: 'succeeded', billing: 'charged', receipt }, i + 1);
    }
    const control = yield* openControl(h.options());
    assert.deepEqual((yield* control.execute({ operation: 'tick' })).skipped, { 'indeterminate-unacknowledged': 1 });
    const refused = yield* Effect.flip(control.execute({
      operation: 'run-job', jobId: 'nightly', expectedRunId: 'manual-64', acknowledgeUncertainBilling: true,
    }));
    assert.ok(refused._tag === 'AutomationRefused');
    assert.equal(refused.refusal, 'uncertain-unacknowledged');
    assert.equal((yield* ledger.read('unknown'))?.acknowledgedAtMs, null);
    assert.deepEqual(state.content, []);
  })));
});

test('missed occurrences coalesce into one run and an edited destination refuses the admitted run', async t => {
  const dir = scratch(t);
  const state = newState([job('nightly', { paid: false })]);
  const h = world(dir, state);
  const base = 100 * hour;
  await h.run(Effect.scoped(Effect.gen(function* () {
    yield* TestClock.setTime(base);
    // A day-long lease keeps the jump below from replaying hundreds of renewals.
    const control = yield* openControl(h.options({ leaseTtlMs: 24 * hour }));
    assert.equal((yield* control.execute({ operation: 'tick' })).ran, 1);
    // Five hours offline: one run on return, not five.
    yield* TestClock.setTime(base + 5 * hour);
    assert.equal((yield* control.execute({ operation: 'tick' })).ran, 1);
    assert.deepEqual((yield* control.execute({ operation: 'tick' })).skipped, { interval: 1 });
    assert.equal(state.content.length, 2);
  })).pipe(Effect.provide(TestClock.layer())));

  // The scheduler admits the listed definition; the destination changes before its paid step.
  const edited = scratch(t);
  const admitted = job('nightly');
  const later = newState([admitted]);
  const e = world(edited, later, { listed: () => {
    const listed = [admitted];
    later.jobs = [{ ...admitted, output: 'elsewhere.md' }];
    return listed;
  } });
  const report = await e.run(execute({ operation: 'tick' }, e.options()));
  assert.deepEqual([report.ran, report.failed, report.skipped], [0, 0, { 'admission-changed': 1 }]);
  const [record] = await e.run(records('nightly'));
  assert.ok(record);
  assert.deepEqual([record.status, record.billing, record.failure?.code], ['skipped', 'none', 'destination-changed']);
  assert.deepEqual(later.content, []);
  assert.equal(existsSync(join(edited, 'out')), false);
});

test('consent is checked at each dispatch and an erased session settles without one', async t => {
  const dir = scratch(t);
  const state = newState();
  state.consent = new Set(['a', 'b', 'c']);
  const h = world(dir, state, {
    summary: claim => Effect.sync(() => {
      if (claim.sessionId === 'a') state.consent.delete('b');
      return { billing: 'charged' as const };
    }),
  });
  const key = (sessionId: string) => ({ provider: 'codex', sessionId });
  await h.run(Effect.scoped(Effect.gen(function* () {
    const control = yield* openControl(h.options());
    for (const sessionId of ['a', 'b', 'c']) yield* control.execute({ operation: 'observe-source', ...key(sessionId), newestSourceId: 3 });
    // The whole of session c is deleted before the pass.
    const erased = yield* control.execute({ operation: 'erase-source', ...key('c'), newestSourceId: 0, erasedFromSourceId: 1 });
    assert.equal(erased.entry?.newestSourceId, 0);
    yield* control.execute({ operation: 'tick' });
  })));
  assert.deepEqual(state.summaries, ['a']);
  const read = async (sessionId: string) => {
    const { entry } = await h.run(execute({ operation: 'summary', ...key(sessionId) }, h.options()));
    assert.ok(entry);
    return entry;
  };
  const [a, b, c] = [await read('a'), await read('b'), await read('c')];
  assert.deepEqual([a.state, a.billing], ['current', 'charged']);
  assert.deepEqual([b.state, b.failureCode, b.billing], ['unavailable', 'consent-withdrawn', 'none']);
  assert.deepEqual([c.state, c.failureCode, c.billing], ['unavailable', 'source-erased', 'none']);
});

test('an explicit run records its delivery receipt and a stale request is refused without writing', async t => {
  const dir = scratch(t);
  const state = newState([job('nightly')]);
  const h = world(dir, state);
  const request = { operation: 'run-job', jobId: 'nightly', expectedRunId: null } as const;
  const ran = await h.run(execute(request, h.options()));
  const { record } = ran;
  assert.ok(record.receipt);
  assert.equal(readFileSync(join(dir, 'out/nightly.md'), 'utf8'), 'report nightly');
  assert.deepEqual(record.receipt, deliveryReceipt({
    runId: record.runId, taskKey: 'user_job:nightly', disposition: 'file-delivered',
    targetDigest: record.receipt.targetDigest, contentDigest: record.receipt.contentDigest,
  }));
  const refused = await h.run(Effect.flip(execute(request, h.options())));
  assert.ok(refused._tag === 'AutomationRefused');
  assert.deepEqual([refused.reason, refused.refusal], ['refused', 'stale']);
  assert.equal((await h.run(records('nightly'))).length, 1);
  assert.deepEqual(state.content, ['nightly']);
});

test('requests are decoded strictly', async t => {
  const reason = async (input: unknown) => (await Effect.runPromise(Effect.flip(decodeAutomationRequest(input)))).reason;
  // A misspelled acknowledgement must not read as its absence.
  assert.equal(await reason({ operation: 'run-job', jobId: 'nightly', expectedRunId: null, acknowledgeUncertainCharge: true }), 'invalid-input');
  assert.equal(await reason({ operation: 'tick', now: 1 }), 'invalid-input');
  assert.equal(await reason({ operation: 'run-job', jobId: '../x', expectedRunId: null }), 'invalid-input');
  assert.equal(await reason({ operation: 'retry-summary', provider: 'codex', sessionId: 's', expectedGeneration: 0 }), 'invalid-input');
  const decoded = await Effect.runPromise(decodeAutomationRequest({ operation: 'erase-source', provider: 'codex', sessionId: 's', newestSourceId: 0, erasedFromSourceId: 1 }));
  assert.equal(decoded.operation, 'erase-source');

  const state = newState();
  const h = world(scratch(t), state);
  const bad = await h.run(Effect.flip(execute(
    { operation: 'erase-source', provider: 'codex', sessionId: 's', newestSourceId: 4, erasedFromSourceId: 2 }, h.options())));
  assert.equal(bad.reason, 'invalid-input');
});

test('a generator failure with explicit dispatch evidence is not treated as a possible charge', async t => {
  const dir = scratch(t);
  const state = newState([job('nightly')]);
  const h = world(dir, state, {
    content: () => Effect.fail(new GenerationFailure({ code: 'rate-limited', sent: 'no', retryable: true })),
  });
  const ran = await h.run(execute({ operation: 'run-job', jobId: 'nightly', expectedRunId: null }, h.options()));
  assert.deepEqual([ran.record.status, ran.record.billing, ran.record.failure], ['failed', 'none', { code: 'rate-limited', retryable: true }]);
});
