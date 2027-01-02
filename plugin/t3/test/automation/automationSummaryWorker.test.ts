import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from '@rstest/core';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as Layer from 'effect/Layer';
import type * as Scope from 'effect/Scope';
import {
  AutomationConfig, AutomationError, GenerationFailure, SummaryGenerator,
  type AutomationSettings, type PreparedSummary, type SummaryClaim,
} from '../../src/automation/contracts.ts';
import { makeRunLedger, RunLedger } from '../../src/automation/runLedger.ts';
import { makeSummaryQueue, SummaryQueue, type SummaryQueueShape } from '../../src/automation/summaryQueue.ts';
import { convergeOnce, retryDelayMs } from '../../src/automation/summaryWorker.ts';
import { summaryRequest } from '../summaryRequest.ts';

const settings: AutomationSettings = { enabled: true, backend: 'codex', paidGeneration: 'allowed' };
const key = { provider: 'codex', sessionId: 'summary' };
const nextKey = { provider: 'codex', sessionId: 'next' };
const emptyReport = { claimed: 0, current: 0, retryable: 0, permanent: 0, unavailable: 0, uncertain: 0, released: 0, stale: 0 };

function withQueue(
  t: TestContext,
  verify: (queue: SummaryQueueShape) => Effect.fn.Return<void, unknown, RunLedger | Scope.Scope>,
) {
  const dir = mkdtempSync(join(tmpdir(), 'td-summary-worker-'));
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const file = join(dir, 'summary.sqlite');
    const queue = yield* makeSummaryQueue(file);
    const ledger = yield* makeRunLedger(file);
    yield* Effect.gen(() => verify(queue)).pipe(Effect.provideService(RunLedger, ledger));
  })));
}

const approved: AutomationConfig['Service'] = {
  settings: Effect.succeed(settings), job: () => Effect.succeed(null), summaryConsent: () => Effect.succeed(true),
};

function worker(queue: SummaryQueueShape, send: Parameters<typeof summaryRequest>[0], config: Partial<AutomationConfig['Service']> = {}) {
  const layer = Layer.mergeAll(
    Layer.succeed(SummaryQueue, queue),
    Layer.succeed(SummaryGenerator, summaryRequest(send)),
    Layer.succeed(AutomationConfig, { ...approved, ...config }),
  );
  return (nowMs: number, limit = 4) => convergeOnce({ nowMs, limit }).pipe(Effect.provide(layer));
}

test('convergence records the dispatch before sending and settles the returned billing', t => withQueue(t, function* (queue) {
  yield* queue.observe(key, 4);
  yield* queue.observe(nextKey, 8);
  const converge = worker(queue, claim => Effect.gen(function* () {
    const entry = yield* Effect.orDie(queue.read(claim));
    assert.ok(entry);
    assert.equal(entry.dispatchedAtMs, 1_000);
    assert.equal(entry.claimId, claim.claimId);
    assert.equal(entry.generation, claim.generation + 1);
    return { billing: 'charged' as const };
  }));
  assert.deepEqual(yield* converge(1_000, 1), { ...emptyReport, claimed: 1, current: 1 });
  const entry = yield* queue.read(key);
  assert.ok(entry);
  assert.equal(entry.state, 'current');
  assert.equal(entry.billing, 'charged');
  assert.equal(entry.attemptedSourceId, 4);
  assert.equal(entry.claimId, null);
  assert.equal((yield* queue.read(nextKey))?.state, 'pending');
}));

