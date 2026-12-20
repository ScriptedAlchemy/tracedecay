import * as Effect from 'effect/Effect';
import { AutomationConfig, AutomationError, type SummaryEntry, type SummaryKey } from './contracts.ts';
import { consentWithdrawn, SummaryQueue } from './summaryQueue.ts';

const queued = (entry: SummaryEntry) => entry.state === 'pending' || entry.state === 'retryable' ||
  (entry.state === 'claimed' && entry.dispatchedAtMs === null);

/**
 * Parks one session's queued summary work when its owner withdraws consent.
 * New source never reopens a parked session; only `restoreSummaryConsent` does.
 * Undispatched claims are revoked. A dispatched attempt retains its billing
 * record. A concurrent change is `stale`.
 */
export const withdrawSummaryConsent = Effect.fn('TraceDecay.withdrawSummaryConsent')(function* (key: SummaryKey) {
  const queue = yield* SummaryQueue;
  const entry = yield* queue.read(key);
  if (entry === null || (!queued(entry) && entry.state !== 'claimed')) return entry;
  return yield* queue.park(entry, entry.generation, consentWithdrawn);
});

/** Returns a consent-parked session to the queue once its owner consents again. */
export const restoreSummaryConsent = Effect.fn('TraceDecay.restoreSummaryConsent')(function* (key: SummaryKey, expectedGeneration: number) {
  const queue = yield* SummaryQueue;
  const config = yield* AutomationConfig;
  const entry = yield* queue.read(key);
  if (entry === null) return yield* new AutomationError({ reason: 'denied' });
  if (entry.state !== 'unavailable' || entry.failureCode !== consentWithdrawn || entry.generation !== expectedGeneration)
    return yield* new AutomationError({ reason: 'stale' });
  if (!(yield* config.summaryConsent(key))) return yield* new AutomationError({ reason: 'denied' });
  return yield* queue.reopen(key, expectedGeneration);
});

/**
 * Sweeps queued work against current consent before a convergence pass, so a
 * withdrawal recorded only by the consent authority still parks durably. It
 * reads at most `maxEntries` in queue order per pass; anything beyond is still
 * checked at claim time. An entry changed during the sweep is left for the
 * next pass.
 */
export const parkWithdrawnSummaries = Effect.fn('TraceDecay.parkWithdrawnSummaries')(function* (input: {
  readonly pageSize: number; readonly maxEntries: number;
}) {
  const queue = yield* SummaryQueue;
  const config = yield* AutomationConfig;
  let checked = 0;
  let parked = 0;
  let cursor = 0;
  while (checked < input.maxEntries) {
    // The queue serves at most 64 rows per page.
    const size = Math.min(input.pageSize, 64, input.maxEntries - checked);
    const page = yield* queue.listQueued(cursor, size);
    for (const { queueId, entry } of page) {
      cursor = queueId;
      checked++;
      if (yield* config.summaryConsent({ provider: entry.provider, sessionId: entry.sessionId })) continue;
      const outcome = yield* queue.park(entry, entry.generation, consentWithdrawn).pipe(
        Effect.as(true), Effect.catchIf(error => error.reason === 'stale', () => Effect.succeed(false)),
      );
      if (outcome) parked++;
    }
    if (page.length < size) break;
  }
  return { checked, parked };
});
