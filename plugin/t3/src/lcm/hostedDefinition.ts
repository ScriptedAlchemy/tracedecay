import { MessageId, NodeId, PluginOperationScope, RunId, ThreadId, TurnItemId } from '@t3tools/contracts';
import { defineFeatureOperation } from '@t3tools/plugin-api/feature';
import { defineFeatureCommand, type FeatureDomainDeclaration, type FeatureTaskDeclaration } from '@t3tools/plugin-api/feature-domain';
import type { FeatureFinalizationDeclaration } from '@t3tools/plugin-api/feature-finalization';
import type { FeatureProjectCollectionDeclaration } from '@t3tools/plugin-api/feature-project-storage';
import type { FeatureToolDeclaration } from '@t3tools/plugin-api/feature-release';
import * as Schema from 'effect/Schema';
import { generationRefusals, generatorFields, Model, providerFields } from '../generationModel.ts';

export const summaryPolicyVersion = 2;
export const maxSingleStepSources = 12;
export const maxSummarySources = 32;
export const maxSummaryLeaves = 8;
export const maxSummarySteps = maxSummaryLeaves * 2 - 1;
export const maxHistoryPrevious = 23;
export const maxHistoryMatches = 5;
export const maxSourceExcerpt = 4_000;
export const maxHistoryExcerpt = 8_000;
const Digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const sourceIdLength = Schema.isMaxLength(512);
const Position = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const evidenceOptions = {
  includeTools: Schema.optionalKey(Schema.Boolean),
  multiStep: Schema.optionalKey(Schema.Boolean),
};
const Config = Schema.Union([
  Schema.Struct({ enabled: Schema.Literal(false) }),
  Schema.Struct({ enabled: Schema.Literal(true), modelSelection: Model, ...evidenceOptions }),
]);
const Publication = Schema.Struct({ runId: RunId, ordinal: Position, revision: Digest });
const generationIssue = Schema.optionalKey(Schema.Literals(['generator-unavailable', 'no-publication', 'interrupted']));
export const SummarySkipReason = Schema.Literals(['no-verified-exchange', 'evidence-limit', 'prompt-limit', 'sources-changed']);
const LatestRun = Schema.Union([
  Schema.Struct({ runId: RunId, ordinal: Position, status: Schema.Literal('skipped'), reason: SummarySkipReason }),
  Schema.Struct({ runId: RunId, ordinal: Position,
    status: Schema.Literals(['failed', 'cancelled', 'interrupted', 'generation-failed']) }),
]);
const latestRun = Schema.optionalKey(LatestRun);
export const maxPausedRuns = 8;
const pauseReason = Schema.Literals(['checkout-changed', 'stalled', ...generationRefusals, 'thread-busy', 'thread-changed', 'model-unavailable', 'waiting']);
// Runs whose next request was not sent, oldest first. `step` is that request and `saved` counts the
// finished steps kept for the run. Releases without this field ignore it.
const PausedRun = Schema.Struct({
  runId: RunId, ordinal: Position, completedAt: Schema.String,
  step: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: maxSummarySteps - 1 })), saved: Position,
  // Requests a saved plan still needs. Absent until the run has one.
  calls: Schema.optionalKey(Position),
  // The user chose to start this run again. Its new records carry the same value.
  restart: Schema.optionalKey(Digest),
  // The user chose to request a step again after its answer was lost. The new step carries the same value.
  resend: Schema.optionalKey(Digest),
});
const stopReason = Schema.Literals(['sources-missing', 'text-changed', 'records-unreadable', 'restart-failed', 'answer-lost', 'answer-unusable',
  // An older run's own result, kept here because the latest result belongs to a newer run.
  ...SummarySkipReason.literals, 'interrupted', 'no-publication', 'generator-unavailable']);
// Only these two failures allow reusing the plan for an explicitly requested retry.
export const keepsSteps = (reason: typeof stopReason.Type) => reason === 'answer-lost' || reason === 'answer-unusable';
// Stopped runs in the previous domain format.
const StoppedRun = Schema.Struct({ runId: RunId, ordinal: Position, completedAt: Schema.String, saved: Position, reason: stopReason,
  calls: Schema.optionalKey(Position) });
