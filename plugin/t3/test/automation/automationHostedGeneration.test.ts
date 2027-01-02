import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import {
  FeatureGeneration, FeatureGenerationError, FeatureProviderSelection, type FeatureProviderGeneration,
} from '@t3tools/plugin-api/feature-generation';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Schema from 'effect/Schema';
import {
  providerIsAvailable, runHostedAutomationGeneration, type HostedGenerationReceipt,
} from '../../src/automation/hostedGeneration.ts';
import { refusal } from '../generationFixture.mjs';

const providerChoice = Schema.decodeUnknownSync(FeatureProviderSelection);
const selection = providerChoice({ instanceId: 'fake', model: 'fake', revision: 'consented-revision' });
const request = { modelSelection: selection, prompt: 'synthetic cited source', output: Schema.String };
const unavailable = () => new FeatureGenerationError({ code: 'unavailable', retryable: true });

type Service = FeatureGeneration['Service'];
type Adapter = Omit<Service, 'provider'> & {
  readonly provider: { -readonly [K in keyof FeatureProviderGeneration]: FeatureProviderGeneration[K] };
};

function hostedTask<E = never>({ reserved = false, onReserve = Effect.void, onCheckpoint = Effect.void }: {
  reserved?: boolean; onReserve?: Effect.Effect<void, E>; onCheckpoint?: Effect.Effect<void, E>;
} = {}) {
  let binding = 'current';
  let passAdmission: Effect.Effect<void, FeatureGenerationError> = Effect.void;
  let sends = 0;
  let saved: string | undefined;
  // Each adapter is one T3 task. T3 records the task's only dispatch before it runs the plugin's
  // check and never releases that claim, so a request that fails the check needs a fresh task.
  const adapter = (
    prepare: () => void = () => {},
    respond: () => string | Effect.Effect<string, FeatureGenerationError> = () => 'valid',
    claimed = false,
  ): Adapter => ({
    provider: {
      models: Effect.succeed([selection]),
      generate: input => Effect.gen(function* () {
        assert.deepEqual(input, request);
        if (claimed) return yield* Effect.fail(refusal('dispatch-already-claimed'));
        claimed = true;
        yield* Effect.sync(prepare);
        yield* passAdmission;
        sends++;
        const answer = respond();
        const text = Effect.isEffect(answer) ? yield* answer : answer;
        return yield* Effect.orDie(Schema.decodeUnknownEffect(input.output)(text));
      }),
    },
    capabilities: () => Effect.fail(unavailable()),
    generate: () => Effect.die('unexpected configured route'),
    withDispatchAdmission: (check, work) => Effect.acquireUseRelease(
      Effect.sync(() => { passAdmission = check; }),
      () => work,
      () => Effect.sync(() => { passAdmission = Effect.void; }),
    ),
  });
  const effect = (service: Service, receipt: HostedGenerationReceipt<string> = { state: 'ready' }) => runHostedAutomationGeneration({
    route: 'provider', request, binding: 'current', readBinding: Effect.sync(() => binding), receipt,
    reserve: Effect.andThen(onReserve, Effect.sync(() => {
      if (reserved) return false;
      reserved = true;
      return true;
    })),
    accepts: value => value === 'valid',
    checkpoint: output => Effect.andThen(onCheckpoint, Effect.sync(() => { saved = output; })),
  }).pipe(Effect.provideService(FeatureGeneration, service));
  const run = (...args: Parameters<typeof effect>) => Effect.runPromise(effect(...args));
  return { adapter, effect, run, stale: () => { binding = 'stale'; }, restore: () => { binding = 'current'; },
    sends: () => sends, saved: () => saved };
}

test('a provider listing must match the selected instance, model and account revision', async () => {
  const adapter = hostedTask().adapter();
  const available = (listed: FeatureProviderSelection) => {
    adapter.provider.models = Effect.succeed([listed]);
    return Effect.runPromise(providerIsAvailable(selection).pipe(Effect.provideService(FeatureGeneration, adapter)));
  };
  const incomplete = { ...selection };
  Reflect.deleteProperty(incomplete, 'revision');
  assert.equal(await available(incomplete), false);
  assert.equal(await available({ ...selection, revision: 'other-account' }), false);
  assert.equal(await available({ ...selection, model: 'other-model' }), false);
  assert.equal(await available(providerChoice({ ...selection, instanceId: 'other' })), false);
  assert.equal(await available(selection), true);
});

