import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import * as Deferred from 'effect/Deferred';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Schema from 'effect/Schema';
import * as TestClock from 'effect/testing/TestClock';
import {
  DeadlineExceeded, InvocationDeadline, deadlineMs, deadlineState, defaultDeadlineMs,
  layerInvocationDeadline,
} from '../../src/core/deadline.ts';

function run<E>(budget: number, program: Effect.Effect<void, E, InvocationDeadline>) {
  return Effect.runPromise(program.pipe(
    Effect.provide(layerInvocationDeadline(budget)),
    Effect.provide(TestClock.layer()),
  ));
}

function assertDeadline(error: unknown, stage: string, budgetMs: number, elapsedMs: number) {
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
  const events: string[] = [];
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

test('deadline validation and CLI state', () => {
  const decode = Schema.decodeUnknownSync(deadlineMs);
  assert.equal(decode(1), 1);
  assert.equal(decode(600_000), 600_000);
  assert.equal(defaultDeadlineMs, 120_000);
  for (const invalid of [0, 600_001, 1.5, '1']) assert.throws(() => decode(invalid));
  assert.equal(deadlineState(new Error('unrelated')), undefined);
  assertDeadline(new DeadlineExceeded({ stage: 'open', budgetMs: 1, elapsedMs: 2 }), 'open', 1, 2);
});
