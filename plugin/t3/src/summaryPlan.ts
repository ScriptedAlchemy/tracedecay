import { FeatureServiceError, implementFeatureService } from '@t3tools/plugin-api/feature-services';
import * as Effect from 'effect/Effect';
import { planSummaries } from './lcm/plan.ts';
import { summaryPlanService } from './services.ts';

type Sources = typeof summaryPlanService.input.Type;

export { planSummaries };

export const summaryPlanner = implementFeatureService({
  localId: 'summary-plan', definition: summaryPlanService,
  acquire: Effect.succeed(Effect.fn('TraceDecay.planSummaries')(function* (input: Sources) {
    const result = planSummaries(input);
    if (!result) return yield* new FeatureServiceError({ reason: 'invalid-input' });
    return result;
  })),
});