test('host transport rechecks the exact consent and citation binding after preparation', async () => {
  const h = hostedTask();
  assert.deepEqual(await h.run(h.adapter(h.stale)), { state: 'stale', dispatched: false });
  assert.equal(h.sends(), 0);
  assert.equal(h.saved(), undefined);
  h.restore();
  assert.deepEqual(await h.run(h.adapter()), { state: 'ready', output: 'valid' });
  assert.equal(h.sends(), 1);
});

test('hosted recovery uses a checkpointed answer and rejects publication on stale evidence', async () => {
  const h = hostedTask();
  const adapter = h.adapter(undefined, () => { h.stale(); return 'valid'; });
  assert.deepEqual(await h.run(adapter), { state: 'stale', dispatched: true });
  const saved = h.saved();
  assert.equal(saved, 'valid');
  assert.deepEqual(await h.run(adapter, { state: 'uncertain' }), { state: 'uncertain' });
  h.restore();
  assert.deepEqual(await h.run(adapter, { state: 'completed', output: saved }), { state: 'ready', output: 'valid' });
  assert.equal(h.sends(), 1);
});

test('an unavailable provider is distinguishable from a duplicate or potentially sent request', async () => {
  const h = hostedTask();
  const { provider: _, ...unsupported } = h.adapter();
  assert.deepEqual(await h.run(unsupported), { state: 'unavailable', code: 'unavailable', retryable: false });
  const disconnected = h.adapter();
  disconnected.provider.generate = () => Effect.fail(new FeatureGenerationError({ code: 'unavailable', retryable: true }));
  assert.deepEqual(await h.run(disconnected), { state: 'unavailable', code: 'unavailable', retryable: true });
  const duplicate = hostedTask({ reserved: true });
  assert.deepEqual(await duplicate.run(duplicate.adapter()), { state: 'uncertain' });
  assert.equal(duplicate.sends(), 0);
  const rejected = h.adapter();
  rejected.provider.generate = () => Effect.fail(new FeatureGenerationError({ code: 'provider', retryable: false }));
  assert.deepEqual(await h.run(rejected), { state: 'refused', reason: 'not-started', code: 'provider' });
  assert.equal(h.sends(), 0);
});

test('a refusal names its reason only while no reservation is held', async () => {
  for (const [code, reason] of [['background-off', 'background-off'], ['daily-limit', 'daily-limit'],
    ['dispatch-already-claimed', 'not-started'], ['a-future-code', 'not-started']]) {
    const h = hostedTask();
    const refused = h.adapter();
    refused.provider.generate = () => Effect.fail(refusal(code));
    assert.deepEqual(await h.run(refused), { state: 'refused', reason, code,
      ...(code === 'dispatch-already-claimed' && { claimed: true }) });
    assert.equal(h.sends(), 0);
    assert.deepEqual(await h.run(h.adapter()), { state: 'ready', output: 'valid' }, 'the unsent request stays available');
    assert.equal(h.sends(), 1);

    // After the dispatch check, the same code can no longer prove that nothing was sent.
    const sent = hostedTask();
    const late = sent.adapter();
    const { generate } = late.provider;
    late.provider.generate = input => generate(input).pipe(Effect.andThen(Effect.fail(refusal(code))));
    assert.deepEqual(await sent.run(late), { state: 'uncertain', code });
    assert.equal(sent.sends(), 1);
  }
});

test('interrupting a sent request saves no answer and never sends it again', async () => {
  const h = hostedTask();
  await Effect.runPromise(Effect.gen(function* () {
    const sent = yield* Deferred.make<void>();
    const waiting = h.adapter(undefined, () => Deferred.succeed(sent, undefined).pipe(Effect.andThen(Effect.never)));
    const running = yield* Effect.forkChild(h.effect(waiting));
    yield* Deferred.await(sent);
    yield* Fiber.interrupt(running);
  }).pipe(Effect.timeout('5 seconds')));
  assert.equal(h.saved(), undefined);
  assert.deepEqual(await h.run(h.adapter()), { state: 'uncertain' });
  assert.equal(h.sends(), 1);
});

