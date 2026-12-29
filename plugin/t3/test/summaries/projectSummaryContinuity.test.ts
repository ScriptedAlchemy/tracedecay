import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import { TextGenerationError } from '@t3tools/contracts';
import { FeatureGenerationError } from '@t3tools/plugin-api/feature-generation';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import { projectSummaryHost } from '../projectSummaryFixture.mjs';

const hostTest = test.skipIf(!process.env.T3_ROOT);
const options = { timeout: 60_000 };
const deadline = Effect.fail(new TextGenerationError({
  operation: 'generateFeature', detail: 'scripted timeout',
  cause: new FeatureGenerationError({ code: 'deadline', retryable: false }),
}));

hostTest('earlier turns stay available when a run has a large output schema', options, async t => {
  const app = await projectSummaryHost(t, 'earlier-turns-with-output-schema');
  await app.run(Effect.gen(function* () {
    yield* app.start('a');
    yield* app.say('a', 1);
    const { terminal } = yield* app.say('a', 2);
    yield* app.settle;
    yield* app.on();
    const before = yield* app.earlier('a');
    assert.equal(before.state, 'ready');
    const completed = terminal.at(-1)!;
    const outputSchema = { type: 'object', properties: { note: { type: 'string', description: 'x'.repeat(9_000) } } };
    yield* app.write([{ ...completed, id: 'large-output-schema', payload: { ...completed.payload, outputSchema } }]);
    const earlier = yield* app.earlier('a');
    assert.equal(earlier.state, 'ready');
    assert.deepEqual(earlier, before);
    assert.deepEqual(earlier.turns.map(turn => turn.ordinal), [2, 1]);
    yield* app.summarizeEarlier('a', earlier);
    yield* app.settle;
    assert.equal(app.requests.length, 2);
  }));
});

hostTest('only failures under the selected model count toward stopping summaries', options, async t => {
  const held = Deferred.makeUnsafe<void>();
  const release = Deferred.makeUnsafe<void>();
  const app = await projectSummaryHost(t, 'summary-model-failure-streak', {
    otherModels: ['other-model'],
    answer: request => request.beforeDispatch.pipe(Effect.andThen(
      request.modelSelection.model === 'small-model'
        ? Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release)), Effect.andThen(deadline))
        : deadline,
    )),
  });
  const say = (ordinal: number) => app.say('a', ordinal, { question: 'Where is the note?', answer: 'In the ledger.' });
  await app.run(Effect.gen(function* () {
    yield* app.start('a');
    const settings = yield* app.settings;
    assert.equal(settings.state, 'ready');
    const other = settings.models?.find(model => model.model === 'other-model');
    assert.ok(other);
    yield* app.on();
    yield* say(1);
    const worker = yield* Effect.forkChild(app.settle);
    yield* Deferred.await(held);
    yield* app.on({ modelSelection: other });
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(worker);
    for (const ordinal of [2, 3, 4]) {
      yield* say(ordinal);
      yield* app.settle;
      const current = yield* app.settings;
      assert.equal(current.state, 'ready');
      assert.equal(current.settings?.stopped?.reason, ordinal === 4 ? 'too-slow' : undefined);
    }
    assert.deepEqual(app.requests.map(({ modelSelection }) => modelSelection.model),
      ['small-model', 'other-model', 'other-model', 'other-model']);
  }));
});

hostTest('two same-model saves in one millisecond keep the failure streak isolated', options, async t => {
  const held = Deferred.makeUnsafe<void>();
  const release = Deferred.makeUnsafe<void>();
  let decisionTime: string | undefined;
  const app = await projectSummaryHost(t, 'summary-model-resaved-same-time', {
    settingsLogicalTime: () => decisionTime,
    answer: request => request.beforeDispatch.pipe(
      Effect.andThen(Deferred.succeed(held, undefined)), Effect.andThen(Deferred.await(release)), Effect.andThen(deadline),
    ),
  });
  const streak = () => app.stored().map(({ value }) => value).find(value => 'failedInRow' in value)?.failedInRow;
  await app.run(Effect.gen(function* () {
    yield* app.start('a');
    yield* app.on();
    const before = yield* app.settings;
    assert.equal(before.state, 'ready');
    assert.ok(before.settings);
    assert.equal(Number.isNaN(Date.parse(before.settings.changedAt)), false);
    yield* app.say('a', 1, { question: 'Where is the note?', answer: 'In the ledger.' });
    const worker = yield* Effect.forkChild(app.settle);
    yield* Deferred.await(held);
    decisionTime = before.settings.changedAt;
    yield* app.on();
    const saved = yield* app.settings;
    assert.equal(saved.state, 'ready');
    assert.ok(saved.settings);
    assert.equal(saved.settings.changedAt, before.settings.changedAt);
    assert.equal(saved.settings.optIn, before.settings.optIn);
    assert.equal(streak(), 0);
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(worker);
    assert.equal(streak(), 0);
    assert.equal(app.requests.length, 1);
  }));
});

hostTest('saving the same summary model starts a fresh failure streak', options, async t => {
  const held = Deferred.makeUnsafe<void>();
  const release = Deferred.makeUnsafe<void>();
  const app = await projectSummaryHost(t, 'summary-model-resaved', {
    answer: request => request.beforeDispatch.pipe(
      Effect.andThen(Deferred.succeed(held, undefined)), Effect.andThen(Deferred.await(release)), Effect.andThen(deadline),
    ),
  });
  const streak = () => app.stored().map(({ value }) => value).find(value => 'failedInRow' in value)?.failedInRow;
  await app.run(Effect.gen(function* () {
    yield* app.start('a');
    yield* app.on();
    const before = yield* app.settings;
    assert.equal(before.state, 'ready');
    assert.ok(before.settings);
    yield* app.say('a', 1, { question: 'Where is the note?', answer: 'In the ledger.' });
    const worker = yield* Effect.forkChild(app.settle);
    yield* Deferred.await(held);
    yield* app.on();
    const saved = yield* app.settings;
    assert.equal(saved.state, 'ready');
    assert.ok(saved.settings);
    assert.equal(saved.settings.optIn, before.settings.optIn);
    assert.notEqual(saved.settings.changedAt, before.settings.changedAt);
    assert.equal(streak(), 0);
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(worker);
    assert.equal(streak(), 0);
    assert.equal(app.requests.length, 1);
  }));
});
