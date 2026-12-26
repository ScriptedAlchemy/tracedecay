import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import {
  planMemory, type CurationCandidate, type MemoryDecision, type RecallCandidate,
} from '../../src/recall/memory.ts';

const recall = { queryCoverage: 0.31, factCoverage: 0.1, matches: 3, longCjkMatch: false, restated: false };
const curation = { protected: false, citedSources: 1, verifiedSources: 1, helpful: 0, unhelpful: 0, irrelevant: 0 };
const planRecall = (candidates: readonly RecallCandidate[]) => planMemory({ operation: 'recall', candidates });
const planCuration = (candidates: readonly CurationCandidate[]) => planMemory({ operation: 'curation', candidates });
function at<Row>(rows: readonly Row[], index: number): Row {
  const row = rows[index];
  assert.ok(row, `no row ${index}`);
  return row;
}
const eligible = (order: readonly MemoryDecision[]) => order.filter(row => row.eligible).map(row => row.index);
const order = (rows: readonly MemoryDecision[]) => rows.map(row => row.index);

test('recall returns every candidate exactly once as a permutation of the input positions', () => {
  const candidates = Array.from({ length: 40 }, (_, index) => ({ ...recall, queryCoverage: index / 100 }));
  const rows = planRecall(candidates);
  assert.equal(rows.length, candidates.length);
  assert.deepEqual([...rows.map(row => row.index)].sort((a, b) => a - b), candidates.map((_, index) => index));
  // Relevance is the stronger coverage. Indices 0 to 10 share the 0.1 fact coverage and stay in order.
  const relevance = (candidate: RecallCandidate) => Math.max(candidate.queryCoverage, candidate.factCoverage);
  for (let position = 1; position < rows.length; position++) {
    const before = relevance(at(candidates, at(rows, position - 1).index));
    const after = relevance(at(candidates, at(rows, position).index));
    assert.ok(before >= after, `${position}: ${before} then ${after}`);
  }
  assert.deepEqual(order(rows).slice(-11), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.deepEqual(order(rows).slice(0, 29), [39, 38, 37, 36, 35, 34, 33, 32, 31, 30, 29, 28, 27, 26, 25, 24,
    23, 22, 21, 20, 19, 18, 17, 16, 15, 14, 13, 12, 11]);
  assert.deepEqual(planRecall([]), []);
  assert.deepEqual(planCuration([]), []);
});

test('recall ranks by the stronger coverage and keeps equal relevance in the supplied order', () => {
  const rows = planRecall([
    { ...recall, queryCoverage: 0.4, factCoverage: 0.2 },
    { ...recall, queryCoverage: 0.2, factCoverage: 0.6 },
    { ...recall, queryCoverage: 0.4, factCoverage: 0.4 },
    { ...recall, queryCoverage: 0.4, factCoverage: 0.1 },
  ]);
  assert.deepEqual(order(rows), [1, 0, 2, 3]);
  assert.deepEqual(eligible(rows), [1, 0, 2, 3]);
});

test('recall requires enough matched terms, relevance and query coverage', () => {
  const cases: [RecallCandidate, boolean][] = [
    [{ ...recall, matches: 2 }, false],
    [{ ...recall, matches: 3 }, true],
    [{ ...recall, queryCoverage: 0.29, factCoverage: 0.1 }, false],
    [{ ...recall, queryCoverage: 0.3, factCoverage: 0.1 }, true],
    [{ ...recall, queryCoverage: 0.027, factCoverage: 1 }, false],
    [{ ...recall, queryCoverage: 0.028, factCoverage: 1 }, true],
    [{ ...recall, matches: 0, longCjkMatch: true }, true],
    [{ ...recall, matches: 0, longCjkMatch: true, queryCoverage: 0.01 }, false],
  ];
  for (const [candidate, expected] of cases)
    assert.equal(at(planRecall([candidate]), 0).eligible, expected, JSON.stringify(candidate));
});

test('recall never selects a restatement of the request even with perfect coverage', () => {
  const rows = planRecall([
    { ...recall, queryCoverage: 1, factCoverage: 1, restated: true },
    { ...recall, queryCoverage: 1, factCoverage: 1, restated: true, longCjkMatch: true },
  ]);
  assert.deepEqual(eligible(rows), []);
  assert.deepEqual(order(rows), [0, 1]);
});

test('curation keeps protected neighbors and unsupported citations out of destructive decisions', () => {
  const cases: [CurationCandidate, boolean][] = [
    [curation, true],
    [{ ...curation, protected: true }, false],
    [{ ...curation, verifiedSources: 0, citedSources: 1 }, false],
    [{ ...curation, verifiedSources: 1, citedSources: 2 }, false],
    [{ ...curation, verifiedSources: 0, citedSources: 0 }, true],
    [{ ...curation, protected: true, verifiedSources: 0 }, false],
  ];
  for (const [candidate, expected] of cases)
    assert.equal(at(planCuration([candidate]), 0).eligible, expected, JSON.stringify(candidate));
});

test('curation withholds facts with positive operator feedback and orders the rest by negative feedback', () => {
  const rows = planCuration([
    { ...curation, helpful: 1, unhelpful: 0 },
    { ...curation, helpful: 0, unhelpful: 1 },
    { ...curation, helpful: 0, unhelpful: 0 },
    { ...curation, helpful: 2, unhelpful: 1 },
    { ...curation, helpful: 1, unhelpful: 1 },
    { ...curation, helpful: 0, unhelpful: 3 },
    { ...curation, helpful: 0, unhelpful: 0, irrelevant: 9 },
  ]);
  assert.deepEqual(eligible(rows), [5, 1, 2, 4, 6]);
  // Equal priority keeps the supplied order, so the tied 2, 4 and 6 stay in place.
  assert.deepEqual(order(rows), [5, 1, 2, 4, 6, 0, 3]);
});

test('curation places every eligible fact before every held fact', () => {
  const candidates = Array.from({ length: 24 }, (_, index) => ({
    ...curation, protected: index % 3 === 0, unhelpful: index % 5,
  }));
  const rows = planCuration(candidates);
  const firstHeld = rows.findIndex(row => !row.eligible);
  assert.ok(firstHeld > 0);
  assert.ok(rows.slice(0, firstHeld).every(row => row.eligible));
  assert.ok(rows.slice(firstHeld).every(row => !row.eligible));
  assert.equal(rows.length, 24);
});

test('the policy reads its candidates and never mutates them', () => {
  const candidates = Object.freeze([
    Object.freeze({ ...recall, queryCoverage: 0.9 }),
    Object.freeze({ ...recall, restated: true }),
  ]);
  const snapshot = JSON.stringify(candidates);
  assert.deepEqual(order(planRecall(candidates)), [0, 1]);
  assert.equal(JSON.stringify(candidates), snapshot);
});
