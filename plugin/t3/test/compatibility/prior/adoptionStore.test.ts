import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import { conversationSummarySourceKey, type ConversationSummarySourceRef } from '@t3tools/contracts';
import {
  FeatureProjectStorage, FeatureProjectStorageCommit, FeatureProjectStorageCursor, FeatureProjectStorageError,
  FeatureProjectStorageWriter, type FeatureProjectStorageJson,
} from '@t3tools/plugin-api/feature-project-storage';
import { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { adoptProject as commitAdoption, adoptionCollection, readAdoption, reviewAdoption } from './adoption/store.ts';

import type { AdoptionError, Snapshot } from './adoption/schema.ts';

type Mutable<T> = T extends object ? { -readonly [K in keyof T]: Mutable<T[K]> } : T;
type FixtureSnapshot = Omit<Mutable<Snapshot>, 'format' | 'commands' | 'views'> & {
  format: string;
  commands: Mutable<Snapshot['commands']>;
  views: (Mutable<Snapshot['views'][number]> & { extra?: number })[];
};
type Invocation = typeof FeatureServiceInvocation.Service;
type Services = FeatureProjectStorage | FeatureProjectStorageWriter | FeatureServiceInvocation;
type StoredRecord = { type: 'part'; table: string; rows: Record<string, unknown>[] } |
  { type: 'manifest' };

const adoptProject = (input: unknown) => Effect.flatMap(reviewAdoption(input), review => commitAdoption(input, review.digest));

const environmentId = 'environment-1';
const projectId = 'project-1';
const hex = (c: string) => c.repeat(64);
const summaryId = (c: string) => `summary:${hex(c)}`;
const message = { kind: 'message' as const, threadId: 'thread-1', messageId: 'message-1', digest: hex('a') };
const range = { ...message, range: { start: 0, end: 10, total: 20 } };
const user = JSON.stringify({ kind: 'user' });
const curator = JSON.stringify({ kind: 'curator' });
const receipt = { rootRequestId: 'command-2', queryDigest: hex('3'), ranking: null, positions: [0], nextOffset: null };

const fact = (id: string, fields: Partial<Snapshot['facts'][number]>): Mutable<Snapshot['facts'][number]> => ({
  id, project_id: projectId, status: 'saved', revision: 1, content: `Content of ${id}`, entities_json: '["api"]',
  tags_json: '[]', kind: 'decision', trust: 0.5, retrieval_count: 2, created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-02T00:00:00.000Z', forgotten_at: null, sources_json: JSON.stringify([message]),
  origin_json: user, supersedes_id: null, superseded_by_id: null, verdict: null, verdict_by: null, verdict_at: null,
  ...fields,
});
const event = (sequence: number, fact_id: string, revision: number, eventName: Snapshot['history'][number]['event'],
  fields?: Partial<Snapshot['history'][number]>): Mutable<Snapshot['history'][number]> => ({
  sequence, project_id: projectId, fact_id, revision, event: eventName, actor_json: user, content_digest: hex('d'),
  content: 'body', sources_json: JSON.stringify([message]), trust_before: null, trust_after: 0.5, helpful: null,
  related_fact_id: null, created_at: `2026-01-0${Math.min(sequence, 9)}T00:00:00.000Z`, reason: null,
  reviewed_fact_ids_json: '[]', ...fields,
});
const item = (contextId: string, factId: string, fields?: { contentRemoved?: boolean; text?: string }) => ({
  contextId, label: 'Fact',
  context: { environmentId, projectId, selections: [{ kind: 'fact', factId, revision: 1 }], maxBytes: 4000 },
  ...fields,
});
const summary = (id: string, sources: readonly object[], citations: string[], fields?: { scrubbed: boolean; _revision: string }) => ({
  summary_id: id, project_id: projectId, thread_id: 'thread-1', position: `2026-01-01\u0001${id}`,
  created_at: '2026-01-03T00:00:00.000Z',
  payload_json: JSON.stringify({
    id, projectId, threadId: 'thread-1', sources, statements: [{ citations }],
    modelSelection: { instanceId: 'codex', model: 'gpt-5' }, createdAt: '2026-01-03T00:00:00.000Z', ...fields,
  }),
});

function snapshot(): FixtureSnapshot {
  return {
    format: 't3-project-adoption-v1', environmentId, projectId,
    facts: [
      fact('fact-a', { revision: 2, superseded_by_id: 'fact-b', verdict: 'standing', verdict_by: 'check',
        verdict_at: '2026-01-04T00:00:00.000Z' }),
      fact('fact-b', { supersedes_id: 'fact-a', trust: 1 }),
      fact('fact-c', { status: 'forgotten', revision: 3, content: null, entities_json: '[]', sources_json: '[]',
        forgotten_at: '2026-01-05T00:00:00.000Z' }),
    ],
    history: [
      event(1, 'fact-a', 1, 'baseline', { content_digest: null }),
      event(2, 'fact-a', 2, 'edited', { trust_before: 0.4 }),
      event(3, 'fact-a', 2, 'feedback', { helpful: 1 }),
      event(4, 'fact-a', 2, 'feedback', { helpful: 0 }),
      event(5, 'fact-a', 2, 'feedback'),
      event(6, 'fact-b', 1, 'created'),
      event(7, 'fact-a', 2, 'superseded', { related_fact_id: 'fact-b' }),
      event(8, 'fact-c', 1, 'created', { content: null, sources_json: '[]' }),
      event(9, 'fact-c', 3, 'forgotten', { content: null, sources_json: '[]' }),
      event(10, 'fact-b', 1, 'curated', { actor_json: curator, reviewed_fact_ids_json: '["fact-b","fact-c"]' }),
      event(11, 'fact-a', 2, 'curated', { actor_json: curator, reason: 'Still current.',
        reviewed_fact_ids_json: '["fact-a","fact-b"]' }),
    ],
    commands: [
      { command_id: 'command-1', project_id: projectId, fact_id: 'fact-b', request_digest: hex('e'),
        search_json: null, created_at: null },
      { command_id: 'command-2', project_id: projectId, fact_id: null, request_digest: hex('f'),
        search_json: JSON.stringify(receipt), created_at: '2026-01-06T00:00:00.000Z' },
    ],
    deliveries: [{
      attempt_id: 'attempt-1', run_id: 'run-1', thread_id: 'thread-1', message_id: 'message-2', project_id: projectId,
      provider_instance_id: 'codex', status: 'sent',
      items_json: JSON.stringify([item('context-1', 'fact-c', { contentRemoved: true }), item('context-2', 'fact-b')]),
      omissions_json: JSON.stringify([{ contextId: 'context-3', label: 'Fact', reason: 'over_budget' }]),
      created_at: '2026-01-07T00:00:00.000Z', updated_at: '2026-01-07T00:00:01.000Z', provider_thread_id: null,
      native_thread_id: 'native-1', budget_json: null,
    }],
    views: [
      { project_id: projectId, thread_id: 'thread-1', fact_id: 'fact-a' },
      { project_id: projectId, thread_id: 'thread-1', fact_id: 'fact-b' },
    ],
    summaries: [
      summary(summaryId('1'), [range], [conversationSummarySourceKey(range as ConversationSummarySourceRef)], { scrubbed: true, _revision: 'e'.repeat(32) }),
      summary(summaryId('2'), [
        { kind: 'summary', threadId: 'thread-1', summaryId: summaryId('1') },
        { kind: 'summary', threadId: 'thread-1', summaryId: summaryId('9') },
      ], [summaryId('1'), summaryId('9')]),
    ],
  };
}

// The host's commit contract: decoded limits, collection schema on every put,
// all-or-nothing application, task-owned replay receipts and optimistic revisions.
function host() {
  const decodeCommit = Schema.decodeUnknownSync(FeatureProjectStorageCommit);
  const decodeRecord = Schema.decodeUnknownSync(adoptionCollection.schema);
  const decodeCursor = Schema.decodeUnknownSync(FeatureProjectStorageCursor);
  const state = { revision: 0, records: new Map<string, FeatureProjectStorageJson>(), receipts: new Map<string, { hash: string; revision: number }>(), commits: 0, loseResponse: false };
  const clone = (value: FeatureProjectStorageJson): FeatureProjectStorageJson => JSON.parse(JSON.stringify(value));
  const reader: typeof FeatureProjectStorage.Service = {
    read: (_, key) => Effect.sync(() => ({
      revision: state.revision,
      record: state.records.has(key) ? { key, schemaVersion: 1, value: clone(state.records.get(key)!) } : null,
    })),
    list: (collectionId, query) => Effect.gen(function* () {
      if (query.cursor && query.cursor.revision !== state.revision)
        return yield* new FeatureProjectStorageError({ reason: 'conflict' });
      const keys = [...state.records.keys()].sort().filter(key => key > (query.cursor?.afterKey ?? ''));
      const page = keys.slice(0, query.limit ?? 32);
      const complete = page.length === keys.length;
      return {
        revision: state.revision, complete,
        records: page.map(key => ({ key, schemaVersion: 1, value: clone(state.records.get(key)!) })),
        ...(complete ? {} : {
          nextCursor: decodeCursor({
            pluginId: 'tracedecay', collectionId, environmentId, projectId,
            revision: state.revision, afterKey: page.at(-1), prefix: '',
          }),
        }),
      };
    }),
  };
  const writer: typeof FeatureProjectStorageWriter.Service = {
    commit: (_: string, input: unknown) => Effect.gen(function* () {
      const { principal } = yield* FeatureServiceInvocation;
      const request = (() => {
        try { const request = decodeCommit(input); request.changes.forEach(c => c.type === 'put' && decodeRecord(c.value)); return request; }
        catch { return undefined; }
      })();
      if (!request) return yield* new FeatureProjectStorageError({ reason: 'invalid-record' });
      assert.ok('taskId' in principal);
      const receiptKey = JSON.stringify([principal.taskId, request.mutationId]);
      const receipt = state.receipts.get(receiptKey);
      if (receipt) return receipt.hash === JSON.stringify(request.changes) ? { revision: receipt.revision, replayed: true }
        : yield* new FeatureProjectStorageError({ reason: 'replay-conflict' });
      if (request.expectedRevision !== state.revision) return yield* new FeatureProjectStorageError({ reason: 'conflict' });
      for (const change of request.changes) {
        if (change.type === 'put') state.records.set(change.key, clone(change.value));
        else if (change.type === 'delete') state.records.delete(change.key);
        else state.records.clear();
      }
      state.revision += 1;
      state.commits += 1;
      state.receipts.set(receiptKey, { hash: JSON.stringify(request.changes), revision: state.revision });
      if (state.loseResponse) {
        state.loseResponse = false;
        return yield* new FeatureProjectStorageError({ reason: 'storage' });
      }
      return { revision: state.revision, replayed: false };
    }),
  };
  const run = <A>(effect: Effect.Effect<A, AdoptionError | FeatureProjectStorageError, Services>,
    invocation: { scope?: object; principal?: object } = {}) => Effect.runPromise(effect.pipe(
    Effect.provideService(FeatureProjectStorage, reader),
    Effect.provideService(FeatureProjectStorageWriter, writer),
    Effect.provideService(FeatureServiceInvocation, {
      scope: { type: 'project', environmentId, projectId }, principal: { taskId: 'task-1', commandId: 'command-1' },
      pluginId: 'tracedecay', consumerPluginId: 'tracedecay', ...invocation,
    } as Invocation),
    Effect.match({ onFailure: error => ({ error, ok: undefined }), onSuccess: ok => ({ ok, error: undefined }) }),
  ));
  return { state, run };
}
const refusal = ({ error }: { error: AdoptionError | FeatureProjectStorageError | undefined }) => error && { tag: error._tag, reason: error.reason, ...('path' in error && error.path ? { path: error.path } : {}) };

test('adopts the whole snapshot in one commit and reads back the exact immutable wire object', async () => {
  const { state, run } = host();
  assert.deepEqual((await run(readAdoption(snapshot()))).ok, null);
  assert.deepEqual((await run(adoptProject(snapshot()))).ok, { revision: 1, replayed: false });
  assert.equal(state.commits, 1);
  const { ok: copy } = await run(readAdoption(snapshot()));
  assert.deepEqual(copy, snapshot());
  assert.ok(copy);
  assert.ok(Object.isFrozen(copy) && Object.isFrozen(copy.history[0]));
  assert.throws(() => { Object.assign(copy.facts[0]!, { content: 'changed' }); });
});

test('review exposes counts and a digest, and a later edit or missing review prevents publication', async () => {
  const { state, run } = host();
  const input = snapshot();
  const { ok: review } = await run(reviewAdoption(input));
  assert.ok(review);
  assert.deepEqual(review.counts, { facts: 3, history: 11, commands: 2, deliveries: 1, views: 2, summaries: 2 });
  assert.match(review.digest, /^[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(review).includes('Content of'), false);
  const commitWithoutDigest = commitAdoption as (input: unknown) => ReturnType<typeof commitAdoption>;
  assert.equal((await run(commitWithoutDigest(input))).error?.reason, 'review-changed');
  input.facts[1]!.trust = 0.75;
  assert.equal((await run(commitAdoption(input, review.digest))).error?.reason, 'review-changed');
  assert.equal(state.commits, 0);
  const task = { scope: { type: 'thread', projectId, environmentId, threadId: 'thread-1' } };
  assert.deepEqual((await run(adoptProject(input), task)).ok, { revision: 1, replayed: false });
  assert.deepEqual((await run(readAdoption(input))).ok, input);
});

test('an exact retry from any task is harmless and a different snapshot never replaces the first', async () => {
  const { state, run } = host();
  await run(adoptProject(snapshot()));
  assert.deepEqual((await run(adoptProject(snapshot()))).ok, { revision: 1, replayed: true });
  const other = { principal: { taskId: 'task-2', commandId: 'command-2' } };
  assert.deepEqual((await run(adoptProject(snapshot()), other)).ok, { revision: 1, replayed: true });
  const changed = snapshot();
  changed.facts[1]!.trust = 0.9;
  assert.deepEqual(refusal(await run(adoptProject(changed), other)), { tag: 'AdoptionError', reason: 'different-snapshot' });
  assert.equal(state.commits, 1);
  assert.deepEqual((await run(readAdoption(snapshot()))).ok, snapshot());
  assert.equal((await run(readAdoption(changed))).error?.reason, 'different-snapshot');
});

test('an explicit forget after the copy fences off the entire earlier snapshot', async () => {
  const { state, run } = host();
  await run(adoptProject(snapshot()));
  const current = snapshot();
  Object.assign(current.facts[1]!, { status: 'forgotten', revision: 2, content: null,
    entities_json: '[]', tags_json: '[]', sources_json: '[]', forgotten_at: '2026-01-09T00:00:00.000Z' });
  for (const row of current.history.filter(row => row.fact_id === 'fact-b'))
    Object.assign(row, { content: null, sources_json: '[]', reason: null });
  current.history[10]!.reason = null;
  current.history.push(event(12, 'fact-b', 2, 'forgotten', { content: null, sources_json: '[]' }));
  const items: { contentRemoved?: boolean; context: { environmentId: string; projectId: string;
      selections: { revision: number }[] } }[] = JSON.parse(current.deliveries[0]!.items_json);
  items[1]!.contentRemoved = true;
  current.deliveries[0]!.items_json = JSON.stringify(items);
  assert.equal((await run(readAdoption(current))).error?.reason, 'different-snapshot');
  assert.equal((await run(adoptProject(current))).error?.reason, 'different-snapshot');
  assert.equal(state.commits, 1);
});

test('a lost commit response converges on retry without a second publication', async () => {
  const { state, run } = host();
  state.loseResponse = true;
  assert.equal((await run(adoptProject(snapshot()))).error?.reason, 'storage');
  assert.deepEqual((await run(adoptProject(snapshot()))).ok, { revision: 1, replayed: true });
  assert.equal(state.commits, 1);
  assert.deepEqual((await run(readAdoption(snapshot()))).ok, snapshot());
});

const refusals: [string, (input: FixtureSnapshot) => void, string, string][] = [
  ['an unscrubbed body of a forgotten revision', s => { s.history[7]!.content = 'secret'; }, 'unscrubbed', 'history[7]'],
  ['a forgotten revision citation', s => { s.history[8]!.sources_json = JSON.stringify([message]); }, 'unscrubbed', 'history[8]'],
  ['a curator rationale that reviewed a forgotten fact', s => { s.history[9]!.reason = 'quoted secret'; }, 'unscrubbed', 'history[9].reason'],
  ['a forgotten fact body', s => { s.facts[2]!.content = 'secret'; }, 'unscrubbed', 'facts[2]'],
  ['a saved fact with a forgotten history event', s => {
    s.history[2]!.event = 'forgotten';
  }, 'unscrubbed', 'history[2]'],
  ['a delivery context in a different environment', s => {
    const items: { contentRemoved?: boolean; context: { environmentId: string; projectId: string;
      selections: { revision: number }[] } }[] = JSON.parse(s.deliveries[0]!.items_json);
    items[1]!.context.environmentId = 'elsewhere';
    s.deliveries[0]!.items_json = JSON.stringify(items);
  }, 'scope-mismatch', 'deliveries[0].items_json'],
  ['a delivery from a future fact revision', s => {
    const items: { contentRemoved?: boolean; context: { environmentId: string; projectId: string;
      selections: { revision: number }[] } }[] = JSON.parse(s.deliveries[0]!.items_json);
    items[1]!.context.selections[0]!.revision = 2;
    s.deliveries[0]!.items_json = JSON.stringify(items);
  }, 'dangling-reference', 'deliveries[0].items_json'],
  ['delivered text', s => {
    s.deliveries[0]!.items_json = JSON.stringify([item('context-2', 'fact-b', { text: 'excerpt' })]);
  }, 'unscrubbed', 'deliveries[0].items_json'],
  ['a delivery of a forgotten fact without its removal mark', s => {
    s.deliveries[0]!.items_json = JSON.stringify([item('context-1', 'fact-c')]);
  }, 'unscrubbed', 'deliveries[0].items_json'],
  ['generated summary prose', s => {
    const payload: { statements: { text?: string }[] } = JSON.parse(s.summaries[0]!.payload_json);
    payload.statements[0]!.text = 'Generated prose.';
    s.summaries[0]!.payload_json = JSON.stringify(payload);
  }, 'unscrubbed', 'summaries[0].payload_json'],
  ['a history row for a missing fact', s => { s.history[0]!.fact_id = 'fact-z'; }, 'dangling-reference', 'history[0].fact_id'],
  ['a review of a missing fact', s => { s.history[10]!.reviewed_fact_ids_json = '["fact-z"]'; }, 'dangling-reference', 'history[10].reviewed_fact_ids_json'],
  ['a view of a missing fact', s => { s.views[1]!.fact_id = 'fact-z'; }, 'dangling-reference', 'views[1].fact_id'],
  ['a non-reciprocal supersession', s => { s.facts[0]!.superseded_by_id = null; }, 'dangling-reference', 'facts[1].supersedes_id'],
  ['cyclic supersession', s => {
    s.facts[1]!.superseded_by_id = 'fact-a';
    s.facts[0]!.supersedes_id = 'fact-b';
  }, 'invalid-snapshot', 'facts'],
  ['a missing final history revision', s => { s.history.splice(8, 1); }, 'invalid-snapshot', 'history'],
  ['a cycle in summary lineage', s => {
    s.summaries[0] = summary(summaryId('1'), [
      { kind: 'summary', threadId: 'thread-1', summaryId: summaryId('2') },
    ], [summaryId('2')]);
  }, 'invalid-snapshot', 'summaries'],
  ['a delivery of a missing fact', s => {
    s.deliveries[0]!.items_json = JSON.stringify([item('context-2', 'fact-z')]);
  }, 'dangling-reference', 'deliveries[0].items_json'],
  ['a citation outside the summary sources', s => {
    s.summaries[0] = summary(summaryId('1'), [range], [message.messageId]);
  }, 'dangling-reference', 'summaries[0].payload_json'],
  ['two distinct source digests sharing one citation key', s => {
    s.summaries[0] = summary(summaryId('1'), [message, { ...message, digest: hex('b') }], [message.messageId]);
  }, 'invalid-snapshot', 'summaries[0].payload_json'],
  ['a leaf ref to a different thread', s => {
    s.summaries[0] = summary(summaryId('1'), [{ ...message, threadId: 'another-thread' }], [message.messageId]);
  }, 'invalid-snapshot', 'summaries[0].payload_json'],
  ['a source range past the end', s => {
    const bad = { ...range, range: { start: 8, end: 20, total: 19 } };
    s.summaries[0] = summary(summaryId('1'), [bad], [conversationSummarySourceKey(bad as ConversationSummarySourceRef)]);
  }, 'invalid-snapshot', 'summaries[0].payload_json'],
  ['an unrecognized search receipt with plaintext', s => {
    s.commands[1]!.search_json = JSON.stringify({ ...receipt, query: 'plaintext' });
  }, 'invalid-snapshot', 'commands[1].search_json'],
  ['a ranking referencing a foreign fact', s => {
    const score = { holographic: 1, lexical: 1, tokenOverlap: 1, temporalDecay: 1, reinforcement: 1, trust: 1, combined: 1 };
    s.commands[1]!.search_json = JSON.stringify({ ...receipt, ranking: {
      coverage: 'complete', matches: [{ factId: 'missing', revision: 1, score }],
    } });
  }, 'dangling-reference', 'commands[1].search_json'],
  ['a row from another project', s => { s.views[0]!.project_id = 'project-2'; }, 'scope-mismatch', 'views[0].project_id'],
  ['a delivery context from another project', s => {
    const items: { contentRemoved?: boolean; context: { environmentId: string; projectId: string;
      selections: { revision: number }[] } }[] = JSON.parse(s.deliveries[0]!.items_json);
    items[1]!.context.projectId = 'project-2';
    s.deliveries[0]!.items_json = JSON.stringify(items);
  }, 'scope-mismatch', 'deliveries[0].items_json'],
  ['an envelope for another environment', s => { s.environmentId = 'environment-2'; }, 'scope-mismatch', 'snapshot'],
  ['an unknown column', s => { s.views[0]!.extra = 1; }, 'invalid-snapshot', 'snapshot'],
  ['a missing table', s => { Reflect.deleteProperty(s, 'commands'); }, 'invalid-snapshot', 'snapshot'],
  ['an unknown format', s => { s.format = 't3-project-adoption-v2'; }, 'invalid-snapshot', 'snapshot'],
  ['unordered rows', s => { s.history.reverse(); }, 'invalid-snapshot', 'history[1]'],
  ['a duplicate key', s => { s.views[1]!.fact_id = 'fact-a'; }, 'invalid-snapshot', 'views[1]'],
  ['a history revision after the fact revision', s => { s.history[5]!.revision = 2; }, 'invalid-snapshot', 'history[5].revision'],
  ['invalid JSON in a column', s => { s.commands[1]!.search_json = '{'; }, 'invalid-snapshot', 'commands[1].search_json'],
  ['a single record over the record limit', s => { s.facts[1]!.content = 'x'.repeat(70_000); }, 'oversized', 'facts'],
  ['a snapshot over the commit limit', s => {
    for (let i = 0; i < 1400; i++) s.commands.push({ command_id: `command-3${String(i).padStart(4, '0')}`,
      project_id: projectId, fact_id: 'fact-a', request_digest: hex('0'), search_json: null, created_at: null });
  }, 'oversized', 'commit'],
];
for (const [name, mutate, reason, path] of refusals) {
  test(`refuses ${name} before mutation`, async () => {
    const { state, run } = host();
    const input = snapshot();
    mutate(input);
    assert.deepEqual(refusal(await run(adoptProject(input))), { tag: 'AdoptionError', reason, path });
    assert.equal(state.revision, 0);
    assert.equal(state.records.size, 0);
  });
}

test('only a host task on the exact project may adopt or inspect', async () => {
  const { state, run } = host();
  for (const invocation of [
    { principal: { memoryOperation: 'recall', requestId: 'request-1' } },
    { principal: { sessionId: 'session-1' } },
    { scope: { type: 'environment', environmentId } },
  ]) {
    assert.equal((await run(adoptProject(snapshot()), invocation)).error?.reason, 'unauthorized');
    assert.equal((await run(readAdoption(snapshot()), invocation)).error?.reason, 'unauthorized');
  }
  const elsewhere = { scope: { type: 'project', environmentId: 'environment-2', projectId } };
  assert.equal((await run(adoptProject(snapshot()), elsewhere)).error?.reason, 'scope-mismatch');
  assert.equal(state.revision, 0);
});

function partRow(records: Map<string, unknown>, key: string, index: number) {
  const record = records.get(key) as StoredRecord | undefined;
  assert.ok(record?.type === 'part');
  const row = record.rows[index];
  assert.ok(row);
  return row;
}

test('the dedicated collection refuses foreign contents and tampered readback', async () => {
  const occupied = host();
  occupied.state.records.set('part/0000', { type: 'part', table: 'views', rows: [] });
  occupied.state.revision = 1;
  assert.equal((await occupied.run(adoptProject(snapshot()))).error?.reason, 'occupied');
  assert.equal((await occupied.run(readAdoption(snapshot()))).error?.reason, 'occupied');

  const tampered: [string, (records: Map<string, unknown>) => void, string][] = [
    ['a missing part', records => records.delete('part/0001'), 'part/'],
    ['an extra part', records => records.set('part/0099', { type: 'part', table: 'views', rows: [] }), 'part/'],
    ['a changed row', records => { partRow(records, 'part/0000', 1).trust = 0.75; }, 'digest'],
    ['a resurrected body', records => { partRow(records, 'part/0001', 8).content = 'secret'; }, 'history[8]'],
  ];
  for (const [, tamper, path] of tampered) {
    const { state, run } = host();
    await run(adoptProject(snapshot()));
    tamper(state.records);
    assert.deepEqual(refusal(await run(readAdoption(snapshot()))), { tag: 'AdoptionError', reason: 'corrupt', path });
    assert.equal((await run(adoptProject(snapshot()))).error?.reason, 'corrupt');
  }
});
