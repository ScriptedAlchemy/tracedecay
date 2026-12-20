import * as Clock from 'effect/Clock';
import * as Data from 'effect/Data';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import {
  AutomationConfig, AutomationError, ContentGenerator, FileSink, JobId, jobTaskKey, SummaryGenerator, SummaryKey,
  type AutomationSettings, type FileJob, type RetryRefusal, type RunRecord, type SummaryEntry,
} from './contracts.ts';
import { acquireAutomationLease, type AutomationLeaseOptions } from './lease.ts';
import { RunLedger } from './runLedger.ts';
import {
  automationTick, invalidateSummarySource, observeSummarySource, restoreSummaryConsent, retrySummaryExplicitly,
  runJobExplicitly, withdrawSummaryConsent, type SummarySync,
} from './runtime.ts';
import { decideJob, type JobDecision } from './schedule.ts';
import { runScheduler, type TickReport } from './scheduler.ts';
import { SummaryQueue } from './summaryQueue.ts';

/**
 * One control surface for automation, shared by the T3 host and the
 * standalone CLI. Reads come from the durable store and need no lease.
 * Commands run only inside the store's lease holder, one at a time, so an
 * explicit request never becomes a second writer beside the scheduler.
 */

const positiveId = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const sourceId = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const runId = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(128));
/** Omitted means the operator has not accepted a possible charge. */
const acknowledge = { acknowledgeUncertainBilling: Schema.optionalKey(Schema.Boolean) };
const operation = <const L extends string>(name: L) => Schema.Literal(name);

const reads = [
  Schema.Struct({ operation: operation('status') }),
  Schema.Struct({ operation: operation('job'), jobId: JobId }),
  Schema.Struct({ operation: operation('summary'), ...SummaryKey.fields }),
  Schema.Struct({ operation: operation('summary-receipts'), ...SummaryKey.fields, after: Schema.optionalKey(sourceId) }),
] as const;

const commands = [
  /** One scheduling pass now, under the same gates as the scheduler. */
  Schema.Struct({ operation: operation('tick') }),
  /** `expectedRunId` is the newest run the operator saw, `null` for none. */
  Schema.Struct({ operation: operation('run-job'), jobId: JobId, expectedRunId: Schema.NullOr(runId), ...acknowledge }),
  Schema.Struct({ operation: operation('retry-summary'), ...SummaryKey.fields, expectedGeneration: positiveId, ...acknowledge }),
  Schema.Struct({ operation: operation('observe-source'), ...SummaryKey.fields, newestSourceId: positiveId }),
  /** Deleting a whole session is `newestSourceId: 0, erasedFromSourceId: 1`. */
  Schema.Struct({
    operation: operation('erase-source'), ...SummaryKey.fields, newestSourceId: sourceId, erasedFromSourceId: positiveId,
  }),
  Schema.Struct({ operation: operation('withdraw-consent'), ...SummaryKey.fields }),
  Schema.Struct({ operation: operation('restore-consent'), ...SummaryKey.fields, expectedGeneration: positiveId }),
] as const;

export const AutomationRead = Schema.Union(reads);
export type AutomationRead = typeof AutomationRead.Type;
export const AutomationCommand = Schema.Union(commands);
export type AutomationCommand = typeof AutomationCommand.Type;
export const AutomationRequest = Schema.Union([...reads, ...commands]);
export type AutomationRequest = typeof AutomationRequest.Type;

const readOperations: ReadonlySet<string> = new Set(['status', 'job', 'summary', 'summary-receipts']);
export const isAutomationRead = (request: AutomationRequest): request is AutomationRead => readOperations.has(request.operation);

const decodeRequest = Schema.decodeUnknownEffect(AutomationRequest);

/** Unknown fields are refused, so a misspelled acknowledgement never reads as its absence. */
export const decodeAutomationRequest = (input: unknown) => decodeRequest(input, { onExcessProperty: 'error' }).pipe(
  Effect.mapError(() => new AutomationError({ reason: 'invalid-input' })),
);

/** An explicit request the retry policy declined. Nothing was reserved, dispatched or written. */
export class AutomationRefused extends Data.TaggedError('AutomationRefused')<{
  readonly reason: 'refused';
  readonly refusal: RetryRefusal;
}> {}

export type JobStatus = { readonly job: FileJob; readonly latest: RunRecord | null; readonly next: JobDecision };

export type AutomationResponse =
  | { readonly operation: 'status'; readonly settings: AutomationSettings; readonly jobs: readonly JobStatus[] }
  | { readonly operation: 'job'; readonly job: FileJob | null; readonly records: readonly RunRecord[] }
  | { readonly operation: 'summary'; readonly entry: SummaryEntry | null }
  | {
    readonly operation: 'summary-receipts';
    readonly receipts: Effect.Success<ReturnType<SummaryQueue['Service']['receipts']>>;
  }
  | ({ readonly operation: 'tick' } & TickReport)
  | { readonly operation: 'run-job'; readonly outcome: 'settled' | 'duplicate'; readonly record: RunRecord }
  | {
    readonly operation: 'retry-summary' | 'observe-source' | 'erase-source' | 'withdraw-consent' | 'restore-consent';
    readonly entry: SummaryEntry | null;
  };

export type AutomationServices = RunLedger | SummaryQueue | AutomationConfig | ContentGenerator | SummaryGenerator | FileSink;

const respond = (response: AutomationResponse) => response;
const refused = (refusal: RetryRefusal) => new AutomationRefused({ reason: 'refused', refusal });

