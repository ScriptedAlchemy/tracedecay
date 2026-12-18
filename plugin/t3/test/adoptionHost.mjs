import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from '@t3tools/contracts';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import { MinimumLogLevel } from 'effect/References';
import * as Stream from 'effect/Stream';
import * as SecureRandom from 'effect/crypto/SecureRandom';
import { adoptionMaintenanceProtocol, adoptionMaintenanceRelease } from '../src/adoption/operator.ts';

export const now = DateTime.makeUnsafe('2026-12-12T00:00:00.000Z');
const iso = DateTime.formatIso(now);
export const target = { environmentId: 'disposable-host', projectId: 'adopted-project' };
export const source = { ...target, environmentId: 'fork-host' };
export const scope = { ...target, threadId: 'maintenance-thread' };
export const other = { ...target, projectId: 'unrelated-project', threadId: 'unrelated-thread' };
export const sibling = { ...scope, threadId: 'sibling-thread' };
export const hostOptions = { skip: !process.env.T3_ROOT && 'Set T3_ROOT to the clean T3 checkout.', timeout: 60_000 };
export const secretPattern = /private decision|source text|canonical-message|modelSelection|artifact/i;

/** The canonical thread row a fixture creates, archives or deletes. */
export const threadPayload = ({ threadId, projectId }, fields = {}) => ({
  id: threadId, projectId, title: 'Fixture', createdBy: 'user', creationSource: 'web',
  providerInstanceId: 'codex', modelSelection: { instanceId: 'codex', model: 'fixture' },
  runtimeMode: 'approval-required', interactionMode: 'default', branch: 'main', worktreePath: null,
  issues: [], pullRequests: [], activeProviderThreadId: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
  forkedFrom: null, createdAt: now, updatedAt: now, archivedAt: null, deletedAt: null,
  settledOverride: null, settledAt: null, lastVisitedAt: null, ...fields,
});

/**
 * One temporary T3 SQLite store reopened for each activation. Maintenance
 * tasks run through command admission, the outbox and the task worker.
 * Ordinary reads run through the feature runtime's operation admission.
 */
