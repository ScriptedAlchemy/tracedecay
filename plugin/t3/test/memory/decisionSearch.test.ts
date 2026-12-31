import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from '@rstest/core';
import { pathToFileURL } from 'node:url';
import { PluginOperationJson } from '@t3tools/contracts';
import { FeatureEvidence, FeatureEvidenceError } from '@t3tools/plugin-api/feature-evidence';
import {
  FeatureProjectStorage, FeatureProjectStorageError, type FeatureProjectStorageWriter,
} from '@t3tools/plugin-api/feature-project-storage';
import { FeatureDomainReadError, FeatureInvocation } from '@t3tools/plugin-api/feature-server';
import { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as Layer from 'effect/Layer';
import * as Result from 'effect/Result';
import { MinimumLogLevel } from 'effect/References';
import * as Schema from 'effect/Schema';
import * as SecureRandom from 'effect/crypto/SecureRandom';
import * as SqlClient from 'effect/sql/SqlClient';
import * as TestClock from 'effect/testing/TestClock';
import { createReader } from '../../engine.ts';
import { decisionSearch, readDecisions } from '../../src/decisionSearch.ts';
import { Decision, decisions } from '../../src/impact.ts';
import { knowledge } from '../../src/impactHost.ts';
import { type ranked, score as nativeScore } from '../../src/decisionSearchDefinition.ts';
import { identity } from '../../src/schema.ts';
import { nativeAddon } from '../engineResources.mjs';

const year = 365 * 86_400_000;
const ranks = Schema.decodeUnknownSync(Schema.Array(nativeScore),
  { onExcessProperty: 'error' });

test('native memory ranking needs no source checkout for an admitted project or linked thread', async t => {
  const reader = createReader({ projectId: 'fixture' }, nativeAddon);
  t.onTestFinished(() => reader.close());
  const input = { memoryRank: {
    query: 'sqlite', tokens: ['sqlite'], now: year + 1000,
    candidates: [{
      content: 'sqlite', entities: ['sqlite'], trust: 1, updatedAt: 1000, retrievalCount: 0, fts: 1, jaccard: 1,
    }],
  } };
  const [score] = ranks(await reader.query(null, input));
  assert.ok(score);
  assert.equal(score.scoreMillionths, 500_000);
  assert.equal(score.decay, 0.5);
  assert.deepEqual(await reader.query('/absent/linked-checkout', input), [score]);
  reader.close();
  assert.deepEqual(await reader.query('/absent/linked-checkout', input), { state: 'unavailable', cause: 'internal', retryable: false });
});

const scope = { environmentId: 'paired', projectId: 'project', threadId: 'reading-thread' };
const workspace = {
  scope, revision: 'r1', workspaceRoot: '/project', worktreePath: '/linked', cwd: '/linked',
  projectDeleted: false, threadDeleted: false, projectArchived: false, threadArchived: false,
};
const path = 'src/cache.ts';
const now = Date.parse('2026-09-01T00:00:00Z');
const note = 'Keep tenant keys isolated.';
const decodeInput = Schema.decodeUnknownSync(readDecisions.input);
const encodeOutput = Schema.encodeSync(readDecisions.output);
const frame = Schema.decodeUnknownSync(PluginOperationJson);

type Saved = { key: string; value: typeof Decision.Type; schemaVersion: number };
// What the read returns, as far as these tests read it. Unavailable replies are only compared whole.
type Reply = {
  state: string; mode: string; projectRevision: number; coverage: string; scanned: number; more: boolean;
  next: unknown; decisions: (typeof ranked.Type)[];
};
type Query = { prefix?: string; limit: number; cursor?: { revision: number; afterKey: string } };
type Cursor = {
  pluginId: string; collectionId: string; environmentId: string; projectId: string; revision: number;
  afterKey: string | undefined; prefix: string;
};
type Store = {
  records: Saved[]; revision: number; reads?: string[]; lists?: Query[];
  beforeList?: (query: Query) => Effect.Effect<void>; mapCursor?: (cursor: Cursor) => Cursor;
};
type Rank = {
  now: number;
  candidates: { content: string; entities: readonly string[]; retrievalCount: number; trust: number }[];
};
type Worker = (worker: string, resource: string, input: { memoryRank: Rank }) => Effect.Effect<unknown, unknown>;
type Search = {
  records?: Saved[]; revision?: number; serviceScope?: object; readWorkspace?: Effect.Effect<unknown>;
  queryProjectWorker?: Worker | undefined; storageError?: FeatureProjectStorageError; store?: Store;
  readWorkspaceWithRepositories?: Effect.Effect<unknown>;
};
type Input = Record<string, unknown> & { path?: string };

function found<Value>(value: Value | undefined): Value {
  assert.ok(value !== undefined);
  return value;
}
// A host service double with only the members these paths call.
const partial = <Service>(members: object) => members as Service;

const [remembered, retracted] = knowledge.commands;
assert.ok(remembered && 'decideValidated' in remembered);
assert.ok(retracted && 'decideValidated' in retracted);
// The functions below keep these narrowed bindings.
const rememberCommand = remembered;
const retractCommand = retracted;
const validationInput = (input: object) => input as Parameters<typeof rememberCommand.decideValidated>[0];

function saved(revision: number, overrides: object = {}, at: number = now): Saved {
  const command = {
    path, note, projectRevision: revision - 1, worktree: 'a'.repeat(64), digest: 'b'.repeat(64), ...overrides,
  };
  const plan = Result.getOrThrow(rememberCommand.decideValidated(validationInput({
    command, snapshot: { scope: { ...scope, threadId: 'author' } }, logicalTime: new Date(at).toISOString(),
  })));
  const change = plan.projectWrites?.[0]?.changes[0];
  assert.ok(change?.type === 'put');
  return { key: change.key, value: change.value as typeof Decision.Type, schemaVersion: 1 };
}

// Pages the stored order like the host: a cursor names one collection revision and a later one conflicts.
function search(input: Input, {
  records = [saved(1)], revision = records.length, serviceScope = { type: 'thread', ...scope },
  readWorkspace = Effect.succeed(workspace), queryProjectWorker, storageError, store = { records, revision },
  readWorkspaceWithRepositories,
}: Search = {}) {
  const program = decisionSearch.handle(decodeInput(input)).pipe(
    Effect.provideService(FeatureInvocation, partial<typeof FeatureInvocation.Service>({ scope, queryProjectWorker })),
    Effect.provideService(FeatureServiceInvocation, partial<typeof FeatureServiceInvocation.Service>(
      { scope: serviceScope })),
    Effect.provideService(FeatureEvidence, partial<typeof FeatureEvidence.Service>({
      readWorkspace, ...(readWorkspaceWithRepositories && { readWorkspaceWithRepositories }),
    })),
    Effect.provideService(FeatureProjectStorage, partial<typeof FeatureProjectStorage.Service>({
      read: (collection: string, key: string) => Effect.gen(function* () {
        assert.equal(collection, 'decisions');
        if (storageError) return yield* storageError;
        store.reads?.push(key);
        return { revision: store.revision, record: store.records.find(record => record.key === key) ?? null };
      }),
      list: (collection: string, query: Query) => Effect.gen(function* () {
        assert.equal(collection, 'decisions');
        assert.deepEqual((yield* FeatureServiceInvocation).scope, { type: 'thread', ...scope });
        const prefix = input.path ? input.path.length + '/' + input.path + '/' : '';
        assert.equal(query.prefix ?? '', prefix);
        assert.ok(query.limit > 0 && query.limit <= 64);
        if (storageError) return yield* storageError;
        store.lists?.push(query);
        yield* store.beforeList?.(query) ?? Effect.void;
        if (query.cursor && query.cursor.revision !== store.revision)
          return yield* new FeatureProjectStorageError({ reason: 'conflict' });
        const remaining = [...store.records].sort((a, b) => Buffer.compare(Buffer.from(a.key), Buffer.from(b.key)))
          .filter(record => !query.cursor || Buffer.compare(Buffer.from(record.key), Buffer.from(query.cursor.afterKey)) > 0);
        const page = remaining.slice(0, query.limit);
        const complete = page.length === remaining.length;
        const nextCursor = {
          pluginId: identity.pluginId, collectionId: collection, environmentId: scope.environmentId,
          projectId: scope.projectId, revision: store.revision, afterKey: page.at(-1)?.key, prefix,
        };
        return { revision: store.revision, records: page, complete,
          ...(!complete && { nextCursor: store.mapCursor?.(nextCursor) ?? nextCursor }) };
      }),
    })),
    Effect.map(result => {
      const reply = result as Parameters<typeof encodeOutput>[0];
      assert.deepEqual(frame(encodeOutput(reply)), reply);
      return result as Reply;
    }),
  );
  // The doubles satisfy what this read requires; the declared services name more.
  return program as Effect.Effect<Reply, unknown>;
}

const run = (...args: Parameters<typeof search>) => Effect.runPromise(TestClock.setTime(now).pipe(
  Effect.andThen(search(...args)), Effect.provide(TestClock.layer()),
));
const noWorker = () => assert.fail('unexpected native call');

test('the thread read only accepts a bounded text query, exact relative path and result limit', () => {
  assert.equal(decisionSearch.definition, readDecisions);
  const toolInput = Schema.toEncoded(readDecisions.input);
  assert.equal(Schema.toJsonSchemaDocument(toolInput).schema.type, 'object');
  assert.equal(Schema.is(toolInput)({ query: 'cache', vectors: [1] }), false);
  assert.deepEqual([readDecisions.localId, readDecisions.version, readDecisions.access, readDecisions.scope],
    ['decision-search', '1', 'read', 'thread']);
  for (const value of [
    { path: '/outside' }, { path: '../secret' }, { query: '' }, { query: '   ' }, { query: '???' },
    { query: '界'.repeat(1366) }, { query: Array.from({ length: 65 }, (_, i) => 'term' + i).join(' ') },
    { limit: 0 }, { limit: 1.5 }, { limit: 17 }, { query: null }, { tokens: ['cache'] }, { candidates: [] },
    { projectId: 'foreign' }, { query: 'cache', vectors: [1] }, { environmentId: 'elsewhere' },
  ]) assert.throws(() => decodeInput(value));
});

test('paired reads list project decisions in revision order without a worker or a freshness claim', async () => {
  const older = saved(1);
  const newer = saved(2, { path: 'src/new.ts', note: 'New note' });
  const first = await run({ limit: 1, page: true }, { records: [older, newer], queryProjectWorker: noWorker });
  assert.deepEqual(first.decisions, [{ ...newer.value, source: 'unavailable' }]);
  assert.deepEqual([first.scanned, first.coverage, first.more], [1, 'partial', true]);
  const second = await run({ limit: 1, cursor: first.next }, { records: [older, newer], queryProjectWorker: noWorker });
  assert.deepEqual(second.decisions, [{ ...older.value, source: 'unavailable' }]);
  assert.equal(second.next, null);
  assert.deepEqual(await run({ path }, { records: [older], revision: 2 }), {
    state: 'ready', mode: 'list', projectRevision: 2, coverage: 'complete', scanned: 1, more: false, next: null,
    decisions: [{ ...older.value, source: 'unavailable' }],
  });
});

test('with checkout access each citation is compared with the checkout it names, as impact compares it', async () => {
  // The engine names each repository's checkout by its root.
  const [api, web] = ['api', 'web'].map(id => createHash('sha256').update(`/plain-folder/${id}`).digest('hex'));
  const matching = saved(1, { worktree: api });
  const foreign = saved(2, { worktree: 'c'.repeat(64) });
  const missing = saved(3, { path: 'src/gone.ts', worktree: api });
  const repositories = ['api', 'web'].map(id => ({ id, name: id, root: `/plain-folder/${id}` }));
  const access = Effect.succeed({ ...workspace, cwd: '/plain-folder', worktreePath: '/plain-folder', repositories });
  let apiDigest = 'b'.repeat(64);
  const asked: unknown[] = [];
  const queryProjectWorker = ((_worker: string, _resource: string, input: { citedFiles: string[] }, id?: string) => {
    asked.push([id, input.citedFiles]);
    const held = id === 'api' ? { worktree: api, digest: apiDigest } : { worktree: web, digest: 'e'.repeat(64) };
    return Effect.succeed({ state: 'cited-files', worktree: held.worktree, files: input.citedFiles
      .filter(file => file === path).map(file => ({ path: file, digest: held.digest })) });
  }) as unknown as Worker;
  const sources = async () => (await run({ limit: 16 }, {
    records: [matching, foreign, missing], queryProjectWorker, readWorkspaceWithRepositories: access,
  })).decisions.map(row => [row.revision, row.source]);
  assert.deepEqual(await sources(), [[3, 'unavailable'], [2, 'other-worktree'], [1, 'matching']]);
  // Each citation is checked only in the checkout it names. One that names no listed checkout goes to the thread's own.
  assert.deepEqual(asked, [['api', ['src/gone.ts', path]], [undefined, [path]]]);
  apiDigest = 'f'.repeat(64);
  assert.deepEqual(await sources(), [[3, 'unavailable'], [2, 'other-worktree'], [1, 'changed']]);
});

const byKey = (a: Saved, b: Saved) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0;

test('exact reads bypass scan limits and sparse searches retain a bounded continuation', async () => {
  // Keys order revisions newest first, so revision 1 is the last stored record.
  const records = Array.from({ length: 150 }, (_, i) =>
    saved(i + 1, i ? { note: 'Filler ' + i } : { note: 'Late tenant rule.' })).sort(byKey);
  const last = found(records.at(-1));
  assert.equal(last.value.revision, 1);
  const store = { records, revision: 150, lists: [] as Query[], reads: [] as string[] };
  const reopened = await run({ path, revision: 1, limit: 1 }, { store, queryProjectWorker: noWorker });
  assert.deepEqual(reopened.decisions, [{ ...last.value, source: 'unavailable' }]);
  assert.deepEqual([reopened.scanned, reopened.coverage, reopened.more], [1, 'complete', false]);
  assert.equal(store.lists.length, 0);
  assert.deepEqual(store.reads, [last.key, last.key]);

  const ranked = await run({ query: 'late tenant', page: true }, { store, queryProjectWorker: (_w, _r, { memoryRank }) => {
    assert.deepEqual(memoryRank.candidates.map(candidate => candidate.content), ['Late tenant rule.']);
    return Effect.succeed([{ rawCosine: 1, holographic: 1, decay: 1, reinforcement: 1, score: 1, scoreMillionths: 1_000_000 }]);
  } });
  assert.deepEqual(ranked.decisions.map(row => row.revision), [1]);
  assert.deepEqual([ranked.scanned, ranked.coverage], [150, 'complete']);
  const pages = store.lists.filter(query => query.limit === 64);
  assert.equal(pages.length, 3);
  assert.deepEqual(pages.slice(1).map(query => query.cursor?.revision), [150, 150]);

  const many = Array.from({ length: 1030 }, (_, i) =>
    saved(i + 1, { note: i ? 'Filler ' + i : 'Needle.' })).sort(byKey);
  const bounded = await run({ query: 'needle', page: true }, { records: many, queryProjectWorker: noWorker });
  assert.deepEqual([bounded.scanned, bounded.coverage, bounded.more], [1024, 'partial', true]);
  assert.deepEqual(bounded.decisions, []);
  const continued = await run({ query: 'needle', cursor: bounded.next }, { records: many,
    queryProjectWorker: () => Effect.succeed([{ rawCosine: 1, holographic: 1, decay: 1,
      reinforcement: 1, score: 1, scoreMillionths: 1_000_000 }]),
  });
  assert.deepEqual(continued.decisions.map(row => row.revision), [1]);
  assert.equal(continued.next, null);
  const exact = await run({ path, revision: 1 }, { records: many, queryProjectWorker: noWorker });
  assert.deepEqual([exact.scanned, exact.decisions[0]?.revision], [1, 1]);
});

test('a revision change between pages conflicts instead of mixing two collection versions', async () => {
  const records = Array.from({ length: 70 }, (_, i) => saved(i + 1)).sort(byKey);
  const store: Store = { records, revision: 70, beforeList: query => Effect.sync(() => {
    if (!query.cursor) return;
    store.records = records.slice(1);
    store.revision = 71;
  }) };
  for (const input of [{ query: 'absent' }, { query: 'tenant', revision: 1 }, { revision: 1 },
    { query: 'absent', page: true }, { query: 'tenant', revision: 1, page: true }, { revision: 1, page: true }]) {
    Object.assign(store, { records, revision: 70 });
    await assert.rejects(run(input, { store, queryProjectWorker: noWorker }),
      (error: unknown) => error instanceof FeatureProjectStorageError && error.reason === 'conflict');
  }
});

test('recall and palette scans reject continuations that skip records or change revision', async () => {
  const records = Array.from({ length: 70 }, (_, i) => saved(i + 1)).sort(byKey);
  const skipped: NonNullable<Store['mapCursor']>[] = [
    cursor => ({ ...cursor, afterKey: found(records.at(-1)).key }),
    cursor => ({ ...cursor, revision: 71 }),
  ];
  for (const mapCursor of skipped) {
    for (const input of [{ query: 'absent' }, { query: 'absent', page: true }]) {
      await assert.rejects(run(input, { store: { records, revision: 70, mapCursor }, queryProjectWorker: noWorker }),
        (error: unknown) => error instanceof FeatureProjectStorageError && error.reason === 'invalid-record');
    }
  }
});

test('ranked pages return every matching decision once without losing lower-ranked matches', async () => {
  const records = Array.from({ length: 200 }, (_, i) =>
    saved(i + 1, { note: i === 7 ? 'tenant tenant tenant keys' : 'tenant ' + i })).sort(byKey);
  let ranked = 0;
  const contents = new Set();
  const valid = { rawCosine: 1, holographic: 1, decay: 1, reinforcement: 1, score: 0.5, scoreMillionths: 500_000 };
  const queryProjectWorker: Worker = (_w, _r, { memoryRank }) => {
    assert.ok(memoryRank.candidates.length <= 16);
    ranked += memoryRank.candidates.length;
    for (const candidate of memoryRank.candidates) contents.add(candidate.content);
    return Effect.succeed(memoryRank.candidates.map(() => valid));
  };
  const seen: number[] = [];
  let cursor: unknown;
  do {
    const result = await run({ query: 'tenant keys', limit: 16, page: true, ...(cursor ? { cursor } : {}) }, { records, queryProjectWorker });
    assert.equal(result.more, result.next !== null);
    seen.push(...result.decisions.map(row => row.revision));
    cursor = result.next;
  } while (cursor);
  assert.equal(ranked, records.length);
  assert.deepEqual(seen, records.map(row => row.value.revision));
  assert.ok(contents.has('tenant tenant tenant keys'));
});

test('ranking covers at most 128 lexical matches and reports the rest as partial', async () => {
  const records = Array.from({ length: 200 }, (_, i) =>
    saved(i + 1, { note: i === 7 ? 'tenant tenant tenant keys' : 'tenant ' + i }));
  let ranked = 0;
  const contents = new Set();
  const valid = { rawCosine: 1, holographic: 1, decay: 1, reinforcement: 1, score: 0.5, scoreMillionths: 500_000 };
  const result = await run({ query: 'tenant keys', limit: 16 }, { records, queryProjectWorker: (_w, _r, { memoryRank }) => {
    ranked += memoryRank.candidates.length;
    for (const candidate of memoryRank.candidates) contents.add(candidate.content);
    return Effect.succeed(memoryRank.candidates.map(() => valid));
  } });
  assert.equal(ranked, 128);
  assert.deepEqual([result.scanned, result.coverage, result.more], [200, 'partial', true]);
  assert.ok(contents.has('tenant tenant tenant keys'));
  assert.equal(result.decisions.length, 16);
});


test('a palette result reopens only the selected revision within the current scan', async () => {
  const records = Array.from({ length: 20 }, (_, i) => saved(i + 1));
  const result = await run({ revision: 1, limit: 1 }, { records, queryProjectWorker: noWorker });
  assert.deepEqual(result.decisions, [{ ...found(records[0]).value, source: 'unavailable' }]);
  assert.equal(result.scanned, 20);
  const removed = await run({ revision: 1, limit: 1 }, { records: records.slice(1), revision: 21 });
  assert.deepEqual(removed.decisions, []);
  for (const revision of [0, -1, 1.1, '1']) assert.throws(() => decodeInput({ revision }));
});

function native(t: TestContext, check: (rank: Rank) => void = () => {}): Worker {
  const reader = createReader({ projectId: scope.projectId }, nativeAddon);
  t.onTestFinished(() => reader.close());
  return (worker, resource, input) => {
    assert.deepEqual([worker, resource], ['project', 'engine']);
    frame({ id: Number.MAX_SAFE_INTEGER, worktreePath: workspace.worktreePath, input });
    assert.equal(input.memoryRank.now, now);
    check(input.memoryRank);
    return Effect.promise(() => reader.query(workspace.worktreePath, input));
  };
}

test('matching ranks the saved notes natively and preserves their citations and decay', async t => {
  const old = saved(2, {}, now - year);
  const fresh = saved(1);
  const unrelated = saved(3, { note: 'Use red paint.' });
  const result = await run({ path, query: 'Tenant keys' }, {
    records: [unrelated, old, fresh],
    queryProjectWorker: native(t, ({ candidates }) => {
      assert.equal(candidates.length, 2);
      for (const candidate of candidates) {
        assert.equal(candidate.content, note);
        assert.deepEqual(candidate.entities, [path]);
        assert.equal(candidate.retrievalCount, 0);
        assert.equal(candidate.trust, 1);
      }
    }),
  });
  assert.equal(result.state, 'ready');
  assert.equal(result.mode, 'ranked');
  assert.equal(result.scanned, 3);
  assert.equal(result.coverage, 'complete');
  assert.deepEqual(result.decisions.map(({ scoreMillionths, decay, ...cited }) => cited), [
    { ...fresh.value, source: 'unavailable' }, { ...old.value, source: 'unavailable' },
  ]);
  const [first, second] = result.decisions;
  assert.ok(first && second);
  assert.deepEqual([first.decay, second.decay], [1, 0.5]);
  assert.ok(first.scoreMillionths > second.scoreMillionths && second.scoreMillionths > 0);
  assert.ok(Math.abs(first.scoreMillionths - second.scoreMillionths * 2) <= 1);
  const unmatched = await run({ query: 'absent' }, { queryProjectWorker: noWorker });
  assert.deepEqual(unmatched, {
    state: 'ready', mode: 'ranked', projectRevision: 1, coverage: 'complete', scanned: 1, more: false, next: null, decisions: [],
  });
});

test('escaped content respects worker and output frames without dropping continuation matches', async t => {
  const records = Array.from({ length: 40 }, (_, index) =>
    saved(index + 1, { note: 'tenant ' + '\u0001'.repeat(761) }, index === 39 ? now : now - year));
  let seen = 0;
  const queryProjectWorker = native(t, ({ candidates }) => {
    assert.ok(candidates.length <= 32);
    seen += candidates.length;
  });
  const result = await run({ query: 'tenant', limit: 16, page: true }, { records, queryProjectWorker });
  const received = [...result.decisions];
  for (let cursor = result.next; cursor;) {
    const next = await run({ query: 'tenant', limit: 16, cursor }, { records, queryProjectWorker });
    received.push(...next.decisions);
    cursor = next.next;
  }
  assert.equal(seen, records.length);
  assert.deepEqual(received.map(row => row.revision), records.map(row => row.value.revision).reverse());
  assert.equal(result.decisions[0]?.revision, 40);
  assert.equal(result.decisions[0]?.decay, 1);
  assert.ok(result.decisions.length > 0 && result.decisions.length < 16);
  assert.equal(result.coverage, 'partial');
  assert.equal(result.more, true);
});

test('corrupt records and storage failures never reach native ranking', async () => {
  const record = saved(1);
  for (const records of [
    [saved(0)], [saved(2)], [saved(1, { path: 'other.ts' })], [saved(1, { digest: 'bad' })],
    [{ ...record, schemaVersion: 2 }], [{ ...record, key: 'wrong' }], [record, record],
    [{ ...record, value: { ...record.value, authoredAt: 'invalid' } }],
    [{ ...record, value: { ...record.value, authoredAt: '2026-02-30T12:00:00Z' } }],
    [{ ...record, value: { ...record.value, threadId: null } }],
  ]) {
    await assert.rejects(run({ path, query: 'tenant' }, { records, revision: 1, queryProjectWorker: noWorker }),
      (error: unknown) => error instanceof FeatureProjectStorageError && error.reason === 'invalid-record');
  }
  const storageError = new FeatureProjectStorageError({ reason: 'unavailable' });
  await assert.rejects(run({}, { storageError }), (error: unknown) => error === storageError);
});

test('scope checks refuse unrelated storage, archived threads and changes before delivery', async () => {
  const denied = (error: unknown) => error instanceof FeatureEvidenceError && error.reason === 'invalid-scope';
  for (const field of ['threadId', 'environmentId', 'projectId']) {
    await assert.rejects(run({}, { serviceScope: { type: 'thread', ...scope, [field]: 'other' } }), denied);
    await assert.rejects(run({}, {
      readWorkspace: Effect.succeed({ ...workspace, scope: { ...scope, [field]: 'other' } }),
    }), denied);
  }
  await assert.rejects(run({}, { readWorkspace: Effect.succeed({ ...workspace, threadArchived: true }) }), denied);
  for (const change of [{ revision: 'r2' }, { projectDeleted: true }, { worktreePath: '/other', cwd: '/other' }]) {
    let current = workspace;
    await assert.rejects(run({ query: 'tenant' }, {
      readWorkspace: Effect.sync(() => current),
      queryProjectWorker: () => {
        current = { ...workspace, ...change };
        return Effect.succeed({ state: 'unavailable' });
      },
    }), (error: unknown) => error instanceof FeatureEvidenceError && error.reason === 'stale');
  }
});

test('absent, failed and malformed rank replies never disclose unranked decisions', async () => {
  const valid = { rawCosine: 1, holographic: 1, decay: 1, reinforcement: 1, score: 0.5, scoreMillionths: 500_000 };
  const unavailable = { state: 'unavailable', mode: 'ranked' };
  for (const queryProjectWorker of [
    undefined,
    () => Effect.fail(new FeatureDomainReadError({ reason: 'unavailable' })),
    ...[{ state: 'unavailable' }, [], [valid, valid], [{ ...valid, decay: 0 }], [{ ...valid, rawCosine: 1.9 }],
      [{ ...valid, decay: 0.25 }],
      [{ ...valid, scoreMillionths: 1 }], [{ ...valid, reinforcement: 1.2 }], [{ ...valid, score: NaN }],
    ].map(answer => () => Effect.succeed(answer)),
  ]) assert.deepEqual(await run({ query: 'tenant' }, { queryProjectWorker }), unavailable);

  const records = Array.from({ length: 33 }, (_, index) =>
    saved(index + 1, { note: 'tenant ' + '\u0001'.repeat(761) }));
  let ranked = 0;
  const result = await run({ query: 'tenant ' + 'x'.repeat(4000), limit: 16 }, { records, queryProjectWorker: (_worker, _resource, { memoryRank }) => {
    if (ranked) return Effect.fail(new FeatureDomainReadError({ reason: 'unavailable' }));
    ranked += memoryRank.candidates.length;
    return Effect.succeed(memoryRank.candidates.map(() => valid));
  } });
  assert.ok(ranked > 0 && ranked <= 32);
  assert.deepEqual(result, unavailable);
});

test('a decision retracted while native ranking is paused never reaches the caller', async () => {
  const target = saved(1);
  const store = { records: [target], revision: 1 };
  const valid = { rawCosine: 1, holographic: 1, decay: 1, reinforcement: 1, score: 1, scoreMillionths: 1_000_000 };
  let resume: () => void = () => assert.fail('nothing is paused');
  const paused = new Promise<void>(resolve => { resume = resolve; });
  let ranking: () => void = () => assert.fail('ranking cannot be observed');
  const started = new Promise<void>(resolve => { ranking = resolve; });
  const pending = run({ query: 'tenant' }, { store, queryProjectWorker: () => {
    ranking();
    return Effect.promise(() => paused).pipe(Effect.as([valid]));
  } });
  await started;
  const write = found(Result.getOrThrow(retractCommand.decideValidated(validationInput({
    command: { path, revision: 1, projectRevision: store.revision }, allocatedIds: ['retraction-job'],
  }))).projectWrites?.[0]);
  assert.equal(write.expectedRevision, store.revision);
  store.records = store.records.filter(record =>
    !write.changes.some(change => change.type === 'delete' && change.key === record.key));
  store.revision++;
  assert.deepEqual(store.records, []);
  resume();
  await assert.rejects(pending, (error: unknown) => error instanceof FeatureProjectStorageError && error.reason === 'conflict');

  let current = workspace;
  await assert.rejects(run({ query: 'tenant' }, { readWorkspace: Effect.sync(() => current), queryProjectWorker: () => {
    current = { ...workspace, worktreePath: '/moved', cwd: '/moved' };
    return Effect.succeed([valid]);
  } }), (error: unknown) => error instanceof FeatureEvidenceError && error.reason === 'stale');
});

test('the final workspace observation cannot hide a concurrent collection retraction', async () => {
  const store = { records: [saved(1)], revision: 1 };
  let reads = 0;
  await assert.rejects(run({}, { store, readWorkspace: Effect.sync(() => {
    if (++reads === 2) Object.assign(store, { records: [], revision: 2 });
    return workspace;
  }) }), (error: unknown) => error instanceof FeatureProjectStorageError && error.reason === 'conflict');
  assert.equal(reads, 2);
});

test('closing the invocation scope interrupts ranking and runs the worker finalizer', async () => {
  let interrupted = false;
  const queryProjectWorker = () => Effect.never.pipe(
    Effect.onInterrupt(() => Effect.sync(() => { interrupted = true; })),
  );
  const pending = await Effect.runPromise(search({ query: 'tenant' }, { queryProjectWorker }).pipe(
    Effect.forkScoped({ startImmediately: true }), Effect.scoped,
  ));
  assert.ok(Exit.hasInterrupts(await Effect.runPromise(Fiber.await(pending))));
  assert.equal(interrupted, true);
});

// The dirty T3 host: SQLite project storage pins each cursor to one collection revision.
const hostOptions = { timeout: 60_000 };

type Binding = { reader: typeof FeatureProjectStorage.Service; writer: typeof FeatureProjectStorageWriter.Service };
type Reader = typeof FeatureProjectStorage.Service;
type List = (reader: Reader) => Reader['list'];
type Changes = Parameters<typeof FeatureProjectStorageWriter.Service['commit']>[1]['changes'];

async function storageHost(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'decision-search-'));
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  assert.ok(process.env.T3_ROOT);
  const app = resolve(process.env.T3_ROOT, 'apps/server');
  const require = createRequire(join(app, 'package.json'));
  const load = (module: string) => import(pathToFileURL(join(app, 'src', module + '.ts')).href);
  const platform = (module: string) => import(pathToFileURL(require.resolve('@effect/platform-node/' + module)).href);
  const [Sqlite, Project, Projection, Storage, Events, NodeServices, NodeCrypto] = await Promise.all([
    load('persistence/Sqlite'), load('orchestration-v2/ProjectStore'), load('orchestration-v2/ProjectionStore'),
    load('plugins/FeatureProjectStorageStore'), load('persistence/OrchestrationEventStore'),
    platform('NodeServices'), platform('NodeCrypto'),
  ]);
  const layer = Storage.layer.pipe(
    Layer.provideMerge(Layer.mergeAll(Project.layer, Projection.layer, Events.layer)),
    Layer.provideMerge(Sqlite.layerFromPath(join(dir, 'host.sqlite'))),
  );
  // The T3 layers are untyped here; together they satisfy what each program requires.
  const exec = <A, E, R>(program: Effect.Effect<A, E, R>) => Effect.runPromise(program.pipe(
    Effect.provide(layer), Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest,
      SecureRandom.layerWebCrypto)), Effect.provideService(MinimumLogLevel, 'None'), Effect.scoped,
  ) as Effect.Effect<A, E>);
  const iso = new Date(now).toISOString();
  await exec(Effect.gen(function* () {
    const events = yield* Events.OrchestrationEventStore;
    yield* (yield* Project.ProjectStoreV2).apply(yield* events.appendProjectEvent({
      eventId: 'created-project', aggregateKind: 'project', aggregateId: scope.projectId, commandId: null,
      causationEventId: null, correlationId: null, metadata: {}, occurredAt: iso, type: 'project.created',
      payload: { projectId: scope.projectId, title: 'Decisions', workspaceRoot: dir, defaultModelSelection: null,
        scripts: [], createdAt: iso, updatedAt: iso },
    }));
    const at = DateTime.makeUnsafe(iso);
    const event = { id: 'created-thread', threadId: scope.threadId, type: 'thread.created', occurredAt: at, payload: {
      id: scope.threadId, projectId: scope.projectId, title: 'Reader', createdBy: 'user', creationSource: 'web',
      modelSelection: { instanceId: 'codex', model: 'fixture' }, providerInstanceId: 'codex',
      runtimeMode: 'approval-required', interactionMode: 'default', branch: null, worktreePath: null,
      issues: [], pullRequests: [], activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: scope.threadId },
      forkedFrom: null, createdAt: at, updatedAt: at, archivedAt: null, deletedAt: null,
      settledOverride: null, settledAt: null, lastVisitedAt: null,
    } };
    const sql = yield* SqlClient.SqlClient;
    const stored = yield* sql.withTransaction(Effect.gen(function* () {
      const result = yield* events.appendAgentEvents({ events: [event] });
      yield* (yield* Projection.ProjectionStoreV2).apply(event);
      return result;
    }));
    yield* events.publishCommitted(stored);
  }));
  const pluginId = 'tracedecay/workspace';
  const principal = { taskId: 'decision-task', commandId: 'decision-command' };
  const bound = <A, E, R>(program: (binding: Binding) => Effect.Effect<A, E, R>) => exec(Effect.gen(function* () {
    const binding: Binding = (yield* Storage.FeatureProjectStorageStore).bind({
      pluginId, environmentId: scope.environmentId, isCurrent: () => true,
      collections: [{ declaration: decisions, schema: Decision, migrations: [] }],
    });
    return yield* program(binding).pipe(
      Effect.provideService(FeatureServiceInvocation, partial<typeof FeatureServiceInvocation.Service>(
        { scope: { type: 'thread', ...scope }, principal, pluginId, consumerPluginId: pluginId })),
      Effect.provideService(Storage.ProjectStorageTask, { projectId: scope.projectId, ...principal,
        isCurrent: Effect.succeed(true), claimCommit: () => () => {} }),
    );
  }));
  const commit = (expectedRevision: number, changes: Changes) => bound(binding => binding.writer.commit(decisions.localId, {
    mutationId: 'decision-' + expectedRevision, expectedRevision, changes,
  }));
  return {
    remember: async (revision: number, overrides?: object) => {
      const { key, value } = saved(revision, overrides);
      return commit(revision - 1, [{ type: 'put', key, value }]);
    },
    retract: (projectRevision: number, decisionRevision: number) =>
      commit(projectRevision, [{ type: 'delete', key: saved(decisionRevision).key }]),
    search: (input: Input, { queryProjectWorker, list }: { queryProjectWorker?: Worker; list?: List } = {}) =>
      bound(({ reader }) => TestClock.setTime(now).pipe(
      Effect.andThen(decisionSearch.handle(decodeInput(input))),
      Effect.provideService(FeatureInvocation, partial<typeof FeatureInvocation.Service>({ scope, queryProjectWorker })),
      Effect.provideService(FeatureEvidence, partial<typeof FeatureEvidence.Service>(
        { readWorkspace: Effect.succeed(workspace) })),
      Effect.provideService(FeatureProjectStorage, list ? { ...reader, list: list(reader) } : reader),
      Effect.map(result => {
        const reply = result as Parameters<typeof encodeOutput>[0];
        assert.deepEqual(frame(encodeOutput(reply)), reply);
        return result as Reply;
      }),
      Effect.provide(TestClock.layer()),
    )),
  };
}

