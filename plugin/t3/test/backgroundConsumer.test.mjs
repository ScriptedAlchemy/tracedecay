import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FeatureServiceError } from '@t3tools/plugin-api/feature-services';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import {
  BackgroundInventoryInput, BackgroundPlanInput,
  backgroundConsumerPlanImplementation, backgroundConsumerInventoryImplementation,
  backgroundConsumerWiring, inventoryBackgroundJobs, planBackgroundConsumer,
} from '../src/backgroundConsumer.ts';
import { backgroundComposerCodec, prepareBackgroundComposerContext } from '../src/backgroundConsumerComposer.ts';

test('inventory separates model-free consumers from host-owned model work', () => {
  const all = inventoryBackgroundJobs();
  assert.deepEqual(all.map(job => job.kind), [
    'fact-extraction', 'reflection', 'skill-proposal', 'history-search', 'summary-rollup', 'curation',
  ]);
  assert.deepEqual(all.filter(job => job.supported).map(job => job.kind), [
    'history-search', 'summary-rollup', 'curation',
  ]);
  assert.equal(all.find(job => job.kind === 'fact-extraction')?.mode, 'host-provider');
  assert.equal(all.find(job => job.kind === 'reflection')?.mode, 'host-provider');
  assert.equal(all.find(job => job.kind === 'skill-proposal')?.mode, 'unsupported');
  assert.deepEqual(inventoryBackgroundJobs({ kinds: ['curation'] }).map(job => job.kind), ['curation']);
  assert.throws(() => Schema.decodeUnknownSync(BackgroundInventoryInput)({ kinds: ['nope'] }));
});

test('schedule and rollup planning remains deterministic and model-free', () => {
  const summary = planBackgroundConsumer({
    operation: 'summary',
    plan: {
      ranges: [
        { bytes: 10, covered: false, endsReply: false, fragment: false },
        { bytes: 10, covered: false, endsReply: true, fragment: false },
      ],
      rootDepths: [0, 0], maxBytes: 100, maxSources: 24, fanIn: 4, closed: true,
    },
  });
  assert.deepEqual(summary, { operation: 'summary', leaves: [{ start: 0, end: 2 }], rollups: [] });

  const handoff = planBackgroundConsumer({ operation: 'handoff', groupSizes: [1, 8, 0, 2], limit: 2 });
  assert.deepEqual(handoff, { operation: 'handoff', groups: [3, 1] });
});

test('search and curation consume bounded statistics only and reject invalid aligned input', () => {
  const search = planBackgroundConsumer({
    operation: 'search',
    search: {
      weights: [1, 2], averageChars: 20,
      documents: [{ chars: 20, frequencies: [1, 0] }, { chars: 20, frequencies: [0, 1] }],
    },
  });
  assert.deepEqual(search, { operation: 'search', scores: [1, 2] });
  assert.equal(planBackgroundConsumer({
    operation: 'search', search: { weights: [1], averageChars: 20, documents: [{ chars: 20, frequencies: [1, 2] }] },
  }), undefined);

  const curation = planBackgroundConsumer({
    operation: 'curation',
    candidates: [
      { protected: false, verifiedSources: 1, citedSources: 1, helpful: 0, unhelpful: 1, irrelevant: 0 },
      { protected: true, verifiedSources: 1, citedSources: 1, helpful: 0, unhelpful: 1, irrelevant: 0 },
      { protected: false, verifiedSources: 0, citedSources: 1, helpful: 0, unhelpful: 1, irrelevant: 0 },
    ],
  });
  // planMemory returns priority order; callers own candidate indices and eligibility, so assert set.
  assert.equal(curation.operation, 'curation');
  assert.deepEqual(curation.decisions.map(({ index, eligible }) => [index, eligible]).sort(), [
    [0, true], [1, false], [2, false],
  ]);
});

test('the planner service validates decoded input and returns a typed invalid-input failure', async () => {
  const input = Schema.decodeUnknownSync(BackgroundPlanInput)({
    operation: 'search',
    search: { weights: [-1], averageChars: 1, documents: [{ chars: 1, frequencies: [1] }] },
  });
  const failure = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const invoke = yield* backgroundConsumerPlanImplementation.acquire;
    return yield* Effect.flip(invoke(input));
  })));
  assert.ok(failure instanceof FeatureServiceError);
  assert.equal(failure.reason, 'invalid-input');
});

test('inventory service returns the complete bounded inventory', async () => {
  const result = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const invoke = yield* backgroundConsumerInventoryImplementation.acquire;
    return yield* invoke({});
  })));
  assert.equal(result.jobs.length, 6);
  assert.equal(result.jobs[0]?.kind, 'fact-extraction');
});

test('wiring metadata names the patched service and contribution identities', () => {
  assert.deepEqual(backgroundConsumerWiring.services, [
    'background-consumer-inventory', 'background-consumer-plan',
  ]);
  assert.equal(backgroundConsumerWiring.searchSourceLocalId, 'background-consumers');
  assert.equal(backgroundConsumerWiring.composerCodecLocalId, 'background-context');
  assert.equal(backgroundConsumerWiring.composerSchemaVersion, 1);
  assert.equal(backgroundConsumerWiring.pageId, 'tracedecay/workspace/squad');
});

test('composer codec freezes only the cited bounded context and preserves identity revision', () => {
  const payload = {
    kind: 'decision', localId: 'decision-search', title: 'Persist background policy',
    text: 'Use host scheduling for model work and deterministic policy locally.',
    sourceId: 'decisions/3', sourceRevision: '12:evidence:binding:checkout',
  };
  const prepared = prepareBackgroundComposerContext(payload);
  assert.deepEqual(prepared, {
    text: payload.text,
    sources: [{ sourceId: payload.sourceId, sourceRevision: payload.sourceRevision }],
  });
  assert.throws(() => JSON.stringify(prepared.sources[0]) && (prepared.sources[0].sourceId = 'mutated'));
  const decoded = backgroundComposerCodec.decode(payload);
  assert.deepEqual(decoded, payload);
  assert.throws(() => backgroundComposerCodec.decode({ ...payload, sourceRevision: '' }));
});
