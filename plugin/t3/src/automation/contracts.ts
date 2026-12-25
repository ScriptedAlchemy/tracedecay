import * as Context from 'effect/Context';
import * as Data from 'effect/Data';
import type * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';

/**
 * Shared vocabulary for standalone automation: scheduled file-delivery jobs and
 * summary convergence. Both the standalone CLI and the T3 host compose these
 * contracts; durable state lives in `runLedger.ts` and `summaryQueue.ts`.
 */

export class AutomationError extends Data.TaggedError('AutomationError')<{
  readonly reason: 'busy' | 'stale' | 'unavailable' | 'invalid-input' | 'invalid-record' | 'denied';
}> {}

/** Billing evidence for one attempt. `uncertain` means a paid request may have been accepted. */
export const Billing = Schema.Literals(['none', 'charged', 'uncertain']);
export type Billing = typeof Billing.Type;

export const AutomationSettings = Schema.Struct({
  /** Operator opt-in for any scheduled automation. */
  enabled: Schema.Boolean,
  /** Identity of the configured generation backend; `null` means unconfigured. */
  backend: Schema.NullOr(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(256))),
  /** Billing fence: paid generation runs only when the operator allowed it. */
  paidGeneration: Schema.Literals(['refused', 'allowed']),
});
export type AutomationSettings = typeof AutomationSettings.Type;

export const JobId = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,63}$/));

export const JobSchedule = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('manual') }),
  /** Opted-in cadence. One minute is the shortest interval the scheduler admits. */
  Schema.Struct({ kind: Schema.Literal('interval'), everyMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(60_000)) }),
]);

export const FileJob = Schema.Struct({
  id: JobId,
  enabled: Schema.Boolean,
  schedule: JobSchedule,
  /** Delay after a retryable failure before the scheduler tries again. */
  cooldownMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  /** Output path relative to the automation output directory. */
  output: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(256)),
  /** Only this operator-supplied text is used for standalone file generation. */
  prompt: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(32_000))),
  /** Whether producing the content calls a paid provider. */
  paid: Schema.Boolean,
});
export type FileJob = typeof FileJob.Type;

export const defaultJobCooldownMs = 300_000;
export const jobTaskKey = (id: string) => 'user_job:' + id;

export const RunTrigger = Schema.Literals(['scheduler', 'explicit']);
export type RunTrigger = typeof RunTrigger.Type;

/** `skipped` closes a reservation whose effect never started, e.g. after an opt-out while queued. */
export const RunStatus = Schema.Literals(['reserved', 'succeeded', 'failed', 'indeterminate', 'skipped']);
export type RunStatus = typeof RunStatus.Type;

export const DeliveryReceipt = Schema.Struct({
  disposition: Schema.Literals(['file-delivered', 'delivery-indeterminate']),
  targetDigest: Schema.String,
  contentDigest: Schema.String,
  manifestDigest: Schema.String,
});
export type DeliveryReceipt = typeof DeliveryReceipt.Type;

export const RunFailure = Schema.Struct({
  code: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(128)),
  retryable: Schema.Boolean,
});

export const SummaryUsage = Schema.Struct({
  status: Schema.Literals(['partial', 'complete']),
  inputTokens: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  outputTokens: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
}).check(Schema.makeFilter(value => value.inputTokens !== undefined || value.outputTokens !== undefined));
export type SummaryUsage = typeof SummaryUsage.Type;
export const decodeUsage = Schema.decodeUnknownEffect(SummaryUsage, { onExcessProperty: 'error' });

export const RunRecord = Schema.Struct({
  runId: Schema.String,
  taskKey: Schema.String,
  trigger: RunTrigger,
  status: RunStatus,
  backend: Schema.NullOr(Schema.String),
  startedAtMs: Schema.Int,
  completedAtMs: Schema.NullOr(Schema.Int),
  billing: Billing,
  usage: Schema.optionalKey(SummaryUsage),
  failure: Schema.NullOr(RunFailure),
  receipt: Schema.NullOr(DeliveryReceipt),
  /** Set when an operator explicitly accepted an indeterminate outcome. */
  acknowledgedAtMs: Schema.NullOr(Schema.Int),
});
export type RunRecord = typeof RunRecord.Type;

