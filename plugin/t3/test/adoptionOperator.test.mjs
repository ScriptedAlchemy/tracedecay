import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from '@t3tools/contracts';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import { MinimumLogLevel } from 'effect/References';
import * as Stream from 'effect/Stream';
import * as SecureRandom from 'effect/crypto/SecureRandom';
import { adoptionMaintenanceProtocol, adoptionMaintenanceRelease, createAdoptionMaintenance } from '../src/adoption/operator.ts';
import { reviewAdoption } from '../src/adoption/store.ts';

const now = DateTime.makeUnsafe('2026-12-12T00:00:00.000Z');
const iso = DateTime.formatIso(now);
const target = { environmentId: 'disposable-host', projectId: 'adopted-project' };
const source = { ...target, environmentId: 'fork-host' };
const scope = { ...target, threadId: 'maintenance-thread' };
const other = { ...target, projectId: 'unrelated-project', threadId: 'unrelated-thread' };
const sibling = { ...scope, threadId: 'sibling-thread' };
const text = 'Canonical source text only.';
const content = 'Imported private decision only.';
const message = { id: 'canonical-message', threadId: scope.threadId, runId: null, nodeId: null,
  role: 'assistant', createdBy: 'agent', creationSource: 'provider', text, attachments: [], streaming: false,
  createdAt: now, updatedAt: now };
const fixture = { format: 'tracedecay-project-adoption-v1', source, target, revision: 10, payload: {
  type: 'snapshot', counts: { facts: 1, summaries: 1 },
  facts: [{ status: 'saved', id: 'decision', revision: 2, content, sources: [] }],
  summaries: [{ id: 'summary', threadId: scope.threadId, position: '1', scrubbed: false, sources: [{
    kind: 'message', projectId: target.projectId, threadId: scope.threadId, messageId: message.id,
    digest: createHash('sha256').update(text).digest('hex'),
  }] }],
} };
const approve = async (value = fixture) => {
  const json = JSON.stringify(value);
  return { action: 'apply', json, approvalDigest: (await Effect.runPromise(reviewAdoption(json))).digest };
};

