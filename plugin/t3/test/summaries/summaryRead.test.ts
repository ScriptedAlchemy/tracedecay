import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import { expansionBudget, recentGroups, scoreMatches } from '../../src/lcm/read.ts';

test('summary rank uses the supplied corpus, keeps aligned weights and rejects mismatched terms', () => {
  const search = { weights: [0.4, 1], averageChars: 20 };
  const document = { chars: 20, frequencies: [1, 1] };
  const scores = scoreMatches({ ...search, documents: [document,
    { ...document, chars: 10 }, { ...document, frequencies: [1, 3] }] });
  assert.ok(scores);
  assert.equal(scores[0], 1.4);
  assert.ok(scores[1] !== undefined && scores[2] !== undefined);
  assert.ok(scores[1] > scores[0] && scores[2] > scores[0]);
  // At the average length a term's score is weight * 2.2 * count / (count + 1.2).
  // Repeating the rare term must outscore repeating the common one.
  const repeated = scoreMatches({ ...search, documents: [[1, 3], [3, 1]].map(frequencies => ({ ...document, frequencies })) });
  assert.deepEqual(repeated?.map(score => score.toFixed(6)), ['1.971429', '1.628571']);
  assert.equal(scoreMatches({ ...search, documents: [{ ...document, frequencies: [1] }] }), undefined);
  assert.deepEqual(scoreMatches({ ...search, documents: [] }), []);
});

test('missing sources consume no text budget and handoffs retain recent groups whole', () => {
  assert.deepEqual([null, 5, 0, null, 20, 1].map(expansionBudget(10)), [0, 5, 0, 0, 5, 0]);
  assert.deepEqual([...recentGroups([1, 8, 0, 2, 0], 2)], [3, 1]);
  assert.deepEqual([...recentGroups([], 2)], []);
});

test('search statistics that would produce invalid scores are refused', () => {
  for (const weight of [-1, Number.MAX_VALUE])
    assert.equal(scoreMatches({ weights: [weight], averageChars: 1,
      documents: [{ chars: 1, frequencies: [1] }] }), undefined);
});