test('retryable failures back off and become due exactly at their recorded deadlines', t => withQueue(t, function* (queue) {
  yield* queue.observe(key, 4);
  let calls = 0;
  const converge = worker(queue, () => {
    calls++;
    if (calls === 3) return Effect.succeed({ billing: 'charged' });
    return Effect.fail(new GenerationFailure({ code: 'rate-limited', sent: calls === 1 ? 'no' : 'yes', retryable: true }));
  });
  const retryReport = { ...emptyReport, claimed: 1, retryable: 1 };
  assert.deepEqual(yield* converge(1_000), retryReport);
  let entry = yield* queue.read(key);
  assert.ok(entry);
  assert.equal(entry.state, 'retryable');
  assert.equal(entry.failureCode, 'rate-limited');
  assert.equal(entry.failureCount, 1);
  assert.equal(entry.billing, 'none');
  assert.equal(entry.nextAttemptAtMs, 31_000);
  assert.deepEqual(yield* converge(30_999), emptyReport);

  assert.deepEqual(yield* converge(31_000), retryReport);
  entry = yield* queue.read(key);
  assert.ok(entry);
  assert.equal(entry.failureCount, 2);
  assert.equal(entry.billing, 'charged');
  assert.equal(entry.nextAttemptAtMs, 91_000);
  assert.deepEqual(yield* converge(90_999), emptyReport);
  assert.deepEqual(yield* converge(91_000), { ...emptyReport, claimed: 1, current: 1 });
  assert.equal(calls, 3);
  assert.equal((yield* queue.read(key))?.failureCount, 0);
  assert.deepEqual([1, 2, 7, 8, 1_000].map(retryDelayMs), [30_000, 60_000, 1_920_000, 3_600_000, 3_600_000]);
}));

test('a known nonretryable generation failure settles permanently', t => withQueue(t, function* (queue) {
  yield* queue.observe(key, 4);
  const converge = worker(queue, () => Effect.fail(new GenerationFailure({
    code: 'invalid-request', sent: 'yes', retryable: false,
  })));
  assert.deepEqual(yield* converge(1_000), { ...emptyReport, claimed: 1, permanent: 1 });
  const entry = yield* queue.read(key);
  assert.ok(entry);
  assert.equal(entry.state, 'permanent');
  assert.equal(entry.failureCode, 'invalid-request');
  assert.equal(entry.billing, 'charged');
  assert.deepEqual(yield* converge(4_000_000), emptyReport);
}));

test('an unknown send remains uncertain after time passes and coverage advances', t => withQueue(t, function* (queue) {
  yield* queue.observe(key, 4);
  let calls = 0;
  const converge = worker(queue, () => {
    calls++;
    return Effect.fail(new GenerationFailure({ code: 'timed-out', sent: 'unknown', retryable: true }));
  });
  assert.deepEqual(yield* converge(1_000), { ...emptyReport, claimed: 1, uncertain: 1 });
  assert.deepEqual(yield* converge(4_000_000), emptyReport);
  yield* queue.observe(key, 8);
  assert.deepEqual(yield* converge(8_000_000), emptyReport);
  const entry = yield* queue.read(key);
  assert.ok(entry);
  assert.equal(entry.state, 'uncertain');
  assert.equal(entry.failureCode, 'timed-out');
  assert.equal(entry.billing, 'uncertain');
  assert.equal(entry.newestSourceId, 8);
  assert.equal(entry.attemptedSourceId, 4);
  assert.equal(calls, 1);
}));

test('disabled automation, an unconfigured backend and refused billing leave the queue untouched', t => withQueue(t, function* (queue) {
  const before = yield* queue.observe(key, 4);
  let calls = 0;
  for (const override of [{ enabled: false }, { backend: null }, { paidGeneration: 'refused' }] as const) {
    const converge = worker(queue, () => {
      calls++;
      return Effect.succeed({ billing: 'charged' });
    }, { settings: Effect.succeed({ ...settings, ...override }) });
    assert.deepEqual(yield* converge(1_000), emptyReport);
    assert.deepEqual(yield* queue.read(key), before);
  }
  assert.equal(calls, 0);
}));

test('withdrawn consent settles the claim as unavailable without dispatch', t => withQueue(t, function* (queue) {
  yield* queue.observe(key, 4);
  let calls = 0;
  const converge = worker(queue, () => {
    calls++;
    return Effect.succeed({ billing: 'charged' });
  }, {
    summaryConsent: requestedKey => Effect.gen(function* () {
      assert.deepEqual(requestedKey, key);
      assert.equal((yield* queue.read(key))?.state, 'claimed');
      return false;
    }),
  });
  assert.deepEqual(yield* converge(1_000), { ...emptyReport, claimed: 1, unavailable: 1 });
  const entry = yield* queue.read(key);
  assert.ok(entry);
  assert.equal(entry.state, 'unavailable');
  assert.equal(entry.failureCode, 'consent-withdrawn');
  assert.equal(entry.billing, 'none');
  assert.equal(entry.newestSourceId, 4);
  assert.equal(entry.attemptedSourceId, 0);
  assert.deepEqual(yield* queue.receipts(key, 0), []);
  assert.equal(entry.generation, 3); // Observe, claim and settle are the only transitions.
  assert.equal(calls, 0);
}));

