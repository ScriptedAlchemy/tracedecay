import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import { MinimumLogLevel } from 'effect/References';
import * as SecureRandom from 'effect/crypto/SecureRandom';

const now = DateTime.makeUnsafe('2026-12-12T00:00:00.000Z');
const iso = DateTime.formatIso(now);
export const scope = { environmentId: 'fixture-environment', projectId: 'evidence-project', threadId: 'evidence-thread' };
export const sibling = { ...scope, threadId: 'sibling-thread' };
export const hostOptions = { skip: !process.env.T3_ROOT && 'Set T3_ROOT to the clean T3 checkout.', timeout: 60_000 };

const threadPayload = ({ threadId, projectId }) => ({
  id: threadId, projectId, title: 'Fixture', createdBy: 'user', creationSource: 'web',
  providerInstanceId: 'codex', modelSelection: { instanceId: 'codex', model: 'fixture' },
  runtimeMode: 'approval-required', interactionMode: 'default', branch: 'main', worktreePath: null,
  issues: [], pullRequests: [], activeProviderThreadId: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
  forkedFrom: null, createdAt: now, updatedAt: now, archivedAt: null, deletedAt: null,
  settledOverride: null, settledAt: null, lastVisitedAt: null,
});

/**
 * T3's canonical events and evidence reads over one temporary SQLite store.
 * @param {{ workspaceRoot?: string, siblingPath?: string | null, onGitRead?: (input: { args: readonly string[] }) => void }} options
 */
export async function evidenceHost(t, options = {}) {
  const { workspaceRoot, siblingPath = null, onGitRead } = options;
  const root = await mkdtemp(join(tmpdir(), 'evidence-host-'));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const app = resolve(process.env.T3_ROOT, 'apps/server');
  const require = createRequire(join(app, 'package.json'));
  const load = name => import(pathToFileURL(join(app, 'src', name + '.ts')));
  const platform = name => import(pathToFileURL(require.resolve('@effect/platform-node/' + name)));
  const [Sqlite, Sink, Identity, NodeServices, NodeCrypto, Evidence, Vcs, Checkpoints, Git] = await Promise.all([
    load('persistence/Sqlite'), load('orchestration-v2/EventSink'), load('environment/ServerEnvironment'),
    platform('NodeServices'), platform('NodeCrypto'), load('plugins/FeatureEvidenceHost'),
    load('vcs/VcsProcess'), load('orchestration-v2/CheckpointService'), load('vcs/GitVcsDriver'),
  ]);
  const stores = Layer.mergeAll(...await Promise.all([
    'plugins/DomainStore', 'plugins/FeatureStateStore', 'orchestration-v2/EffectOutbox', 'orchestration-v2/CommandReceiptStore',
    'orchestration-v2/EventStore', 'orchestration-v2/ProjectStore', 'orchestration-v2/ProjectionStore',
    'orchestration-v2/ThreadViewers', 'orchestration-v2/TurnItemPositionStore', 'persistence/OrchestrationEventStore',
  ].map(async name => (await load(name)).layer))).pipe(Layer.provideMerge(Sqlite.layerFromPath(join(root, 'host.sqlite'))));
  const vcs = onGitRead ? Layer.effect(Vcs.VcsProcess, Effect.gen(function* () {
    const real = yield* Vcs.VcsProcess;
    return { run: input => real.run(input).pipe(Effect.tap(() => Effect.sync(() => onGitRead(input)))) };
  })).pipe(Layer.provide(Vcs.layer)) : Vcs.layer;
  const services = Layer.mergeAll(Sink.layerFromStoresWithDomains, Evidence.layer,
    (await load('plugins/DomainRegistry')).layer).pipe(Layer.provideMerge(stores),
    Layer.provideMerge(Layer.succeed(Identity.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(scope.environmentId),
    })),
    Layer.provideMerge(vcs),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest, SecureRandom.layerWebCrypto,
      Layer.succeed(MinimumLogLevel, 'None'))));
  const run = program => Effect.runPromise(program.pipe(Effect.provide(services), Effect.scoped));
  const write = events => run(Effect.gen(function* () {
    const sink = yield* Sink.EventSinkV2;
    yield* sink.write({ events: events.map(event => ({ id: randomUUID(), occurredAt: now, ...event })) });
  }));
  const { projectId } = scope;
  await run(Effect.gen(function* () {
    const sink = yield* Sink.EventSinkV2;
    yield* sink.commitProjectCommand({ commandId: 'create-' + projectId, projectId, commandType: 'project.create',
      acceptedAt: now, event: { eventId: 'created-' + projectId, aggregateKind: 'project', aggregateId: projectId,
        occurredAt: iso, commandId: 'create-' + projectId, causationEventId: null, correlationId: null, metadata: {},
        type: 'project.created', payload: { projectId, title: 'Fixture', workspaceRoot: workspaceRoot ?? root, defaultModelSelection: null,
          scripts: [], createdAt: iso, updatedAt: iso } } });
  }));
  await write([scope, sibling].map(thread => ({
    type: 'thread.created', threadId: thread.threadId,
    payload: { ...threadPayload(thread), worktreePath: thread === sibling ? siblingPath : null },
  })));
  const withEvidence = (program, { selected = scope, checkpointFileVersions = false, isCurrent = Effect.succeed(true) } = {}) =>
    run(Effect.gen(function* () {
      const host = yield* Evidence.FeatureEvidenceHost;
      return yield* program(host.bind({ scope: selected, version: '3', checkpointFileVersions, isCurrent }));
    }));
  const opened = new Set();
  async function capture({ threadId }, ordinal, seconds) {
    const scopeId = 'checkpoint:' + threadId, nodeId = 'checkpoint-node';
    const cwd = threadId === scope.threadId ? workspaceRoot : siblingPath;
    if (!cwd) throw new Error('Checkpoint capture requires a Git checkout.');
    if (!opened.has(scopeId)) {
      await write([{ type: 'checkpoint-scope.created', threadId, payload: {
        id: scopeId, threadId, runId: null, nodeId, parentScopeId: null, providerThreadId: null,
        kind: 'root_run', ordinalWithinParent: 0, advancesAppRunCount: true, cwd, createdAt: now,
      } }]);
      opened.add(scopeId);
    }
    const checkpoint = await run(Effect.gen(function* () {
      const ref = yield* Checkpoints.checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: ordinal });
      const driver = yield* Git.makeVcsDriverShape();
      let treeObservation;
      yield* driver.checkpoints.captureCheckpoint({
        cwd, checkpointRef: ref, onTreeObservation: value => { treeObservation = { ...value, projectId }; },
      });
      if (!treeObservation) throw new Error('Checkpoint capture did not record tree provenance.');
      return { id: 'capture:' + threadId + ':' + ordinal, threadId, scopeId, runId: null, nodeId, parentCheckpointId: null,
        ordinalWithinScope: ordinal, appRunOrdinal: null, ref, status: 'ready', files: [],
        capturedAt: DateTime.add(now, { seconds }), treeObservation };
    }));
    await write([{ type: 'checkpoint.captured', threadId, payload: checkpoint }]);
    return { ref: checkpoint.ref, capturedAt: DateTime.formatIso(checkpoint.capturedAt) };
  }
  return { write, withEvidence, capture };
}