async function host(t) {
  const root = await mkdtemp(join(tmpdir(), 'adoption-operator-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = resolve(process.env.T3_ROOT, 'apps/server');
  const require = createRequire(join(app, 'package.json'));
  const load = name => import(pathToFileURL(join(app, 'src', name + '.ts')));
  const platform = name => import(pathToFileURL(require.resolve('@effect/platform-node/' + name)));
  const [Sqlite, Sink, Runtime, Domain, Worker, Subscriptions, Identity, Outbox, NodeServices, NodeCrypto] = await Promise.all([
    load('persistence/Sqlite'), load('orchestration-v2/EventSink'), load('plugins/FeatureRuntime'), load('plugins/DomainCommit'),
    load('orchestration-v2/EffectWorker'), load('plugins/FeatureSubscriptions'), load('environment/ServerEnvironment'),
    load('orchestration-v2/EffectOutbox'), platform('NodeServices'), platform('NodeCrypto'),
  ]);
  const layers = async names => Promise.all(names.map(async name => (await load(name)).layer));
  const stores = Layer.mergeAll(...await layers([
    'plugins/DomainStore', 'plugins/FeatureStateStore', 'orchestration-v2/EffectOutbox', 'orchestration-v2/CommandReceiptStore',
    'orchestration-v2/EventStore', 'orchestration-v2/ProjectStore', 'orchestration-v2/ProjectionStore',
    'orchestration-v2/ThreadViewers', 'orchestration-v2/TurnItemPositionStore', 'persistence/OrchestrationEventStore',
  ])).pipe(Layer.provideMerge(Sqlite.layerFromPath(join(root, 'host.sqlite'))));
  const infrastructure = Layer.mergeAll(Sink.layerFromStoresWithDomains, ...await layers([
    'plugins/DomainRegistry', 'plugins/TaskRegistry', 'plugins/FeatureProjectStorageStore', 'plugins/FeatureEvidenceHost',
  ]), Subscriptions.layer).pipe(Layer.provideMerge(stores), Layer.provideMerge(Layer.succeed(Identity.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(target.environmentId),
  })));
  const run = (program, services = infrastructure) => Effect.runPromise(program.pipe(
    Effect.provide(services), Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest,
      SecureRandom.layerWebCrypto)), Effect.provideService(MinimumLogLevel, 'None'), Effect.scoped,
  ));
  const updateMessage = row => Effect.gen(function* () {
    const sink = yield* Sink.EventSinkV2;
    yield* sink.write({ events: [{ id: randomUUID(), type: 'message.updated', threadId: row.threadId,
      occurredAt: now, payload: row }] });
  });
  await run(Effect.gen(function* () {
    const sink = yield* Sink.EventSinkV2;
    for (const { projectId } of [scope, other]) {
      yield* sink.commitProjectCommand({ commandId: 'create-' + projectId, projectId, commandType: 'project.create',
        acceptedAt: now, event: { eventId: 'created-' + projectId, aggregateKind: 'project', aggregateId: projectId,
          occurredAt: iso, commandId: 'create-' + projectId, causationEventId: null, correlationId: null, metadata: {},
          type: 'project.created', payload: { projectId, title: 'Fixture', workspaceRoot: root, defaultModelSelection: null,
            scripts: [], createdAt: iso, updatedAt: iso } } });
    }
    yield* sink.write({ events: [scope, sibling, other].map(({ threadId, projectId }) => ({
      id: 'created-' + threadId, type: 'thread.created', threadId, occurredAt: now,
      payload: { id: threadId, projectId, title: 'Fixture', createdBy: 'user', creationSource: 'web',
        providerInstanceId: 'codex', modelSelection: { instanceId: 'codex', model: 'fixture' },
        runtimeMode: 'approval-required', interactionMode: 'default', branch: 'main', worktreePath: null,
        issues: [], pullRequests: [], activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null, createdAt: now, updatedAt: now, archivedAt: null, deletedAt: null,
        settledOverride: null, settledAt: null, lastVisitedAt: null },
    })) });
    yield* updateMessage(message);
  }));
  const release = adoptionMaintenanceRelease('http://127.0.0.1:1/mf-manifest.json');
  const activate = (operation, program) => {
    const runtime = Runtime.layerFromSelectionWithDomains({ format: 1, plugins: [{ enabled: true, release }] },
      async () => ({ featurePlugin: operation.featurePlugin })).pipe(Layer.provideMerge(infrastructure));
    const worker = Worker.layerWithTasksAndOptions().pipe(Layer.provideMerge(Layer.mergeAll(
      Domain.layer.pipe(Layer.provideMerge(runtime)), Layer.mock(Worker.OrchestrationEffectExecutorV2)({}),
    )));
    return run(program, worker);
  };
  const invoke = (operation, commandScope = scope, options = {}) => activate(operation, Effect.gen(function* () {
    const runtime = yield* Runtime.FeatureRuntime;
    const domain = yield* Domain.DomainCommit;
    const worker = yield* Worker.OrchestrationEffectWorkerV2;
    const { generation, available } = runtime.catalog[0];
    assert.equal(available, true);
    assert.deepEqual(runtime.tools, []);
    const principal = { sessionId: 'fixture-operator', scopes: options.readOnly ? [AuthOrchestrationReadScope]
      : [AuthOrchestrationReadScope, AuthOrchestrationOperateScope] };
    const wire = { pluginId: release.pluginId, releaseId: release.releaseId, generation, scope: commandScope, domainId: operation.domainId,
      commandName: operation.command.localId, commandVersion: operation.command.version,
      commandId: adoptionMaintenanceProtocol.commandIdFor(operation.runId, generation),
      requestId: randomUUID(), input: { runId: operation.runId, ...options.input } };
    const receipt = yield* domain.execute(wire, principal);
    assert.deepEqual(receipt.value, { queued: true });
    const outbox = yield* Outbox.EffectOutboxV2;
    const effects = yield* outbox.listByCommandId(wire.commandId);
    assert.equal(effects.length, 1);
    assert.deepEqual(effects[0].request.task.payload, { runId: operation.runId });
    assert.doesNotMatch(JSON.stringify(effects), /private decision|source text|canonical-message|modelSelection|artifact/i);
    const resubscribe = runtime.subscribe({ ...wire, subscriptionId: operation.subscription.localId,
      subscriptionVersion: operation.subscription.version }, principal).pipe(Stream.runHead);
    if (options.interrupt) return receipt;
    yield* worker.drain(3);
    const [settled] = yield* outbox.listByCommandId(wire.commandId);
    assert.equal(settled.status, 'succeeded');
    const frame = yield* resubscribe;
    assert.equal(frame._tag, 'Some');
    assert.equal(frame.value.type, 'snapshot');
    const state = frame.value.snapshot.state;
    assert.equal(state.runId, operation.runId);
    assert.equal(state.commandId, wire.commandId);
    const replay = yield* domain.execute({ ...wire, requestId: randomUUID() }, principal);
    assert.deepEqual(replay.value, receipt.value);
    assert.equal(replay.replayed, true);
    assert.doesNotMatch(JSON.stringify([receipt, frame.value]), /private decision|source text|canonical-message|modelSelection|artifact/i);
    return state.outcome;
  }));
  return { invoke, update: row => run(updateMessage(row)) };
}

