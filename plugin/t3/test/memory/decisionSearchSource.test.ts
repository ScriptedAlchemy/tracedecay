import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import * as Schema from 'effect/Schema';
import { FeatureProjectStorageRecord } from '@t3tools/plugin-api/feature-project-storage';
import type { PluginSearchQuery } from '@t3tools/plugin-api/ui';
import {
  boundedDecisionTitle, decisionResultKey, readDecisionResultKey, searchDecisions, stableDecisionKey,
} from '../../src/decisionSearchSource.ts';
import { readAdoptedDecisions } from '../../src/adoption/readDefinition.ts';
import { adoption, closed, decisionsPage, ok, retracted } from '../adoptedConsumerFixture.mjs';
import { readDecisions } from '../../src/decisionSearch.ts';
import { decisionKey } from '../../src/impactHost.ts';
import { identity } from '../../src/schema.ts';

function invokeStub(result: Awaited<ReturnType<PluginSearchQuery>>, abort?: AbortController) {
  const calls: { operation: unknown; input: unknown }[] = [];
  const invoke: PluginSearchQuery = async (operation, input) => {
    calls.push({ operation, input });
    abort?.abort();
    if (!result.ok) return { ok: false, code: result.code, retryable: result.retryable };
    assert.ok(Schema.is(operation.output)(result.value));
    return { ok: true, value: result.value };
  };
  return { calls, invoke };
}

const ready = {
  state: 'ready', projectRevision: 7, coverage: 'complete', more: false,
  scanned: 1, next: null, mode: 'list', decisions: [],
};
const decision = {
  path: 'src/foo.ts', revision: 7, worktree: 'a'.repeat(64), digest: 'b'.repeat(64), note: 'Decision',
  authoredAt: '2026-01-01T00:00:00Z', threadId: 'thread', source: 'unavailable',
};

test('search source maps ready decisions to validated palette destinations', async () => {
  const stub = invokeStub({
    ok: true,
    value: {
      ...ready,
      decisions: [{ ...decision, id: 'ignored-by-contract' }],
    },
  });
  const page = await searchDecisions({
    scope: {}, query: 'foo', limit: 10, signal: new AbortController().signal, ...stub,
  });
  assert.equal(stub.calls.length, 1);
  assert.equal(stub.calls[0]?.operation, readDecisions);
  assert.deepEqual(stub.calls[0]?.input, { query: 'foo', limit: 10, page: true });
  const resultKey = stableDecisionKey('src/foo.ts', 7);
  assert.match(resultKey, /^decision:7:[0-9a-f]{8}$/);
  assert.deepEqual(page.results, [{
    id: resultKey,
    title: 'src/foo.ts · revision 7',
    destination: { pageId: 'tracedecay/workspace/squad', resultKey: decisionResultKey('src/foo.ts', 7) },
  }]);
});

test('a long decision path reopens at the selected revision without truncating the storage key', async () => {
  for (const path of ['dir/'.repeat(100) + 'x.tsx', ('界'.repeat(80) + '/').repeat(6) + 'x.tsx']) {
    const { revision } = decision;
    const stub = invokeStub(ok({ ...ready, decisions: [{ ...decision, path }] }));
    const page = await searchDecisions({
      scope: {}, query: 'Decision', limit: 1, signal: new AbortController().signal, ...stub,
    });
    const hit = page.results[0];
    assert.ok(hit?.destination);
    assert.ok(hit.title.length <= 200);
    assert.ok(hit.destination.resultKey.length <= 2048);
    const target = readDecisionResultKey(hit.destination.resultKey);
    assert.deepEqual(target, { path, revision });
    assert.ok(Schema.is(readDecisions.input)(target));
    assert.ok(Schema.is(FeatureProjectStorageRecord.fields.key)(decisionKey(path, revision)));
  }
  const tooLong = 'dir/'.repeat(122) + 'x.ts';
  assert.equal(Schema.is(FeatureProjectStorageRecord.fields.key)(decisionKey(tooLong, 7)), false);
  assert.equal(readDecisionResultKey(decisionResultKey(tooLong, 7)), undefined);
});

test('search result keys and titles stay within the host palette contract', () => {
  const path = `src/${'very-long-directory/'.repeat(20)}file.ts`;
  const key = stableDecisionKey(path, 9007199254740991);
  assert.match(key, /^[A-Za-z0-9:._~-]{1,128}$/);
  assert.ok(key.length <= 128);
  const title = boundedDecisionTitle(path, 9007199254740991);
  assert.ok(title.length <= 200);
  for (const path of ['src/文件.ts', '界'.repeat(360), 'src/' + '😀'.repeat(175), 'src/"quoted".ts']) {
    const resultKey = decisionResultKey(path, 9007199254740991);
    assert.match(resultKey, /^[A-Za-z0-9:._~-]{1,2048}$/);
    assert.ok(new TextEncoder().encode(resultKey).length < 1480);
    assert.deepEqual(readDecisionResultKey(resultKey), { path, revision: 9007199254740991 });
  }
  for (const invalid of ['decision:1:aaaaaaaa', 'decision:0:p:eA', 'decision:1:p:Li4veA',
    'decision:9007199254740992:p:eA', 'decision:1:p:_w', 'decision:1:p:eA=='])
    assert.equal(readDecisionResultKey(invalid), undefined);
});

