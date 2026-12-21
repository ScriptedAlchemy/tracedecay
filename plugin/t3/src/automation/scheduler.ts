import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import { AutomationConfig, AutomationError, jobTaskKey, type FileJob, type RunRecord } from './contracts.ts';
import { occurrenceId } from './occurrence.ts';
import { checkAutomationWriter, RunLedger } from './runLedger.ts';
import { decideJob, type JobSkipReason } from './schedule.ts';

export type TickReport = {
  readonly ran: number;
  readonly failed: number;
  readonly skipped: Partial<Record<JobSkipReason, number>>;
  readonly converged: boolean;
};

/**
 * One scheduling pass. Due jobs run one at a time under deterministic
 * occurrence ids, so a pass repeated by a restarted or concurrent process
 * reuses the existing reservation instead of running again. A job's failure
 * is counted and the pass continues while the writer can access the store.
 * Summary convergence runs last.
 */
export const schedulerTick = Effect.fn('TraceDecay.automationTick')(function* <RJobs, RRun, RConverge>(input: {
  readonly nowMs: number;
  readonly jobs: Effect.Effect<readonly FileJob[], AutomationError, RJobs>;
  readonly runJob: (job: FileJob, runId: string, backend: string | null) => Effect.Effect<
    { readonly kind: 'duplicate' | 'settled'; readonly record: RunRecord }, AutomationError, RRun>;
  readonly converge: (nowMs: number) => Effect.Effect<unknown, AutomationError, RConverge>;
}) {
  const ledger = yield* RunLedger;
  const config = yield* AutomationConfig;
  const settings = yield* config.settings;
  const skipped: Partial<Record<JobSkipReason, number>> = {};
  let ran = 0;
  let failed = 0;
  for (const job of yield* input.jobs) {
    const outcome = yield* Effect.gen(function* () {
      const taskKey = jobTaskKey(job.id);
      const records = yield* ledger.admissionRecords(taskKey, settings.backend);
      const decision = decideJob(settings, job, records, input.nowMs);
      if (decision.action === 'skip') return decision.reason;
      if (job.schedule.kind !== 'interval') return 'manual' as const;
      const runId = yield* occurrenceId({ taskKey, everyMs: job.schedule.everyMs, nowMs: input.nowMs, records });
      const result = yield* input.runJob(job, runId, settings.backend);
      if (result.kind === 'duplicate') return 'duplicate' as const;
      if (result.record.status === 'skipped') return 'admission-changed' as const;
      return result.record.status === 'succeeded' ? 'ran' as const : 'failed' as const;
    }).pipe(Effect.catch(error => Effect.gen(function* () {
      if (error.reason === 'busy' || error.reason === 'stale') return yield* error;
      if (error.reason === 'unavailable') yield* checkAutomationWriter;
      yield* Effect.logWarning('automation job failed', job.id, error.reason);
      return 'failed' as const;
    })));
    if (outcome === 'ran') ran++;
    else if (outcome === 'failed') failed++;
    else skipped[outcome] = (skipped[outcome] ?? 0) + 1;
  }
  yield* checkAutomationWriter;
  const converged = yield* input.converge(input.nowMs).pipe(
    Effect.as(true),
    Effect.catchIf(error => error.reason !== 'busy' && error.reason !== 'stale',
      error => Effect.as(Effect.logWarning('summary convergence failed', error.reason), false)),
  );
  return { ran, failed, skipped, converged } satisfies TickReport;
});

/**
 * Ticks on the Effect clock until interrupted. Ticks never overlap and a
 * failed tick never stops the loop. Run it inside `withAutomationLease`, which
 * makes this process the store's only scheduling authority and recovers the
 * previous holder's open work first. Interruption stops ticking and
 * interrupts the running tick, whose runners settle their own reservations.
 */
export const runScheduler = Effect.fn('TraceDecay.runAutomationScheduler')(function* <R>(input: {
  readonly tickEveryMs: number;
  readonly tick: (nowMs: number) => Effect.Effect<unknown, AutomationError, R>;
}) {
  if (!Number.isSafeInteger(input.tickEveryMs) || input.tickEveryMs < 1)
    return yield* new AutomationError({ reason: 'invalid-input' });
  const tick = Clock.currentTimeMillis.pipe(
    Effect.flatMap(input.tick),
    Effect.catch(error => Effect.logWarning('automation tick failed', error.reason)),
  );
  return yield* tick.pipe(Effect.andThen(Effect.sleep(input.tickEveryMs)), Effect.forever);
});
