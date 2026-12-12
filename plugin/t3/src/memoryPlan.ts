import { implementFeatureService, memoryPlanService } from '@t3tools/plugin-api/feature-services';
import * as Effect from 'effect/Effect';

type Input = typeof memoryPlanService.input.Type;
type Order = typeof memoryPlanService.output.Type;

// The host supplies IDF-weighted coverage, never a transcript or a fact body.
// Keep ties in the host's trust/recency order and avoid repeating the request.
export function planMemory(input: Input): Order {
  if (input.operation === 'recall') {
    return input.candidates.map((candidate, index) => {
      const relevance = Math.max(candidate.queryCoverage, candidate.factCoverage);
      const eligible = !candidate.restated && (candidate.matches >= 3 || candidate.longCjkMatch)
        && relevance >= 0.3 && candidate.queryCoverage >= 0.028;
      return { index, eligible, relevance };
    }).sort((a, b) => b.relevance - a.relevance)
      .map(({ index, eligible }) => ({ index, eligible }));
  }
  // A neighbor is context only. Withhold destructive recommendations for
  // unsupported citations and for facts with positive operator feedback.
  return input.candidates.map((candidate, index) => ({
    index,
    eligible: !candidate.protected && candidate.verifiedSources === candidate.citedSources
      && candidate.helpful <= candidate.unhelpful,
    priority: candidate.unhelpful - candidate.helpful,
  })).sort((a, b) => Number(b.eligible) - Number(a.eligible) || b.priority - a.priority)
    .map(({ index, eligible }) => ({ index, eligible }));
}

export const memoryPlanner = implementFeatureService({
  localId: 'memory-plan', definition: memoryPlanService,
  acquire: Effect.succeed((input: Input) => Effect.succeed(planMemory(input))),
});
