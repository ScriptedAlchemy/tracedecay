import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { FeatureEvidence } from '@t3tools/plugin-api/feature-evidence';
import { FeatureProjectStorage, FeatureProjectStorageWriter } from '@t3tools/plugin-api/feature-project-storage';
import { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import { MinimumLogLevel } from 'effect/References';
import * as SecureRandom from 'effect/crypto/SecureRandom';
import * as SqlClient from 'effect/sql/SqlClient';
import { convertForkAdoption } from '../src/adoption/fromFork.ts';
import { verifyAdoptionLineage } from '../src/adoption/lineage.ts';
import { adoptedDecisions } from '../src/adoption/read.ts';
import { preservedHandoff } from '../src/adoption/schema.ts';
import { adoptionCollection, applyAdoption, applyAdoptionHandoff, reviewAdoption, reviewAdoptionHandoff } from '../src/adoption/store.ts';

const target = { projectId: 'lineage-project', environmentId: 'clean-host' };
const source = { ...target, environmentId: 'fork-host' };
const scope = { type: 'thread', ...target, threadId: 'original-thread' };
const other = { ...scope, threadId: 'foreign-thread' };
const pluginId = 'tracedecay/workspace';
const iso = '2026-12-12T00:00:00.000Z';
const now = DateTime.makeUnsafe(iso);
const sha256 = value => createHash('sha256').update(value).digest('hex');
const row = { threadId: scope.threadId, runId: null, nodeId: null, attachments: [], streaming: false,
  createdAt: now, updatedAt: now };
const ordinary = {
  ...row, id: 'long-message', runId: 'fixture-run', role: 'assistant', createdBy: 'agent', creationSource: 'provider',
  text: 'Private 🧪 operator evidence\r\n' + 'x 🧪 '.repeat(2200),
};
const linked = {
  ...row, id: 'linked-message', role: 'user', createdBy: 'user', creationSource: 'mcp',
  linkedSender: { environmentId: 'delegating-host', threadId: 'parent-thread', title: 'Private sender title',
    fromOriginatingLink: true },
  text: 'Agent assignment fixture.',
};
const command = { id: 'completed-command', threadId: scope.threadId, runId: ordinary.runId, nodeId: null,
  ordinal: 0, type: 'command_execution', status: 'completed', input: 'printf fixture', output: 'tool result 🧪',
  exitCode: 0, providerThreadId: null, providerTurnId: null, nativeItemRef: null, parentItemId: null, title: null,
  startedAt: now, completedAt: now, updatedAt: now };
const commandText = JSON.stringify({ type: command.type, status: command.status, input: command.input,
  output: command.output, exitCode: command.exitCode }, null, 2);
// Generated with the fork's conversationEvidenceText, messageProvenance and messageEvidenceDigestInput.
const ordinaryDigest = '49dd378475c9cea53de31f4673515c7a88b8f4ef782122c3f8f55fcebd57e611';
const linkedDigest = '0870679333f9f88036edbe2462979d74e935d38f0a99afd2261100d155503538';
const ref = (message, digest) => ({ kind: 'message', threadId: scope.threadId, messageId: message.id, digest });
const range = (start, end) => ({ start, end, total: ordinary.text.length });
const boundary = ordinary.text.indexOf('🧪', 5_995);
const left = { ...ref(ordinary, ordinaryDigest), range: range(0, boundary) };
const right = { ...ref(ordinary, ordinaryDigest), range: range(boundary, ordinary.text.length) };
const agent = ref(linked, linkedDigest);
const childRef = summaryId => ({ kind: 'summary', threadId: scope.threadId, summaryId });
const key = source => source.kind === 'summary' ? source.summaryId
  : source.range ? 'range:' + JSON.stringify([source.kind,
      source.kind === 'turn_item' ? 'turn_item:' + source.itemId : source.messageId,
      source.range.start, source.range.end, source.range.total])
    : source.kind === 'turn_item' ? 'turn_item:' + source.itemId : source.messageId;
function summary(sources, scrubbed = false) {
  const summaryId = 'summary:' + sha256(['v2', scope.threadId, ...sources.map(source =>
    source.kind === 'summary' ? key(source) : key(source) + ':' + source.digest)].join('\n'));
  return { project_id: target.projectId, thread_id: scope.threadId, summary_id: summaryId,
    position: iso + '\x01message:long-message\x01000000000000\x0100', created_at: iso,
    payload_json: JSON.stringify({
      id: summaryId, projectId: target.projectId, threadId: scope.threadId, createdAt: iso,
      sources, statements: [{ citations: sources.map(key) }], modelSelection: { model: 'fixture' }, scrubbed,
    }),
  };
}
const body = summary([right, left]);
const sender = summary([agent]);
const parent = summary([childRef(sender.summary_id), childRef(body.summary_id)]);
const forkSnapshot = (summaries = [parent, body, sender]) => {
  const rows = { facts: [], history: [], commands: [], deliveries: [], views: [], summaries };
  const input = JSON.stringify({ format: 't3-project-adoption-v1', ...source, ...rows });
  const counts = Object.fromEntries(Object.entries(rows).map(([key, value]) => [key, value.length]));
  return convertForkAdoption(input, { source, target, revision: 8, sha256: sha256(input), counts });
};
const hostOptions = { skip: !process.env.T3_ROOT && 'Set T3_ROOT to the clean T3 checkout.', timeout: 60_000 };

async function host(t) {
  const dir = await mkdtemp(join(tmpdir(), 'adoption-lineage-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const app = resolve(process.env.T3_ROOT, 'apps/server');
  const require = createRequire(join(app, 'package.json'));
  const load = module => import(pathToFileURL(join(app, 'src', module + '.ts')));
  const platform = module => import(pathToFileURL(require.resolve('@effect/platform-node/' + module)));
  const [Sqlite, Project, Projection, Storage, Evidence, Events, Identity, NodeServices, NodeCrypto] =
    await Promise.all([
      load('persistence/Sqlite'), load('orchestration-v2/ProjectStore'), load('orchestration-v2/ProjectionStore'),
      load('plugins/FeatureProjectStorageStore'), load('plugins/FeatureEvidenceHost'),
      load('persistence/OrchestrationEventStore'), load('environment/ServerEnvironment'),
      platform('NodeServices'), platform('NodeCrypto'),
    ]);
  const layer = Layer.merge(Storage.layer, Evidence.layer).pipe(
    Layer.provideMerge(Layer.mergeAll(Project.layer, Projection.layer, Events.layer)),
    Layer.provide(Layer.succeed(Identity.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(target.environmentId),
    })),
    Layer.provideMerge(Sqlite.layerFromPath(join(dir, 'host.sqlite'))),
  );
  const run = program => Effect.runPromise(program.pipe(
    Effect.provide(layer), Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest,
      SecureRandom.layerWebCrypto)), Effect.provideService(MinimumLogLevel, 'None'), Effect.scoped,
  ));
  const completedRun = {
    id: ordinary.runId, threadId: scope.threadId, ordinal: 1, providerInstanceId: 'codex',
    modelSelection: { instanceId: 'codex', model: 'fixture' }, providerThreadId: null, userMessageId: linked.id,
    rootNodeId: null, activeAttemptId: null, status: 'completed', requestedAt: now, startedAt: now,
    completedAt: now, checkpointId: null, contextHandoffId: null,
  };
  let sequence = 0;
  const commit = (type, payload, threadId = payload.threadId ?? payload.id) => Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const events = yield* Events.OrchestrationEventStore;
    const projections = yield* Projection.ProjectionStoreV2;
    const event = { id: 'event-' + (++sequence), threadId, type, occurredAt: now, payload };
    const stored = yield* sql.withTransaction(Effect.gen(function* () {
      const result = yield* events.appendAgentEvents({ events: [event] });
      yield* projections.apply(event);
      return result;
    }));
    yield* events.publishCommitted(stored);
  });
  await run(Effect.gen(function* () {
    const events = yield* Events.OrchestrationEventStore;
    const projects = yield* Project.ProjectStoreV2;
    const { projectId } = target;
    yield* projects.apply(yield* events.appendProjectEvent({
      eventId: 'created-project', aggregateKind: 'project', aggregateId: projectId, commandId: null,
      causationEventId: null, correlationId: null, metadata: {}, occurredAt: iso, type: 'project.created',
      payload: { projectId, title: 'Fixture', workspaceRoot: dir, defaultModelSelection: null,
        scripts: [], createdAt: iso, updatedAt: iso },
    }));
    for (const { threadId } of [scope, other]) {
      yield* commit('thread.created', {
        id: threadId, projectId, title: 'Fixture', createdBy: 'user', creationSource: 'web',
        modelSelection: { instanceId: 'codex', model: 'fixture' }, providerInstanceId: 'codex',
        runtimeMode: 'approval-required', interactionMode: 'default', branch: null, worktreePath: null,
        issues: [], pullRequests: [], activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null, createdAt: now, updatedAt: now, archivedAt: null, deletedAt: null,
        settledOverride: null, settledAt: null, lastVisitedAt: null,
      });
    }
    yield* commit('run.created', completedRun);
    yield* commit('message.updated', ordinary);
    yield* commit('message.updated', linked);
    yield* commit('turn-item.updated', command);
  }));
  let current = true;
  const invoke = (program, { taskScope = scope, evidenceScope = taskScope, principal, wrap } = {}) =>
    run(Effect.gen(function* () {
      const isCurrent = Effect.sync(() => current);
      const auth = principal ?? { taskId: 'lineage-task', commandId: 'lineage-command' };
      const storage = (yield* Storage.FeatureProjectStorageStore).bind({
        pluginId, environmentId: target.environmentId, collections: [adoptionCollection], isCurrent: () => true,
      });
      const evidence = (yield* Evidence.FeatureEvidenceHost).bind({ scope: evidenceScope, version: '3', isCurrent });
      return yield* program.pipe(
        Effect.provideService(FeatureProjectStorage, storage.reader),
        Effect.provideService(FeatureProjectStorageWriter, storage.writer),
        Effect.provideService(FeatureServiceInvocation, { scope: taskScope, principal: auth, pluginId,
          consumerPluginId: pluginId }),
        Effect.provideService(Storage.ProjectStorageTask, { projectId: target.projectId, ...auth, isCurrent, claimCommit: () => () => {} }),
        Effect.provideService(FeatureEvidence, wrap?.(evidence) ?? evidence),
      );
    }));
  const put = value => invoke(applyAdoption(value.json, value.review.digest));
  return { invoke, put, update: payload => run(commit('message.updated', payload)),
    updateItem: payload => run(commit('turn-item.updated', payload)),
    updateRun: (status, startedAt = now) => run(commit('run.updated', { ...completedRun, status, startedAt })),
    revoke: () => { current = false; } };
}

