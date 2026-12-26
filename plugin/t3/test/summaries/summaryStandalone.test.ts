import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from '@rstest/core';
import * as Effect from 'effect/Effect';
import { makeStandaloneSummaries, SummaryInputError } from '../../src/lcm/standalone.ts';

test('standalone plans, retrieves and hands off only current publications from the scoped reader', async t => {
  const database = new DatabaseSync(':memory:');
  t.onTestFinished(() => database.close());
  database.exec('CREATE TABLE sources (id TEXT PRIMARY KEY, revision TEXT, text TEXT)');
  const put = database.prepare('INSERT OR REPLACE INTO sources VALUES (?, ?, ?)');
  const select = database.prepare('SELECT revision, text FROM sources WHERE id = ?');
  const summaries = makeStandaloneSummaries(id => Effect.sync(() => {
    const row = select.get(id);
    if (!row) return null;
    const { revision, text } = row;
    assert.ok(typeof revision === 'string' && typeof text === 'string');
    return { revision, text };
  }));
  const sources = Array.from({ length: 10 }, (_, i) => {
    const ref = { id: 'source-' + i, revision: 'v1' };
    put.run(ref.id, ref.revision, i < 4 ? '界'.repeat(5_000) : 'reply');
    return ref;
  });
  const plan = { sources, maxBytes: 32_000, maxSources: 24, fanIn: 4, rootDepths: [0, 0, 0, 0] };
  const first = { id: 'summary-1', revision: 'r1' };
  const second = { id: 'summary-2', revision: 'r2' };
  const third = { id: 'summary-3', revision: 'r3' };
  put.run(first.id, first.revision, 'apple');
  put.run(second.id, second.revision, '🧪 apple apple');
  put.run(third.id, third.revision, 'apple!');
  const query = { weights: [1], averageChars: 8, documents: [
    { ...first, chars: 5, frequencies: [1] },
    { ...second, chars: 13, frequencies: [2] },
    { ...third, chars: 6, frequencies: [1] },
  ] };
  const groups = [[first], [second, third]];
  const expand = { sources: [first, second, third], budget: 6 };
  await Effect.runPromise(Effect.gen(function* () {
    assert.deepEqual(yield* summaries.plan(plan), {
      leaves: [{ start: 0, end: 2 }, { start: 2, end: 10 }], rollups: [0],
    });
    assert.deepEqual((yield* summaries.search(query)).map(hit => hit.id), [first.id, second.id, third.id]);
    assert.deepEqual(yield* summaries.handoff(groups, 1), [[
      { ref: second, text: '🧪 apple apple' }, { ref: third, text: 'apple!' },
    ]]);
    const page = yield* summaries.expand(expand);
    assert.deepEqual(page, { sources: [{ ref: first, text: 'apple' }], nextOffset: 1, nextTextOffset: 0 });
    const next = yield* summaries.expand({ ...expand, offset: page.nextOffset, textOffset: page.nextTextOffset });
    assert.deepEqual(next, { sources: [{ ref: second, text: '🧪 app' }], nextOffset: 1, nextTextOffset: 6 });
    const invalid = yield* Effect.flip(summaries.expand({ ...expand, offset: 1, textOffset: 1 }));
    assert.ok(invalid instanceof SummaryInputError);
    assert.equal(invalid.reason, 'invalid-cursor');

    const [source] = sources;
    assert.ok(source);
    put.run(source.id, 'v2', 'changed');
    put.run(second.id, 'r4', 'replacement');
    const stale = yield* Effect.flip(summaries.plan(plan));
    assert.ok(stale instanceof SummaryInputError);
    assert.equal(stale.reason, 'stale');
    assert.deepEqual((yield* summaries.search(query)).map(hit => hit.id), [first.id, third.id]);
    assert.deepEqual(yield* summaries.handoff(groups, 1), [[{ ref: first, text: 'apple' }]]);
    assert.deepEqual(yield* summaries.expand({ ...expand, offset: 1, textOffset: 6 }), {
      sources: [{ ref: second, text: null }, { ref: third, text: 'apple!' }],
      nextOffset: null, nextTextOffset: null,
    });
    database.prepare('DELETE FROM sources WHERE id = ?').run(first.id);
    assert.deepEqual(yield* summaries.handoff(groups, 1), []);
  }));
});
