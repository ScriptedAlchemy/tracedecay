import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  FeatureProjectStorage,
  FeatureProjectStorageError,
  FeatureProjectStorageWriter,
} from '@t3tools/plugin-api/feature-project-storage';
import { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import { MinimumLogLevel } from 'effect/References';
import * as SecureRandom from 'effect/crypto/SecureRandom';
import { maxAdoptionBytes, maxAdoptionRowBytes } from '../src/adoption/limits.ts';
import { adoptionCollection, applyAdoption, readAdoption, reviewAdoption } from '../src/adoption/store.ts';

const projectId = 'example-project';
const source = { environmentId: 'legacy-export', projectId };
const target = { environmentId: 'clean-host', projectId };
const otherTarget = { ...target, projectId: 'other-project' };
const message = { projectId, threadId: 'thread-7', messageId: 'message-24', runId: 'run-2', digest: 'a'.repeat(64) };
const threadScope = { type: 'thread', ...target, threadId: message.threadId };
const fixture = () => structuredClone({
  format: 'tracedecay-project-adoption-v1', source, target, revision: 13,
  payload: {
    type: 'snapshot',
    counts: { facts: 2, summaries: 2 },
    facts: [
      { status: 'saved', id: 'fact-2', revision: 8, content: 'Use an isolated project store.', sources: [message] },
      { status: 'forgotten', id: 'fact-1', revision: 3 },
    ],
    summaries: [
      { id: 'child', threadId: message.threadId, position: '7', scrubbed: true, sources: [
        { kind: 'message', ...message, range: { start: 2, end: 5, total: 8 } },
        { kind: 'message', ...message, range: { start: 0, end: 2, total: 8 } },
      ] },
      { id: 'parent', threadId: message.threadId, position: '7.1', scrubbed: false, sources: [
        { kind: 'message', ...message, messageId: 'message-25' },
        { kind: 'summary', summaryId: 'child' },
      ] },
    ],
  },
});
const retraction = (revision = 14) => ({ ...fixture(), revision, payload: { type: 'retraction' } });
const review = value => Effect.runPromise(reviewAdoption(JSON.stringify(value)));
const approved = async value => applyAdoption(JSON.stringify(value), (await review(value)).digest);

test('review binds both owners, the revision and the ordered references while exposing counts', async () => {
  const snapshot = fixture();
  const receipt = await review(snapshot);
  assert.deepEqual(receipt.counts, { facts: 2, summaries: 2 });
  assert.deepEqual([receipt.source, receipt.target, receipt.revision], [source, target, 13]);
  assert.match(receipt.digest, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(receipt), /isolated project store/);
  const reordered = Object.fromEntries(Object.entries(snapshot).reverse());
  assert.deepEqual(await Effect.runPromise(reviewAdoption(JSON.stringify(reordered, null, 2))), receipt);
  for (const edit of [
    value => { value.source.environmentId = 'elsewhere'; },
    value => { value.target.environmentId = 'other-host'; },
    value => { value.revision++; },
    value => { value.payload.summaries[0].sources.reverse(); },
  ]) {
    const changed = fixture();
    edit(changed);
    assert.notEqual((await review(changed)).digest, receipt.digest);
  }
});

test('review rejects malformed, partial, cross-project and unscrubbed records', async () => {
  await assert.rejects(Effect.runPromise(reviewAdoption('{')), { reason: 'invalid-export' });
  for (const [problem, edit] of [
    ['missing array', value => { delete value.payload.summaries; }],
    ['partial array', value => { value.payload.facts.pop(); }],
    ['duplicate ID', value => { value.payload.facts[1].id = value.payload.facts[0].id; }],
    ['forgotten content', value => { value.payload.facts[1].content = 'erased'; }],
    ['cross-project export', value => { value.target.projectId = 'other-project'; }],
    ['cross-project message', value => { value.payload.facts[0].sources[0].projectId = 'other-project'; }],
    ['dangling summary', value => { value.payload.summaries[1].sources[1].summaryId = 'absent'; }],
    ['cyclic summary', value => { value.payload.summaries[1].sources[1].summaryId = 'parent'; }],
    ['conflicting digests at one summary source location', value => {
      const sources = value.payload.summaries[0].sources;
      sources.push({ ...sources[0], digest: 'b'.repeat(64) });
    }],
    ['invalid range', value => { value.payload.summaries[0].sources[0].range.end = 9; }],
    ['cross-thread summary', value => {
      value.payload.summaries[1].threadId = 'other-thread';
      value.payload.summaries[1].sources[0].threadId = 'other-thread';
    }],
    ['generated summary prose', value => { value.payload.summaries[0].text = 'private'; }],
    ['unsafe revision', value => { value.revision = Number.MAX_SAFE_INTEGER + 1; }],
  ]) {
    const invalid = fixture();
    edit(invalid);
    await assert.rejects(review(invalid), { reason: 'invalid-export' }, problem);
  }
});

test('review bounds the offline JSON in UTF-8 bytes and each row a reader returns', async () => {
  await assert.rejects(Effect.runPromise(reviewAdoption(' '.repeat(maxAdoptionBytes + 1))), { reason: 'oversized' });
  const compact = JSON.stringify(fixture());
  const padding = maxAdoptionBytes - compact.length;
  const padded = compact + 'π'.repeat(padding >> 1) + ' '.repeat(padding & 1);
  assert.equal(Buffer.byteLength(padded), maxAdoptionBytes);
  await assert.rejects(Effect.runPromise(reviewAdoption(padded)), { reason: 'invalid-export' });
  await assert.rejects(Effect.runPromise(reviewAdoption(padded + ' ')), { reason: 'oversized' });
  assert.deepEqual(await Effect.runPromise(reviewAdoption(compact.padEnd(maxAdoptionBytes))), await review(fixture()));
  const multibyte = fixture();
  multibyte.payload.facts[0].content = 'π'.repeat(33_000);
  await assert.rejects(review(multibyte), { reason: 'oversized' });
  const value = fixture();
  const size = Buffer.byteLength(JSON.stringify(value));
  value.payload.facts[0].content = 'x'.repeat(value.payload.facts[0].content.length + 65_536 - size);
  assert.equal(Buffer.byteLength(JSON.stringify(value)), 65_536);
  await assert.rejects(review(value), { reason: 'oversized' });
  const limit = fixture();
  const fact = limit.payload.facts[0];
  fact.content += 'x'.repeat(maxAdoptionRowBytes - Buffer.byteLength(JSON.stringify(fact)));
  assert.equal((await review(limit)).counts.facts, 2);
  fact.content += 'x';
  await assert.rejects(review(limit), { reason: 'oversized' });
  const wide = fixture();
  const [first] = wide.payload.summaries[0].sources;
  wide.payload.summaries[0].sources = Array.from({ length: 400 }, (_, start) =>
    ({ ...first, range: { start, end: start + 1, total: 400 } }));
  await assert.rejects(review(wide), { reason: 'oversized' });
});

test('review accepts one multi-MiB export with 4,000 summaries and facts and checks its counts', async () => {
  const value = fixture();
  const { payload } = value;
  for (let i = 0; i < 4_000; i++) {
    const ref = { ...message, messageId: 'bulk-message-' + i };
    payload.facts.push({ status: 'saved', id: 'bulk-' + i, revision: 1, content: 'Decision ' + i + ' '.repeat(400), sources: [ref] });
    payload.summaries.push({ id: 'bulk-summary-' + i, threadId: message.threadId, position: String(i), scrubbed: false,
      sources: [{ kind: 'message', ...ref }, { kind: 'summary', summaryId: 'child' }] });
  }
  payload.counts = { facts: payload.facts.length, summaries: payload.summaries.length };
  const json = JSON.stringify(value);
  assert.ok(Buffer.byteLength(json) > 2 * 1024 * 1024);
  const started = performance.now();
  const receipt = await Effect.runPromise(reviewAdoption(json));
  const elapsed = performance.now() - started;
  assert.deepEqual(receipt.counts, { facts: 4_002, summaries: 4_002 });
  assert.ok(elapsed < 10_000, 'review took ' + Math.round(elapsed) + ' ms');
  for (const edit of [
    () => { payload.counts.summaries--; },
    () => { payload.counts.summaries++; payload.facts.pop(); },
    () => { payload.counts.facts = payload.facts.length; payload.summaries[4_001].id = payload.summaries[2].id; },
  ]) {
    edit();
    await assert.rejects(review(value), { reason: 'invalid-export' }, edit.toString());
  }
});

const hostOptions = { skip: !process.env.T3_ROOT && 'Set T3_ROOT to the clean T3 checkout.', timeout: 60_000 };
const pluginId = 'tracedecay/workspace';
const collectionId = adoptionCollection.declaration.localId;

async function host(t) {
  const root = await mkdtemp(join(tmpdir(), 'clean-adoption-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = resolve(process.env.T3_ROOT, 'apps/server');
  const require = createRequire(join(app, 'package.json'));
  const load = file => import(pathToFileURL(join(app, 'src', file + '.ts')));
  const platform = name => import(pathToFileURL(require.resolve('@effect/platform-node/' + name)));
  const [Sqlite, Project, Projection, Storage, NodeServices, NodeCrypto] = await Promise.all([
    load('persistence/Sqlite'), load('orchestration-v2/ProjectStore'),
    load('orchestration-v2/ProjectionStore'), load('plugins/FeatureProjectStorageStore'),
    platform('NodeServices'), platform('NodeCrypto'),
  ]);
  const stores = Layer.merge(Project.layer, Projection.layer).pipe(
    Layer.provideMerge(Sqlite.layerFromPath(join(root, 'host.sqlite'))),
  );
  const layer = Storage.layer.pipe(Layer.provideMerge(stores));
  const platformServices = Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest, SecureRandom.layerWebCrypto);
  const run = program => Effect.runPromise(program.pipe(
    Effect.provide(layer), Effect.provide(platformServices),
    Effect.provideService(MinimumLogLevel, 'None'), Effect.scoped,
  ));
  const now = '2026-12-12T00:00:00.000Z';
  await run(Effect.gen(function* () {
    const projects = yield* Project.ProjectStoreV2;
    for (const [index, { projectId: id }] of [target, otherTarget].entries()) {
      yield* projects.apply({
        sequence: index + 1,
        eventId: 'created-' + id,
        aggregateKind: 'project',
        aggregateId: id,
        occurredAt: now,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: 'project.created',
        payload: { projectId: id, title: id, workspaceRoot: join(root, id), defaultModelSelection: null,
          scripts: [], createdAt: now, updatedAt: now },
      });
    }
    const { threadId } = threadScope;
    const timestamp = DateTime.makeUnsafe(now);
    const threads = yield* Projection.ProjectionStoreV2;
    yield* threads.apply({
      id: 'created-' + threadId, type: 'thread.created', threadId, occurredAt: timestamp,
      payload: {
        id: threadId, projectId, title: 'Adoption fixture', createdBy: 'user', creationSource: 'web',
        providerInstanceId: 'codex', modelSelection: { instanceId: 'codex', model: 'default' },
        runtimeMode: 'approval-required', interactionMode: 'default', branch: 'main', worktreePath: null,
        issues: [], pullRequests: [], activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null, createdAt: timestamp, updatedAt: timestamp, archivedAt: null, deletedAt: null,
        settledOverride: null, settledAt: null, lastVisitedAt: null,
      },
    });
  }));
  const binding = Effect.map(Storage.FeatureProjectStorageStore, store => store.bind({
    pluginId,
    environmentId: target.environmentId,
    collections: [adoptionCollection],
    isCurrent: () => true,
  }));
  const within = (binding, program, {
    taskId = 'test', scope = { type: 'project', ...target },
    principal = { taskId, commandId: taskId + '-command' },
    consumerPluginId = pluginId, writer = binding.writer, isCurrent = Effect.succeed(true),
  } = {}) => program.pipe(
    Effect.provideService(FeatureProjectStorage, binding.reader),
    Effect.provideService(FeatureProjectStorageWriter, writer),
    Effect.provideService(FeatureServiceInvocation, { scope, principal, pluginId, consumerPluginId }),
    Effect.provideService(Storage.ProjectStorageTask, {
      projectId: scope.projectId, taskId, commandId: taskId + '-command', isCurrent, claimCommit: () => () => {},
    }),
  );
  const invoke = (program, options) => run(Effect.flatMap(binding, adapter => within(adapter, program, options)));
  return { run, binding, within, invoke };
}

test('the clean host publishes one reviewed snapshot and reopens stable IDs, tombstones and source order', hostOptions, async t => {
  const { invoke, run, binding, within } = await host(t);
  const value = fixture();
  const install = await approved(value);
  const { digest } = await review(value);
  const changed = fixture();
  changed.payload.facts[0].content = 'Changed after review';
  await assert.rejects(invoke(applyAdoption(JSON.stringify(changed), digest)), { reason: 'review-changed' });
  await assert.rejects(invoke(install, { scope: { type: 'project', ...otherTarget } }),
    { reason: 'scope-mismatch' });
  await assert.rejects(invoke(install, { scope: { type: 'project', ...target, environmentId: 'elsewhere' } }),
    { reason: 'scope-mismatch' });
  await assert.rejects(invoke(install, { scope: { ...threadScope, threadId: 'absent' } }),
    { reason: 'unavailable' });
  await assert.rejects(invoke(install, { consumerPluginId: 'other/plugin' }), { reason: 'unauthorized' });
  await assert.rejects(invoke(install, { principal: { sessionId: 'interactive' } }),
    { reason: 'unauthorized' });
  await assert.rejects(invoke(install, { principal: { taskId: 'forged', commandId: 'test-command' } }),
    { reason: 'read-only' });
  assert.equal(await invoke(readAdoption(target)), null);
  await assert.rejects(run(Effect.flatMap(binding, adapter => within(adapter, install, {
    scope: threadScope,
    writer: { commit: (id, commit) => adapter.writer.commit(id, commit).pipe(
      Effect.andThen(Effect.fail(new FeatureProjectStorageError({ reason: 'storage' }))),
    ) },
  }))), { reason: 'storage' });
  assert.deepEqual(await invoke(readAdoption(target)), { collectionRevision: 1, record: { digest, export: value } });
  assert.equal(await invoke(readAdoption(otherTarget), { scope: { type: 'project', ...otherTarget } }), null);
  assert.deepEqual(await invoke(install, { taskId: 'next' }), { collectionRevision: 1, replayed: true });
  await assert.rejects(invoke(await approved(changed)), { reason: 'conflict' });
  changed.source.environmentId = 'different-source';
  await assert.rejects(invoke(await approved(changed)), { reason: 'conflict' });
  assert.deepEqual(await invoke(readAdoption(target)), { collectionRevision: 1, record: { digest, export: value } });
});

test('the clean host rolls back a revoked task and concurrent retries publish once', hostOptions, async t => {
  const { invoke, run, binding, within } = await host(t);
  const install = await approved(fixture());
  let currentChecks = 0;
  await assert.rejects(invoke(install, { isCurrent: Effect.sync(() => ++currentChecks === 1) }),
    { reason: 'stale' });
  assert.equal(await invoke(readAdoption(target)), null);
  const receipts = await run(Effect.flatMap(binding, adapter => Effect.all([
    within(adapter, install, { taskId: 'first' }),
    within(adapter, install, { taskId: 'second' }),
  ], { concurrency: 2 })));
  assert.deepEqual(receipts.map(receipt => receipt.collectionRevision), [1, 1]);
  assert.deepEqual(receipts.map(receipt => receipt.replayed).sort(), [false, true]);
});

test('retraction survives restart and fences both stale imports and a replayed host receipt', hostOptions, async t => {
  const { invoke, run, binding, within } = await host(t);
  const install = await approved(fixture());
  const retract = await approved(retraction());
  const stale = await approved(retraction(13));
  const wrongSource = retraction();
  wrongSource.source.environmentId = 'different-source';
  const wrongRetraction = await approved(wrongSource);
  await assert.rejects(run(Effect.flatMap(binding, adapter => within(adapter, install, {
    writer: { commit: (id, commit) => Effect.gen(function* () {
      assert.deepEqual(yield* adapter.writer.commit(id, commit), { revision: 1, replayed: false });
      assert.equal((yield* Effect.flip(within(adapter, stale))).reason, 'stale-retraction');
      assert.equal((yield* Effect.flip(within(adapter, wrongRetraction))).reason, 'conflict');
      assert.deepEqual(yield* within(adapter, retract, { taskId: 'retract' }),
        { collectionRevision: 2, replayed: false });
      const replay = yield* adapter.writer.commit(id, commit);
      assert.deepEqual(replay, { revision: 1, replayed: true });
      return replay;
    }) },
  }))), { reason: 'retracted' });
  const status = await invoke(readAdoption(target));
  assert.equal(status.collectionRevision, 2);
  assert.deepEqual(status.record.export, retraction());
  assert.doesNotMatch(JSON.stringify(status), /isolated project store/);
  await assert.rejects(invoke(install, { taskId: 'restart' }), { reason: 'retracted' });
  assert.deepEqual(await invoke(retract, { taskId: 'restart' }), { collectionRevision: 2, replayed: true });
});

test('a retraction for an empty project blocks its first import and can win a concurrent publication', hostOptions, async t => {
  const { invoke, run, binding, within } = await host(t);
  const second = fixture();
  second.source.projectId = second.target.projectId = otherTarget.projectId;
  second.payload.facts[0].sources[0].projectId = otherTarget.projectId;
  for (const summary of second.payload.summaries)
    for (const ref of summary.sources)
      if (ref.kind === 'message') ref.projectId = otherTarget.projectId;
  const otherScope = { scope: { type: 'project', ...otherTarget } };
  const preemptive = { ...second, revision: 14, payload: { type: 'retraction' } };
  assert.deepEqual(await invoke(await approved(preemptive), otherScope), { collectionRevision: 1, replayed: false });
  await assert.rejects(invoke(await approved(second), otherScope), { reason: 'retracted' });

  const install = await approved(fixture());
  const retract = await approved(retraction());
  const result = await run(Effect.flatMap(binding, adapter => {
    let firstAttempt = true;
    const commit = (id, change) => Effect.gen(function* () {
      if (firstAttempt) {
        firstAttempt = false;
        yield* within(adapter, install, { taskId: 'install' });
      }
      return yield* adapter.writer.commit(id, change);
    });
    return within(adapter, retract, { writer: { commit } });
  }));
  assert.deepEqual(result, { collectionRevision: 2, replayed: false });
  assert.deepEqual((await invoke(readAdoption(target))).record.export, retraction());
});

test('an occupied collection is neither adopted nor repaired by retraction', hostOptions, async t => {
  const { invoke } = await host(t);
  const value = fixture();
  const { digest } = await review(value);
  const record = { digest, export: value };
  await invoke(Effect.flatMap(FeatureProjectStorageWriter, writer => writer.commit(collectionId, {
    mutationId: 'foreign', expectedRevision: 0, changes: [{ type: 'put', key: 'foreign-record', value: record }],
  })));
  await assert.rejects(invoke(await approved(value)), { reason: 'occupied' });
  await assert.rejects(invoke(await approved(retraction())), { reason: 'occupied' });
  await assert.rejects(invoke(readAdoption(target)), { reason: 'occupied' });
  const page = await invoke(Effect.flatMap(FeatureProjectStorage, storage => storage.list(collectionId, {})));
  assert.equal(page.revision, 1);
  assert.deepEqual(page.records.map(entry => [entry.key, entry.value]), [['foreign-record', record]]);
});
