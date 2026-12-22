import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FeatureGenerationError } from '@t3tools/plugin-api/feature-generation';
import { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import { MinimumLogLevel } from 'effect/References';
import * as SecureRandom from 'effect/crypto/SecureRandom';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import { serverImports } from './fixtureHost.mjs';

/** Codes from newer hosts. The pinned schema rejects them, so set the string after construction. */
export function refusal(code) {
  const error = new FeatureGenerationError({ code: 'unavailable', retryable: false });
  Object.defineProperty(error, 'code', { value: code, enumerable: true });
  return error;
}

// Only replace the provider. Dispatch, evidence, task fencing and publication use T3's real stores.
// `refuse` ends a request before T3 runs the plugin's dispatch check.
export async function generationWorker(instanceId, generate, refuse = Effect.void, options) {
  const { load } = serverImports();
  const { TextGenerators } = await load('textGeneration/TextGenerators');
  const generators = Layer.succeed(TextGenerators, {
    featureRunner: (id, { admit, beforeSend }) => Effect.succeed(id === instanceId
      ? request => refuse.pipe(Effect.andThen(admit), Effect.andThen(beforeSend ?? Effect.void), Effect.andThen(Effect.suspend(() => generate(request))))
      : undefined),
  });
  return drainGeneration(generators, options?.maxEffects, options?.beforeCommit);
}

// `beforeCommit` runs after a task has finished and before T3 commits its result.
export async function drainGeneration(generators, maxEffects = 4, beforeCommit) {
  const { load } = serverImports();
  const Worker = await load('orchestration-v2/EffectWorker');
  const Generation = await load('plugins/GenerationPort');
  const { FeatureProviders } = await load('textGeneration/FeatureProviders');
  const { DomainCommit } = await load('plugins/DomainCommit');
  const { FinalizationContributions } = await load('plugins/FinalizationContributions');
  return Effect.gen(function* () {
    const host = yield* DomainCommit;
    const commits = beforeCommit ? { ...host, completeTask: input => Effect.andThen(beforeCommit(input), host.completeTask(input)) } : host;
    const finalizations = yield* FinalizationContributions;
    const providers = yield* Effect.serviceOption(FeatureProviders);
    const dependencies = Layer.mergeAll(Layer.succeedContext(yield* Effect.context()), generators,
      Option.isSome(providers) ? Layer.empty : Layer.mock(FeatureProviders)({
        models: () => Effect.succeed([]),
        generate: () => Effect.die('Unexpected provider dispatch'),
      }),
      Layer.mock(Worker.OrchestrationEffectExecutorV2)({}));
    const services = Generation.layer.pipe(Layer.provideMerge(dependencies));
    const worker = Layer.unwrap(Effect.map(Generation.GenerationPort, generation =>
      Worker.layerWithTaskCommits({}, commits, { generation, admitFinalization: finalizations.admit })));
    return yield* Worker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap(service => service.drain(maxEffects)), Effect.provide(worker.pipe(Layer.provide(services))));
  });
}

// Only the connected driver's answer is synthetic. The real registry-facing port,
// installation gate, temporary directory and dispatch fences stay in the test.
export async function providerLayer(stores, selection, generate, otherModels = []) {
  const { load, require } = serverImports();
  const { TextGenerators } = await load('textGeneration/TextGenerators');
  const { ProviderInstanceRegistry } = await load('provider/ProviderInstanceRegistry');
  const { layerTest } = await load('serverSettings');
  const providers = await load('textGeneration/FeatureProviders');
  const config = await load('config');
  const platform = await import(require.resolve('@effect/platform-node/NodeServices'));
  const crypto = await import(require.resolve('@effect/platform-node/NodeCrypto'));
  const { instanceId, model } = selection;
  const driver = 'fixture';
  const instance = {
    instanceId, driverKind: driver, enabled: true,
    snapshot: { getSnapshot: Effect.succeed({
      instanceId, driver, enabled: true, installed: true, status: 'ready', auth: { status: 'authenticated' },
      models: [model, ...otherModels].map(slug => ({ slug, name: slug, isCustom: true, capabilities: null })),
    }) },
    textGeneration: { generateFeature: generate },
  };
  return Layer.merge(
    Layer.succeed(TextGenerators, { featureRunner: () => Effect.die('Unexpected HTTP generator lookup') }),
    providers.layer.pipe(Layer.provide(Layer.mergeAll(
      crypto.layer,
      config.layerTest(process.cwd(), { prefix: 'tracedecay-feature-providers-' }),
      layerTest({ providerInstances: { [instanceId]: { driver, enabled: true, config: {} } } }),
      Layer.succeed(ProviderInstanceRegistry, {
        listInstances: Effect.succeed([instance]),
        getInstance: id => Effect.succeed(id === instanceId ? instance : undefined),
      }),
    ).pipe(Layer.provideMerge(platform.layer)))),
  ).pipe(Layer.provideMerge(stores));
}

// Exercise the actual host's migrations and reader floors across fresh
// storage layers, independent of a configured provider or a built release.
export async function generationStorage(t, pluginId, scope, enabledAt) {
  const directory = mkdtempSync(join(tmpdir(), 'generation-reader-floor-'));
  const file = join(directory, 'host.sqlite');
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { load, require } = serverImports();
  const [Sqlite, Projects, Projection, Storage, NodeServices, NodeCrypto] = await Promise.all([
    load('persistence/Sqlite'), load('orchestration-v2/ProjectStore'), load('orchestration-v2/ProjectionStore'),
    load('plugins/FeatureProjectStorageStore'), import(require.resolve('@effect/platform-node/NodeServices')),
    import(require.resolve('@effect/platform-node/NodeCrypto')),
  ]);
  const stores = Layer.merge(Projects.layer, Projection.layer).pipe(
    Layer.provideMerge(Sqlite.layerFromPath(file)),
  );
  const services = Storage.layer.pipe(Layer.provideMerge(stores));
  const runHost = program => Effect.runPromise(program.pipe(
    Effect.provideService(FeatureServiceInvocation, {
      pluginId, consumerPluginId: pluginId,
      scope: { type: 'project', environmentId: scope.environmentId, projectId: scope.projectId },
      principal: { taskId: 'generation-storage-test', commandId: 'generation-storage-test' },
    }),
    Effect.provideService(Storage.ProjectStorageTask, {
      taskId: 'generation-storage-test', commandId: 'generation-storage-test', projectId: scope.projectId,
      isCurrent: Effect.succeed(true),
    }),
    Effect.provide(Layer.fresh(services)),
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest, SecureRandom.layerWebCrypto)),
    Effect.provideService(MinimumLogLevel, 'None'),
    Effect.scoped,
  ));
  const bind = (store, collection) => store.bind({
    pluginId, environmentId: scope.environmentId, isCurrent: () => true, collections: [collection],
  });
  await runHost(Effect.gen(function* () {
    yield* (yield* Projects.ProjectStoreV2).apply({
      sequence: 1, eventId: 'generation-project-created', aggregateKind: 'project', aggregateId: scope.projectId,
      occurredAt: enabledAt, commandId: null, causationEventId: null, correlationId: null, metadata: {},
      type: 'project.created', payload: { projectId: scope.projectId, title: 'Generation fixture', workspaceRoot: directory,
        defaultModelSelection: null, scripts: [], createdAt: enabledAt, updatedAt: enabledAt },
    });
  }));
  return { file, bind, runHost, Storage };
}