test('interrupting a request before T3 claims its dispatch leaves the same task able to send once', async () => {
  const h = hostedTask();
  const task = h.adapter();
  const { generate } = task.provider;
  await Effect.runPromise(Effect.gen(function* () {
    const preparing = yield* Deferred.make<void>();
    task.provider.generate = () => Deferred.succeed(preparing, undefined).pipe(Effect.andThen(Effect.never));
    const running = yield* Effect.forkChild(h.effect(task));
    yield* Deferred.await(preparing);
    yield* Fiber.interrupt(running);
  }).pipe(Effect.timeout('5 seconds')));
  task.provider.generate = generate;
  assert.equal(h.sends(), 0);
  assert.deepEqual(await h.run(task), { state: 'ready', output: 'valid' });
  assert.equal(h.sends(), 1);
});

const claimedUnsent = { state: 'refused', reason: 'not-started', code: 'dispatch-already-claimed', claimed: true };

test('interrupting a request between T3\'s claim and its reservation needs a fresh task to send', async () => {
  const reserving = Deferred.makeUnsafe<void>();
  let hold = true;
  const h = hostedTask({ onReserve: Effect.suspend(() => hold
    ? Deferred.succeed(reserving, undefined).pipe(Effect.andThen(Effect.never)) : Effect.void) });
  const task = h.adapter();
  await Effect.runPromise(Effect.gen(function* () {
    const running = yield* Effect.forkChild(h.effect(task));
    yield* Deferred.await(reserving);
    yield* Fiber.interrupt(running);
  }).pipe(Effect.timeout('5 seconds')));
  hold = false;
  assert.deepEqual(await h.run(task), claimedUnsent);
  assert.equal(h.sends(), 0);
  assert.deepEqual(await h.run(h.adapter()), { state: 'ready', output: 'valid' });
  assert.equal(h.sends(), 1);
});

test('an answer that has arrived is saved even when its task is interrupted during the write', async () => {
  const writing = Deferred.makeUnsafe<void>();
  const release = Deferred.makeUnsafe<void>();
  const h = hostedTask({ onCheckpoint: Deferred.succeed(writing, undefined).pipe(Effect.andThen(Deferred.await(release))) });
  await Effect.runPromise(Effect.gen(function* () {
    const running = yield* Effect.forkChild(h.effect(h.adapter()));
    yield* Deferred.await(writing);
    const stopping = yield* Effect.forkChild(Fiber.interrupt(running), { startImmediately: true });
    assert.equal(h.saved(), undefined);
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(stopping);
  }).pipe(Effect.timeout('5 seconds')));
  const saved = h.saved();
  assert.equal(saved, 'valid');
  assert.deepEqual(await h.run(h.adapter(), { state: 'completed', output: saved }), { state: 'ready', output: 'valid' });
  assert.equal(h.sends(), 1);
});

test('a storage conflict before the send needs a fresh task, and one after it stays uncertain', async () => {
  const conflict = { _tag: 'FeatureProjectStorageError', reason: 'conflict' };
  const failOnce = () => {
    let failed = false;
    return Effect.suspend(() => {
      if (failed) return Effect.void;
      failed = true;
      return Effect.fail(conflict);
    });
  };
  const before = hostedTask({ onReserve: failOnce() });
  const refused = before.adapter();
  assert.deepEqual(await Effect.runPromise(Effect.flip(before.effect(refused))), conflict);
  assert.deepEqual(await before.run(refused), claimedUnsent, 'T3 already counted this task\'s one dispatch');
  assert.equal(before.sends(), 0);
  assert.deepEqual(await before.run(before.adapter()), { state: 'ready', output: 'valid' });
  assert.equal(before.sends(), 1);

  const after = hostedTask({ onCheckpoint: failOnce() });
  assert.deepEqual(await Effect.runPromise(Effect.flip(after.effect(after.adapter()))), conflict);
  assert.equal(after.saved(), undefined);
  assert.deepEqual(await after.run(after.adapter()), { state: 'uncertain' });
  assert.equal(after.sends(), 1);
});