const options = { skip: !process.env.T3_ROOT && 'Set T3_ROOT to the clean T3 checkout.', timeout: 60_000 };
const prepare = (request, targetThread = scope) => createAdoptionMaintenance(targetThread, request);
const refused = reason => ({ status: 'refused', reason });

test('authorized maintenance tasks apply, replay, inspect, verify lineage, and retract through a reopened T3 store', options, async t => {
  const db = await host(t);
  const input = await approve();
  const operation = prepare(input);
  assert.deepEqual(await db.invoke(operation), { status: 'applied', collectionRevision: 1, replayed: false });
  assert.deepEqual(await db.invoke(operation), { status: 'applied', collectionRevision: 1, replayed: true });
  assert.deepEqual(await db.invoke(prepare(input)), { status: 'applied', collectionRevision: 1, replayed: true });
  assert.deepEqual(await db.invoke(prepare({ action: 'inspect' })), { status: 'inspected', stored: {
    type: 'snapshot', digest: input.approvalDigest, revision: 10, collectionRevision: 1,
  } });
  assert.deepEqual(await db.invoke(prepare({ action: 'verify-lineage', summaryId: 'summary' })), {
    status: 'verified', digest: input.approvalDigest, revision: 10, sources: 1,
  });
  await db.update({ ...message, text: 'Edited canonical source.' });
  assert.deepEqual(await db.invoke(prepare({ action: 'verify-lineage', summaryId: 'summary' })), refused('evidence-unavailable'));
  const wrongRevision = await approve({ ...fixture, revision: 11, payload: { type: 'retraction', previousRevision: 9 } });
  assert.deepEqual(await db.invoke(prepare(wrongRevision)), refused('stale-retraction'));
  const retraction = await approve({ ...fixture, revision: 11, payload: { type: 'retraction', previousRevision: 10 } });
  assert.deepEqual(await db.invoke(prepare(retraction)), { status: 'applied', collectionRevision: 2, replayed: false });
  assert.deepEqual(await db.invoke(prepare(retraction)), { status: 'applied', collectionRevision: 2, replayed: true });
  assert.deepEqual(await db.invoke(prepare({ action: 'inspect' })), { status: 'inspected', stored: {
    type: 'retraction', digest: retraction.approvalDigest, revision: 11, collectionRevision: 2,
  } });
  assert.deepEqual(await db.invoke(prepare(input)), refused('retracted'));
  assert.deepEqual(await db.invoke(prepare({ action: 'verify-lineage', summaryId: 'summary' })), refused('retracted'));
});

test('foreign scope, missing permission, changed bytes and wrong activation cannot import', options, async t => {
  const db = await host(t);
  const input = await approve();
  const operation = prepare(input);
  for (const scope of [sibling, other]) {
    await assert.rejects(db.invoke(operation, scope), { code: 'refused', pluginError: { reason: 'scope-mismatch' } });
  }
  await assert.rejects(db.invoke(operation, { ...scope, environmentId: 'foreign-host' }), { code: 'invalid-scope' });
  await assert.rejects(db.invoke(operation, scope, { readOnly: true }), { code: 'forbidden' });
  await assert.rejects(db.invoke(operation, scope, { input: { runId: randomUUID() } }), { code: 'invalid-input' });
  await assert.rejects(db.invoke(operation, scope, { input: { json: input.json } }), { code: 'invalid-input' });
  assert.deepEqual(await db.invoke(prepare(input, other), other), refused('scope-mismatch'));
  assert.deepEqual(await db.invoke(prepare({ ...input, json: input.json.replace(content, 'Different bytes') })), refused('review-changed'));
  const retraction = await approve({ ...fixture, revision: 11, payload: { type: 'retraction', previousRevision: 10 } });
  assert.deepEqual(await db.invoke(prepare(retraction)), refused('stale-retraction'));
  await db.invoke(operation, scope, { interrupt: true });
  assert.deepEqual(await db.invoke(prepare({ action: 'inspect' })), { status: 'inspected', stored: null });
  assert.deepEqual(await db.invoke(prepare({ action: 'inspect' }, other), other), { status: 'inspected', stored: null });
  assert.deepEqual(await db.invoke(prepare(input)), { status: 'applied', collectionRevision: 1, replayed: false });
});