test('interrupting the consent check releases the undispatched batch', t => withQueue(t, function* (queue) {
  yield* queue.observe(key, 4);
  yield* queue.observe(nextKey, 8);
  const checking = yield* Deferred.make<void>();
  const blocked = yield* Deferred.make<boolean>();
  let calls = 0;
  const converge = worker(queue, () => {
    calls++;
    return Effect.succeed({ billing: 'charged' });
  }, {
    summaryConsent: () => Effect.gen(function* () {
      yield* Deferred.succeed(checking, undefined);
      return yield* Deferred.await(blocked);
    }),
  });
  const fiber = yield* Effect.forkChild(converge(1_000));
  yield* Deferred.await(checking).pipe(Effect.timeout(5000));
  assert.equal((yield* queue.abandonedClaims()).length, 2);
  assert.equal((yield* queue.read(key))?.dispatchedAtMs, null);
  yield* Fiber.interrupt(fiber);
  assert.equal(Exit.hasInterrupts(yield* Fiber.await(fiber)), true);
  assert.equal((yield* queue.read(key))?.state, 'pending');
  assert.equal((yield* queue.read(nextKey))?.state, 'pending');
  assert.deepEqual(yield* queue.abandonedClaims(), []);
  assert.equal(calls, 0);
}));

test('interrupting a dispatched generator settles it as uncertain and releases the remaining batch', t => withQueue(t, function* (queue) {
  yield* queue.observe(key, 4);
  yield* queue.observe(nextKey, 8);
  const generating = yield* Deferred.make<SummaryClaim>();
  const blocked = yield* Deferred.make<{ billing: 'charged' }>();
  const converge = worker(queue, claim => Effect.gen(function* () {
    yield* Deferred.succeed(generating, claim);
    return yield* Deferred.await(blocked);
  }));
  const fiber = yield* Effect.forkChild(converge(1_000));
  const claim = yield* Deferred.await(generating).pipe(Effect.timeout(5000));
  assert.equal(claim.sessionId, key.sessionId);
  assert.equal((yield* queue.read(key))?.dispatchedAtMs, 1_000);
  yield* Fiber.interrupt(fiber);
  assert.equal(Exit.hasInterrupts(yield* Fiber.await(fiber)), true);

  const entry = yield* queue.read(key);
  assert.ok(entry);
  assert.equal(entry.state, 'uncertain');
  assert.equal(entry.failureCode, 'interrupted');
  assert.equal(entry.billing, 'uncertain');
  assert.equal(entry.attemptedSourceId, 4);
  assert.equal((yield* queue.read(nextKey))?.state, 'pending');
  assert.deepEqual(yield* queue.abandonedClaims(), []);
  assert.deepEqual((yield* queue.claimDue(2_000, 4)).map(item => item.sessionId), [nextKey.sessionId]);
}));

test('coverage advancing during generation returns the entry to pending and the pass continues', t => withQueue(t, function* (queue) {
  yield* queue.observe(key, 4);
  yield* queue.observe(nextKey, 8);
  const converge = worker(queue, claim => Effect.gen(function* () {
    if (claim.sessionId === key.sessionId) yield* Effect.orDie(queue.observe(key, 7));
    return { billing: 'charged' as const };
  }));
  assert.deepEqual(yield* converge(1_000), { ...emptyReport, claimed: 2, current: 1, stale: 1 });
  const entry = yield* queue.read(key);
  assert.ok(entry);
  assert.equal(entry.state, 'pending');
  assert.equal(entry.attemptedSourceId, 4);
  assert.equal(entry.newestSourceId, 7);
  assert.equal(entry.billing, 'charged');
  assert.equal((yield* queue.read(nextKey))?.state, 'current');
  assert.deepEqual(yield* converge(2_000), { ...emptyReport, claimed: 1, current: 1 });
  assert.equal((yield* queue.read(key))?.attemptedSourceId, 7);
}));

