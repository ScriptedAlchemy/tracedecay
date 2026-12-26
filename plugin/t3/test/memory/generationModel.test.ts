import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import { FeatureDomainSnapshot, validateFeatureDomainImplementation } from '@t3tools/plugin-api/feature-domain';
import { FeatureInvocation } from '@t3tools/plugin-api/feature-server';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import { requestReview, ReviewState } from '../../src/curation/assistDefinition.ts';
import { hostedSummary } from '../../src/lcm/hosted.ts';
import { configureHostedSummary, HostedSummaryState, hostedSummaryDomain } from '../../src/lcm/hostedDefinition.ts';
import { generationModels, identity } from '../../src/schema.ts';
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

test('reselecting a provider model with a fresh revision replaces the stored consent', () => {
  const { commands: [configure] } = validateFeatureDomainImplementation(hostedSummary, hostedSummaryDomain);
  assert.ok(configure && 'decide' in configure);
  let state: typeof HostedSummaryState.Type = { configuration: { enabled: false } };
  let revision = 1;
  const choose = (selection: unknown) => {
    const plan = configure.decide({
      command: { enabled: true, modelSelection: selection },
      snapshot: Schema.decodeUnknownSync(FeatureDomainSnapshot)({
        pluginId: identity.pluginId, domainId: hostedSummaryDomain.localId, stateVersion: hostedSummaryDomain.stateVersion,
        scope: { environmentId: 'env', projectId: 'project', threadId: 'thread' }, relations: [], state, revision,
      }),
      logicalTime: '2026-12-13T00:00:0' + revision + '.000Z', allocatedIds: [],
    });
    if (Result.isSuccess(plan)) {
      state = Schema.decodeUnknownSync(HostedSummaryState)(plan.success.state);
      revision++;
    }
    return plan;
  };
  const first = { ...target, source: 'provider', revision: 'before-account-change' };
  assert.ok(Result.isSuccess(choose(first)));
  assert.deepEqual(state.configuration, { enabled: true, providerSelection: first });
  const repeated = choose(first);
  assert.equal(Result.isFailure(repeated) && repeated.failure, 'already-enabled');
  const fresh = { ...first, revision: 'after-account-change' };
  assert.ok(Result.isSuccess(choose(fresh)));
  assert.deepEqual(state.configuration, { enabled: true, providerSelection: fresh });
});

test('stored consent without a revision still decodes, and an HTTP choice cannot carry one', () => {
  const legacy = { ...target, source: 'provider' };
  assert.ok(Schema.is(HostedSummaryState)({ configuration: { enabled: true, providerSelection: legacy } }));
  const binding = { path: 'src/lib.rs', worktree: 'a'.repeat(64), digest: 'b'.repeat(64), decisionRevision: 2, feedbackRevision: 1 };
  assert.ok(Schema.is(ReviewState)({
    state: 'pending', binding, key: 'review-key', expiresAt: 1, providerSelection: legacy,
  }));
  assert.equal(Schema.is(HostedSummaryState)({
    configuration: { enabled: true, modelSelection: { ...target, revision: 'host-revision-1' } },
  }), false);
});

test('a provider revision without its route cannot authorize a same-ID HTTP generator', () => {
  const binding = { path: 'src/lib.rs', worktree: 'a'.repeat(64), digest: 'b'.repeat(64), decisionRevision: 2, feedbackRevision: 1 };
  const modelSelection = { ...target, revision: 'provider-only' };
  assert.throws(() => Schema.decodeUnknownSync(configureHostedSummary.input)({ enabled: true, modelSelection }));
  assert.throws(() => Schema.decodeUnknownSync(requestReview.input)({ ...binding, modelSelection }));
});
