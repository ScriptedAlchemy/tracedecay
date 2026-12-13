import { FeatureServiceError, implementFeatureService } from '@t3tools/plugin-api/feature-services';
import * as Effect from 'effect/Effect';
import { expansionBudget, recentGroups, scoreMatches } from './lcm/read.ts';
import { summaryReadService } from './services.ts';

type Retrieval = typeof summaryReadService.input.Type;
type Result = typeof summaryReadService.output.Type;

export function retrieveSummaries(input: Retrieval): Result | undefined {
  const { operation } = input;
  switch (operation) {
    case 'search': {
      const scores = scoreMatches(input);
      return scores && { operation, scores };
    }
    case 'expand':
      return { operation, lengths: input.lengths.map(expansionBudget(input.budget)) };
    case 'handoff':
      return { operation, groups: [...recentGroups(input.groupSizes, input.limit)] };
  }
}

export const summaryReader = implementFeatureService({
  localId: 'summary-read', definition: summaryReadService,
  acquire: Effect.succeed(Effect.fn('TraceDecay.readSummaries')(function* (input: Retrieval) {
    const result = retrieveSummaries(input);
    if (!result) return yield* new FeatureServiceError({ reason: 'invalid-input' });
    return result;
  })),
});
