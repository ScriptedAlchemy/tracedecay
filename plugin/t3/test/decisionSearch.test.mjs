import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { PluginOperationJson } from '@t3tools/contracts';
import { FeatureEvidence, FeatureEvidenceError } from '@t3tools/plugin-api/feature-evidence';
import { FeatureProjectStorage, FeatureProjectStorageError } from '@t3tools/plugin-api/feature-project-storage';
import { FeatureDomainReadError, FeatureInvocation } from '@t3tools/plugin-api/feature-server';
import { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as Schema from 'effect/Schema';
import * as TestClock from 'effect/testing/TestClock';
import { createReader } from '../engine.mjs';
import { decisionSearch, readDecisions } from '../src/decisionSearch.ts';
import { knowledge } from '../src/impactHost.ts';

const addon = resolve(import.meta.dirname, '../../../bazel-bin/crates/tracedecay-engine-node/tracedecay_engine_node.node');
const year = 365 * 86_400_000;

test('native memory ranking needs no source checkout for an admitted project or linked thread', async t => {
  const reader = createReader({ projectId: 'fixture' }, addon);
  t.after(() => reader.close());
  const input = { memoryRank: {
    query: 'sqlite', tokens: ['sqlite'], now: year + 1000,
    candidates: [{
      content: 'sqlite', entities: ['sqlite'], trust: 1, updatedAt: 1000, retrievalCount: 0, fts: 1, jaccard: 1,
    }],
  } };
  const [score] = await reader.query(null, input);
  assert.equal(score.scoreMillionths, 500_000);
  assert.equal(score.decay, 0.5);
  assert.deepEqual(await reader.query('/absent/linked-checkout', input), [score]);
  reader.close();
  assert.deepEqual(await reader.query('/absent/linked-checkout', input), { state: 'unavailable' });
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

function saved(revision, overrides = {}, at = now) {
  const command = {
    path, note, projectRevision: revision - 1, worktree: 'a'.repeat(64), digest: 'b'.repeat(64), ...overrides,
  };
  const plan = knowledge.commands[0].decideValidated({
    command, snapshot: { scope: { ...scope, threadId: 'author' } }, logicalTime: new Date(at).toISOString(),
  }).success;
  const { key, value } = plan.projectWrites[0].changes[0];
  return { key, value, schemaVersion: 1 };
}

function search(input, {
  records = [saved(1)], complete = true, revision = records.length, serviceScope = { type: 'thread', ...scope },
  readWorkspace = Effect.succeed(workspace), queryProjectWorker, storageError,
} = {}) {
  return decisionSearch.handle(decodeInput(input)).pipe(
    Effect.provideService(FeatureInvocation, { scope, queryProjectWorker }),
    Effect.provideService(FeatureServiceInvocation, { scope: serviceScope }),
    Effect.provideService(FeatureEvidence, { readWorkspace }),
    Effect.provideService(FeatureProjectStorage, {
      list: (collection, query) => Effect.gen(function* () {
        assert.equal(collection, 'decisions');
        assert.deepEqual((yield* FeatureServiceInvocation).scope, { type: 'thread', ...scope });
        assert.equal(query.prefix ?? '', input.path ? input.path.length + '/' + input.path + '/' : '');
        assert.ok(query.limit > 0 && query.limit <= 64);
        if (storageError) return yield* storageError;
        return { revision, records, complete };
      }),
    }),
    Effect.map(result => {
      assert.deepEqual(frame(encodeOutput(result)), result);
      return result;
    }),
  );
}

const run = (...args) => Effect.runPromise(TestClock.setTime(now).pipe(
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
  assert.deepEqual(await run({ limit: 1 }, { records: [older, newer], queryProjectWorker: noWorker }), {
    state: 'ready', mode: 'list', projectRevision: 2, coverage: 'partial', scanned: 2, more: true,
    decisions: [{ ...newer.value, source: 'unavailable' }],
  });
  assert.deepEqual(await run({ path }, { records: [older], revision: 2 }), {
    state: 'ready', mode: 'list', projectRevision: 2, coverage: 'complete', scanned: 1, more: false,
    decisions: [{ ...older.value, source: 'unavailable' }],
  });
  const partial = await run({ path }, { complete: false, revision: 12 });
  assert.equal(partial.coverage, 'partial');
  assert.equal(partial.more, true);
});

test('a palette result reopens only the selected revision within the current scan', async () => {
  const records = Array.from({ length: 20 }, (_, i) => saved(i + 1));
  const result = await run({ revision: 1, limit: 1 }, { records, queryProjectWorker: noWorker });
  assert.deepEqual(result.decisions, [{ ...records[0].value, source: 'unavailable' }]);
  assert.equal(result.scanned, 20);
  const removed = await run({ revision: 1, limit: 1 }, { records: records.slice(1), revision: 21 });
  assert.deepEqual(removed.decisions, []);
  for (const revision of [0, -1, 1.1, '1']) assert.throws(() => decodeInput({ revision }));
});

function native(t, check = () => {}) {
  const reader = createReader({ projectId: scope.projectId }, addon);
  t.after(() => reader.close());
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
  assert.deepEqual([first.decay, second.decay], [1, 0.5]);
  assert.ok(first.scoreMillionths > second.scoreMillionths && second.scoreMillionths > 0);
  assert.ok(Math.abs(first.scoreMillionths - second.scoreMillionths * 2) <= 1);
  const unmatched = await run({ query: 'absent' }, { queryProjectWorker: noWorker });
  assert.deepEqual(unmatched, {
    state: 'ready', mode: 'ranked', projectRevision: 1, coverage: 'complete', scanned: 1, more: false, decisions: [],
  });
});

test('escaped content respects worker and output frames and ranks across batches before truncating', async t => {
  const records = Array.from({ length: 40 }, (_, index) =>
    saved(index + 1, { note: 'tenant ' + '\u0001'.repeat(761) }, index === 39 ? now : now - year));
  let seen = 0;
  const result = await run({ query: 'tenant', limit: 16 }, {
    records, queryProjectWorker: native(t, ({ candidates }) => {
      assert.ok(candidates.length <= 32);
      seen += candidates.length;
    }),
  });
  assert.equal(seen, records.length);
  assert.equal(result.decisions[0].revision, 40);
  assert.equal(result.decisions[0].decay, 1);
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
      error => error instanceof FeatureProjectStorageError && error.reason === 'invalid-record');
  }
  const storageError = new FeatureProjectStorageError({ reason: 'unavailable' });
  await assert.rejects(run({}, { storageError }), error => error === storageError);
});

test('scope checks refuse unrelated storage, archived threads and changes before delivery', async () => {
  const denied = error => error instanceof FeatureEvidenceError && error.reason === 'invalid-scope';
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
    }), error => error instanceof FeatureEvidenceError && error.reason === 'stale');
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

  const records = Array.from({ length: 33 }, (_, index) => saved(index + 1));
  let ranked = 0;
  const result = await run({ query: 'tenant' }, { records, queryProjectWorker: (_worker, _resource, { memoryRank }) => {
    if (ranked) return Effect.fail(new FeatureDomainReadError({ reason: 'unavailable' }));
    ranked += memoryRank.candidates.length;
    return Effect.succeed(memoryRank.candidates.map(() => valid));
  } });
  assert.ok(ranked > 0 && ranked <= 32);
  assert.deepEqual(result, unavailable);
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
