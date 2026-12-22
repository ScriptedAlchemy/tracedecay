import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FeatureGeneration, FeatureGenerationError } from '@t3tools/plugin-api/feature-generation';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { runHostedAutomationGeneration } from '../src/automation/hostedGeneration.ts';
import { refusal } from './generationFixture.mjs';

const selection = { instanceId: 'fake', model: 'fake', revision: 'consented-revision' };
const request = { modelSelection: selection, prompt: 'synthetic cited source', output: Schema.String };
const unavailable = () => new FeatureGenerationError({ code: 'unavailable', retryable: true });

function hostedTask({ reserved = false } = {}) {
  let binding = 'current';
  let passAdmission = Effect.void;
  let sends = 0;
  let saved;
  const adapter = (prepare = () => {}, respond = () => 'valid') => FeatureGeneration.of({
    provider: {
      models: Effect.succeed([selection]),
      generate: input => Effect.gen(function* () {
        assert.deepEqual(input, request);
        yield* Effect.sync(prepare);
        yield* passAdmission;
        return yield* Effect.sync(() => { sends++; return respond(); });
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
  const run = (service, receipt = { state: 'ready' }) => Effect.runPromise(runHostedAutomationGeneration({
    route: 'provider', request, binding: 'current', readBinding: Effect.sync(() => binding), receipt,
    reserve: Effect.sync(() => {
      if (reserved) return false;
      reserved = true;
      return true;
    }),
    accepts: value => value === 'valid',
    checkpoint: output => Effect.sync(() => { saved = output; }),
  }).pipe(Effect.provideService(FeatureGeneration, service)));
  return { adapter, run, stale: () => { binding = 'stale'; }, restore: () => { binding = 'current'; },
    sends: () => sends, saved: () => saved };
}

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
  assert.equal(h.saved(), 'valid');
  assert.deepEqual(await h.run(adapter, { state: 'uncertain' }), { state: 'uncertain' });
  h.restore();
  assert.deepEqual(await h.run(adapter, { state: 'completed', output: h.saved() }), { state: 'ready', output: 'valid' });
  assert.equal(h.sends(), 1);
});

test('an unavailable host is distinguishable from a duplicate or potentially sent request', async () => {
  const h = hostedTask();
  const { withDispatchAdmission: _, ...unsupported } = h.adapter();
  assert.deepEqual(await h.run(unsupported), { state: 'unavailable' });
  const duplicate = hostedTask({ reserved: true });
  assert.deepEqual(await duplicate.run(duplicate.adapter()), { state: 'uncertain' });
  assert.equal(duplicate.sends(), 0);
  const rejected = h.adapter();
  rejected.provider.generate = () => Effect.fail(new FeatureGenerationError({ code: 'provider', retryable: false }));
  assert.deepEqual(await h.run(rejected), { state: 'refused', reason: 'not-started' });
  assert.equal(h.sends(), 0);
});

test('a refusal names its reason only while no reservation is held', async () => {
  for (const [code, reason] of [['background-off', 'background-off'], ['daily-limit', 'daily-limit'],
    ['dispatch-already-claimed', 'not-started'], ['a-future-code', 'not-started']]) {
    const h = hostedTask();
    const refused = h.adapter();
    refused.provider.generate = () => Effect.fail(refusal(code));
    assert.deepEqual(await h.run(refused), { state: 'refused', reason,
      ...(code === 'dispatch-already-claimed' && { claimed: true }) });
    assert.equal(h.sends(), 0);
    assert.deepEqual(await h.run(h.adapter()), { state: 'ready', output: 'valid' }, 'the unsent request stays available');
    assert.equal(h.sends(), 1);

    // After the dispatch check, the same code can no longer prove that nothing was sent.
    const sent = hostedTask();
    const late = sent.adapter();
    const { generate } = late.provider;
    late.provider.generate = input => generate(input).pipe(Effect.andThen(Effect.fail(refusal(code))));
    assert.deepEqual(await sent.run(late), { state: 'uncertain' });
    assert.equal(sent.sends(), 1);
  }
});