test('a stale settlement leaves the recovered attempt intact and the pass continues', t => withQueue(t, function* (queue) {
  yield* queue.observe(key, 4);
  yield* queue.observe(nextKey, 8);
  const converge = worker(queue, claim => Effect.gen(function* () {
    if (claim.sessionId === key.sessionId) yield* Effect.orDie(queue.releaseAbandoned(claim, claim.claimId));
    return { billing: 'charged' as const };
  }));
  assert.deepEqual(yield* converge(1_000), { ...emptyReport, claimed: 2, current: 1, stale: 1 });
  assert.equal((yield* queue.read(key))?.state, 'uncertain');
  assert.equal((yield* queue.read(nextKey))?.state, 'current');
}));

test('a typed consent failure propagates after undispatched claims are released', t => withQueue(t, function* (queue) {
  yield* queue.observe(key, 4);
  yield* queue.observe(nextKey, 8);
  const failure = new AutomationError({ reason: 'unavailable' });
  const converge = worker(queue, () => Effect.succeed({ billing: 'charged' }), {
    summaryConsent: () => Effect.fail(failure),
  });
  assert.equal(yield* Effect.flip(converge(1_000)), failure);
  assert.equal((yield* queue.read(key))?.state, 'pending');
  assert.equal((yield* queue.read(nextKey))?.state, 'pending');
  assert.deepEqual(yield* queue.abandonedClaims(), []);
}));

test('a blocked source leaves the other provider free to commit in order before cancellation', t => withQueue(t, function* (queue) {
  const first = { provider: 'claude', sessionId: 'first' };
  const second = { provider: 'claude', sessionId: 'second' };
  for (const session of [key, nextKey, first, second]) yield* queue.observe(session, 4);
  const blocked = yield* Deferred.make<void>();
  const sending = yield* Deferred.make<void>();
  const sends: string[] = [];
  const prepare = (claim: SummaryClaim) => Effect.gen(function* (): Effect.fn.Return<PreparedSummary> {
    if (claim.provider === 'codex') {
      yield* Deferred.succeed(blocked, undefined);
      return yield* Effect.never;
    }
    yield* Deferred.await(blocked);
    return {
      binding: claim.sessionId,
      assertCurrent: Effect.void,
      dispatch: ({ beforeDispatch, reportUsage }) => Effect.gen(function* () {
        yield* beforeDispatch;
        sends.push(claim.sessionId);
        if (claim.sessionId === second.sessionId) {
          yield* Effect.orDie(reportUsage({ status: 'partial', inputTokens: 3 }));
          yield* Deferred.succeed(sending, undefined);
          return yield* Effect.never;
        }
        return { text: 'Checked', billing: 'charged' as const };
      }),
      publish: () => Effect.void,
    };
  });
  const work = convergeOnce({ nowMs: 100, limit: 4 }).pipe(
    Effect.provideService(SummaryQueue, queue),
    Effect.provideService(SummaryGenerator, { prepare }),
    Effect.provideService(AutomationConfig, approved),
  );
  const fiber = yield* Effect.forkChild(work);
  yield* Deferred.await(sending).pipe(Effect.timeout(5000));
  assert.deepEqual(sends, ['first', 'second']);
  assert.equal((yield* queue.read(first))?.state, 'current');
  assert.equal((yield* queue.read(key))?.state, 'claimed');
  yield* Fiber.interrupt(fiber);
  assert.equal(Exit.hasInterrupts(yield* Fiber.await(fiber)), true);
  assert.deepEqual(yield* queue.abandonedClaims(), []);
  assert.equal((yield* queue.read(key))?.state, 'pending');
  assert.equal((yield* queue.read(nextKey))?.state, 'pending');
  assert.equal((yield* queue.read(first))?.state, 'current');
  assert.equal((yield* queue.read(second))?.state, 'uncertain');
  const [receipt] = yield* queue.receipts(second, 0);
  assert.equal(receipt?.usage?.inputTokens, 3);
}));