const verify = (id = parent.summary_id) => verifyAdoptionLineage(target, id);

test('expands an adopted fork rollup in source order with canonical UTF-16 ranges and no source prose',
  hostOptions, async t => {
    const db = await host(t);
    const snapshot = await Effect.runPromise(forkSnapshot());
    await db.put(snapshot);
    const verified = await db.invoke(verify());
    assert.deepEqual(verified, {
      summaryId: parent.summary_id, revision: 8, adoptionDigest: snapshot.review.digest,
      evidenceRevision: verified.evidenceRevision,
      sources: [
        { messageId: linked.id, digest: linkedDigest },
        { messageId: ordinary.id, digest: ordinaryDigest, range: right.range },
        { messageId: ordinary.id, digest: ordinaryDigest, range: left.range },
      ],
    });
    assert.match(verified.evidenceRevision, /\S/);
    assert.doesNotMatch(JSON.stringify(verified), /Private|operator evidence|Agent assignment/);
    await assert.rejects(db.invoke(verify(), { principal: { sessionId: 'session' } }), { reason: 'unauthorized' });
    await assert.rejects(db.invoke(verify(), { taskScope: other }), { reason: 'scope-mismatch' });
    await assert.rejects(db.invoke(verify(), {
      taskScope: { ...scope, projectId: 'foreign-project' },
    }), { reason: 'scope-mismatch' });
    await assert.rejects(db.invoke(verify(), { evidenceScope: other }), { reason: 'invalid-scope' });
  });