/** Terminal outcome written once over a reservation. */
export type RunOutcome =
  | { readonly status: 'succeeded'; readonly billing: Billing; readonly receipt: DeliveryReceipt }
  | { readonly status: 'failed'; readonly billing: Billing; readonly failure: typeof RunFailure.Type }
  | { readonly status: 'indeterminate'; readonly billing: Billing; readonly failure: typeof RunFailure.Type; readonly receipt: DeliveryReceipt | null }
  | { readonly status: 'skipped'; readonly billing: 'none'; readonly failure: typeof RunFailure.Type };

export const SummaryState = Schema.Literals(['pending', 'claimed', 'retryable', 'current', 'unavailable', 'permanent', 'uncertain']);
export type SummaryState = typeof SummaryState.Type;

export const SummaryKey = Schema.Struct({
  provider: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(64)),
  sessionId: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(256)),
});
export type SummaryKey = typeof SummaryKey.Type;

export const SummaryEntry = Schema.Struct({
  ...SummaryKey.fields,
  state: SummaryState,
  /** Newest observed source; the coverage a current summary must reach. */
  newestSourceId: Schema.Int,
  /** Coverage the last settled attempt actually read. */
  attemptedSourceId: Schema.Int,
  /** Bumped whenever new source arrives. */
  revision: Schema.Int,
  /** Compare-and-swap token bumped on every transition. */
  generation: Schema.Int,
  claimId: Schema.NullOr(Schema.String),
  /** Set once the claimed attempt may have reached a paid provider. */
  dispatchedAtMs: Schema.NullOr(Schema.Int),
  failureCode: Schema.NullOr(Schema.String),
  failureCount: Schema.Int,
  nextAttemptAtMs: Schema.Int,
  billing: Billing,
  /** When an operator last accepted an uncertain charge for this session; survives restarts. */
  acknowledgedAtMs: Schema.NullOr(Schema.Int),
});
export type SummaryEntry = typeof SummaryEntry.Type;

/** A claimed attempt. Every settlement compares against this exact claim id and the coverage it read. */
export type SummaryClaim = Pick<SummaryEntry, 'provider' | 'sessionId' | 'revision' | 'newestSourceId' | 'generation'> & {
  readonly claimId: string;
};

export type SummarySource = 'read' | 'unread';
export type SummaryOutcome =
  | { readonly state: 'current'; readonly billing: Billing }
  | { readonly state: 'retryable'; readonly source: SummarySource; readonly billing: Billing; readonly code: string; readonly nextAttemptAtMs: number }
  | { readonly state: 'unavailable' | 'permanent'; readonly source: SummarySource; readonly billing: Billing; readonly code: string }
  | { readonly state: 'uncertain'; readonly code: string };

/** A bounded answer awaiting publication. The receipt binds it to exact consent and evidence. */
export const SummaryAnswer = Schema.Struct({
  text: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(4_800)),
  billing: Billing,
});
export type SummaryAnswer = typeof SummaryAnswer.Type;

export interface PreparedSummary {
  readonly binding: string;
  /** Checks the same authority that supplied the evidence and approved the route. */
  readonly assertCurrent: Effect.Effect<void, GenerationFailure>;
  readonly dispatch: (context: {
    readonly beforeDispatch: Effect.Effect<void, GenerationFailure>;
    readonly reportUsage: (usage: SummaryUsage) => Effect.Effect<void, AutomationError>;
  }) => Effect.Effect<SummaryAnswer, GenerationFailure>;
  /** A publication with this identity must be replay-safe if its reply was lost. */
  readonly publish: (answer: SummaryAnswer, checkWriter: Effect.Effect<void, AutomationError>) => Effect.Effect<void, AutomationError>;
}

/**
 * A generation attempt that did not produce content. `sent` records whether
 * the paid provider may have accepted it; an adapter that cannot prove either
 * way omits it, and the attempt is treated as possibly charged.
 */
