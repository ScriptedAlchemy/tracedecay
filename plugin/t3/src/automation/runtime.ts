import { randomUUID } from 'node:crypto';
import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Schedule from 'effect/Schedule';
import * as Schema from 'effect/Schema';
import {
  AutomationConfig, AutomationError, AutomationSettings, ContentGenerator, FileJob, jobTaskKey, SummaryGenerator,
  type Billing, type GenerationFailure, type SummaryClaim, type SummaryKey,
} from './contracts.ts';
import { runFileJob } from './fileJob.ts';
import { fileSinkLayer } from './fileWrite.ts';
import { decideQueued } from './queuedGate.ts';
import { recoverAutomation } from './recovery.ts';
import { retryFileJob, retrySummary } from './retry.ts';
import { authorizeRetry } from './retryPolicy.ts';
import { RunLedger, runLedgerLayer } from './runLedger.ts';
import { runScheduler, schedulerTick } from './scheduler.ts';
import { parkWithdrawnSummaries } from './summaryOptOut.ts';
import { SummaryQueue, summaryQueueLayer } from './summaryQueue.ts';
import { convergeOnce } from './summaryWorker.ts';

export { restoreSummaryConsent, withdrawSummaryConsent } from './summaryOptOut.ts';

export type AutomationStoreOptions = {
  /** One SQLite file holds the run ledger, the scheduling lease and the summary queue. */
  readonly file: string;
  /** Job output directory; every job writes beneath it. */
  readonly outputRoot: string;
};

export type AutomationLeaseOptions = {
  /** Unique per process instance. */
  readonly owner: string;
  readonly leaseTtlMs: number;
};

/** Durable automation services for one store. Callers provide AutomationConfig and the generators. */
export const automationStoreLayer = (options: AutomationStoreOptions) => Layer.mergeAll(
  runLedgerLayer(options.file), summaryQueueLayer(options.file), fileSinkLayer(options.outputRoot),
);

/**
 * Runs `work` as the store's single automation authority. The lease is taken
 * first (`busy` while another live process holds it), the previous holder's
 * open work is recovered, and the lease is renewed beside `work` and released
 * after it. Losing the lease interrupts `work` and fails with `stale`.
 */
export const withAutomationLease = <A, E, R>(options: AutomationLeaseOptions, work: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    if (!Number.isSafeInteger(options.leaseTtlMs) || options.leaseTtlMs < 3)
      return yield* new AutomationError({ reason: 'invalid-input' });
    const ledger = yield* RunLedger;
    const renew = Clock.currentTimeMillis.pipe(Effect.flatMap(now => ledger.renewLease(options.owner, now, options.leaseTtlMs)));
    const keepAlive = renew.pipe(Effect.repeat(Schedule.spaced(Math.floor(options.leaseTtlMs / 3))), Effect.andThen(Effect.never));
    return yield* Effect.scoped(Effect.gen(function* () {
      yield* Effect.acquireRelease(
        Clock.currentTimeMillis.pipe(Effect.flatMap(now => ledger.acquireLease(options.owner, now, options.leaseTtlMs))),
        () => ledger.releaseLease(options.owner).pipe(Effect.ignore),
      );
      yield* recoverAutomation({ nowMs: yield* Clock.currentTimeMillis });
      return yield* Effect.raceFirst(work, keepAlive);
    }));
  }).pipe(Effect.withSpan('TraceDecay.withAutomationLease'));

const runJob = (job: FileJob, runId: string, trigger: 'scheduler' | 'explicit') => Clock.currentTimeMillis.pipe(
  Effect.flatMap(nowMs => runFileJob({ job, runId, trigger, nowMs, gate: decideQueued })),
);

/** One scheduling pass over `jobs` followed by summary convergence. */
export const automationTick = <R>(input: {
  readonly nowMs: number;
  readonly jobs: Effect.Effect<readonly FileJob[], AutomationError, R>;
  readonly summaryLimit: number;
}) => schedulerTick({
  nowMs: input.nowMs,
  jobs: input.jobs,
  runJob: (job, runId) => runJob(job, runId, 'scheduler'),
  // Withdrawn consent parks durably before any claim; the worker checks again before each dispatch.
  converge: nowMs => parkWithdrawnSummaries({ pageSize: 64, maxEntries: 256 }).pipe(
    Effect.andThen(convergeOnce({ nowMs, limit: input.summaryLimit })),
  ),
});

/** Long-running scheduler: lease, recovery, then ticks until interrupted. */
export const runAutomation = <R>(input: AutomationLeaseOptions & {
  readonly tickEveryMs: number;
  readonly summaryLimit: number;
  readonly jobs: Effect.Effect<readonly FileJob[], AutomationError, R>;
}) => withAutomationLease(input, runScheduler({
  tickEveryMs: input.tickEveryMs,
  tick: nowMs => automationTick({ nowMs, jobs: input.jobs, summaryLimit: input.summaryLimit }),
}));