test('the palette preserves the canonical collection cursor and exact destination between pages', async () => {
  const next = {
    pluginId: identity.pluginId, collectionId: 'decisions', environmentId: 'env', projectId: 'project',
    revision: 140, prefix: '', afterKey: '360/' + '界'.repeat(360) + '/9007199254740990',
  };
  const stub = invokeStub({ ok: true, value: { ...ready, more: true, next } });
  const request = { scope: {}, query: 'needle', limit: 10, signal: new AbortController().signal, ...stub };
  const first = await searchDecisions(request);
  assert.deepEqual(first, { results: [], nextCursor: JSON.stringify(next) });
  const second = invokeStub({ ok: true, value: {
    ...ready, decisions: [{ ...decision, path: 'src/needle.ts', revision: 1 }],
  } });
  assert.ok(first.nextCursor);
  const found = await searchDecisions({ ...request, ...second, cursor: first.nextCursor });
  assert.deepEqual(second.calls[0]?.input, { query: 'needle', limit: 10, page: true, cursor: next });
  const destination = found.results[0]?.destination;
  assert.ok(destination);
  assert.deepEqual(readDecisionResultKey(destination.resultKey), { path: 'src/needle.ts', revision: 1 });
  assert.equal(found.nextCursor, undefined);
  const invalid = invokeStub({ ok: true, value: ready });
  assert.deepEqual(await searchDecisions({ ...request, ...invalid, cursor: '{"revision":1}' }), { results: [] });
  assert.equal(invalid.calls.length, 0);
});

test('empty queries and unavailable reads make no search invocation', async () => {
  const empty = invokeStub({ ok: true, value: ready });
  assert.deepEqual(await searchDecisions({
    scope: {}, query: '  ', limit: 10, signal: new AbortController().signal, ...empty,
  }), { results: [] });
  assert.equal(empty.calls.length, 0);

  const unavailable = invokeStub({ ok: false, code: 'unavailable', retryable: false });
  assert.deepEqual(await searchDecisions({
    scope: {}, query: 'foo', limit: 10, signal: new AbortController().signal, ...unavailable,
  }), { results: [] });
});

test('cancelled searches skip dispatch and discard late replies', async () => {
  const hit = { ok: true, value: { ...ready, decisions: [decision] } } as const;
  const stub = invokeStub(hit);
  const request = { scope: {}, query: 'foo', limit: 1, signal: AbortSignal.abort(), ...stub };
  assert.deepEqual(await searchDecisions(request), { results: [] });
  assert.equal(stub.calls.length, 0);
  const controller = new AbortController();
  assert.deepEqual(await searchDecisions({
    ...request, signal: controller.signal, ...invokeStub(hit, controller),
  }), { results: [] });
});

test('explicit adopted searches require thread scope, bound requests and never fall back to the archive listing', async () => {
  const scope = { environmentId: 'host', projectId: 'source-project', threadId: 'thread' };
  const match = { index: 73, id: 'x'.repeat(256), revision: 11 };
  const value = { state: 'matches', adoption: adoption(), matches: [match] };
  const stub = invokeStub(ok(value));
  const request = { query: ' Adopted: Invoice ', scope, limit: 100, signal: new AbortController().signal, ...stub };
  for (const change of [{ query: 'adopted: ' }, { scope: {} }, { scope: { environmentId: scope.environmentId, projectId: scope.projectId } },
    { signal: AbortSignal.abort() }, { limit: 0 }])
    assert.deepEqual(await searchDecisions({ ...request, ...change }), { results: [] });
  assert.equal(stub.calls.length, 0);
  const { results: [hit] } = await searchDecisions(request);
  assert.deepEqual(stub.calls, [{ operation: readAdoptedDecisions, input: { recall: { query: 'Invoice', limit: 10 } } }]);
  assert.ok(hit?.destination);
  assert.match(hit.title, /^Adopted · …x+ · revision 11$/);
  assert.ok(hit.title.length <= 200);
  assert.match(hit.id, /^decision:adopted:[a-f0-9]{64}:73$/);
  assert.equal(hit.id, hit.destination.resultKey);
  for (const reply of [closed('unavailable'), closed('stale'), retracted(), decisionsPage([]),
    { ok: false, code: 'forbidden', retryable: false }, ok({ ...value, adoption: adoption({
      source: { environmentId: 'host', projectId: 'another-project' },
    }) })] as const) {
    const refused = invokeStub(reply);
    assert.deepEqual(await searchDecisions({ ...request, ...refused }), { results: [] });
    assert.equal(refused.calls.length, 1);
  }
  const controller = new AbortController();
  assert.deepEqual(await searchDecisions({ ...request, signal: controller.signal,
    ...invokeStub(ok(value), controller) }), { results: [] });
});
