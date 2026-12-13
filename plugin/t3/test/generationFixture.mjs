import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import { serverImports } from './fixtureHost.mjs';

// Only replace the provider. Dispatch, evidence, task fencing and publication use T3's real stores.
export async function generationWorker(instanceId, generate) {
  const { load } = serverImports();
  const { TextGenerators } = await load('textGeneration/TextGenerators');
  const generators = Layer.succeed(TextGenerators, {
    runner: id => Effect.succeed(id === instanceId ? generate : undefined),
  });
  return drainGeneration(generators);
}

export async function drainGeneration(generators) {
  const { load } = serverImports();
  const Worker = await load('orchestration-v2/EffectWorker');
  const Generation = await load('plugins/GenerationPort');
  return Effect.gen(function* () {
    const dependencies = Layer.mergeAll(Layer.succeedContext(yield* Effect.context()), generators,
      Layer.mock(Worker.OrchestrationEffectExecutorV2)({}));
    const services = Generation.layer.pipe(Layer.provideMerge(dependencies));
    return yield* Worker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap(worker => worker.drain(4)), Effect.provide(Worker.layerWithFeatures.pipe(Layer.provide(services))));
  });
}

// Only the connected driver's answer is synthetic. The real registry-facing port,
// installation gate, temporary directory and dispatch fences stay in the test.
export async function providerLayer(selection, generate, otherModels = []) {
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
    Layer.succeed(TextGenerators, { runner: () => Effect.die('Unexpected HTTP generator lookup') }),
    providers.layer.pipe(Layer.provide(Layer.mergeAll(
      crypto.layer,
      config.layerTest(process.cwd(), { prefix: 'tracedecay-feature-providers-' }),
      layerTest({ providerInstances: { [instanceId]: { driver, enabled: true, config: {} } } }),
      Layer.succeed(ProviderInstanceRegistry, {
        listInstances: Effect.succeed([instance]),
        getInstance: id => Effect.succeed(id === instanceId ? instance : undefined),
      }),
    ).pipe(Layer.provideMerge(platform.layer)))),
  );
}

export async function providerWorker(selection, generate) {
  return drainGeneration(await providerLayer(selection, generate));
}
