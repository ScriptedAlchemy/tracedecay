import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import { FeatureProjectStorageError } from '@t3tools/plugin-api/feature-project-storage';
import type { FeatureClient, FeatureReadScope } from '@t3tools/plugin-api/feature-client';
import { identity } from '../../src/schema.ts';
import { FileAccessError } from '../../../../dashboard/src/workspaces/agents/squad/model.ts';
import { bindWorldReaders } from '../../src/worldReaders.ts';
import { mapNotice, noticeScope } from '../../src/mapNotice.ts';

const project = { type: 'project', environmentId: 'environment', projectId: 'project' } as const;
const thread = { environmentId: 'environment', projectId: 'project', threadId: 'first-thread' };
const address = { checkoutId: 'a'.repeat(64), head: 'b'.repeat(40) };
const mapQuery = { directory: 'src', offset: 0, branches: false };
const placeQuery = { ...address, search: 'run' };
const graphQuery = { ...address, paths: ['src'], reviewUnused: true };
const survey = { ...address, branch: 'feature', baseline: null, shallow: false, count: 1, total: 1,
  partial: false, observedAt: 1, tips: [], largest: [], changes: [],
  entries: [{ path: 'src/app.ts', folder: false, files: 1, changed: 0, extension: 'ts' }] };
const places = { ...address, state: 'search', next: null, limitations: [],
  hits: [{ path: 'src/app.ts', id: 'run-definition', owner: '', kind: 'function', name: 'run', line: 1, digest: 'c'.repeat(64) }] };
const graph = { ...address, state: 'partial', generation: 'd'.repeat(64), observedAt: 1,
  nodes: [{ id: 'run', path: 'src/app.ts', kind: 'function' }], edges: [],
  coverage: { filesListed: 1, filesIndexed: 1, unresolved: 0, truncated: false, limitations: [] } };
const results: Record<string, typeof survey | typeof places | typeof graph> = { map: survey, places, graph };
type Invoke = (plugin: typeof identity, operation: { localId: string; scope: string }, input: unknown,
  options: { scope: FeatureReadScope; signal?: AbortSignal; deadlineMs?: number }) => Promise<unknown>;

function readers(client: { invoke: Invoke }, scope: FeatureReadScope) {
  // The stub dispatches by operation ID and supplies only the invocation surface used by the readers.
  return bindWorldReaders(client as unknown as FeatureClient, scope);
}

test('world readers send queries, the mounted owner, and the deadline to the matching host operations', async () => {
  const signal = new AbortController().signal;
  const calls: unknown[][] = [];
  const client: { invoke: Invoke } = {
    async invoke(plugin, operation, input, options) {
      assert.deepEqual(plugin, identity);
      assert.strictEqual(options.signal, signal);
      calls.push([operation.localId, operation.scope, input, options.scope, options.deadlineMs]);
      return { ok: true, value: results[operation.localId.split('-')[1] ?? ''] };
    },
  };
  const projectReads = readers(client, project);
  const threadReads = readers(client, thread);
  for (const reader of [projectReads, threadReads]) {
    assert.deepEqual(await reader.readMap(mapQuery, signal), survey);
    assert.deepEqual(await reader.readPlaces(placeQuery, signal), places);
    assert.deepEqual(await reader.readGraph(graphQuery, signal), graph);
  }
  assert.deepEqual(calls, [
    ['project-map', 'project', mapQuery, project, 20000],
    ['project-places', 'project', placeQuery, project, 20000],
    ['project-graph', 'project', graphQuery, project, 20000],
    ['checkout-map', 'thread', mapQuery, thread, 20000],
    ['checkout-places', 'thread', placeQuery, thread, 20000],
    ['checkout-graph', 'thread', graphQuery, thread, 20000],
  ]);
});

test('world readers preserve host failures and typed stale results', async () => {
  const signal = new AbortController().signal;
  const denied = { ok: false, code: 'forbidden', retryable: false };
  const deadline = { ok: false, code: 'deadline', retryable: true };
  const storage = { ok: false, code: 'plugin-error', retryable: false,
    pluginError: new FeatureProjectStorageError({ reason: 'unavailable' }) };
  const failures = readers({
    async invoke(_plugin, operation) {
      const failures: Record<string, typeof storage | typeof denied | typeof deadline> = {
        'checkout-map': storage, 'checkout-places': denied, 'checkout-graph': deadline,
      };
      return failures[operation.localId];
    },
  }, thread);
  await assert.rejects(failures.readMap(mapQuery, signal), { cause: storage });
  await assert.rejects(failures.readGraph(graphQuery, signal), { cause: deadline });
  assert.deepEqual(await failures.readPlaces(placeQuery, signal), { state: 'unavailable', cause: 'internal', retryable: false });
  const late = readers({ invoke: async () => deadline }, thread);
  assert.deepEqual(await late.readPlaces(placeQuery, signal), { state: 'unavailable', cause: 'timeout', retryable: true });

  const stalePlaces = { state: 'stale' };
  const staleGraph = { ...graph, state: 'stale', generation: null, nodes: [] };
  const stale = readers({
    async invoke(_plugin, operation) {
      return { ok: true, value: operation.localId === 'checkout-graph' ? staleGraph : stalePlaces };
    },
  }, thread);
  assert.deepEqual(await stale.readGraph(graphQuery, signal), staleGraph);
  assert.deepEqual(await stale.readPlaces(placeQuery, signal), stalePlaces);
});

