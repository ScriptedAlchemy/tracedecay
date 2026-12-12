import assert from 'node:assert/strict';
import { test } from 'node:test';
import { retrieveSummaries } from '../src/summaryRead.ts';

test('summary rank uses the supplied corpus, keeps aligned weights and rejects mismatched terms', () => {
  const search = { operation: 'search', weights: [0.4, 1], averageChars: 20 };
  const document = { chars: 20, frequencies: [1, 1] };
  const { scores } = retrieveSummaries({ ...search, documents: [document,
    { ...document, chars: 10 }, { ...document, frequencies: [1, 3] }] });
  assert.equal(scores[0], 1.4);
  assert.ok(scores[1] > scores[0] && scores[2] > scores[0]);
  assert.equal(retrieveSummaries({ ...search, documents: [{ ...document, frequencies: [1] }] }), undefined);
});

test('missing sources consume no text budget and handoffs retain recent groups whole', () => {
  assert.deepEqual(retrieveSummaries({ operation: 'expand', lengths: [null, 5, 20, 1], budget: 10 }).lengths,
    [0, 5, 5, 0]);
  assert.deepEqual(retrieveSummaries({ operation: 'handoff', groupSizes: [1, 8, 0, 2], limit: 2 }).groups,
    [3, 1]);
});
