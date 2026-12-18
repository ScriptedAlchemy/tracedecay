import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import {
  AutomationConfig, dispatchStatus, SummaryGenerator, type AutomationError, type GenerationFailure, type SummaryClaim,
  type SummaryOutcome,
} from './contracts.ts';
import { consentWithdrawn, SummaryQueue } from './summaryQueue.ts';

export const retryDelayMs = (failures: number) =>
  Math.min(3_600_000, 30_000 * 2 ** Math.max(0, failures - 1));

function failedGeneration(failure: GenerationFailure, failureCount: number, nowMs: number): SummaryOutcome {
  const { code, retryable } = failure;
  const sent = dispatchStatus(failure);
  if (sent === 'unknown') return { state: 'uncertain', code };
  const billing = sent === 'yes' ? 'charged' : 'none';
  if (!retryable) return { state: 'permanent', code, billing };
  return { state: 'retryable', code, billing, nextAttemptAtMs: nowMs + retryDelayMs(failureCount + 1) };
}

const isStale = (error: AutomationError) => error.reason === 'stale';

export const convergeOnce = Effect.fn('TraceDecay.convergeSummaries')(function* (input: { nowMs: number; limit: number }) {
  const config = yield* AutomationConfig;
  const settings = yield* config.settings;
  const report = { claimed: 0, current: 0, retryable: 0, permanent: 0, unavailable: 0, uncertain: 0, released: 0, stale: 0 };
  if (!settings.enabled || settings.backend === null || settings.paidGeneration !== 'allowed') return report;

  const queue = yield* SummaryQueue;
  const generator = yield* SummaryGenerator;
  const settle = (claim: SummaryClaim, outcome: SummaryOutcome) => queue.settle(claim, outcome).pipe(
    Effect.map(entry => entry.state === 'pending' ? 'stale' as const : outcome.state),
  );

  return yield* Effect.uninterruptibleMask(restore => Effect.gen(function* () {
    // Install cleanup before cancellation can leave a claimed batch behind.
    const claims = yield* queue.claimDue(input.nowMs, input.limit);
    report.claimed = claims.length;
    let completed = 0;
    let dispatched: SummaryClaim | undefined;

    const attempt = Effect.fn('TraceDecay.convergeSummaryClaim')(function* (claim: SummaryClaim) {
      const entry = yield* restore(queue.read(claim));
      if (entry?.claimId !== claim.claimId) return 'stale' as const;

      if (claim.newestSourceId === 0) {
        return yield* settle(claim, { state: 'unavailable', code: 'source-erased', billing: 'none' });
      }

      // An opt-out or billing change during the pass applies to the next paid request, not the next pass.
      const fenced = yield* restore(Effect.suspend(() => config.settings).pipe(Effect.map(current =>
        !current.enabled || current.backend === null || current.paidGeneration !== 'allowed')));
      if (fenced) {
        yield* queue.releaseAbandoned(claim, claim.claimId);
        return 'released' as const;
      }

      const key = { provider: claim.provider, sessionId: claim.sessionId };
      const consent = yield* restore(Effect.suspend(() => config.summaryConsent(key)));
      if (!consent) {
        return yield* settle(claim, { state: 'unavailable', code: consentWithdrawn, billing: 'none' });
      }

      // Check for cancellation before dispatch, then preserve its result through cleanup.
      const active = yield* restore(Effect.uninterruptible(Effect.gen(function* () {
        const dispatchedClaim = yield* queue.dispatch(claim, input.nowMs);
        dispatched = dispatchedClaim;
        return dispatchedClaim;
      })));
      const outcome = yield* restore(Effect.suspend(() => generator.generate(active)).pipe(Effect.match({
        onSuccess: ({ billing }): SummaryOutcome => ({ state: 'current', billing }),
        onFailure: failure => failedGeneration(failure, entry.failureCount, input.nowMs),
      })));
      return yield* settle(active, outcome);
    });

    return yield* Effect.gen(function* () {
      for (const claim of claims) {
        const state = yield* attempt(claim).pipe(Effect.catchIf(isStale, () => Effect.succeed('stale' as const)));
        report[state]++;
        dispatched = undefined;
        completed++;
      }
      return report;
    }).pipe(Effect.onExitIf(Exit.isFailure, exit => {
      const code = Exit.hasInterrupts(exit) ? 'interrupted' : 'attempt-aborted';
      return Effect.forEach(claims.slice(completed), claim => {
        const cleanup = dispatched?.claimId === claim.claimId
          ? queue.settle(dispatched, { state: 'uncertain', code })
          : queue.releaseAbandoned(claim, claim.claimId);
        return cleanup.pipe(Effect.asVoid, Effect.catchIf(isStale, () => Effect.void));
      }, { discard: true });
    }));
  }));
});
