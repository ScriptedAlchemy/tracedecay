import * as Effect from 'effect/Effect';
import { AutomationConfig, type AutomationError, type Billing } from './contracts.ts';
import { RunLedger } from './runLedger.ts';
import { SummaryQueue } from './summaryQueue.ts';

const ignoreStale = <A, R>(effect: Effect.Effect<A, AutomationError, R>) =>
  effect.pipe(Effect.asVoid, Effect.catchIf(error => error.reason === 'stale', () => Effect.void));

/**
 * Closes work a stopped lease holder left open. The caller must hold the
 * automation lease. A reservation without an outcome may have generated or
 * written, so it becomes `indeterminate` and blocks scheduling until an
 * operator acknowledges it; it is never re-run. A summary claim that reached
 * its paid dispatch becomes `uncertain`; an undispatched claim returns to
 * `pending`. Running recovery again finds nothing left to close.
 */
export const recoverAutomation = Effect.fn('TraceDecay.recoverAutomation')(function* (input: { readonly nowMs: number }) {
  const ledger = yield* RunLedger;
  const queue = yield* SummaryQueue;
  const config = yield* AutomationConfig;
  let runs = 0;
  for (const record of yield* ledger.inFlight()) {
    const jobId = record.taskKey.startsWith('user_job:') ? record.taskKey.slice('user_job:'.length) : null;
    // An unreadable or removed definition cannot prove the run was free.
    const job = jobId === null ? null : yield* config.job(jobId).pipe(Effect.orElseSucceed(() => null));
    const billing: Billing = job !== null && !job.paid ? 'none' : 'uncertain';
    yield* ignoreStale(ledger.settle(record.runId, {
      status: 'indeterminate', billing, failure: { code: 'interrupted', retryable: false }, receipt: null,
    }, input.nowMs));
    runs++;
  }
  let claims = 0;
  for (const entry of yield* queue.abandonedClaims()) {
    if (entry.claimId === null) continue;
    const released = yield* queue.releaseAbandoned(entry, entry.claimId).pipe(
      Effect.catchIf(error => error.reason === 'stale', () => Effect.succeed(null)),
    );
    if (released !== null && released.state !== 'claimed') claims++;
  }
  return { runs, claims };
});
