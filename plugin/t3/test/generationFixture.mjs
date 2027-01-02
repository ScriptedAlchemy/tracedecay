import { FeatureGenerationError } from '@t3tools/plugin-api/feature-generation';
import { TextGenerationError } from '@t3tools/contracts';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import { identity } from '../src/schema.ts';
import { serverImports } from './fixtureHost.mjs';

// Opt in only the test plugin. Both the task port and the provider ledger check this setting.
export const pluginGeneration = { [identity.pluginId]: { enabled: true } };

/** Include unknown future refusal codes that the pinned schema cannot construct. */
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
  const runner = Object.assign(
    request => request.beforeDispatch.pipe(Effect.andThen(Effect.suspend(() => generate(request)))),
    { checkConfig: refuse, matchesConfig: () => true },
  );
  const generators = Layer.succeed(TextGenerators, {
    featureRunner: id => Effect.succeed(id === instanceId ? runner : undefined),
  });
  return drainGeneration(generators, options?.maxEffects, options?.beforeCommit);
}

// `beforeCommit` runs after a task has finished and before T3 commits its result.
export async function drainGeneration(generators, maxEffects = 4, beforeCommit) {
  const { load } = serverImports();
  const { layerTest, ServerSettingsService } = await load('serverSettings');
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
    const settings = yield* Effect.serviceOption(ServerSettingsService);
    const dependencies = Layer.mergeAll(Layer.succeedContext(yield* Effect.context()), generators,
      Option.isSome(settings) ? Layer.empty : layerTest({ pluginGeneration }),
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
// `home` keeps the key that signs a model's consent revision, so one account stays the same after a restart.
export async function providerLayer(stores, selection, generate, otherModels = [], home, account = () => home ? 'fixture@example.com' : undefined, { available = () => true, listed = () => true, mixedProviders = false } = {}) {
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
  const snapshot = () => ({
    instanceId, driver, enabled: true, installed: true, status: available() ? 'ready' : 'error',
    auth: { status: 'authenticated', email: account() },
    models: [...(listed() ? [model] : []), ...otherModels].map(slug => ({ slug, name: slug, isCustom: true, capabilities: null })),
  });
  const instance = {
    instanceId, driverKind: driver, enabled: true,
    snapshot: { getSnapshot: Effect.sync(snapshot) },
    textGeneration: { generateFeature: generate },
    // Never retired or superseded: the fixture keeps one instance for the whole test.
    orchestrationAdapter: {},
  };
  const other = (id, enabled, status) => ({
    ...instance, instanceId: id, enabled,
    snapshot: { getSnapshot: Effect.sync(() => ({ ...snapshot(), instanceId: id, enabled, status })) },
    textGeneration: {
      generateFeature: () => Effect.die('Unexpected dispatch to an unrelated provider'),
      featureGenerationRoutes: Effect.fail(new TextGenerationError({ operation: 'generateFeature', detail: 'Fixture listing failed' })),
    },
  });
  let probes = 0;
  const recovered = () => ({ ...snapshot(), instanceId: 'unreadable-models', status: 'ready' });
  // The peer publishes a ready snapshot after the read began, but its route listing still fails.
  const unreadable = { ...other('unreadable-models', true, 'ready'), snapshot: {
    currentSnapshot: recovered,
    getSnapshot: Effect.sync(() => ({ ...recovered(), status: ++probes % 2 ? 'error' : 'ready' })),
  } };
  const instances = mixedProviders ? [other('offline', true, 'error'), other('disabled', false, 'disabled'), unreadable, instance] : [instance];
  const settings = layerTest({ pluginGeneration, providerInstances: Object.fromEntries(instances.map(({ instanceId, enabled }) =>
    [instanceId, { driver, enabled, config: {} }])) });
  return Layer.mergeAll(
    settings,
    Layer.succeed(TextGenerators, { featureRunner: () => Effect.die('Unexpected HTTP generator lookup') }),
    providers.layer.pipe(Layer.provide(Layer.mergeAll(
      crypto.layer,
      config.layerTest(process.cwd(), home ?? { prefix: 'tracedecay-feature-providers-' }),
      settings,
      Layer.succeed(ProviderInstanceRegistry, {
        listInstances: Effect.succeed(instances),
        currentInstances: () => instances,
        getInstance: id => Effect.succeed(instances.find(instance => instance.instanceId === id)),
      }),
    ).pipe(Layer.provideMerge(platform.layer)))),
  ).pipe(Layer.provideMerge(stores));
}
