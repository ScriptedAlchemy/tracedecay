import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FeatureServiceError } from '@t3tools/plugin-api/feature-services';
import * as Effect from 'effect/Effect';
import { memoryPlanner } from '../src/memoryPlan.ts';
import { planMemory } from '../src/recall/memory.ts';

const recall = { queryCoverage: 0.31, factCoverage: 0.1, matches: 3, longCjkMatch: false, restated: false };
const curation = { protected: false, citedSources: 1, verifiedSources: 1, helpful: 0, unhelpful: 0, irrelevant: 0 };
const eligible = order => order.filter(row => row.eligible).map(row => row.index);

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
  const invoke = await Effect.runPromise(Effect.scoped(memoryPlanner.acquire));
  const input = { operation: 'recall', candidates: [
    { ...recall, queryCoverage: 0.5 }, recall, { ...recall, restated: true },
  ] };
  assert.deepEqual(await Effect.runPromise(invoke(input)), planMemory(input));
  assert.deepEqual(await Effect.runPromise(invoke({ operation: 'curation', candidates: [curation] })),
    [{ index: 0, eligible: true }]);
  assert.deepEqual(await Effect.runPromise(invoke({ operation: 'recall', candidates: [] })), []);
});

test('the hosted planner rejects input outside the shared wire contract', async () => {
  const invoke = await Effect.runPromise(Effect.scoped(memoryPlanner.acquire));
  for (const input of [
    { operation: 'recall', candidates: [{ ...recall, queryCoverage: 1.5 }] },
    { operation: 'recall', candidates: [{ ...recall, matches: -1 }] },
    { operation: 'curation', candidates: Array(25).fill(curation) },
    { operation: 'recall', candidates: Array(1001).fill(recall) },
    { operation: 'forget', candidates: [] },
  ]) {
    const failure = await Effect.runPromise(Effect.flip(invoke(input)));
    assert.ok(failure instanceof FeatureServiceError, JSON.stringify(input).slice(0, 80));
    assert.equal(failure.reason, 'invalid-input');
  }
});
