import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import { FeatureProjectEvidence } from '@t3tools/plugin-api/feature-evidence';
import { FeatureProjectStorage } from '@t3tools/plugin-api/feature-project-storage';
import { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import { FeatureDomainReadError, FeatureInvocation } from '@t3tools/plugin-api/feature-server';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { requestReview, ReviewState } from '../../src/curation/assistDefinition.ts';
import { readProjectSummarySettings, setProjectSummaries } from '../../src/lcm/projectDefinition.ts';
import { generationModels } from '../../src/schema.ts';
import { featurePlugin } from '../../src/server.ts';

const target = { instanceId: 'connected', model: 'chosen-model' };

test('summary and review discovery keep exact provider revisions and distinguish failed reads from empty lists', async () => {
  const handlers = await Effect.runPromise(featurePlugin.activate);
  const review = handlers.find(({ definition }) => definition.localId === generationModels.localId);
  const summary = handlers.find(({ definition }) => definition.localId === readProjectSummarySettings.localId);
  assert.ok(review && summary);
  const first = { ...target, revision: 'host-revision-1' };
  const changed = { ...target, revision: 'host-revision-2' };
  const unavailable = new FeatureDomainReadError({ reason: 'unavailable' });
  for (const [read, expected] of [
    [Effect.succeed([first, target, { ...first, model: ' padded ' }, { ...first, model: 'm'.repeat(257) }]), [first]],
    [Effect.succeed([changed]), [changed]],
    [Effect.succeed([]), []],
    [Effect.fail(unavailable), null],
    [undefined, null],
  ] as const) {
    const run = (key: string) => Effect.runPromiseWith(Context.makeUnsafe<unknown>(new Map<string, unknown>([
      [key, { generationModels: read }],
      [FeatureProjectStorage.key, { read: () => Effect.succeed({}), list: () => Effect.succeed({ records: [], complete: true }) }],
      [FeatureProjectEvidence.key, {}],
    ])));
    const choices = run(FeatureInvocation.key);
    if (expected === null) assert.deepEqual(await choices(Effect.flip(review.handle({}))), unavailable);
    else assert.deepEqual(await choices(review.handle({})), expected);
    const report = Schema.decodeUnknownSync(readProjectSummarySettings.output)(await run(FeatureServiceInvocation.key)(summary.handle({})));
    assert.equal(report.state, 'ready');
    assert.deepEqual(report.models, expected);
  }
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
  assert.throws(() => Schema.decodeUnknownSync(setProjectSummaries.input)({ expectedSavedBy: null, enabled: true, hourlyLimit: 20, modelSelection: target }));
  assert.throws(() => Schema.decodeUnknownSync(setProjectSummaries.input)({
    expectedSavedBy: null, enabled: true, hourlyLimit: 20, modelSelection: { ...modelSelection, model: ' chosen-model ' },
  }));
  assert.throws(() => Schema.decodeUnknownSync(requestReview.input)({ ...binding, modelSelection }));
});
