import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import { FeatureInvocation } from '@t3tools/plugin-api/feature-server';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { requestReview, ReviewState } from '../../src/curation/assistDefinition.ts';
import { setProjectSummaries } from '../../src/lcm/projectDefinition.ts';
import { generationModels } from '../../src/schema.ts';
import { featurePlugin } from '../../src/server.ts';

const target = { instanceId: 'connected', model: 'chosen-model' };

test('the model list keeps the revision T3 issued with each provider choice', async () => {
  const listed = { ...target, revision: 'host-revision-1' };
  const handlers = await Effect.runPromise(featurePlugin.activate);
  const choices = handlers.find(({ definition }) => definition.localId === generationModels.localId);
  assert.ok(choices);
  const services = Context.makeUnsafe<unknown>(new Map([[FeatureInvocation.key, {
    generationModels: Effect.succeed([listed, { instanceId: 'unbound', model: 'no-revision' },
      { instanceId: 'oversized', model: 'm'.repeat(257), revision: 'host-revision-2' }]),
  }]]));
  const reply = await Effect.runPromiseWith(services)(choices.handle({}));
  assert.deepEqual(reply, [listed]);
});

test('a stored review consent without a revision still decodes, and an HTTP choice cannot carry one', () => {
  const legacy = { ...target, source: 'provider' };
  const binding = { path: 'src/lib.rs', worktree: 'a'.repeat(64), digest: 'b'.repeat(64), decisionRevision: 2, feedbackRevision: 1 };
  assert.ok(Schema.is(ReviewState)({
    state: 'pending', binding, key: 'review-key', expiresAt: 1, providerSelection: legacy,
  }));
  assert.equal(Schema.is(ReviewState)({
    state: 'pending', binding, key: 'review-key', expiresAt: 1, modelSelection: { ...target, revision: 'host-revision-1' },
  }), false);
});

test('a provider revision without its route cannot authorize a same-ID HTTP generator, and summaries need a listed provider', () => {
  const binding = { path: 'src/lib.rs', worktree: 'a'.repeat(64), digest: 'b'.repeat(64), decisionRevision: 2, feedbackRevision: 1 };
  const modelSelection = { ...target, revision: 'provider-only' };
  assert.throws(() => Schema.decodeUnknownSync(setProjectSummaries.input)({ enabled: true, hourlyLimit: 20, modelSelection: target }));
  assert.throws(() => Schema.decodeUnknownSync(requestReview.input)({ ...binding, modelSelection }));
});
