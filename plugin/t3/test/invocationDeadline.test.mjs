import assert from 'node:assert/strict';
import test from 'node:test';
import * as Cause from 'effect/Cause';
import * as Deferred from 'effect/Deferred';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Random from 'effect/Random';
import * as Schema from 'effect/Schema';
import * as TestClock from 'effect/testing/TestClock';
import {
  DeadlineExceeded, InvocationDeadline, deadlineMs, deadlineState, defaultDeadlineMs,
  layerInvocationDeadline, retryWithinDeadline,
} from '../src/core/deadline.ts';

function run(budget, program) {
  return Effect.runPromise(program.pipe(
    Effect.provide(layerInvocationDeadline(budget)),
    Effect.provide(TestClock.layer()),
    Random.withSeed('invocation deadline'),
  ));
}

function assertDeadline(error, stage, budgetMs, elapsedMs) {
  assert.ok(error instanceof DeadlineExceeded);
  assert.deepEqual(deadlineState(error), { state: 'deadline-exceeded', stage, budgetMs, elapsedMs });
}

test('one budget covers successive stages', () => run(100, Effect.gen(function* () {
  const deadline = yield* InvocationDeadline;
  const open = yield* deadline.within('open', Effect.as(TestClock.adjust(70), 'opened'));
  assert.equal(open, 'opened');
  assert.equal(Duration.toMillis(yield* deadline.remaining), 30);

  const query = yield* Effect.forkChild(Effect.flip(deadline.within('query', Effect.sleep(40))));
  yield* TestClock.adjust(30);
  assertDeadline(yield* Fiber.join(query), 'query', 100, 100);
})));

test('an exhausted budget refuses to start a stage', () => run(100, Effect.gen(function* () {
  const deadline = yield* InvocationDeadline;
  yield* TestClock.adjust(110);
  const error = yield* Effect.flip(deadline.within('index', Effect.sync(() => assert.fail('started'))));
  assertDeadline(error, 'index', 100, 110);
  assert.equal(Duration.toMillis(yield* deadline.remaining), 0);
})));

test('deadline interruption waits for scoped resource cleanup', () => run(100, Effect.gen(function* () {
  const deadline = yield* InvocationDeadline;
  const events = [];
  const started = yield* Deferred.make();
  const resource = Effect.acquireRelease(
    Effect.sync(() => events.push('open')),
    () => Effect.andThen(Effect.sleep(15), Effect.sync(() => events.push('close'))),
  );
  const index = Effect.scoped(resource.pipe(
    Effect.andThen(Deferred.succeed(started, undefined)),
    Effect.andThen(Effect.never),
  ));
  const fiber = yield* Effect.forkChild(Effect.flip(deadline.within('index', index)).pipe(
    Effect.tap(() => Effect.sync(() => events.push('deadline'))),
  ));
  yield* Deferred.await(started);
  yield* TestClock.adjust(115);
  assertDeadline(yield* Fiber.join(fiber), 'index', 100, 115);
  assert.deepEqual(events, ['open', 'close', 'deadline']);
})));

test('retryable failures back off and can succeed in the shared budget', () => run(200, Effect.gen(function* () {
  const unavailable = new Error('try again');
  let attempts = 0;
  const query = Effect.suspend(() => ++attempts < 3 ? Effect.fail(unavailable) : Effect.succeed('indexed'));
  const fiber = yield* Effect.forkChild(retryWithinDeadline('index', query, {
    retryable: error => error === unavailable,
  }));

  yield* TestClock.adjust(19);
  assert.equal(attempts, 1);
  yield* TestClock.adjust(12);
  assert.equal(attempts, 2);
  yield* TestClock.adjust(60);
  assert.equal(yield* Fiber.join(fiber), 'indexed');
  assert.equal(attempts, 3);
})));

test('a retry that cannot fit fails without sleeping through the deadline', () => run(100, Effect.gen(function* () {
  const transient = new Error('try again');
  let attempts = 0;
  const query = Effect.sync(() => attempts++).pipe(Effect.andThen(Effect.fail(transient)));
  const deadline = yield* InvocationDeadline;
  yield* deadline.within('open', TestClock.adjust(95));

  const error = yield* Effect.flip(retryWithinDeadline('query', query, { retryable: () => true }));
  assertDeadline(error, 'query', 100, 95);
  assert.equal(attempts, 1);
  assert.equal(Duration.toMillis(yield* deadline.remaining), 5);
})));

test('the retry limit returns the original error', () => run(100, Effect.gen(function* () {
  const transient = new Error('try again');
  let attempts = 0;
  const query = Effect.sync(() => attempts++).pipe(Effect.andThen(Effect.fail(transient)));
  const fiber = yield* Effect.forkChild(Effect.flip(retryWithinDeadline('query', query, {
    retryable: () => true, times: 1, base: 10,
  })));

  yield* TestClock.adjust(50);
  assert.equal(yield* Fiber.join(fiber), transient);
  assert.equal(attempts, 2);
})));

test('non-retryable errors and deadlines pass through unchanged', () => run(100, Effect.gen(function* () {
  const denied = new Error('denied');
  const expired = new DeadlineExceeded({ stage: 'open', budgetMs: 100, elapsedMs: 100 });
  for (const failure of [denied, expired]) {
    let checked = 0;
    const error = yield* Effect.flip(retryWithinDeadline('query', Effect.fail(failure), {
      retryable: () => { checked++; return false; },
    }));
    assert.equal(error, failure);
    assert.equal(checked, failure === denied ? 1 : 0);
  }
})));

test('interruption propagates even with a retryable failure in the cause', () => run(100, Effect.gen(function* () {
  const interrupted = Cause.combine(Cause.fail(new Error('try again')), Cause.interrupt(1));
  const exit = yield* Effect.exit(retryWithinDeadline('query', Effect.failCause(interrupted), {
    retryable: () => assert.fail('classified interruption as retryable'),
  }));
  assert.equal(exit._tag, 'Failure');
  assert.ok(Cause.hasInterrupts(exit.cause));
  assert.ok(Cause.hasFails(exit.cause));
})));

test('deadline validation and CLI state', () => {
  const decode = Schema.decodeUnknownSync(deadlineMs);
  assert.equal(decode(1), 1);
  assert.equal(decode(600_000), 600_000);
  assert.equal(defaultDeadlineMs, 120_000);
  for (const invalid of [0, 600_001, 1.5, '1']) assert.throws(() => decode(invalid));
  assert.equal(deadlineState(new Error('unrelated')), undefined);
  assertDeadline(new DeadlineExceeded({ stage: 'open', budgetMs: 1, elapsedMs: 2 }), 'open', 1, 2);
});
