import assert from 'node:assert/strict';
import { test } from 'node:test';
import { boundedDecisionTitle, searchBackgroundConsumers, stableDecisionKey } from '../src/backgroundConsumerSearch.ts';
import { readDecisions } from '../src/decisionSearch.ts';

function invokeStub(result) {
  const calls = [];
  return {
    calls,
    invoke: async (operation, input) => {
      calls.push({ operation, input });
      return result;
    },
  };
}

test('search source maps ready decisions to validated palette destinations', async () => {
  const stub = invokeStub({
    ok: true,
    value: {
      state: 'ready',
      decisions: [{ path: 'src/foo.ts', revision: 7, id: 'ignored-by-contract' }],
    },
  });
  const page = await searchBackgroundConsumers({
    query: 'foo', limit: 10, signal: new AbortController().signal, ...stub,
  });
  assert.equal(stub.calls[0]?.operation, readDecisions);
  assert.equal(stub.calls[0]?.input.query, 'foo');
  const resultKey = stableDecisionKey('src/foo.ts', 7);
  assert.match(resultKey, /^decision:7:[0-9a-f]{8}$/);
  assert.deepEqual(page.results, [{
    id: resultKey,
    title: 'src/foo.ts · revision 7',
    destination: { pageId: 'tracedecay/workspace/squad', resultKey },
  }]);
});

test('search result keys and titles stay within the host palette contract', () => {
  const path = `src/${'very-long-directory/'.repeat(20)}file.ts`;
  const key = stableDecisionKey(path, 9007199254740991);
  assert.match(key, /^[A-Za-z0-9:._~-]{1,128}$/);
  assert.ok(key.length <= 128);
  const title = boundedDecisionTitle(path, 9007199254740991);
  assert.ok(title.length <= 200);
});

test('empty queries and unavailable reads make no search invocation', async () => {
  const empty = invokeStub({ ok: true, value: { state: 'ready', decisions: [] } });
  assert.deepEqual(await searchBackgroundConsumers({
    query: '  ', limit: 10, signal: new AbortController().signal, ...empty,
  }), { results: [] });
  assert.equal(empty.calls.length, 0);

  const unavailable = invokeStub({ ok: false, code: 'unavailable', retryable: false });
  assert.deepEqual(await searchBackgroundConsumers({
    query: 'foo', limit: 10, signal: new AbortController().signal, ...unavailable,
  }), { results: [] });
});

test('cancelled searches skip dispatch and discard late replies', async () => {
  const hit = { ok: true, value: { state: 'ready', decisions: [{ path: 'src/foo.ts', revision: 7 }] } };
  const stub = invokeStub(hit);
  const request = { query: 'foo', limit: 1, signal: AbortSignal.abort(), ...stub };
  assert.deepEqual(await searchBackgroundConsumers(request), { results: [] });
  assert.equal(stub.calls.length, 0);
  const controller = new AbortController();
  assert.deepEqual(await searchBackgroundConsumers({
    ...request, signal: controller.signal, invoke: async () => { controller.abort(); return hit; },
  }), { results: [] });
});