/**
 * Runs one job on explicit operator request. `expectedRunId` is the newest run
 * the operator saw (null for none). A run whose paid outcome is unknown is
 * superseded only with `acknowledgeUncertainBilling`. Opt-in, billing and
 * destination fences are checked again immediately before generation.
 */
export const runJobExplicitly = (input: {
  readonly jobId: string; readonly expectedRunId: string | null; readonly acknowledgeUncertainBilling: boolean;
}) => Clock.currentTimeMillis.pipe(Effect.flatMap(nowMs => retryFileJob({
  ...input, nowMs, runId: 'user_job_explicit_' + randomUUID().replaceAll('-', ''), authorize: authorizeRetry,
  run: (job, runId) => runJob(job, runId, 'explicit'),
})));

/**
 * Returns one session to the convergence queue on explicit operator request.
 * It never dispatches a paid request itself; the scheduler claims it under
 * the current fences.
 */
export const retrySummaryExplicitly = (input: {
  readonly key: SummaryKey; readonly expectedGeneration: number; readonly acknowledgeUncertainBilling: boolean;
}) => retrySummary({ ...input, authorize: authorizeRetry });

/**
 * Records new source for a session; the queue decides whether its summary must
 * converge again. A newest id below the recorded one fails `stale`: report
 * erased or rewritten source with `invalidateSummarySource`.
 */
export const observeSummarySource = (key: SummaryKey, newestSourceId: number) =>
  SummaryQueue.use(queue => queue.observe(key, newestSourceId));

/** Source from `erasedFromSourceId` on was erased or rewritten; `newestSourceId` is what remains (0 for none). */
export const invalidateSummarySource = (key: SummaryKey, change: { readonly newestSourceId: number; readonly erasedFromSourceId: number }) =>
  SummaryQueue.use(queue => queue.invalidate(key, change));


/**
 * What a host or the standalone CLI supplies. Every effect closes over its own
 * resources. Settings and jobs are decoded by schema at this boundary, so an
 * invalid definition (including an interval under one minute) is refused as
 * `invalid-record`. A generator failure that cannot prove whether the paid
 * request was sent omits `sent` and is treated as possibly charged.
 */
export interface AutomationHostAdapter {
  readonly settings: Effect.Effect<unknown, AutomationError>;
  readonly jobs: Effect.Effect<readonly unknown[], AutomationError>;
  readonly summaryConsent: (key: SummaryKey) => Effect.Effect<boolean, AutomationError>;
  readonly generateContent: (job: FileJob, runId: string) => Effect.Effect<{ readonly text: string; readonly billing: Billing }, GenerationFailure>;
  readonly generateSummary: (claim: SummaryClaim) => Effect.Effect<{ readonly billing: Billing }, GenerationFailure>;
}

const decodeSettings = Schema.decodeUnknownEffect(AutomationSettings);
const decodeJobs = Schema.decodeUnknownEffect(Schema.Array(FileJob));
const invalidRecord = () => new AutomationError({ reason: 'invalid-record' });

/** Decoded job definitions; ids must be unique. */
export const adapterJobs = (adapter: AutomationHostAdapter) => adapter.jobs.pipe(
  Effect.flatMap(jobs => decodeJobs(jobs).pipe(Effect.mapError(invalidRecord))),
  Effect.flatMap(jobs => new Set(jobs.map(job => job.id)).size === jobs.length ? Effect.succeed(jobs) : Effect.fail(invalidRecord())),
);

/** AutomationConfig and both generators from one host adapter. */
export const automationHostLayer = (adapter: AutomationHostAdapter) => Layer.mergeAll(
  Layer.succeed(AutomationConfig, {
    settings: adapter.settings.pipe(Effect.flatMap(value => decodeSettings(value).pipe(Effect.mapError(invalidRecord)))),
    job: id => adapterJobs(adapter).pipe(Effect.map(jobs => jobs.find(job => job.id === id) ?? null)),
    summaryConsent: adapter.summaryConsent,
  }),
  Layer.succeed(ContentGenerator, { generate: adapter.generateContent }),
  Layer.succeed(SummaryGenerator, { generate: adapter.generateSummary }),
);

/** Ledger state an operator needs before an explicit run or acknowledgement. */
export const readJobState = (jobId: string) => Effect.gen(function* () {
  const config = yield* AutomationConfig;
  const ledger = yield* RunLedger;
  return { job: yield* config.job(jobId), records: yield* ledger.records(jobTaskKey(jobId)) };
});

export const readSummaryState = (key: SummaryKey) => SummaryQueue.use(queue => queue.read(key));
