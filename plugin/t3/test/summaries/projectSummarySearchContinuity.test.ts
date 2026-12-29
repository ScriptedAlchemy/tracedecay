import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import * as Effect from 'effect/Effect';
import { projectSummaryHost, scripted } from '../projectSummaryFixture.mjs';

const hostTest = test.skipIf(!process.env.T3_ROOT);
const options = { timeout: 60_000 };

hostTest('a published summary invalidates the previous search continuation', options, async t => {
  const short = 'ledger postgres';
  const repeated = 'ledger postgres postgres postgres';
  const long = short + ' content'.repeat(40);
  const statements = [short, repeated, long];
  const app = await projectSummaryHost(t, 'summary-search-continuation', { answer: request => scripted(statements.shift())(request) });
  await app.run(Effect.gen(function* () {
    yield* app.start('a', 'b');
    yield* app.on();
    yield* app.say('a', 1);
    yield* app.settle;
    yield* app.say('a', 2);
    yield* app.settle;
    const search = { query: 'ledger postgres', limit: 1 };
    const first = yield* app.search('a', search);
    assert.equal(first.state, 'ready');
    assert.deepEqual(first.summaries.map(row => row.excerpt), [short]);
    assert.ok(first.next);
    const continued = yield* app.search('a', { ...search, cursor: first.next });
    assert.equal(continued.state, 'ready');
    assert.deepEqual(continued.summaries.map(row => row.excerpt), [repeated]);
    assert.equal(continued.next, null);

    yield* app.say('b', 1);
    yield* app.settle;
    const stale = yield* app.search('a', { ...search, cursor: first.next });
    assert.equal(stale.state, 'conflict');
    const restarted = yield* app.search('a', { ...search, limit: 3 });
    assert.equal(restarted.state, 'ready');
    assert.deepEqual(restarted.summaries.map(row => row.excerpt), [repeated, short, long]);
  }));
});