const PausedSummaries = Schema.Struct({
  reason: pauseReason,
  runs: Schema.NonEmptyArray(PausedRun).check(Schema.isMaxLength(maxPausedRuns)),
  dropped: Schema.optionalKey(Position),
});
const target = Schema.Struct({ runId: RunId, ordinal: Position, completedAt: Schema.String, step: Position,
  checkpointed: Schema.optionalKey(Schema.Literal(true)) });
const paused = Schema.optionalKey(Schema.Struct({
  reason: pauseReason, resuming: Schema.Boolean, runs: Position, savedSteps: Position, dropped: Position, nextCalls: Position,
  checkout: Schema.optionalKey(Schema.String),
}));
const stopped = Schema.optionalKey(Schema.Array(Schema.Struct({
  runId: RunId, saved: Position, reason: stopReason, calls: Position,
})));
const Continuation = Schema.Struct({ domain: Position, collection: Position, key: Schema.String });
const stoppedReport = {
  continuation: Schema.optionalKey(Continuation), stopped, unlisted: Schema.optionalKey(Position),
  next: Schema.optionalKey(target), current: Schema.optionalKey(target),
  choices: Schema.optionalKey(Schema.Array(target)), omittedSteps: Schema.optionalKey(Position),
  omittedWaiting: Schema.optionalKey(Position),
};
export const LegacySummaryState = Schema.Struct({
  generationIssue, latestRun, paused: Schema.optionalKey(PausedSummaries),
  // The one run being worked on, from the queue or on its own turn, and its last progress. The others
  // wait for another action. Only the task that carries `ticket` may send for it.
  active: Schema.optionalKey(Schema.Struct({ ...PausedRun.fields, at: Schema.String, ticket: Digest,
    // Waiting runs that the event which started this one still allows.
    more: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 })) })),
  stopped: Schema.optionalKey(Schema.Array(StoppedRun).check(Schema.isMaxLength(maxPausedRuns))),
  // Stopped runs that no longer fit in the list.
  unlisted: Schema.optionalKey(Position),
  // Runs from the stored `missedRuns` that this state took over or settled.
  missedSeen: Schema.optionalKey(Schema.Array(RunId).check(Schema.isMaxLength(maxPausedRuns))),
  configuration: Schema.Union([
    Schema.Struct({ enabled: Schema.Literal(false) }),
    Schema.Struct({ enabled: Schema.Literal(true), ...providerFields, ...evidenceOptions }),
    Schema.Struct({ enabled: Schema.Literal(true), ...generatorFields, ...evidenceOptions }),
  ]),
  enabledSince: Schema.optionalKey(Schema.String),
  optInRevision: Schema.optionalKey(Position),
  publication: Schema.optionalKey(Publication),
  previousPublications: Schema.optionalKey(Schema.Array(Publication).check(Schema.isMaxLength(maxHistoryPrevious))),
});
const runFields = {
  runId: RunId, ordinal: Position, completedAt: Schema.String,
  restart: Schema.optionalKey(Digest), resend: Schema.optionalKey(Digest),
};
export const SummaryRun = Schema.Union([
  Schema.Struct({ ...runFields, place: Schema.Literal('waiting'), reason: pauseReason }),
  Schema.Struct({ ...runFields, place: Schema.Literal('stopped'), reason: stopReason }),
  // Older reservations did not store the completion time. Never invent it to queue a task.
  Schema.Struct({ ...runFields, place: Schema.Literal('stopped'), completedAt: Schema.Null, reason: Schema.Literal('sources-missing') }),
  Schema.Struct({ ...runFields, place: Schema.Literal('active'), ticket: Digest, at: Schema.String, more: Position,
    // A validated click is applied *after* consuming any starts the panel already counted.
    from: Schema.optionalKey(Schema.Literals(['waiting', 'stopped'])) }),
]);
const { configuration, enabledSince, optInRevision, publication, previousPublications } = LegacySummaryState.fields;
export const HostedSummaryState = Schema.Struct({
  configuration, enabledSince, optInRevision, publication, previousPublications, latestRun, generationIssue,
  // Each entry owns exactly one run. Its immutable plan and answers live under run/<scope,id>
  // and step/<interval>/<index>. Neither counts nor a second copy of the queue are stored here.
  runs: Schema.optionalKey(Schema.Record(Schema.String, SummaryRun)),
  through: Schema.optionalKey(Position),
  omitted: Schema.optionalKey(Schema.Struct({ waiting: Position, stopped: Position, steps: Position })),
  // The task that first settles a migrated state consumes the old index.
  legacy: Schema.optionalKey(Schema.Array(RunId)),
});
export const initialHostedSummaryState = { configuration: { enabled: false } } as const;