test('rejects changed text or provenance, foreign or missing records, and revoked evidence', hostOptions, async t => {
  const db = await host(t);
  await assert.rejects(db.invoke(verify()), { reason: 'not-found' });
  await db.put(await Effect.runPromise(forkSnapshot()));
  await assert.rejects(db.invoke(verify('unknown')), { reason: 'not-found' });
  await db.update({ ...linked, linkedSender: { ...linked.linkedSender, title: 'Changed sender' } });
  await assert.rejects(db.invoke(verify()), { reason: 'stale' });
  await db.update(linked);
  await db.update({ ...ordinary, text: ordinary.text.replace('evidence', 'receipt') });
  await assert.rejects(db.invoke(verify()), { reason: 'stale' });
  await db.update({ ...ordinary, threadId: other.threadId });
  await assert.rejects(db.invoke(verify()), { reason: 'not-found' });
  await db.update(ordinary);
  await db.updateRun('rolled_back');
  await assert.rejects(db.invoke(verify()), { reason: 'stale' });
  await db.updateRun('completed');
  await assert.rejects(db.invoke(verify(), { wrap: evidence => ({
    ...evidence, readRecord: query => evidence.readRecord(query).pipe(
      Effect.tap(part => query.id === ordinary.id && part.completeness === 'complete'
        ? Effect.promise(() => db.update({ ...ordinary, text: 'Updated during verification.' })) : Effect.void),
    ),
  }) }), { reason: 'stale' });
  await db.update(ordinary);
  await assert.rejects(db.invoke(verify(), { wrap: evidence => ({
    ...evidence, readRecord: query => evidence.readRecord(query).pipe(
      Effect.tap(part => Effect.sync(() => {
        if (query.id === ordinary.id && part.completeness === 'complete') db.revoke();
      })),
    ),
  }) }), { reason: 'stale' });
});

