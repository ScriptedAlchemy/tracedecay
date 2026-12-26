import * as Effect from 'effect/Effect';
import { RunLedger } from './runLedger.ts';
import { SummaryQueue } from './summaryQueue.ts';

/**
 * Closes work without a runner. The caller must hold the automation lease and
 * run nothing else, so an open row belongs to a stopped holder or to an earlier
 * pass whose own settlement the store refused. A reservation without an outcome
 * may have generated or written, so it becomes `indeterminate` and blocks
 * scheduling until an operator acknowledges it; it is never re-run. A summary
 * claim that reached its paid dispatch becomes `uncertain`; an undispatched claim
 * returns to `pending`. Running recovery again finds nothing left to close.
 */
export const recoverAutomation = Effect.fn('TraceDecay.recoverAutomation')(function* (input: { readonly nowMs: number }) {
  const ledger = yield* RunLedger;
  const queue = yield* SummaryQueue;
  // Every pass asks, so an idle one only reads.
  const runs = (yield* ledger.inFlight()).length ? yield* ledger.recover(input.nowMs) : 0;
  const claims = (yield* queue.abandonedClaims()).length ? yield* queue.recover() : 0;
  return { runs, claims };
});
