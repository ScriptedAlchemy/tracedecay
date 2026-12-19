import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FeatureServiceError } from '@t3tools/plugin-api/feature-services';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import {
  BackgroundInventoryInput, BackgroundPlanInput,
  backgroundConsumerPlanImplementation, backgroundConsumerInventoryImplementation,
  inventoryBackgroundJobs, planBackgroundConsumer,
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

test('the service preserves short closed tails across the wire and defers open tails', async () => {
  const plan = {
    ranges: [{ bytes: 16, covered: false, endsReply: true, fragment: false }],
    rootDepths: [0, 0, 0, 0], maxBytes: 100, maxSources: 24, fanIn: 4,
  };
  for (const closed of [true, false]) {
    const input = Schema.decodeUnknownSync(BackgroundPlanInput)({ operation: 'summary', plan: { ...plan, closed } });
    const result = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const invoke = yield* backgroundConsumerPlanImplementation.acquire;
      return yield* invoke(input);
    })));
    assert.deepEqual(result, { operation: 'summary', leaves: closed ? [{ start: 0, end: 1 }] : [], rollups: [0] });
  }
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
  for (const invalid of [{ sourceRevision: '' }, { sourceId: '   ' }, { sourceRevision: ' 12' },
    { text: '\n'.repeat(40_000) }]) assert.throws(() => backgroundComposerCodec.decode({ ...payload, ...invalid }));
});

test('a live composer never accepts pasted decision text, private notes or a different thread as its source', async () => {
  const scope = { environmentId: 'here', projectId: 'project', threadId: 'thread' };
  const adoption = { digest: 'd'.repeat(64), handoffDigest: 'a'.repeat(64), collectionRevision: 2,
    revision: 1, source: { environmentId: 'archive', projectId: scope.projectId } };
  const match = { index: 5, revision: 1, id: 'decision' };
  const signal = new AbortController().signal;
  let reads = 0;
  const invoke = async (_operation, { recall }) => {
    reads++;
    if (recall.query) return { ok: true, value: { state: 'matches', adoption, matches: [match] } };
    assert.deepEqual(recall, { digest: adoption.digest, index: match.index });
    return { ok: true, value: { state: 'recalled', adoption, ...match, content: 'private',
      evidenceRevision: 'current', sources: [{ threadId: 'other' }] } };
  };
  const options = { signal, scope, invoke };
  const { action, prepare } = backgroundComposerCodec;
  for (const kind of ['decision', 'summary']) {
    await assert.rejects(prepare({ kind, localId: 'record', title: 'title', text: 'raw private text',
      sourceId: 'source', sourceRevision: '1' }, options));
  }
  await assert.rejects(action.search({ ...options, query: 'decision', signal: AbortSignal.abort() }));
  assert.equal(reads, 0);
  const [choice] = await action.search({ ...options, query: 'decision' });
  assert.equal(reads, 1);
  await assert.rejects(prepare(choice.reference, options));
  assert.equal(reads, 2);
  await assert.rejects(prepare(choice.reference, { signal, scope }));
  await assert.rejects(prepare(choice.reference, { ...options, signal: AbortSignal.abort() }));
  assert.equal(reads, 2);
});