test('adopted lineage follows T3 input visibility across cancellation and excludes workflow scripts',
  hostOptions, async t => {
    const db = await host(t);
    await db.put(await Effect.runPromise(forkSnapshot()));
    const input = { ...linked, runId: ordinary.runId };
    await db.update(input);
    const check = () => db.invoke(verify(sender.summary_id));
    for (const status of ['queued', 'cancelled']) {
      await db.updateRun(status, null);
      await assert.rejects(check(), { reason: 'stale' });
    }
    await db.updateRun('cancelled', now);
    assert.deepEqual((await check()).sources, [{ messageId: linked.id, digest: linkedDigest }]);
    // The old digest cannot attest to the server's extra guest attribution.
    await db.update({ ...input, context: { version: 1, records: [],
      guest: { guestMessageId: 'guest-message', name: 'Guest', text: input.text } } });
    await assert.rejects(check(), { reason: 'stale' });
    await db.update({ ...input, workflowScript: true });
    await assert.rejects(check(), { reason: 'stale' });
    await db.update({ ...input, idleCompaction: 'beforeCacheExpires' });
    await assert.rejects(check(), { reason: 'stale' });
  });

test('verifies a mixed leaf with a canonical command citation and refuses changed, withheld, and rolled back tools',
  hostOptions, async t => {
    const db = await host(t);
    const tool = { kind: 'turn_item', threadId: scope.threadId, itemId: command.id,
      digest: sha256(commandText), range: { start: 0, end: 35, total: commandText.length } };
    const leaf = summary([right, tool, left]);
    const rollup = summary([childRef(leaf.summary_id)]);
    await db.put(await Effect.runPromise(forkSnapshot([rollup, leaf])));
    const check = () => db.invoke(verify(rollup.summary_id));
    assert.deepEqual((await check()).sources, [
      { messageId: ordinary.id, digest: ordinaryDigest, range: right.range },
      { itemId: command.id, digest: tool.digest, range: tool.range },
      { messageId: ordinary.id, digest: ordinaryDigest, range: left.range },
    ]);
    await db.updateItem({ ...command, output: 'changed tool result' });
    await assert.rejects(check(), { reason: 'stale' });
    await db.updateItem({ ...command, output: '[redacted]' });
    await assert.rejects(check(), { reason: 'invalid-input' });
    await db.updateItem({ ...command, outputOmitted: true });
    await assert.rejects(check(), { reason: 'invalid-input' });
    await db.updateItem({ ...command, toolNonExecutionKind: 'declined' });
    await assert.rejects(check(), { reason: 'invalid-input' });
    await db.updateItem({ ...command, deferredWork: { cursor: 'next', itemCount: 2, lastOrdinal: 1 } });
    await assert.rejects(check(), { reason: 'invalid-input' });
    await db.updateItem(command);
    await db.updateRun('rolled_back');
    await assert.rejects(check(), { reason: 'stale' });
  });