test('a store that refuses the dispatch mark defers the summary, which is sent once when it is due', t => withQueue(t, function* (queue) {
  yield* queue.observe(key, 4);
  let refusal: AutomationError['reason'] | undefined = 'busy';
  let sends = 0;
  const converge = (nowMs: number) => convergeOnce({ nowMs, limit: 1 }).pipe(
    Effect.provideService(SummaryQueue, { ...queue, dispatch: (...input) => refusal
      ? Effect.fail(new AutomationError({ reason: refusal })) : queue.dispatch(...input) }),
    Effect.provideService(SummaryGenerator, { prepare: () => Effect.succeed({
      binding: 'approved', assertCurrent: Effect.void, publish: () => Effect.void,
      dispatch: ({ beforeDispatch }) => beforeDispatch.pipe(Effect.andThen(Effect.sync(() => {
        sends++;
        return { text: 'Checked', billing: 'charged' as const };
      }))),
    }) }),
    Effect.provideService(AutomationConfig, approved),
  );
  assert.equal((yield* converge(1_000)).retryable, 1);
  const refused = yield* queue.read(key);
  assert.ok(refused);
  const { state, failureCode, billing, nextAttemptAtMs } = refused;
  assert.deepEqual([state, failureCode, billing, nextAttemptAtMs, sends], ['retryable', 'admission-unavailable', 'none', 31_000, 0]);
  refusal = undefined;
  assert.equal((yield* converge(31_000)).current, 1);
  assert.equal(sends, 1);
  // A store that cannot be read as expected will not mend by waiting.
  yield* queue.observe(nextKey, 4);
  refusal = 'invalid-record';
  assert.equal((yield* converge(31_000)).permanent, 1);
}));

test('interruption during publication preserves both answers for recovery without another dispatch', t => withQueue(t, function* (queue) {
  const other = { provider: 'claude', sessionId: 'other' };
  for (const session of [key, other]) yield* queue.observe(session, 1);
  const publishing = yield* Deferred.make<void>();
  const secondSaved = yield* Deferred.make<void>();
  const sends: string[] = [];
  const publications: string[] = [];
  let recovering = false;
  const prepare = (claim: SummaryClaim) => Effect.gen(function* (): Effect.fn.Return<PreparedSummary> {
    if (claim.provider === 'claude') yield* Deferred.await(publishing);
    return {
      binding: claim.provider,
      assertCurrent: Effect.void,
      dispatch: ({ beforeDispatch }) => Effect.gen(function* () {
        yield* beforeDispatch;
        sends.push(claim.provider);
        return { text: claim.provider, billing: 'charged' as const };
      }),
      publish: answer => Effect.gen(function* () {
        if (!recovering) {
          yield* Deferred.succeed(publishing, undefined);
          return yield* Effect.never;
        }
        publications.push(answer.text);
      }),
    };
  });
  const work = convergeOnce({ nowMs: 100, limit: 2 }).pipe(
    Effect.provideService(SummaryQueue, {
      ...queue,
      saveAnswer: (claim, answer) => queue.saveAnswer(claim, answer).pipe(
        Effect.tap(() => claim.provider === 'claude' ? Deferred.succeed(secondSaved, undefined) : Effect.void)),
    }),
    Effect.provideService(SummaryGenerator, { prepare }),
    Effect.provideService(AutomationConfig, approved),
  );
  const fiber = yield* Effect.forkChild(work);
  yield* Deferred.await(secondSaved).pipe(Effect.timeout(5000));
  yield* Fiber.interrupt(fiber);
  for (const session of [key, other]) {
    const receipts = yield* queue.receipts(session, 0);
    assert.deepEqual(receipts.map(r => r.disposition), ['completed']);
  }
  recovering = true;
  assert.deepEqual(yield* work, { ...emptyReport, claimed: 2, current: 2 });
  assert.deepEqual(sends, ['codex', 'claude']);
  assert.deepEqual(publications.sort(), ['claude', 'codex']);
  assert.deepEqual(yield* queue.abandonedClaims(), []);
}));
