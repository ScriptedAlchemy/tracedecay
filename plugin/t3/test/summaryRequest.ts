import * as Effect from 'effect/Effect';
import type { Billing, GenerationFailure, SummaryClaim, SummaryGeneration } from '../src/automation/contracts.ts';

/**
 * Generates summaries from evidence that never changes. `send` runs where the paid provider would be called, once the
 * worker has admitted the request.
 */
export const summaryRequest = (
  send: (claim: SummaryClaim) => Effect.Effect<{ readonly billing: Billing }, GenerationFailure>,
): SummaryGeneration => ({
  prepare: claim => Effect.succeed({
    binding: 'approved',
    assertCurrent: Effect.void,
    dispatch: ({ beforeDispatch }) => beforeDispatch.pipe(
      Effect.andThen(Effect.suspend(() => send(claim))), Effect.map(({ billing }) => ({ text: 'Checked', billing }))),
    publish: () => Effect.void,
  }),
});