test.skipIf(!process.env.T3_ROOT)('the T3 host pages a late decision, conflicts on a write between pages and hides a paused retraction',
  { timeout: hostOptions.timeout }, async t => {
    const host = await storageHost(t);
    // Revision 1 has the largest key of its path, so it is stored after 70 newer decisions.
    await host.remember(1, { note: 'Late tenant boundary rule.' });
    for (let revision = 2; revision <= 71; revision++) await host.remember(revision, { note: 'Filler ' + revision });
    const pages: Parameters<Reader['list']>[1][] = [];
    const counted: List = reader => (collection, query) => {
      pages.push(query);
      return reader.list(collection, query);
    };
    const worker = native(t);
    const ranked = await host.search({ path, query: 'late tenant boundary' }, { queryProjectWorker: worker, list: counted });
    assert.deepEqual(ranked.decisions.map(row => [row.revision, row.note]), [[1, 'Late tenant boundary rule.']]);
    assert.deepEqual([ranked.projectRevision, ranked.scanned, ranked.coverage, ranked.more], [71, 71, 'complete', false]);
    assert.equal(pages.filter(query => query.cursor).length, 1);
    assert.equal(pages.find(query => query.cursor)?.cursor?.revision, 71);
    const reopened = await host.search({ path, revision: 1, limit: 1 });
    assert.deepEqual(reopened.decisions.map(row => row.revision), [1]);

    // A real commit after the first page advances the collection; the host refuses the old cursor.
    let wrote = false;
    await assert.rejects(host.search({ path, query: 'late tenant boundary' }, { queryProjectWorker: noWorker,
      list: (reader: Reader) => (...[collection, query]: Parameters<Reader['list']>) => Effect.gen(function* () {
      if (query.cursor && !wrote) {
        wrote = true;
        yield* Effect.promise(() => host.remember(72, { note: 'Concurrent rule.' }));
      }
      return yield* reader.list(collection, query);
    }) }), { _tag: 'FeatureProjectStorageError', reason: 'conflict' });
    assert.equal(wrote, true);

    // Pause native ranking, retract the only match for real, then let ranking finish.
    let resume: () => void = () => assert.fail('nothing is paused');
    const paused = new Promise<void>(resolve => { resume = resolve; });
    let ranking: () => void = () => assert.fail('ranking cannot be observed');
    const started = new Promise<void>(resolve => { ranking = resolve; });
    const pending = host.search({ path, query: 'late tenant boundary' }, { queryProjectWorker: (...args: Parameters<Worker>) => {
      ranking();
      return Effect.promise(() => paused).pipe(Effect.andThen(worker(...args)));
    } });
    await started;
    assert.deepEqual(await host.retract(72, 1), { revision: 73, replayed: false });
    resume();
    await assert.rejects(pending, { _tag: 'FeatureProjectStorageError', reason: 'conflict' });
    const after = await host.search({ path, query: 'late tenant boundary' }, { queryProjectWorker: noWorker });
    assert.deepEqual([after.projectRevision, after.decisions], [73, []]);
  });