const citationFields = {
  key: Digest,
  itemId: TurnItemId.check(sourceIdLength),
  runId: RunId.check(sourceIdLength),
  nodeId: Schema.NullOr(NodeId.check(sourceIdLength)),
  ordinal: Position,
  digest: Digest,
  start: Schema.Literal(0),
  end: Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(24_000)),
};
export const SummaryCitation = Schema.Union([
  Schema.Struct({ ...citationFields, messageId: MessageId.check(sourceIdLength), role: Schema.Literal('user'), provenance: Schema.Literals(['web', 'mobile']),
    senderThreadId: Schema.optionalKey(Schema.Never) }),
  Schema.Struct({ ...citationFields, messageId: MessageId.check(sourceIdLength), role: Schema.Literal('assistant'), provenance: Schema.Literal('provider'),
    senderThreadId: Schema.optionalKey(Schema.Never) }),
  Schema.Struct({ ...citationFields, messageId: MessageId.check(sourceIdLength), role: Schema.Literal('agent'), provenance: Schema.Literal('delegated-mcp'),
    senderThreadId: ThreadId.check(sourceIdLength) }),
  Schema.Struct({ ...citationFields, role: Schema.Literal('tool'), provenance: Schema.Literal('provider'),
    itemType: Schema.Literals(['command_execution', 'file_change', 'file_search', 'web_search', 'todo_list', 'proposed_plan']),
    messageId: Schema.optionalKey(Schema.Never), senderThreadId: Schema.optionalKey(Schema.Never) }),
]);
export const SummaryCoverage = Schema.Struct({
  omittedMessages: Position, clippedMessages: Position, excludedMessages: Position, otherItems: Position,
  // Written by releases that removed credentials: cited sources the model received redacted.
  redactedMessages: Schema.optionalKey(Position),
});
const workOutcome = Schema.Struct({ completed: Schema.optionalKey(Position), failed: Schema.optionalKey(Position) });
// A handoff counts a run's settled tool work. It never carries an input, output, patch, path,
// reasoning or progress text, and a count of zero is left out.
export const SummaryWork = Schema.Struct({
  commands: Schema.optionalKey(workOutcome),
  edits: Schema.optionalKey(workOutcome),
  fileSearches: Schema.optionalKey(workOutcome),
  webSearches: Schema.optionalKey(workOutcome),
  otherTools: Schema.optionalKey(workOutcome),
  withheld: Schema.optionalKey(Schema.Struct({
    reasoning: Schema.optionalKey(Position),
    progressMessages: Schema.optionalKey(Position),
    taskLists: Schema.optionalKey(Position),
  })),
});
export const SummaryOutput = Schema.Struct({
  statements: Schema.Array(Schema.Struct({
    text: Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed(), Schema.isMaxLength(600)),
    sourceKeys: Schema.Array(Digest).check(Schema.isMinLength(1), Schema.isMaxLength(maxSummarySources)),
  })).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
});
const stepIndex = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: maxSummarySteps - 1 }));
const sourceRange = {
  start: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: maxSummarySources - 1 })),
  end: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxSummarySources })),
};
export const HostedSummaryWorkflow = Schema.Struct({
  promptLimit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 24_000 })),
  current: stepIndex,
  nodes: Schema.NonEmptyArray(Schema.Union([
    Schema.Struct({ ...sourceRange, kind: Schema.Literal('leaf') }),
    Schema.Struct({ ...sourceRange, kind: Schema.Literal('rollup'), children: Schema.Tuple([stepIndex, stepIndex]) }),
  ])).check(Schema.isMaxLength(maxSummarySteps)),
});
export const HostedSummaryStep = Schema.Struct({
  status: Schema.Literal('summary-step'), requestId: Schema.optionalKey(Digest), interval: Digest, index: stepIndex,
  outcome: Schema.optionalKey(Schema.Literals(['completed', 'not-dispatched'])),
  output: Schema.optionalKey(SummaryOutput), resend: Schema.optionalKey(Digest),
});
const lineage = {
  scope: PluginOperationScope,
  checkout: Digest,
  interval: Digest,
  runId: RunId,
  ordinal: Position,
  modelSelection: Model,
  sources: Schema.NonEmptyArray(SummaryCitation).check(Schema.isMaxLength(maxSummarySources)),
  policyVersion: Schema.Literal(summaryPolicyVersion),
  coverage: SummaryCoverage,
  // The cited digests cover the messages as T3 holds them. Absent on records from releases that masked them.
  verbatim: Schema.optionalKey(Schema.Literal(true)),
  restart: Schema.optionalKey(Digest),
};
const published = {
  ...SummaryOutput.fields,
  status: Schema.Literal('published'),
  revision: Digest,
  workflow: Schema.optionalKey(HostedSummaryWorkflow),
};
const reserved = {
  status: Schema.Literal('reserved'), requestId: Schema.optionalKey(Digest), resend: Schema.optionalKey(Digest),
  checkoutLabel: Schema.optionalKey(Schema.String), outcome: Schema.optionalKey(Schema.Literals(['completed', 'not-dispatched'])),
  output: Schema.optionalKey(SummaryOutput), workflow: Schema.optionalKey(HostedSummaryWorkflow),
};
const Published = Schema.Struct({ ...lineage, ...published });
export const HostedSummaryRecord = Schema.Union([Schema.Struct({ ...lineage, ...reserved }), Published]);
// Policy 1 rows predate recorded coverage. They stay stored as written and no reader serves them.
export const RetiredSummaryRecord = Schema.Struct({
  status: Schema.Literals(['reserved', 'published']), policyVersion: Schema.Literal(1),
  scope: PluginOperationScope, runId: RunId, ordinal: Position,
});

