import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConversationSummaryExpandInput } from '@t3tools/contracts';
import { FeatureServiceError } from '@t3tools/plugin-api/feature-services';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { retrieveSummaries, summaryReader } from '../src/summaryRead.ts';

const expand = { operation: 'expand', budget: 10 };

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
  assert.deepEqual(retrieveSummaries({ ...expand, lengths: [null, 5, 0, null, 20, 1] }),
    { operation: 'expand', lengths: [0, 5, 0, 0, 5, 0] });
  assert.deepEqual(retrieveSummaries({ operation: 'handoff', groupSizes: [1, 8, 0, 2, 0], limit: 2 }),
    { operation: 'handoff', groups: [3, 1] });
});

test('search scores stay aligned across a full page and a one-document continuation', () => {
  const parse = Schema.decodeUnknownSync(summaryReader.definition.input);
  const search = { operation: 'search', weights: [1, 2], averageChars: 20 };
  const first = { chars: 20, frequencies: [1, 0] };
  const last = { chars: 20, frequencies: [0, 1] };
  const documents = [...Array(255).fill(first), last, first];
  assert.throws(() => parse({ ...search, documents }));
  const scores = [documents.slice(0, 256), documents.slice(256)].flatMap(page =>
    retrieveSummaries(parse({ ...search, documents: page })).scores);
  assert.deepEqual(scores, [...Array(255).fill(1), 2, 1]);
});

test('expand caps requests at 24 lengths and can resume a partially read source', () => {
  const parseRequest = Schema.decodeUnknownSync(ConversationSummaryExpandInput);
  const parse = Schema.decodeUnknownSync(summaryReader.definition.input);
  const request = { projectId: 'project', threadId: 'thread', summaryId: 'summary:' + 'a'.repeat(64) };
  const lengths = [...Array(23).fill(null), 12];
  assert.equal(parseRequest({ ...request, limit: 24 }).limit, 24);
  assert.throws(() => parseRequest({ ...request, limit: 25 }));
  assert.throws(() => parse({ ...expand, lengths: [...lengths, 3] }));
  assert.deepEqual(retrieveSummaries(parse({ ...expand, lengths })).lengths,
    [...Array(23).fill(0), 10]);
  assert.deepEqual(retrieveSummaries(parse({ ...expand, lengths: [2] })).lengths, [2]);
});

test('empty inputs produce empty results for each read operation', () => {
  assert.deepEqual(retrieveSummaries({ operation: 'search', weights: [], averageChars: 1, documents: [] }),
    { operation: 'search', scores: [] });
  assert.deepEqual(retrieveSummaries({ ...expand, lengths: [] }), { operation: 'expand', lengths: [] });
  assert.deepEqual(retrieveSummaries({ operation: 'handoff', groupSizes: [], limit: 2 }),
    { operation: 'handoff', groups: [] });
});

test('search statistics that would produce invalid scores return a typed service rejection', async () => {
  const parse = Schema.decodeUnknownSync(summaryReader.definition.input);
  const invoke = await Effect.runPromise(Effect.scoped(summaryReader.acquire));
  for (const weight of [-1, Number.MAX_VALUE]) {
    const input = parse({ operation: 'search', weights: [weight], averageChars: 1,
      documents: [{ chars: 1, frequencies: [1] }] });
    const failure = await Effect.runPromise(Effect.scoped(Effect.flip(invoke(input))));
    assert.ok(failure instanceof FeatureServiceError);
    assert.equal(failure.reason, 'invalid-input');
  }
});
