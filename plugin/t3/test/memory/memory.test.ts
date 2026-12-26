import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import { FeatureServiceError } from '@t3tools/plugin-api/feature-services';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { memoryPlanner } from '../../src/memoryPlan.ts';
import { memorySearcher } from '../../src/memorySearch.ts';
import { planMemory, type MemoryDecision } from '../../src/recall/memory.ts';
import { traceDecayRelease } from '../../src/release.ts';
import { memorySearchService } from '../../src/services.ts';

const recall = { queryCoverage: 0.31, factCoverage: 0.1, matches: 3, longCjkMatch: false, restated: false };
const curation = { protected: false, citedSources: 1, verifiedSources: 1, helpful: 0, unhelpful: 0, irrelevant: 0 };
// Neither service reads the host services that its signature admits.
const run = Effect.runPromiseWith(Context.makeUnsafe<unknown>(new Map()));
const decodeScores = Schema.decodeUnknownSync(memorySearchService.output);
const eligible = (order: readonly MemoryDecision[]) => order.filter(row => row.eligible).map(row => row.index);

test('recall keeps stable ties and suppresses restatements and weak overlap', () => {
  const order = planMemory({ operation: 'recall', candidates: [
    recall, { ...recall, matches: 2 }, { ...recall, factCoverage: 1, restated: true },
    { ...recall, matches: 1, longCjkMatch: true }, { ...recall, queryCoverage: 0.01, factCoverage: 1 },
  ] });
  assert.deepEqual(eligible(order), [0, 3]);
});

test('curation holds neighbors, missing evidence and helpful facts out of destructive model decisions', () => {
  const order = planMemory({ operation: 'curation', candidates: [
    curation, { ...curation, protected: true }, { ...curation, verifiedSources: 0 }, { ...curation, helpful: 1 },
    { ...curation, unhelpful: 2 },
  ] });
  assert.deepEqual(eligible(order), [4, 0]);
  assert.equal(order.length, 5);
});

test('the hosted planner returns the same permutation through the feature service', async () => {
  const invoke = await run(Effect.scoped(memoryPlanner.acquire));
  const input = { operation: 'recall', candidates: [
    { ...recall, queryCoverage: 0.5 }, recall, { ...recall, restated: true },
  ] } as const;
  assert.deepEqual(await run(invoke(input)), planMemory(input));
  assert.deepEqual(await run(invoke({ operation: 'curation', candidates: [curation] })),
    [{ index: 0, eligible: true }]);
  assert.deepEqual(await run(invoke({ operation: 'recall', candidates: [] })), []);
});

test('the hosted planner rejects input outside the shared wire contract', async () => {
  const invoke = await run(Effect.scoped(memoryPlanner.acquire));
  for (const input of [
    { operation: 'recall', candidates: [{ ...recall, queryCoverage: 1.5 }] },
    { operation: 'recall', candidates: [{ ...recall, matches: -1 }] },
    { operation: 'curation', candidates: Array(25).fill(curation) },
    { operation: 'recall', candidates: Array(1001).fill(recall) },
    { operation: 'forget', candidates: [] },
  ]) {
    const failure = await run(Effect.flip(invoke(input)));
    assert.ok(failure instanceof FeatureServiceError, JSON.stringify(input).slice(0, 80));
    assert.equal(failure.reason, 'invalid-input');
  }
});

const fact = { lexical: 1, holographic: 1, tokenOverlap: 1, trust: 1, temporalDecay: 1, reinforcement: 1 };

test('fact search scores match the Rust kernel at a millionth boundary, in input order', async () => {
  const invoke = await run(Effect.scoped(memorySearcher.acquire));
  // The kernel's own boundary case. Arithmetic without a fused multiply-add gives 500000 millionths.
  const boundary = { ...fact, lexical: 0.6225797407729144, tokenOverlap: 0.21927807219278073, holographic: 0.61728394011 };
  const candidates = [
    { ...fact, lexical: 0 }, boundary, { ...fact, reinforcement: 1.5 }, boundary,
    { ...fact, tokenOverlap: 0, holographic: 0 }, { ...fact, trust: 0.5, temporalDecay: 0.5 }, { ...fact, trust: 0 },
  ];
  const result = await run(invoke({ candidates }));
  assert.deepEqual(result, { scores: [0.6, 0.5000005000000001, 1.5, 0.5000005000000001, 0.4, 0.25, 0] });
  assert.equal(Math.round(Number(decodeScores(result).scores[1]) * 1e6), 500_001);
  assert.deepEqual(decodeScores(result), result);
  assert.deepEqual(await run(invoke({ candidates: [] })), { scores: [] });
  assert.equal(decodeScores(await run(invoke({ candidates: Array(128).fill(fact) }))).scores.length, 128);
});

test('fact search refuses statistics outside the shared wire contract', async () => {
  const invoke = await run(Effect.scoped(memorySearcher.acquire));
  const { trust: _trust, ...missing } = fact;
  for (const candidates of [
    Array(129).fill(fact), [missing], [{ ...fact, reinforcement: 0.99 }], [{ ...fact, reinforcement: 1.51 }],
    ...['lexical', 'holographic', 'tokenOverlap', 'trust', 'temporalDecay'].flatMap(key =>
      [-0.01, 1.01, NaN].map(value => [{ ...fact, [key]: value }])),
  ]) {
    const failure = await run(Effect.flip(invoke({ candidates })));
    assert.ok(failure instanceof FeatureServiceError);
    assert.equal(failure.reason, 'invalid-input');
  }
});

test('the release declares the fact search service that the plugin implements', () => {
  const { id, version, scope, target } = memorySearcher.definition;
  assert.deepEqual({ id, version, scope, target },
    { id: 't3/project-memory-search', version: '1', scope: 'project', target: 'node' });
  assert.deepEqual(traceDecayRelease('node', 'web').providedServices?.find(row => row.localId === memorySearcher.localId),
    { localId: 'memory-search', token: { id, version, scope, target } });
});
