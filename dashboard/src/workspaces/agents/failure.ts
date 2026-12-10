import { type CountRow, rankedCounts } from './activity.ts';

/**
 * Failure classification for the analytics diagnostics fold.
 *
 * `outcome` is a free string on the wire, so classifying it is this build's
 * reading and not the daemon's. Two rules keep that reading honest:
 *
 *   1. The two lists below are exhaustive of what this build claims to
 *      recognize. Nothing else is guessed at from substrings.
 *   2. An outcome word in neither list is UNCLASSIFIED and is reported as
 *      such. Folding an unrecognized word into "not a failure" is how a new
 *      failure mode would land on this page as a clean bill of health.
 */

/** Outcome words this build reads as a failed call. */
const FAILED_OUTCOMES: readonly string[] = [
  'error',
  'failed',
  'failure',
  'timeout',
  'timed_out',
  'denied',
  'blocked',
  'refused',
  'rejected',
  'cancelled',
  'canceled',
];

/** Outcome words this build reads as a call that did not fail. `observed` is
 * here because hook-routing events carry it and they are not tool calls at
 * all, they are events the fold saw go past. */
const SETTLED_OUTCOMES: readonly string[] = [
  'success',
  'succeeded',
  'ok',
  'completed',
  'complete',
  'allow',
  'allowed',
  'observed',
];

type OutcomeClass = 'failed' | 'settled' | 'unclassified';

function classifyOutcome(outcome: string): OutcomeClass {
  const normalized = outcome.trim().toLowerCase();
  if (FAILED_OUTCOMES.includes(normalized)) return 'failed';
  if (SETTLED_OUTCOMES.includes(normalized)) return 'settled';
  return 'unclassified';
}

interface OutcomeReading {
  readonly failed: readonly { label: string; count: number }[];
  readonly settled: readonly { label: string; count: number }[];
  readonly unclassified: readonly { label: string; count: number }[];
  readonly failedTotal: number;
  readonly unclassifiedTotal: number;
  readonly counted: number;
}

/** `by_outcome`, split three ways. `counted` is the sum of everything the row
 * set carried, the only denominator these shares may be taken against, because
 * the window's own event count includes events this array never described. */
export function readOutcomes(rows: readonly CountRow[]): OutcomeReading {
  const ranked = rankedCounts(rows, 'outcome');
  const failed = ranked.filter((row) => classifyOutcome(row.label) === 'failed');
  const settled = ranked.filter((row) => classifyOutcome(row.label) === 'settled');
  const unclassified = ranked.filter((row) => classifyOutcome(row.label) === 'unclassified');
  const sum = (rowsIn: readonly { count: number }[]) =>
    rowsIn.reduce((total, row) => total + row.count, 0);
  return {
    failed,
    settled,
    unclassified,
    failedTotal: sum(failed),
    unclassifiedTotal: sum(unclassified),
    counted: sum(ranked),
  };
}

interface FailedEvent {
  readonly timestamp: number;
  readonly tool: string;
  readonly kind: string;
  readonly outcome: string;
}

/**
 * The failures on the served tape, and how long the tape was.
 *
 * `served` is reported alongside them because "none of the twenty events served
 * failed" and "no tape was served" are different readings, and only the first
 * one is evidence of anything.
 */
export function failedEvents(rows: readonly CountRow[]): {
  readonly events: readonly FailedEvent[];
  readonly served: number;
} {
  const parsed = rows
    .map((row) => ({
      timestamp: Number(row['timestamp'] ?? Number.NaN),
      tool: String(row['tool_name'] ?? ''),
      kind: String(row['event_kind'] ?? ''),
      outcome: String(row['outcome'] ?? ''),
    }))
    .filter((row) => Number.isFinite(row.timestamp) && row.timestamp > 0);
  return {
    events: parsed
      .filter((row) => classifyOutcome(row.outcome) === 'failed')
      .sort((a, b) => b.timestamp - a.timestamp),
    served: parsed.length,
  };
}