export const HostedSummaryLatestAttempt = Schema.Struct({
  status: Schema.Literal('latest-attempt'),
  starts: Schema.optionalKey(Schema.Struct({
    since: Schema.String, sequence: Position, entries: Schema.Array(Schema.Struct({ runId: RunId, sequence: Position })),
  })),
  runId: RunId, ordinal: Schema.optionalKey(Position),
  // An earlier form of `missedRuns` that holds this one run.
  missed: Schema.optionalKey(Schema.Literal(true)),
  // Pre-migration journal. Older versions attached these ids to the latest-attempt pointer.
  missedRuns: Schema.optionalKey(Schema.Struct({
    since: Schema.String, runs: Schema.Array(RunId).check(Schema.isMaxLength(maxPausedRuns)), dropped: Schema.optionalKey(Position),
  })),
});

const publicEvidenceWorkflow = {
  id: 'public-evidence-workflow', fromVersion: 1, toVersion: 2,
  checksum: 'c5ee061c0e413d25cb581d01bc326a6fe6578c0a3645e35c464deaaf762dbcd2',
} as const;
export const hostedSummaryCollection = {
  localId: 'summaries', schemaVersion: 2, minimumReaderVersion: 2, migrations: [publicEvidenceWorkflow],
} as const satisfies FeatureProjectCollectionDeclaration;
export const hostedSummaryTask = {
  localId: 'summarize-completed-run', version: 2, lane: 'maintenance', resourceClass: 'generation',
  cancellation: 'thread', recovery: 'replay-safe', maxAttempts: 3, timeoutMs: 30_000, retryDelayMs: 0,
} as const satisfies FeatureTaskDeclaration;
export const configureHostedSummary = defineFeatureCommand({
  localId: 'configure', version: '1', input: Config, output: Config, error: Schema.Literal('already-enabled'),
});
export const resumeHostedSummary = defineFeatureCommand({
  localId: 'resume', version: '1', input: Schema.Struct({
    continuation: Continuation, target, action: Schema.Literals(['continue', 'stop', 'restart', 'resend']),
  }),
  output: Schema.Struct({ state: Schema.Literal('queued') }), error: Schema.Literals(['stale-view', 'nothing-paused', 'already-resuming']),
});
// V3 completion replaced the aggregate and dropped the opt-in revision and history.
const preserveSummaryHistory = {
  id: 'preserve-summary-history', fromVersion: 1, toVersion: 2,
  checksum: '240e530615a0b8fb231987060690d35c962a9e2bf248ef545e89739a00023006',
} as const;
// Older writers replace the entire aggregate on publication, dropping resumable work.
const preserveRunOwnership = {
  id: 'preserve-run-ownership', fromVersion: 2, toVersion: 3,
  checksum: '46ee46e2ee77381f49803862e2dc8d34f1fcaae4cf0eabb98fffa9c203c440f4',
} as const;
export const hostedSummaryDomain = {
  localId: 'summary', stateVersion: 3, migrations: [preserveSummaryHistory, preserveRunOwnership], events: [], tasks: [hostedSummaryTask],
  commands: [configureHostedSummary, resumeHostedSummary].map(({ localId, version }) => ({ localId, version })),
} as const satisfies FeatureDomainDeclaration;
export const hostedSummaryFinalization = {
  // T3 pins the domain state version in each immutable finalization declaration.
  localId: 'summarize-completed-run', version: 5, phase: 'terminal',
  statuses: ['completed', 'failed', 'cancelled', 'interrupted'], includeResultText: false,
  domainId: hostedSummaryDomain.localId, taskId: hostedSummaryTask.localId, taskVersion: hostedSummaryTask.version,
} as const satisfies FeatureFinalizationDeclaration;

