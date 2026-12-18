import { FeatureServiceError, implementFeatureService } from '@t3tools/plugin-api/feature-services';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { planMemory } from './recall/memory.ts';
import { memoryPlanService } from './services.ts';

type Input = typeof memoryPlanService.input.Type;
const decode = Schema.decodeUnknownEffect(memoryPlanService.input);

// The host supplies IDF-weighted coverage, never a transcript or a fact body. The policy is
// pure and trusts its types, so the provider boundary refuses input outside the shared contract.
export const memoryPlanner = implementFeatureService({
  localId: 'memory-plan', definition: memoryPlanService,
  acquire: Effect.succeed(Effect.fn('TraceDecay.planMemory')(function* (value: Input) {
    const input = yield* decode(value).pipe(Effect.mapError(() =>
      new FeatureServiceError({ reason: 'invalid-input' })));
    return planMemory(input);
  })),
});