test('only a file access refusal is reported as one', async () => {
  const signal = new AbortController().signal;
  const failed = (pluginError: object) => ({ ok: false, code: 'plugin-error', retryable: false, pluginError });
  const read = (result: object) => readers({ invoke: async () => result }, project).readMap(mapQuery, signal).catch((error: unknown) => error);
  for (const result of [failed({ state: 'forbidden' }), { ok: false, code: 'forbidden', retryable: false }])
    assert.ok(await read(result) instanceof FileAccessError);
  for (const result of [failed(new FeatureProjectStorageError({ reason: 'unavailable' })),
    failed({ state: 'unavailable', cause: 'internal', retryable: false }), { ok: false, code: 'unavailable', retryable: false }])
    assert.ok(!(await read(result) instanceof FileAccessError));
});

test('aborted reads cannot deliver late evidence after another thread opens with the same client', async () => {
  const previous = new AbortController();
  const replies = Promise.withResolvers<void>();
  const active = new AbortController();
  const next = { ...thread, threadId: 'second-thread' };
  const nextSurvey = { ...survey, checkoutId: 'e'.repeat(64), branch: 'second' };
  const calls: unknown[][] = [];
  const client: { invoke: Invoke } = {
    async invoke(_plugin, operation, _input, { scope, signal }) {
      assert.ok('threadId' in scope);
      calls.push([operation.localId, scope.threadId, signal]);
      if (scope.threadId !== thread.threadId) return { ok: true, value: nextSurvey };
      await replies.promise;
      return { ok: true, value: results[operation.localId.split('-')[1] ?? ''] };
    },
  };
  const first = readers(client, thread);
  const pending = [
    first.readMap(mapQuery, previous.signal),
    first.readPlaces(placeQuery, previous.signal),
    first.readGraph(graphQuery, previous.signal),
  ];
  previous.abort();

  const second = readers(client, next);
  assert.deepEqual(await second.readMap(mapQuery, active.signal), nextSurvey);
  replies.resolve();
  for (const reply of pending) await assert.rejects(reply, { name: 'AbortError' });
  await assert.rejects(first.readMap(mapQuery, previous.signal), { name: 'AbortError' });
  assert.deepEqual(calls, [
    ['checkout-map', thread.threadId, previous.signal],
    ['checkout-places', thread.threadId, previous.signal],
    ['checkout-graph', thread.threadId, previous.signal],
    ['checkout-map', next.threadId, active.signal],
  ]);
});


function orderedReads(projectId: string) {
  const replies: Array<(result: unknown) => void> = [];
  const reader = bindWorldReaders({
    invoke: () => new Promise(resolve => { replies.push(resolve); }),
  } as unknown as FeatureClient, { type: 'project', environmentId: 'environment', projectId });
  const signal = new AbortController().signal;
  const scope = noticeScope('environment', projectId);
  return { reader, replies, signal, scope, map: (query = mapQuery) => reader.readMap(query, signal) };
}

test('map notices ignore an older problem that arrives after a newer clean answer', async () => {
  const { replies, signal, scope, map } = orderedReads('notice-older-problem');
  const older = map(), newer = map();
  replies[1]!({ ok: true, value: survey });
  await newer;
  assert.equal(mapNotice.get(scope), undefined);
  replies[0]!({ ok: true, value: { ...survey, unkept: 'storage' } });
  assert.deepEqual(await older, { ...survey, unkept: 'storage' });
  assert.equal(mapNotice.get(scope), undefined);
});

test('map notices keep a newer problem when an older clean answer arrives', async () => {
  const { replies, scope, map } = orderedReads('notice-older-clean');
  const older = map(), newer = map();
  replies[1]!({ ok: true, value: { ...survey, unkept: 'storage' } });
  await newer;
  assert.match(mapNotice.get(scope) ?? '', /could not save new places/);
  replies[0]!({ ok: true, value: survey });
  await older;
  assert.match(mapNotice.get(scope) ?? '', /could not save new places/);
});

test('a failed newer map read does not stop an older answer from counting', async () => {
  const { replies, scope, map } = orderedReads('notice-newer-failure');
  const older = map(), newer = map();
  replies[1]!({ ok: false, code: 'plugin-error', pluginError: { reason: 'unavailable' } });
  await assert.rejects(newer);
  replies[0]!({ ok: true, value: { ...survey, unkept: 'storage' } });
  await older;
  assert.match(mapNotice.get(scope) ?? '', /could not save new places/);
});

test('map notice ordering is independent for each project', async () => {
  const first = orderedReads('notice-project-one'), second = orderedReads('notice-project-two');
  const olderFirst = first.map(), cleanSecond = second.map();
  second.replies[0]!({ ok: true, value: survey });
  await cleanSecond;
  assert.equal(mapNotice.get(second.scope), undefined);
  first.replies[0]!({ ok: true, value: { ...survey, unkept: 'storage' } });
  await olderFirst;
  assert.match(mapNotice.get(first.scope) ?? '', /could not save new places/);
  assert.equal(mapNotice.get(second.scope), undefined);
});