export const readHostedSummary = defineFeatureOperation({
  localId: 'thread-summary', version: '1', scope: 'thread', access: 'read',
  input: Schema.Record(Schema.String, Schema.Never),
  output: Schema.Union([
    Schema.Struct({ state: Schema.Literals(['disabled', 'unavailable']) }),
    Schema.Struct({ state: Schema.Literals(['empty', 'stale']), modelSelection: Model, ...evidenceOptions, generationIssue, latestRun, paused, ...stoppedReport }),
    Schema.Struct({ state: Schema.Literal('ready'), summary: Published, ...evidenceOptions, generationIssue, latestRun, paused, ...stoppedReport }),
  ]),
  error: Schema.Never,
});

export const hostedSummarySourceDefinition = defineFeatureOperation({
  localId: 'thread-summary-source', version: '1', scope: 'thread', access: 'read',
  input: Schema.Struct({ revision: Digest, key: Digest }),
  output: Schema.Union([
    Schema.Struct({ state: Schema.Literals(['unavailable', 'stale']) }),
    Schema.Struct({ state: Schema.Literal('ready'), text: Schema.String.check(Schema.isMaxLength(maxSourceExcerpt)) }),
  ]),
  error: Schema.Never,
});

export const hostedSummaryHistoryDefinition = defineFeatureOperation({
  localId: 'thread-summary-history', version: '1', scope: 'thread', access: 'read',
  input: Schema.Union([
    Schema.Struct({
      query: Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed(), Schema.isMaxLength(256)),
      limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxHistoryMatches }))),
      runId: Schema.optionalKey(Schema.Never), step: Schema.optionalKey(Schema.Never), revision: Schema.optionalKey(Schema.Never), maxChars: Schema.optionalKey(Schema.Never),
    }),
    Schema.Struct({
      runId: RunId.check(sourceIdLength), revision: Schema.optionalKey(Digest), step: Schema.optionalKey(stepIndex),
      maxChars: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxHistoryExcerpt }))),
      query: Schema.optionalKey(Schema.Never), limit: Schema.optionalKey(Schema.Never),
    }),
  ]),
  output: Schema.Union([
    Schema.Struct({ state: Schema.Literals(['disabled', 'stale', 'unavailable']) }),
    Schema.Struct({
      state: Schema.Literal('matches'), partial: Schema.Boolean,
      summaries: Schema.Array(Schema.Struct({ ...Publication.fields, ...SummaryOutput.fields, coverage: SummaryCoverage }))
        .check(Schema.isMaxLength(maxHistoryMatches)),
    }),
    Schema.Struct({
      state: Schema.Literal('ready'), summary: Published, truncated: Schema.Boolean,
      step: Schema.optionalKey(Schema.Struct({ index: stepIndex, ...SummaryOutput.fields })),
      excerpts: Schema.Array(Schema.Struct({
        key: Digest, text: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(maxSourceExcerpt)),
      })).check(Schema.isMaxLength(maxSummarySources)),
    }),
  ]),
  error: Schema.Never,
});

export const hostedSummaryHistoryTool = {
  localId: hostedSummaryHistoryDefinition.localId, access: 'read', operationId: hostedSummaryHistoryDefinition.localId,
  title: 'Search or expand thread summaries',
  description: 'Find saved summaries from this thread’s current opt-in with {query, limit?}. Search covers recent publications. A partial result can also indicate unverified history. Use {runId, revision?, maxChars?} to expand a saved summary’s current cited excerpts in conversation order. A workflow summary shows ordered leaf and rollup ranges. Add step to expand one step by its zero-based index. This read never starts generation.',
} as const satisfies FeatureToolDeclaration;
