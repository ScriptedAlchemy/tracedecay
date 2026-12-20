import * as Effect from 'effect/Effect';
import { AutomationError, type RunRecord } from './contracts.ts';
import { sha256 } from './receipt.ts';

const framed = (value: string) => Buffer.byteLength(value) + ':' + value;

/**
 * Deterministic run id for one scheduled occurrence. Every process that sees
 * the same ledger head in the same interval slot mints the same id, so the
 * ledger's `existing` reservation deduplicates concurrent and restarted
 * schedulers. The head (newest record of any status) changes after every
 * settlement, so a retry after cooldown in the same slot gets a new id.
 * A slot starts at a multiple of `everyMs`; an instant on the boundary belongs
 * to the slot it starts.
 */
export const occurrenceId = Effect.fn('TraceDecay.automationOccurrence')(function* (input: {
  readonly taskKey: string; readonly everyMs: number; readonly nowMs: number; readonly records: readonly RunRecord[];
}) {
  const { taskKey, everyMs, nowMs } = input;
  if (!Number.isSafeInteger(everyMs) || everyMs < 1 || !Number.isSafeInteger(nowMs) || nowMs < 0 || !taskKey)
    return yield* new AutomationError({ reason: 'invalid-input' });
  const slotStartMs = Math.floor(nowMs / everyMs) * everyMs;
  const head = input.records[0]?.runId ?? '';
  const digest = sha256(['tracedecay.automation.user-job-occurrence.v1', taskKey, String(everyMs), String(slotStartMs), head]
    .map(framed).join(''));
  return 'user_job_' + digest.slice('sha256:'.length);
});