test('rejects partial, scrubbed, unsupported and retracted lineage', hostOptions, async t => {
  const db = await host(t);
  const split = summary([{ ...left, range: range(0, 9) }]);
  const scrubbed = summary([right, agent], true);
  const scrubbedParent = summary([childRef(scrubbed.summary_id)]);
  const unbounded = summary([ref(ordinary, ordinaryDigest)]);
  const wrongRun = summary([{ ...left, range: range(10, 20), runId: 'another-run' }]);
  const tool = summary([{ kind: 'turn_item', threadId: scope.threadId, itemId: 'tool', digest: 'a'.repeat(64) }]);
  const unavailable = summary([childRef(tool.summary_id)]);
  const layers = [summary([left]), summary([right])];
  for (let depth = 0; depth < 7; depth++) {
    const refs = layers.slice(-2).map(row => childRef(row.summary_id));
    layers.push(summary(refs), summary(refs.toReversed()));
  }
  const snapshot = await Effect.runPromise(forkSnapshot([
    ...layers, parent, body, sender, split, scrubbed, scrubbedParent, unbounded, wrongRun, tool, unavailable,
  ]));
  assert.ok(JSON.parse(snapshot.json).payload.summaries.some(row => row.id === unavailable.summary_id));
  await db.put(snapshot);
  for (const row of [split, scrubbedParent, unbounded, layers.at(-1)]) {
    await assert.rejects(db.invoke(verify(row.summary_id)), { reason: 'invalid-input' }, row.summary_id);
  }
  await assert.rejects(db.invoke(verify(wrongRun.summary_id)), { reason: 'stale' });
  await assert.rejects(db.invoke(verify(unavailable.summary_id)), { reason: 'not-found' });
  await assert.rejects(db.invoke(verify(), { wrap: evidence => ({
    ...evidence, readRecord: query => evidence.readRecord(query).pipe(Effect.map(part =>
      query.id === ordinary.id ? { ...part, completeness: 'complete', nextOffset: null } : part)),
  }) }), { reason: 'invalid-input' });
  const cyclic = JSON.parse(snapshot.json);
  cyclic.payload.summaries.at(-1).sources = [{ kind: 'summary', summaryId: cyclic.payload.summaries.at(-1).id }];
  await assert.rejects(Effect.runPromise(reviewAdoption(JSON.stringify(cyclic))), { reason: 'invalid-export' });
  const json = JSON.stringify({ format: 'tracedecay-project-adoption-v1', source, target, revision: 9,
    payload: { type: 'retraction' } });
  const retraction = { json, review: await Effect.runPromise(reviewAdoption(json)) };
  await assert.rejects(db.invoke(verify(), { wrap: evidence => ({
    ...evidence, readRecord: query => evidence.readRecord(query).pipe(
      Effect.tap(part => query.id === ordinary.id && part.completeness === 'complete'
        ? Effect.promise(() => db.put(retraction)) : Effect.void),
    ),
  }) }), { reason: 'retracted' });
  await assert.rejects(db.invoke(verify()), { reason: 'retracted' });
});

test('adopted recall drops in-flight results when evidence changes or the snapshot is retracted', hostOptions, async t => {
  const db = await host(t);
  const envelope = { format: 'tracedecay-project-adoption-v1', source, target, revision: 8 };
  const value = { ...envelope, payload: { type: 'snapshot', counts: { facts: 1, summaries: 0 }, summaries: [], facts: [{
    status: 'saved', id: 'fact', revision: 1, content: 'Private decision.', sources: [{
      projectId: source.projectId, threadId: scope.threadId, messageId: linked.id, digest: linkedDigest,
    }],
  }] } };
  const json = JSON.stringify(value);
  const review = await Effect.runPromise(reviewAdoption(json));
  await db.put({ json, review });
  const handoff = JSON.stringify(preservedHandoff({ digest: review.digest, export: value }));
  const approval = await Effect.runPromise(reviewAdoptionHandoff(handoff));
  await db.invoke(applyAdoptionHandoff(handoff, approval.digest));
  const principal = { sessionId: 'reader' };
  const search = { query: 'decision', limit: 1 };
  const selected = { digest: review.digest, index: 0 };
  const read = (recall, intervene) => db.invoke(adoptedDecisions.handle({ recall }), { principal, wrap: evidence => ({
    ...evidence, readRecord: query => evidence.readRecord(query).pipe(
      Effect.tap(() => intervene ? Effect.promise(intervene) : Effect.void)),
  }) });
  assert.equal((await read(search)).matches.length, 1);
  assert.equal((await read(selected)).content, 'Private decision.');
  assert.deepEqual(await read(search, () => db.update({ ...linked, text: 'Changed mid-read.' })), { state: 'unavailable' });
  await db.update(linked);
  const remove = JSON.stringify({ ...envelope, revision: 9, payload: { type: 'retraction' } });
  const retraction = await Effect.runPromise(reviewAdoption(remove));
  assert.deepEqual(await read(selected, () => db.put({ json: remove, review: retraction })),
    { state: 'retracted', revision: 9, digest: retraction.digest, collectionRevision: 3 });
});