export class GenerationFailure extends Data.TaggedError('GenerationFailure')<{
  readonly code: string;
  readonly sent?: 'no' | 'yes' | 'unknown';
  readonly retryable: boolean;
}> {}

export const generationUnavailable = () =>
  new GenerationFailure({ code: 'generation-unavailable', sent: 'no', retryable: false });

/** Dispatch evidence for a failed attempt. Only explicit evidence makes it `no` or `yes`. */
export const dispatchStatus = (failure: GenerationFailure): 'no' | 'yes' | 'unknown' => failure.sent ?? 'unknown';

/** `unknown` means the target may already hold the new content. */
export class FileWriteFailure extends Data.TaggedError('FileWriteFailure')<{
  readonly code: string;
  readonly phase: 'not-started' | 'unknown';
}> {}

/** Current operator configuration, read again at every effect boundary. */
export class AutomationConfig extends Context.Service<AutomationConfig, {
  readonly settings: Effect.Effect<AutomationSettings, AutomationError>;
  readonly job: (id: string) => Effect.Effect<FileJob | null, AutomationError>;
  /** Whether the session's owner still consents to summarization. */
  readonly summaryConsent: (key: SummaryKey) => Effect.Effect<boolean, AutomationError>;
}>()('tracedecay/automation/AutomationConfig') {}

/** Produces a file job's content. Generation is billed when `job.paid`. */
export class ContentGenerator extends Context.Service<ContentGenerator, {
  readonly generate: (job: FileJob, runId: string, admission: {
    readonly backend: string | null;
    readonly reportUsage: (usage: SummaryUsage) => Effect.Effect<void, AutomationError>;
    readonly beforeDispatch: Effect.Effect<void, GenerationFailure>;
  }) => Effect.Effect<{ readonly text: string; readonly billing: Billing }, GenerationFailure>;
}>()('tracedecay/automation/ContentGenerator') {}

/** Generation and publication run under the same claim. Summary generation is always a paid request. */
export type SummaryGeneration =
  | { readonly prepare: (claim: SummaryClaim, saved: SummaryAnswer | null) => Effect.Effect<PreparedSummary, GenerationFailure> }
  | {
  readonly generate: (claim: SummaryClaim) => Effect.Effect<{ readonly billing: Billing }, GenerationFailure>;
};
export class SummaryGenerator extends Context.Service<SummaryGenerator, SummaryGeneration>()('tracedecay/automation/SummaryGenerator') {}

/** Writes job output confined beneath the automation output directory. */
export class FileSink extends Context.Service<FileSink, {
  readonly write: (relative: string, text: string) => Effect.Effect<
    { readonly targetDigest: string; readonly contentDigest: string }, FileWriteFailure>;
}>()('tracedecay/automation/FileSink') {}

/** Re-admission of a reserved run immediately before its effect. */
export type QueuedGateDecision =
  | { readonly action: 'deliver' }
  | { readonly action: 'skip'; readonly reason: 'automation-disabled' | 'backend-changed' | 'job-removed' | 'job-disabled' | 'destination-changed' | 'job-changed' | 'paid-refused' };

export type RetryRequest =
  | {
    readonly kind: 'summary'; readonly entry: SummaryEntry | null; readonly expectedGeneration: number;
    readonly acknowledgeUncertainBilling: boolean; readonly settings: AutomationSettings; readonly consent: boolean;
  }
  | {
    readonly kind: 'job'; readonly job: FileJob | null; readonly records: readonly RunRecord[]; readonly expectedRunId: string | null;
    readonly acknowledgeUncertainBilling: boolean; readonly settings: AutomationSettings;
  };

export type RetryRefusal =
  | 'not-found' | 'in-flight' | 'stale' | 'already-current' | 'automation-disabled' | 'backend-unconfigured'
  | 'paid-refused' | 'consent-withdrawn' | 'uncertain-unacknowledged' | 'not-retryable';

/** `acknowledge` asks the caller to record acceptance of an uncertain paid outcome before retrying. */
export type RetryDecision =
  | { readonly action: 'allow'; readonly acknowledge: boolean }
  | { readonly action: 'refuse'; readonly reason: RetryRefusal };