/** Answers a read from the durable store. It takes no lease and writes nothing. */
export const readAutomation = Effect.fn('TraceDecay.readAutomation')(function* <R>(
  request: AutomationRead, jobs: Effect.Effect<readonly FileJob[], AutomationError, R>,
) {
  const ledger = yield* RunLedger;
  const config = yield* AutomationConfig;
  switch (request.operation) {
    case 'status': {
      const settings = yield* config.settings;
      const nowMs = yield* Clock.currentTimeMillis;
      const statuses = yield* Effect.forEach(yield* jobs, job => ledger.admissionRecords(jobTaskKey(job.id), settings.backend).pipe(
        Effect.map((records): JobStatus => ({ job, latest: records[0] ?? null, next: decideJob(settings, job, records, nowMs) })),
      ));
      return respond({ operation: 'status', settings, jobs: statuses });
    }
    case 'job': {
      const job = yield* config.job(request.jobId);
      const records = yield* ledger.records(jobTaskKey(request.jobId));
      return respond({ operation: 'job', job, records });
    }
    case 'summary': {
      const entry = yield* SummaryQueue.use(queue => queue.read(request));
      return respond({ operation: 'summary', entry });
    }
    case 'summary-receipts':
      return respond({ operation: 'summary-receipts',
        receipts: yield* SummaryQueue.use(queue => queue.receipts(request, request.after ?? 0)) });
  }
});

const keyOf = ({ provider, sessionId }: SummaryKey) => ({ provider, sessionId });

const runCommand = Effect.fn('TraceDecay.automationCommand')(function* <R>(
  command: AutomationCommand, input: { readonly jobs: Effect.Effect<readonly FileJob[], AutomationError, R>; readonly summaryLimit: number },
) {
  const acknowledgeUncertainBilling = 'acknowledgeUncertainBilling' in command && command.acknowledgeUncertainBilling === true;
  switch (command.operation) {
    case 'tick': {
      const report = yield* automationTick({ nowMs: yield* Clock.currentTimeMillis, jobs: input.jobs, summaryLimit: input.summaryLimit });
      return respond({ operation: 'tick', ...report });
    }
    case 'run-job': {
      const result = yield* runJobExplicitly({ jobId: command.jobId, expectedRunId: command.expectedRunId, acknowledgeUncertainBilling });
      if (result.status === 'refused') return yield* refused(result.reason);
      return respond({ operation: 'run-job', outcome: result.result.kind, record: result.result.record });
    }
    case 'retry-summary': {
      const result = yield* retrySummaryExplicitly({
        key: keyOf(command), expectedGeneration: command.expectedGeneration, acknowledgeUncertainBilling,
      });
      if (result.status === 'refused') return yield* refused(result.reason);
      return respond({ operation: 'retry-summary', entry: result.entry });
    }
    case 'observe-source':
      return respond({ operation: command.operation, entry: yield* observeSummarySource(keyOf(command), command.newestSourceId) });
    case 'erase-source': {
      const change = { newestSourceId: command.newestSourceId, erasedFromSourceId: command.erasedFromSourceId };
      if (change.newestSourceId >= change.erasedFromSourceId) return yield* new AutomationError({ reason: 'invalid-input' });
      return respond({ operation: command.operation, entry: yield* invalidateSummarySource(keyOf(command), change) });
    }
    case 'withdraw-consent':
      return respond({ operation: command.operation, entry: yield* withdrawSummaryConsent(keyOf(command)) });
    case 'restore-consent':
      return respond({
        operation: command.operation, entry: yield* restoreSummaryConsent(keyOf(command), command.expectedGeneration),
      });
  }
});

export type AutomationControlOptions = AutomationLeaseOptions & SummarySync & {
  readonly jobs: Effect.Effect<readonly FileJob[], AutomationError>;
  /** Summary claims per pass, at most 64. */
  readonly summaryLimit: number;
  /** When set, the holder also runs the scheduler at this cadence, taking turns with commands. */
  readonly tickEveryMs?: number;
};

export interface AutomationControl {
  readonly owner: string;
  readonly execute: (command: AutomationCommand) => Effect.Effect<AutomationResponse, AutomationError | AutomationRefused>;
}

/**
 * Makes this scope the store's lease holder. Acquisition fails `busy` while
 * another live owner holds the lease, and the previous holder's open work is
 * recovered first. Commands and scheduler passes take turns. Losing the lease
 * interrupts the running command and fails it and every later one `stale`.
 * Closing the scope interrupts the running command, waits for its runners to
 * settle and then releases the lease.
 */
export const makeAutomationControl = Effect.fn('TraceDecay.automationControl')(function* (options: AutomationControlOptions) {
  const context = yield* Effect.context<AutomationServices>();
  const lease = yield* acquireAutomationLease(options);
  const guarded = <A, E>(work: Effect.Effect<A, E, AutomationServices>) =>
    lease.guard(Effect.andThen(options.syncHistory ?? Effect.void, work)).pipe(Effect.provideContext(context));
  const execute = (command: AutomationCommand) => guarded(runCommand(command, options));
  if (options.tickEveryMs !== undefined) {
    const scheduler = runScheduler({
      tickEveryMs: options.tickEveryMs,
      tick: nowMs => guarded(automationTick({ nowMs, jobs: options.jobs, summaryLimit: options.summaryLimit })),
    });
    yield* Effect.raceFirst(scheduler, lease.lost).pipe(Effect.provideContext(context), Effect.ignore, Effect.forkScoped);
  }
  return { owner: lease.owner, execute } satisfies AutomationControl;
});

/**
 * Serves one request. A read uses the store directly; a command takes the
 * lease for its own duration, so it is refused `busy` while another process
 * holds the store instead of writing beside it.
 */
export const executeAutomationRequest = (request: AutomationRequest, options: AutomationControlOptions) =>
  isAutomationRead(request)
    ? readAutomation(request, options.jobs)
    : Effect.scoped(makeAutomationControl(options).pipe(Effect.flatMap(control => control.execute(request))));
