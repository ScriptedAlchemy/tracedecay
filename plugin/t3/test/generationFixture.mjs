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
