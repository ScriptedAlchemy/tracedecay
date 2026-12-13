import { FeatureServiceError, implementFeatureService, summaryReadService } from '@t3tools/plugin-api/feature-services';
import * as Effect from 'effect/Effect';

type Retrieval = typeof summaryReadService.input.Type;
type Result = typeof summaryReadService.output.Type;

// Keep the rank calculation stable across saved T3 cursors. A page may only
// carry statistical features from one authorized corpus.
export function retrieveSummaries(input: Retrieval): Result | undefined {
  const { operation } = input;
  switch (operation) {
    case 'search': {
      if (input.documents.some(row => row.frequencies.length !== input.weights.length)) return undefined;
      const scores = input.documents.map(({ chars, frequencies }) => {
        const norm = 1.2 * (1 - 0.75 + (0.75 * chars) / input.averageChars);
        return frequencies.reduce((score, count, i) =>
          score + (input.weights[i]! * count * 2.2) / (count + norm), 0);
      });
      if (scores.some(score => !Number.isFinite(score) || score < 0)) return undefined;
      return { operation, scores };
    }
    case 'expand': {
      let remaining = input.budget;
      return { operation, lengths: input.lengths.map(size => {
        const take = Math.min(remaining, size ?? 0);
        remaining -= take;
        return take;
      }) };
    }
    case 'handoff': {
      // Prefer evidence immediately before the verbatim tail. Each offer is
      // atomic, even when a long source spans several leaf summaries.
      const groups: number[] = [];
      for (let i = input.groupSizes.length - 1; i >= 0 && groups.length < input.limit; i--)
        if (input.groupSizes[i]) groups.push(i);
      return { operation, groups };
    }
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