export async function adoptionHost(t, messages) {
  const root = await mkdtemp(join(tmpdir(), 'adoption-host-'));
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
  const writeEvents = events => Effect.gen(function* () {
    const sink = yield* Sink.EventSinkV2;
    yield* sink.write({ events: events.map(event => ({ id: randomUUID(), occurredAt: now, ...event })) });
  });
  const updateMessage = row => writeEvents([{ type: 'message.updated', threadId: row.threadId, payload: row }]);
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
      payload: threadPayload({ threadId, projectId }),
    })) });
    for (const message of messages) yield* updateMessage(message);
  }));
  const selection = (release, featurePlugin) => Runtime.layerFromSelectionWithDomains(
    { format: 1, plugins: [{ enabled: true, release }] }, async () => ({ featurePlugin }),
  ).pipe(Layer.provideMerge(infrastructure));
  const maintenance = adoptionMaintenanceRelease('http://127.0.0.1:1/mf-manifest.json');
  const activate = (operation, program) => {
    const worker = Worker.layerWithTasksAndOptions().pipe(Layer.provideMerge(Layer.mergeAll(
      Domain.layer.pipe(Layer.provideMerge(selection(maintenance, operation.featurePlugin))),
      Layer.mock(Worker.OrchestrationEffectExecutorV2)({}),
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
    const wire = { pluginId: maintenance.pluginId, releaseId: maintenance.releaseId, generation, scope: commandScope,
      domainId: operation.domainId, commandName: operation.command.localId, commandVersion: operation.command.version,
      commandId: adoptionMaintenanceProtocol.commandIdFor(operation.runId, generation),
      requestId: randomUUID(), input: { runId: operation.runId, ...options.input } };
    const receipt = yield* domain.execute(wire, principal);
    assert.deepEqual(receipt.value, { queued: true });
    const outbox = yield* Outbox.EffectOutboxV2;
    const effects = yield* outbox.listByCommandId(wire.commandId);
    assert.equal(effects.length, 1);
    assert.deepEqual(effects[0].request.task.payload, { runId: operation.runId });
    assert.doesNotMatch(JSON.stringify(effects), secretPattern);
    const resubscribe = runtime.subscribe({ ...wire, subscriptionId: operation.subscription.localId,
      subscriptionVersion: operation.subscription.version }, principal).pipe(Stream.runHead);
    if (options.interrupt) return receipt;
    // Canonical changes between command admission and the queued task run.
    if (options.beforeDrain) yield* writeEvents(options.beforeDrain);
    yield* worker.drain(3);
    const [settled] = yield* outbox.listByCommandId(wire.commandId);
    assert.equal(settled.status, options.settles ?? 'succeeded');
    if (options.settles) return { settled: settled.status };
    const frame = yield* resubscribe;
    assert.equal(frame._tag, 'Some');
    assert.equal(frame.value.type, 'snapshot');
    const state = frame.value.snapshot.state;
    assert.equal(state.runId, operation.runId);
    assert.equal(state.commandId, wire.commandId);
    const replay = yield* domain.execute({ ...wire, requestId: randomUUID() }, principal);
    assert.deepEqual(replay.value, receipt.value);
    assert.equal(replay.replayed, true);
    assert.doesNotMatch(JSON.stringify([receipt, frame.value]), secretPattern);
    return state.outcome;
  }));
  /** Activate an ordinary release by itself and invoke one read operation. */
  const read = (release, featurePlugin, operationId, input, readScope = scope, principal = {
    sessionId: 'fixture-reader', scopes: [AuthOrchestrationReadScope],
  }) => run(Effect.gen(function* () {
    const runtime = yield* Runtime.FeatureRuntime;
    const { generation, available } = runtime.catalog[0];
    assert.equal(available, true);
    const result = yield* runtime.invoke({ pluginId: release.pluginId, releaseId: release.releaseId, generation,
      operationId, operationVersion: '1', requestId: randomUUID(), scope: readScope, input, deadlineMs: 30_000 }, principal);
    return result.value;
  }), selection(release, featurePlugin));
  // The ordinary contributor runs through T3's real collection/evidence fences
  // and durable context receipt coordinator on the same disposable database.
  const context = async (release, featurePlugin, program) => {
    const [Coordinator, Deliveries, Registry] = await Promise.all([
      load('plugins/ContextCoordinator'), load('plugins/ContextDeliveryStore'), load('plugins/ContextRegistry'),
    ]);
    const base = Layer.mergeAll(Deliveries.layer, Registry.layer).pipe(Layer.provideMerge(infrastructure));
    const selected = Runtime.layerFromSelectionWithDomains({ format: 1, plugins: [{ enabled: true, release }] },
      async () => ({ featurePlugin })).pipe(Layer.provideMerge(base));
    return run(Effect.gen(function* () {
      const runtime = yield* Runtime.FeatureRuntime;
      assert.equal(runtime.catalog[0]?.available, true, JSON.stringify(runtime.catalog[0]));
      return yield* program({ Coordinator: Coordinator.ContextCoordinator, Deliveries: Deliveries.ContextDeliveryStore,
        write: writeEvents });
    }), Coordinator.layer.pipe(Layer.provideMerge(selected)));
  };
  // Read the committed collection directly between activations.
  const commits = () => {
    const db = new DatabaseSync(join(root, 'host.sqlite'), { readOnly: true });
    try {
      return db.prepare("SELECT COUNT(*) AS n FROM plugin_project_commits WHERE collection_id = 'project-adoption'").get().n;
    } finally {
      db.close();
    }
  };
  // A project lifecycle event through the same canonical project command path as creation.
  const project = (commandType, type, payload) => run(Effect.gen(function* () {
    const sink = yield* Sink.EventSinkV2;
    const commandId = randomUUID();
    yield* sink.commitProjectCommand({ commandId, projectId: payload.projectId, commandType, acceptedAt: now,
      event: { eventId: randomUUID(), aggregateKind: 'project', aggregateId: payload.projectId, occurredAt: iso, commandId,
        causationEventId: null, correlationId: null, metadata: {}, type, payload } });
  }));
  return { invoke, read, context, commits, project, update: row => run(updateMessage(row)), write: events => run(writeEvents(events)) };
}
