import type { PluginOperationScope, RunId } from '@t3tools/contracts';
import {
  FeatureTaskContext, defineFeatureTask, implementFeatureDomainCommand,
  type FeatureDomainPlan, type FeatureDomainImplementation,
} from '@t3tools/plugin-api/feature-domain';
import { FeatureEvidenceError, type FeatureEvidence } from '@t3tools/plugin-api/feature-evidence';
import { FeatureFinalizationInput } from '@t3tools/plugin-api/feature-finalization';
import { FeatureGeneration, FeatureGenerationError, FeatureProviderSelection } from '@t3tools/plugin-api/feature-generation';
import {
  FeatureProjectStorage, FeatureProjectStorageError, FeatureProjectStorageJson, FeatureProjectStorageWrite, FeatureProjectStorageWriter,
  type FeatureProjectCollectionImplementation, type FeatureProjectStorageCommit,
} from '@t3tools/plugin-api/feature-project-storage';
import { FeatureInvocation, implementFeatureOperation } from '@t3tools/plugin-api/feature-server';
import * as Clock from 'effect/Clock';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';
import * as Schedule from 'effect/Schedule';
import * as Schema from 'effect/Schema';
import {
  configureHostedSummary, hostedSummaryCollection, hostedSummaryDomain, hostedSummarySourceDefinition, hostedSummaryTask,
  HostedSummaryLatestAttempt, HostedSummaryRecord, HostedSummaryState, HostedSummaryStep, SummarySkipReason, initialHostedSummaryState, maxHistoryPrevious, maxPausedRuns, maxSourceExcerpt,
  readHostedSummary, resumeHostedSummary, RetiredSummaryRecord,
  maxSummarySteps, SummaryOutput, summaryPolicyVersion,
} from './hostedDefinition.ts';
import { redactCredentials } from '../core/credentials.ts';
import { runHostedAutomationGeneration } from '../automation/hostedGeneration.ts';
import { configuredModel, sameGenerationConsent, storeModel } from '../generationModel.ts';
import { checkoutKey, digest, readRunSources, readSummaryRun, sameWorkspace, scopeKey, threadActivity, workspaceFor } from './hostedEvidence.ts';
import { promptRow, revalidateSummarySources, selectSummarySources, selectWorkflowSources, summaryExcerpt } from './hostedSelection.ts';
import {
  leafPromptPrefix, planHostedSummary, rollupPromptPrefix, summaryOutputTokens,
  summaryPromptBytes, summarySchemaBytes, summaryTimeoutMs, workflowOutputBytes, workflowSourceBytes,
} from './hostedWorkflow.ts';
import { expansionBudget } from './read.ts';
import { inThreadTurn, taskEnded, threadBusy } from './threadTurn.ts';

export { summaryExcerpt } from './hostedSelection.ts';

type State = typeof HostedSummaryState.Type;
type RecordValue = typeof HostedSummaryRecord.Type;
type LatestAttempt = typeof HostedSummaryLatestAttempt.Type;
type Published = Extract<RecordValue, { status: 'published' }>;
const recordIs = Schema.is(HostedSummaryRecord);
const stateIs = Schema.is(HostedSummaryState);
const skipIs = Schema.is(SummarySkipReason);
const outputIs = Schema.is(SummaryOutput);
const providerSelectionIs = Schema.is(FeatureProviderSelection);
const storageValueIs: (value: unknown) => boolean = Schema.is(FeatureProjectStorageJson);
const unavailable = { state: 'unavailable' } as const;
const staleRead = { state: 'stale' } as const;
const emptyPlan = (state: State, result: FeatureDomainPlan['result'] = null): FeatureDomainPlan =>
  ({ state, result, events: [], intents: [], jobs: [] });
type LatestRun = NonNullable<State['latestRun']>;
type SkipReason = Extract<LatestRun, { status: 'skipped' }>['reason'];
const reportRun = (state: State, latestRun: LatestRun, generationIssue?: State['generationIssue']): State => {
  if (latestRun.ordinal < (state.latestRun?.ordinal ?? 0)) return state;
  const { generationIssue: _previous, ...rest } = state;
  return { ...rest, latestRun, ...(generationIssue && { generationIssue }) };
};
type Paused = NonNullable<State['paused']>;
type PausedRun = Paused['runs'][number];
type ActiveRun = NonNullable<State['active']>;
const pausedState = ({ paused: _previous, ...state }: State, runs: readonly PausedRun[], details: Omit<Paused, 'runs'>): State => {
  const [head, ...others] = runs;
  return head === undefined ? state : { ...state, paused: { ...details, runs: [head, ...others] } };
};
type Queue = { readonly runs: readonly PausedRun[]; readonly dropped?: number };
/** In conversation order. Past the limit, the oldest run without a finished step goes first. */
const enqueueRun = (paused: Queue | undefined, run: PausedRun): Queue => {
  const runs = [...(paused?.runs ?? []).filter(({ runId }) => runId !== run.runId), run].sort((a, b) => a.ordinal - b.ordinal);
  let dropped = paused?.dropped ?? 0;
  while (runs.length > maxPausedRuns) {
    runs.splice(Math.max(0, runs.findIndex(({ saved }) => saved === 0)), 1);
    dropped++;
  }
  return { runs, ...(dropped > 0 && { dropped }) };
};
const enqueueRuns = (paused: Queue | undefined, { runs, dropped = 0 }: Queue): Queue =>
  runs.reduce<Queue>(enqueueRun, { runs: paused?.runs ?? [], dropped: (paused?.dropped ?? 0) + dropped });
type StopReason = NonNullable<State['stopped']>[number]['reason'];
type TaskContext = FeatureTaskContext['Service'];
// An active run writes often enough to move the thread between two reads.
const whileMoving = { times: 4, while: (error: { readonly reason: string }) => error.reason === 'stale' };
// Nothing follows the last attempt, so it looks for five seconds for a moment between two changes.
const whileMovingLast = { ...whileMoving, times: 200, schedule: Schedule.spaced('25 millis') };
/**
 * Every summary that starts without its own completed run starts here: after a click, when a run ends, and
 * when a busy thread becomes quiet. The newest waiting run goes first. `more` is what is left of the one
 * event that allows it: a click starts one run, and a run that ends allows its own summary and one more.
 */
const startNext = (state: State, more: number, at: string, jobFor: (run: PausedRun) => SummaryJob, except?: RunId) => {
  const next = more > 0 ? state.paused?.runs.filter(({ runId }) => runId !== except).at(-1) : undefined;
  if (!next) return { state, jobs: [] };
  const job = jobFor(next);
  return { state: activate(state, next, job, at, more - 1), jobs: [job] };
};
/** The run a newly completed one waits for. `live` means T3 still works on the active run. When it does not,
 * its task ended without saving a result, or only the step records show that the run never finished. */
export const runAhead = ({ active, paused }: State, own: { readonly runId: RunId; readonly ordinal: number },
  unfinished: PausedRun | null, live: boolean): { readonly run: PausedRun; readonly working: boolean } | undefined => {
  const queued = paused?.runs.find(({ runId }) => runId === active?.runId);
  if (active && active.runId !== own.runId) {
    const { at: _at, ticket: _ticket, more: _more, ...run } = active;
    if (live) return { run: queued ?? run, working: true };
    // A run already in the queue only waits there.
    if (!queued && run.ordinal < own.ordinal) return { run, working: false };
  }
  return unfinished && unfinished.ordinal < own.ordinal ? { run: unfinished, working: false } : undefined;
};
/** While a run is active, the next summary waits for it to end. T3 also forbids new jobs after a thread
 * refresh. The remaining runs then wait for another event. */
const finishRun = (state: State, runId: RunId, { claim, logicalTime }: Pick<TaskContext, 'claim' | 'logicalTime'>, plan: FeatureDomainPlan,
  { more, threadRefreshed = false, occupied = false }: { readonly more: number; readonly threadRefreshed?: boolean; readonly occupied?: boolean }): FeatureDomainPlan => {
  if (!stateIs(plan.state)) return plan;
  const { active, ...idle }: State = plan.state;
  // Another run's work is not this run's to end.
  const other = active && active.runId !== runId ? active : undefined;
  if (!state.paused) return { ...plan, state: other ? plan.state : idle };
  const rest = state.paused.runs.filter(run => run.runId !== runId);
  if (other && isLive(other, claim.scope, Date.parse(logicalTime))) return { ...plan, state: pausedState(plan.state, rest, state.paused) };
  const waiting = pausedState(idle, rest, { ...state.paused, reason: occupied ? 'thread-busy' : 'waiting' });
  return { ...plan, ...startNext(waiting, occupied || threadRefreshed ? 0 : more, logicalTime, run => resumeJob(claim.scope, run, claim.taskId)) };
};
/** What a run may start after itself. A run that completed is an event of its own. */
const moreAfter = ({ active }: State, { runId, ticket }: { readonly runId: RunId; readonly ticket?: string | undefined }) =>
  ticket === undefined ? 1 : active?.runId === runId ? active.more : 0;
const stopRun = (state: State, { runId, ordinal, completedAt, saved, calls }: Pick<PausedRun, 'runId' | 'ordinal' | 'completedAt' | 'saved' | 'calls'>,
  reason: StopReason): State => {
  const listed = [...(state.stopped ?? []).filter(run => run.runId !== runId), { runId, ordinal, completedAt, saved, reason,
    ...(calls !== undefined && { calls }) }];
  const stopped = listed.slice(-maxPausedRuns);
  const unlisted = (state.unlisted ?? 0) + listed.length - stopped.length;
  return { ...state, stopped, ...(unlisted > 0 && { unlisted }) };
};
const keepsSteps = (reason: StopReason) => reason === 'answer-lost' || reason === 'answer-unusable';
const withLostRun = (state: State, lost: PausedRun): State => {
  const { active: _active, paused, ...rest } = stopRun(state, lost, 'answer-lost');
  return paused ? pausedState(rest, paused.runs.filter(({ runId }) => runId !== lost.runId), paused) : rest;
};
// T3 starts a task at once unless its slots are full. A restart or Stop can also have removed it, and
// nothing tells the plugin. After this long the run may be started again. That is safe in either case,
// because a task with an older ticket never sends.
const startGraceMs = 30_000;
const isLive = ({ at, ticket }: ActiveRun, scope: PluginOperationScope, now: number) =>
  now - Date.parse(at) < startGraceMs && !taskEnded(scopeKey(scope), ticket);
/** Puts the active run back in the queue. Its task can no longer send, because its ticket is outdated. */
const withoutActiveRun = (state: State): State => {
  const { active, ...idle } = state;
  if (!active) return state;
  const { at: _at, ticket: _ticket, more: _more, ...run } = active;
  const { runs, ...counts } = enqueueRun(state.paused, state.paused?.runs.find(({ runId }) => runId === run.runId) ?? run);
  return pausedState(idle, runs, { reason: 'waiting', ...state.paused, ...counts });
};
/** Another run that was active keeps its place and its finished steps. */
const withoutOtherRun = (state: State, runId: RunId): State => state.active?.runId === runId ? state : withoutActiveRun(state);
const withoutDeadRun = (state: State, scope: PluginOperationScope, now: number) =>
  state.active && isLive(state.active, scope, now) ? state : withoutActiveRun(state);
/** `asked`: the user clicked, so the run may start while another one only waits for something. */
interface JobOptions { readonly tries?: number | undefined; readonly asked?: boolean | undefined }
const summaryJob = (scope: PluginOperationScope, { runId, completedAt }: Pick<PausedRun, 'runId' | 'completedAt'>, step: number, key: string, { tries = 0, asked = false }: JobOptions = {}) => ({
  localId: hostedSummaryTask.localId, version: hostedSummaryTask.version,
  key: 'summary-' + key, serializationKey: 'summary-' + digest([scopeKey(scope), runId]),
  payload: { phase: 'terminal', status: 'completed', runId, completedAt, checkpointId: null,
    resultText: '', resultTruncated: false, resultOmitted: true, step, ticket: key, ...(tries > 0 && { tries }), ...(asked && { asked }) },
});
/** A new task for one waiting run. T3 allows one request per task, so a retry of the refused task could not send. */
const resumeJob = (scope: PluginOperationScope, run: Pick<PausedRun, 'runId' | 'completedAt' | 'step'>, cause: string | number, options?: JobOptions) =>
  summaryJob(scope, run, run.step, digest(['resume', run.runId, run.step, cause]), options);
type SummaryJob = ReturnType<typeof summaryJob>;
const activate = (state: State, run: PausedRun, job: SummaryJob, at: string, more: number): State =>
  ({ ...withoutOtherRun(state, run.runId), active: { ...run, at, ticket: job.payload.ticket, more } });
// T3 can refuse a step only because the thread moved. It was not sent, but its task cannot send it any
// more, and T3 may count it toward the daily limit. One new task per action can take over such a step.
const maxHandovers = 1;
/** The most one action can add to T3's daily count for a run with this many steps left. A second refused
 * request ends the action with its step unsent, so there is never more than one extra. */
const countedCalls = (left: number) => left === 0 ? 0 : left + maxHandovers;
// The longest a chain can hold T3's tasks. Before that, an unfinished run may still be in progress.
const maxChainMs = maxSummarySteps * hostedSummaryTask.maxAttempts * hostedSummaryTask.timeoutMs;
const storageReadError = () => new FeatureProjectStorageError({ reason: 'invalid-record' });
const runKey = (scope: PluginOperationScope, runId: RunId) => 'run/' + digest([scopeKey(scope), runId]);
const latestAttemptKey = (scope: PluginOperationScope) => 'latest-attempt/' + scopeKey(scope);
const stepKey = (interval: string, index: number) => `step/${interval}/${index}`;
const optInKey = ({ enabledSince, optInRevision, configuration }: State) => [
  enabledSince, optInRevision ?? null,
  ...(configuration.enabled && configuration.includeTools ? ['public-tools'] : []),
  ...(configuration.enabled && configuration.multiStep ? ['multi-step'] : []),
] as const;
const intervalKey = (scope: PluginOperationScope, checkout: string, { sources, coverage, policyVersion, restart }: Pick<RecordValue, 'sources' | 'coverage' | 'policyVersion' | 'restart'>,
  optIn: ReturnType<typeof optInKey>) => digest([policyVersion, scopeKey(scope), checkout, sources.map(source => source.key), ...optIn, coverage,
    ...(restart === undefined ? [] : [restart])]);
const publicationRevision = ({ interval, modelSelection, statements, workflow }: Omit<Published, 'revision'>) =>
  digest([interval, ...(modelSelection.source ? [modelSelection.source] : []), modelSelection.instanceId, modelSelection.model,
    ...(modelSelection.revision === undefined ? [] : [modelSelection.revision]), ...(workflow ? [workflow.nodes] : []), statements.map(({ text, sourceKeys }) => [text, sourceKeys])]);
const validCitations = (output: typeof SummaryOutput.Type, sources: readonly RecordValue['sources'][number][]) => {
  const keys = new Set(sources.map(({ key }) => key));
  return output.statements.every(({ sourceKeys }) => new Set(sourceKeys).size === sourceKeys.length &&
    sourceKeys.every(key => keys.has(key)));
};

// A model can repeat a credential it was not sent, and an older summary may hold one. A marker
// can be longer than the secret, so an answer that no longer fits its limit is cut back.
function withoutCredentials(output: typeof SummaryOutput.Type, maxBytes = Infinity): typeof SummaryOutput.Type {
  const redact = (limit?: number) => ({ statements: output.statements.map(({ text, sourceKeys }) => ({
    text: summaryExcerpt(redactCredentials(text), limit ?? text.length).trim(), sourceKeys,
  })) });
  const redacted = redact(600);
  return Buffer.byteLength(JSON.stringify(redacted)) <= maxBytes ? redacted : redact();
}

function rowReader<S extends Schema.ConstraintDecoder<unknown>>(schema: S) {
  const decode = Schema.decodeUnknownEffect(schema);
  return Effect.fn('TraceDecay.summaryRecord')(function* (key: string) {
    const storage = yield* FeatureProjectStorage;
    const { revision, record } = yield* storage.read(hostedSummaryCollection.localId, key);
    if (record === null) return { revision, value: null };
    if (record.key !== key || record.schemaVersion !== hostedSummaryCollection.schemaVersion)
      return yield* storageReadError();
    const value = yield* decode(record.value).pipe(Effect.mapError(storageReadError));
    return { revision, value };
  });
}
const loadStored = rowReader(Schema.Union([HostedSummaryRecord, RetiredSummaryRecord]));
const loadRecord = Effect.fn('TraceDecay.summaryRun')(function* (key: string) {
  const { revision, value } = yield* loadStored(key);
  if (value?.policyVersion !== 1) return { revision, value };
  const { scope, runId, ordinal } = value;
  return { revision, value: { status: 'retired', scope, runId, ordinal } as const };
});
const loadLatest = rowReader(HostedSummaryLatestAttempt);
const permanentEvidence = ['internal', 'not-found', 'invalid-input'];
const invalidRecord = (error: { readonly _tag: string; readonly reason: string }) =>
  error._tag === 'FeatureProjectStorageError' && error.reason === 'invalid-record';
// The user chose to replace this run's records. Until the replacement exists, treat them as absent,
// even if they cannot be read. Every row reports the same collection revision.
const loadRestarted = (scope: PluginOperationScope, key: string, restart: string) => Effect.gen(function* () {
  const { revision, value } = yield* loadRecord(key);
  return { revision, value: value?.status === 'published' || (value?.status === 'reserved' && value.restart === restart) ? value : null };
}).pipe(Effect.catchIf(invalidRecord, () => loadLatest(latestAttemptKey(scope)).pipe(
  Effect.map(({ revision }) => ({ revision, value: null })))));
const loadStepRecord = rowReader(HostedSummaryStep);

const loadStep = Effect.fn('TraceDecay.summaryStep')(function* (interval: string, index: number) {
  const row = yield* loadStepRecord(stepKey(interval, index));
  if (row.value && (row.value.interval !== interval || row.value.index !== index)) return yield* storageReadError();
  return row;
});

const loadAttemptRun = Effect.fn('TraceDecay.summaryAttemptRun')(function* (
  scope: PluginOperationScope, { runId, ordinal }: Pick<LatestAttempt, 'runId' | 'ordinal'>,
) {
  const { value } = yield* loadRecord(runKey(scope, runId));
  if (value && (value.runId !== runId || scopeKey(value.scope) !== scopeKey(scope) ||
      (ordinal !== undefined && ordinal !== value.ordinal))) return yield* storageReadError();
  return value;
});

/**
 * The step a run needs next, from its records alone. Null when the run ended, or when only the user can decide
 * because its first request has no answer. `missed`: T3 may have accepted no result for this run at all.
 */
const openStep = Effect.fn('TraceDecay.openSummaryStep')(function* (scope: PluginOperationScope, state: State, attempt: LatestAttempt, missed: boolean) {
  // An unreadable run still joins the queue. Its own task then stops it with a reason.
  const unreadable = <A, R>(read: Effect.Effect<A, FeatureEvidenceError | FeatureProjectStorageError, R>) =>
    read.pipe(Effect.catchIf(invalidRecord, () => Effect.succeed('unreadable' as const)));
  const value = yield* loadAttemptRun(scope, attempt).pipe(unreadable);
  if (value === 'unreadable' || (value === null && missed)) return { step: 0, saved: 0 };
  if (value?.status !== 'reserved' || intervalKey(scope, value.checkout, value, optInKey(state)) !== value.interval) return null;
  const step = value.workflow?.current ?? 0;
  const marker = value.workflow ? yield* loadStep(value.interval, step).pipe(Effect.map(row => row.value), unreadable) : value;
  const answered = marker !== null && marker !== 'unreadable' && marker.output !== undefined;
  const unsent = value.workflow !== undefined && (marker === null || (marker !== 'unreadable' && marker.outcome === 'not-dispatched'));
  // Its own task stops a run that lost a later answer. A first request without an answer has nothing to keep.
  if (step === 0 && !answered && !unsent && marker !== 'unreadable') return null;
  const saved = answered ? step + 1 : step;
  return { step, saved, ...(value.workflow && { calls: value.workflow.nodes.length - saved }) };
});

// Every thread in a project shares one collection revision. Each conflict means another
// commit landed, so a short bound is enough for threads that finish together.
const maxCommitAttempts = 8;
// The store reports a conflict before it writes. No other failure proves that, so no
// other failure may be tried again.
const commitUnlessConflict = Effect.fn('TraceDecay.summaryCommit')(function* (input: FeatureProjectStorageCommit) {
  const writer = yield* FeatureProjectStorageWriter;
  return yield* writer.commit(hostedSummaryCollection.localId, input).pipe(
    Effect.catchIf(error => error.reason === 'conflict', () => Effect.succeed(null)));
});

/** An opt-in that was withdrawn and renewed is a new one. */
const optInId = ({ enabledSince, optInRevision }: State) => enabledSince === undefined ? undefined : `${enabledSince}/${optInRevision ?? ''}`;
/** The runs that began a summary during the current opt-in, oldest first. */
const missedIn = (row: LatestAttempt | null, state: State) => {
  const { runs = [], dropped = 0 } = row?.missedRuns?.since === optInId(state) ? row?.missedRuns ?? {} : {};
  return { runs: row?.missed ? [row.runId, ...runs] : runs, dropped };
};
const missedRow = (state: State, runs: readonly RunId[], dropped: number) => {
  const since = optInId(state);
  return since === undefined || runs.length === 0 ? {} : { missedRuns: { since, runs: runs.slice(-maxPausedRuns), ...(dropped > 0 && { dropped }) } };
};
const withSeen = (state: State, runIds: readonly RunId[]): State => runIds.length === 0 ? state
  : { ...state, missedSeen: [...new Set([...(state.missedSeen ?? []), ...runIds])].slice(-maxPausedRuns) };
/** True when the thread's state itself says what happened to this run. */
const isKnown = (state: State, runId: RunId) => [state.active, state.latestRun, state.publication,
  ...(state.previousPublications ?? []), ...(state.paused?.runs ?? []), ...(state.stopped ?? [])].some(run => run?.runId === runId);
const listedStep = (scope: PluginOperationScope, state: State, runId: RunId) => state.missedSeen?.includes(runId) || isKnown(state, runId)
  ? Effect.succeed(null) : openStep(scope, state, { status: 'latest-attempt', runId }, true);

/** A waiting run's answer can be saved although T3 accepted no result that says so. */
const withSavedSteps = Effect.fn('TraceDecay.savedSummarySteps')(function* (scope: PluginOperationScope, state: State) {
  if (!state.paused) return state;
  const runs = yield* Effect.forEach(state.paused.runs, run => run.saved > 0 || run.restart !== undefined || run.resend !== undefined ? Effect.succeed(run)
    : openStep(scope, state, { status: 'latest-attempt', runId: run.runId, ordinal: run.ordinal }, true).pipe(
      Effect.map((open): PausedRun => open && open.saved > 0 ? { ...run, ...open } : run)));
  return pausedState(state, runs, state.paused);
});

/** Runs that can continue but that only the records show, because T3 accepted no result that names them.
 * `patient`: a run with paid steps whose evidence T3 cannot return yet fails the task, so that it tries again. */
const openRuns = Effect.fn('TraceDecay.openSummaries')(function* (scope: PluginOperationScope,
  workspace: Effect.Success<ReturnType<typeof workspaceFor>>, state: State, row: LatestAttempt | null, { except, patient = false }: { readonly except?: RunId; readonly patient?: boolean } = {}) {
  const { runs: listed, dropped } = missedIn(row, state);
  const runs: PausedRun[] = [];
  for (const runId of new Set([...listed, ...(row ? [row.runId] : [])])) {
    if (runId === except) continue;
    let open = listed.includes(runId) ? yield* listedStep(scope, state, runId) : null;
    // The latest attempt also shows a pause that could not be saved after a result that was.
    if (!open && row?.runId === runId && !isKnown(state, runId)) {
      open = yield* openStep(scope, state, row, false);
      if (open?.saved === 0 && state.missedSeen?.includes(runId)) open = null;
    }
    if (!open) continue;
    const paid = open.saved > 0;
    const run = yield* readSummaryRun(workspace, runId).pipe(
      Effect.catchIf(({ reason }) => permanentEvidence.includes(reason) && !(patient && paid), () => Effect.succeed(null)));
    // A run that was rolled back can never publish. The opt-in must cover the run.
    if (run?.status === 'completed' && run.completedAt !== null && DateTime.toEpochMillis(run.requestedAt) >= Date.parse(state.enabledSince ?? ''))
      runs.push({ runId, ordinal: run.ordinal, completedAt: DateTime.formatIso(run.completedAt), ...open });
  }
  return { runs, dropped: runs.length > 0 ? dropped : 0 };
});

/** T3 can reject every result of a task, and Stop ends the task without a result. Neither can undo this record. */
const recordMissable = Effect.fn('TraceDecay.recordMissableSummary')(function* (scope: PluginOperationScope, state: State, runId: RunId) {
  const key = latestAttemptKey(scope);
  for (let attempt = 0; attempt < maxCommitAttempts; attempt++) {
    const { revision, value } = yield* loadLatest(key);
    const { runs, dropped } = missedIn(value, state);
    if (runs.includes(runId) || (yield* listedStep(scope, state, runId)) === null) return;
    const kept = yield* Effect.filter(runs, run => listedStep(scope, state, run).pipe(Effect.map(open => open !== null)));
    // The pointer still names the latest reservation. Without one, ordinal 0 lets any run replace it.
    const { missed: _missed, missedRuns: _missedRuns, ...pointer } = value ?? { status: 'latest-attempt' as const, runId, ordinal: 0 };
    const committed = yield* commitUnlessConflict({
      mutationId: 'missable-' + digest([scopeKey(scope), runId]), expectedRevision: revision,
      changes: [{ type: 'put', key, value: { ...pointer,
        ...missedRow(state, [...kept, runId], (kept.length > 0 ? dropped : 0) + Math.max(0, kept.length + 1 - maxPausedRuns)) } }],
    });
    if (committed !== null) return;
  }
});

/** A record that cannot be read stays unreadable, so stop that run and let the others continue.
 * Unreadable T3 evidence can recover, so a waiting run first uses every attempt. */
const stopUnreadable = Effect.fn('TraceDecay.stopUnreadableSummary')(function* <E extends { readonly _tag: string; readonly reason?: string }>(
  { runId, completedAt, step = 0, ticket }: Pick<PausedRun, 'runId' | 'completedAt'> & { readonly step?: number | undefined; readonly ticket?: string | undefined }, error: E,
) {
  const context = yield* FeatureTaskContext;
  const { claim: { scope, attempt }, snapshot } = context;
  const { _tag, reason } = error;
  if (!stateIs(snapshot.state) || reason === undefined) return yield* Effect.fail(error);
  const state: State = snapshot.state;
  const entry = state.paused?.runs.find(run => run.runId === runId);
  // A new run has nothing to lose and nothing waiting on it.
  if (!entry && step === 0) return yield* Effect.fail(error);
  if (!invalidRecord({ _tag, reason }) && !(entry && _tag === 'FeatureEvidenceError' && permanentEvidence.includes(reason) &&
      attempt >= hostedSummaryTask.maxAttempts)) return yield* Effect.fail(error);
  const run = entry ?? (yield* workspaceFor(scope).pipe(
    Effect.flatMap(workspace => readSummaryRun(workspace, runId)),
    Effect.map(({ ordinal }) => ({ runId, completedAt, ordinal, saved: step })), Effect.mapError(() => error)));
  return finishRun(state, runId, context, emptyPlan(stopRun(state, run, 'records-unreadable')), { more: moreAfter(state, { runId, ticket }) });
});

const summarizeCompletedRun = defineFeatureTask({
  ...hostedSummaryTask,
  payload: Schema.Struct({
    ...FeatureFinalizationInput.fields,
    step: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: maxSummarySteps - 1 }))),
    ticket: Schema.optionalKey(Schema.String), tries: Schema.optionalKey(Schema.Int), asked: Schema.optionalKey(Schema.Boolean),
  }),
  error: Schema.Union([FeatureEvidenceError, FeatureProjectStorageError, FeatureGenerationError]),
  run: Effect.fn('TraceDecay.summarizeCompletedRun')(function* (payload) {
    const { claim, snapshot, logicalTime, beginThreadRevalidation } = yield* FeatureTaskContext;
    if (claim.domainId !== hostedSummaryDomain.localId || snapshot.domainId !== claim.domainId ||
        snapshot.pluginId !== claim.pluginId || snapshot.stateVersion !== hostedSummaryDomain.stateVersion ||
        scopeKey(claim.scope) !== scopeKey(snapshot.scope) || !stateIs(snapshot.state)) {
      return yield* new FeatureEvidenceError({ reason: 'invalid-scope' });
    }
    const { scope } = claim;
    const state = yield* withSavedSteps(scope, snapshot.state);
    const unchanged = emptyPlan(state);
    const { configuration, enabledSince, optInRevision } = state;
    const paused = state.paused;
    const ticket = state.active?.runId === payload.runId ? state.active.ticket : undefined;
    // A newer task took over, or the work was paused. This one must not send.
    if (payload.ticket !== undefined && payload.ticket !== ticket) return unchanged;
    const completedAt = Date.parse(payload.completedAt);
    if (payload.phase !== 'terminal' ||
        !configuration.enabled || enabledSince === undefined || !(completedAt > Date.parse(enabledSince))) return unchanged;

    const key = runKey(scope, payload.runId);
    const waiting = state.paused?.runs ?? [];
    const entry = waiting.find(({ runId }) => runId === payload.runId);
    const queued = entry !== undefined;
    // Only the user starts a stopped run again, and that puts it back in the queue.
    if (!queued && state.stopped?.some(({ runId }) => runId === payload.runId)) return unchanged;
    const restart = entry?.restart;
    const loadOwn = restart === undefined ? loadRecord(key) : loadRestarted(scope, key, restart);
    const before = yield* loadOwn;
    let threadRefreshed = false;
    let occupied = false;
    const blocks = (activity: Effect.Success<ReturnType<typeof threadActivity>>) => activity === 'working' || (activity === 'pending' && !payload.asked);
    // T3 allows one refresh per task. A plan without jobs can then commit although the thread moved.
    const refresh = Effect.suspend(() => threadRefreshed ? Effect.succeed(true) : beginThreadRevalidation
      ? beginThreadRevalidation.pipe(Effect.tap(done => Effect.sync(() => { threadRefreshed = done; }))) : Effect.succeed(false));
    const more = moreAfter(state, payload);
    const finish = (plan: FeatureDomainPlan, allowed = more) =>
      finishRun(state, payload.runId, { claim, logicalTime }, plan, { more: allowed, threadRefreshed, occupied });
    const settled = () => queued ? finish(unchanged) : unchanged;
    // Only saved output or the next unclaimed step can make progress on a replay.
    const recovered = before.value?.status === 'reserved' ? before.value : undefined;
    if (before.value !== null && recovered === undefined) return settled();
    // Every send commits its reservation first. An earlier attempt that left none sent nothing and
    // may start over, unless it already settled this run.
    if (before.value === null && !queued && state.latestRun?.runId === payload.runId) return unchanged;
    const stepIndex = payload.step ?? 0;
    const current = recovered?.workflow?.current ?? 0;
    if (stepIndex !== current) {
      if (!state.paused || entry?.step !== stepIndex) return unchanged;
      if (!recovered) return finish(unchanged);
      // The records moved on after this run was queued. Continue from them.
      const next = { ...entry, step: current, saved: current,
        ...(recovered.workflow && { calls: recovered.workflow.nodes.length - current }) };
      const job = resumeJob(scope, next, claim.taskId, payload);
      return { ...emptyPlan(activate(pausedState(state, waiting.map(run => run === entry ? next : run), state.paused), next, job, logicalTime, more)), jobs: [job] };
    }
    const marker = recovered?.workflow === undefined ? undefined : (yield* loadStep(recovered.interval, stepIndex)).value;
    // The thread moved after this step was reserved and before it was sent, so the step is still open.
    const step = marker?.outcome === 'not-dispatched' ? null : marker;
    const previousDispatch = recovered?.workflow === undefined ? recovered : step;
    const savedOutput = previousDispatch?.outcome === 'completed' ? previousDispatch.output : undefined;
    // The user accepted that this one request may be charged again. That covers the lost request only.
    const resend = entry?.resend;
    const replacing = resend !== undefined && step != null && savedOutput === undefined && step.resend !== resend;
    const planned = recovered?.workflow?.nodes.length;
    const left = (saved: number, total = planned) => total === undefined ? {} : { calls: total - saved };
    const newestResult = Math.max(state.publication?.ordinal ?? 0, state.latestRun?.ordinal ?? 0);
    const restarted = restart ?? recovered?.restart;
    /** Ends this run without a summary. The thread's latest result shows why, unless it belongs to a newer run
     * or the user started this one again. The run then keeps its own reason, as it does when only the user
     * can decide what happens to its finished steps. */
    const endRun = (ordinal: number, reason: StopReason, { issue, saved = stepIndex }:
      { readonly issue?: State['generationIssue']; readonly saved?: number } = {}) => {
      const late = restarted !== undefined || ordinal < newestResult;
      const undecided = keepsSteps(reason);
      const result = skipIs(reason) ? { status: 'skipped', reason } as const : { status: 'generation-failed' } as const;
      const reported = undecided || (!late && reason !== 'text-changed')
        ? reportRun(state, { runId: payload.runId, ordinal, ...result }, issue) : state;
      // Nothing was requested for a run that has nothing to summarize, so another waiting run may start instead.
      const allowed = recovered === undefined && ['no-verified-exchange', 'evidence-limit', 'prompt-limit'].includes(reason) ? more + 1 : more;
      if (!late && !undecided && reason !== 'text-changed') return finish(emptyPlan(reported), allowed);
      return finish(emptyPlan(stopRun(reported, { runId: payload.runId, completedAt: payload.completedAt, ordinal, saved, ...left(saved) },
        restarted === undefined || undecided || reason === 'text-changed' ? reason : 'restart-failed')), allowed);
    };
    // The finished steps stay, and the user decides whether to request the missing one again.
    const answerLost = (ordinal: number) => endRun(ordinal, 'answer-lost', { issue: 'interrupted' });
    const answerUnusable = (ordinal: number) => endRun(ordinal, 'answer-unusable', { issue: 'no-publication' });
    // A marker without a validated answer cannot authorize another send, even on a new claim.
    // T3 runs one task at a time for a paused run, so its spent step belongs to a task that ended.
    if (recovered && previousDispatch && savedOutput === undefined && previousDispatch.outcome !== 'not-dispatched' && stepIndex > 0 && !replacing)
      return previousDispatch.outcome === undefined ? answerLost(recovered.ordinal) : answerUnusable(recovered.ordinal);
    if (recovered && previousDispatch && savedOutput === undefined && !replacing) {
      // The request belongs to a task that a restart ended. This run is over, so a waiting one may follow.
      if (!queued && restarted === undefined) return finish(unchanged);
      const spent = previousDispatch.outcome === undefined ? 'interrupted' : 'no-publication';
      return endRun(recovered.ordinal, spent, previousDispatch.outcome === 'not-dispatched' ? {} : { issue: spent });
    }
    const view = yield* Effect.gen(function* () {
      const workspace = yield* workspaceFor(scope);
      return { workspace, run: yield* readSummaryRun(workspace, payload.runId), activity: yield* threadActivity(workspace) };
    }).pipe(Effect.retry(claim.attempt < hostedSummaryTask.maxAttempts ? whileMoving : whileMovingLast));
    const { workspace, run } = view;
    occupied = blocks(view.activity);
    if (run.completedAt === null || run.status !== payload.status ||
        DateTime.toEpochMillis(run.requestedAt) < Date.parse(enabledSince) ||
        DateTime.toEpochMillis(run.completedAt) !== completedAt ||
        run.ordinal === state.publication?.ordinal ||
        // A waiting run, or one with paid steps, joins the history behind a newer publication.
        (run.ordinal < (state.publication?.ordinal ?? 0) && !queued && !recovered)) return settled();

    const runPointer = { runId: run.id, ordinal: run.ordinal };
    const skipped = (reason: SkipReason, issue?: State['generationIssue']) => endRun(run.ordinal, reason, { ...(issue && { issue }) });
    const { status } = payload;
    if (status !== 'completed') {
      if (occupied && !(yield* refresh)) return yield* new FeatureEvidenceError({ reason: 'stale' });
      const reported = (from: State) => emptyPlan(reportRun(from, { ...runPointer, status }));
      // The thread is quiet again. This run has no summary of its own, so two waiting runs may get theirs.
      if (status === 'failed') return paused?.reason === 'thread-busy' ? finish(reported(state), 2) : reported(state);
      // The user stopped this run, or a restart ended it, which T3 records the same way. Nothing more is sent
      // until the user continues or another run completes. An answer already on its way was saved before this.
      const halted = withoutActiveRun(state);
      return reported(halted.paused && (occupied || halted.paused.reason === 'thread-busy')
        ? { ...halted, paused: { ...halted.paused, reason: occupied ? 'thread-busy' : 'waiting' } } : halted);
    }
    const pausedRun = (step: number, saved: number, total?: number): PausedRun =>
      ({ ...runPointer, completedAt: payload.completedAt, step, saved, ...left(saved, total) });
    // An older run that T3 no longer returns cannot hold back this one once its retries are used.
    const open = queued || recovered ? { runs: [] } : yield* loadLatest(latestAttemptKey(scope)).pipe(
      Effect.map(({ value }) => value), Effect.catchIf(invalidRecord, () => Effect.succeed(null)),
      Effect.flatMap(row => openRuns(scope, workspace, state, row, { except: run.id, patient: claim.attempt < hostedSummaryTask.maxAttempts })));
    const found = enqueueRuns(undefined, open);
    const older = found.runs.findLast(({ ordinal }) => ordinal < run.ordinal) ?? null;
    const now = Date.parse(logicalTime);
    const ahead = queued || recovered ? undefined : runAhead(state, runPointer, older, state.active !== undefined && isLive(state.active, scope, now));
    if (ahead) {
      // One run at a time. This one follows.
      const { runs, ...counts } = enqueueRuns(paused, { ...found, runs: [...found.runs, ahead.run, pausedRun(stepIndex, 0)] });
      const joined = pausedState(withSeen(state, open.runs.map(({ runId }) => runId)), runs,
        { ...paused, ...counts, reason: occupied ? 'thread-busy' : paused?.reason ?? 'waiting' });
      if (occupied && !(yield* refresh)) return yield* new FeatureEvidenceError({ reason: 'stale' });
      // The active run belongs to an earlier event. This one still allows its own run and one more.
      if (ahead.working && state.active) return emptyPlan({ ...joined, active: { ...state.active, more: 2 } });
      const idle = withoutActiveRun(joined);
      if (occupied) return emptyPlan(idle);
      const job = resumeJob(scope, ahead.run, claim.taskId);
      return { ...emptyPlan(activate(idle, ahead.run, job, logicalTime, 1)), jobs: [job] };
    }
    let answered = savedOutput !== undefined;
    // The plan of a run whose first answer was just saved is known before its record names it.
    let stepsPlanned = planned;
    // Keep the run and its finished steps without scheduling anything. The current workspace may have
    // moved while T3 prepared the request, and this outcome depends only on the run.
    const pause = Effect.fn('TraceDecay.pauseSummary')(function* (reason: Paused['reason'], refused = true) {
      const current = yield* Effect.gen(function* () {
        const workspace = yield* workspaceFor(scope);
        return { workspace, occupied: !refused && blocks(yield* threadActivity(workspace)) };
      }).pipe(Effect.retry(whileMoving));
      const moved = !sameWorkspace(workspace, current.workspace);
      if ((moved || current.occupied) && !(yield* refresh)) return yield* new FeatureEvidenceError({ reason: 'stale' });
      const { latestRun, generationIssue, active: _active, ...rest } = withoutOtherRun(state, run.id);
      const { runs, ...counts } = enqueueRun(rest.paused, { ...pausedRun(stepIndex, stepIndex + (answered ? 1 : 0), answered ? stepsPlanned : planned),
        ...(restart !== undefined && !recovered && !answered && { restart }), ...(resend !== undefined && !answered && { resend }) });
      const base = { ...rest, ...(latestRun && latestRun.ordinal > run.ordinal && { latestRun, ...(generationIssue && { generationIssue }) }) };
      // After a refusal T3 would refuse the others too, so they wait for another event as well.
      const next = startNext(pausedState(base, runs, { ...counts, reason: current.occupied ? 'thread-busy' : reason }),
        refused || moved || current.occupied ? 0 : more, logicalTime, run => resumeJob(scope, run, claim.taskId), run.id);
      return { ...emptyPlan(next.state), jobs: next.jobs };
    });
    // T3 would refuse a request, or the job for the next step, while another run is active. This one
    // waits, and may be started again when that run ends. A finished summary can still be saved.
    if (occupied && (savedOutput === undefined || (recovered?.workflow && stepIndex < recovered.workflow.nodes.length - 1)))
      return yield* pause('thread-changed', false);
    // The step was not sent, and this task can no longer send it. T3 accepts no new job from a task that
    // refreshed its view of the thread, so a moved workspace needs a retry first.
    const handOver = Effect.gen(function* () {
      const tries = (payload.tries ?? 0) + 1;
      const moved = !sameWorkspace(workspace, yield* workspaceFor(scope));
      if (moved && claim.attempt < hostedSummaryTask.maxAttempts) return yield* new FeatureEvidenceError({ reason: 'stale' });
      if (moved || tries > maxHandovers) return yield* pause('thread-changed', false);
      const job = resumeJob(scope, { runId: run.id, completedAt: payload.completedAt, step: stepIndex }, claim.taskId, { ...payload, tries });
      return { ...emptyPlan(activate(state, entry ?? pausedRun(stepIndex, stepIndex), job, logicalTime, more)), jobs: [job] };
    });
    const evidence = yield* readRunSources(workspace, run, configuration.includeTools).pipe(Effect.catch(error => {
      if (error.reason === 'invalid-input') return Effect.succeed('evidence-limit' as const);
      if (error.reason === 'internal' || error.reason === 'not-found') return Effect.succeed('no-verified-exchange' as const);
      return Effect.fail(error);
    }));
    if (typeof evidence === 'string' || evidence === null) return skipped(evidence ?? 'no-verified-exchange');
    const generation = yield* FeatureGeneration;
    const providerGeneration = generation.provider;
    const modelSelection = configuredModel(configuration);
    const { source, ...selection } = modelSelection;
    const provider = source === 'provider' && providerSelectionIs(selection) ? selection : undefined;
    const failedGeneration = (issue: NonNullable<State['generationIssue']>) => endRun(run.ordinal, issue, { issue });
    const generatorUnavailable = Effect.suspend(() => stepIndex > 0 || queued ? pause('model-unavailable')
      : Effect.succeed(failedGeneration('generator-unavailable')));
    const policy = { tools: 'none', history: 'isolated', workspace: 'none', userInstructions: 'none' } as const;
    // Null when the consented model is no longer offered under the isolation policy.
    const consentedLimits = Effect.gen(function* () {
      if (source === 'provider') {
        if (!provider || !providerGeneration) return null;
        const models = yield* providerGeneration.models.pipe(Effect.result);
        return Result.isSuccess(models) && models.success.some(candidate =>
          sameGenerationConsent(modelSelection, { ...candidate, source }))
          ? { promptLimit: summaryPromptBytes, timeoutMs: summaryTimeoutMs, outputLimit: summaryOutputTokens } : null;
      }
      const capability = yield* generation.capabilities(selection).pipe(Effect.result);
      if (Result.isFailure(capability)) return null;
      const capabilities = capability.success;
      if (!capabilities.tools.includes(policy.tools) || !capabilities.history.includes(policy.history) ||
          !capabilities.workspace.includes(policy.workspace) || !capabilities.userInstructions.includes(policy.userInstructions)) {
        return null;
      }
      return {
        promptLimit: Math.min(capabilities.maxPromptBytes, summaryPromptBytes),
        timeoutMs: Math.min(capabilities.maxTimeoutMs, summaryTimeoutMs),
        outputLimit: Math.min(capabilities.maxOutputTokens, summaryOutputTokens),
      };
    });
    const limits = savedOutput === undefined ? yield* consentedLimits : {
      promptLimit: summaryPromptBytes, timeoutMs: summaryTimeoutMs, outputLimit: summaryOutputTokens,
    };
    if (limits === null || (recovered?.workflow && limits.promptLimit < recovered.workflow.promptLimit))
      return yield* generatorUnavailable;
    const { timeoutMs, outputLimit } = limits;
    const promptLimit = recovered?.workflow?.promptLimit ?? limits.promptLimit;
    const budget = workflowSourceBytes(promptLimit);
    const selected = recovered
      ? revalidateSummarySources(evidence, recovered.sources, recovered.coverage)
      : configuration.multiStep ? selectWorkflowSources(evidence, promptLimit) : selectSummarySources(evidence, budget);
    if (!selected) return skipped(recovered ? 'sources-changed' : 'prompt-limit');
    const [head, ...tail] = selected.sources;
    if (!head) return skipped('no-verified-exchange');
    const citations = [head.citation, ...tail.map(({ citation }) => citation)] as const;
    const checkout = checkoutKey(workspace);
    const optIn = optInKey(state);
    const { coverage } = selected;
    const lineage = { sources: citations, coverage, policyVersion: summaryPolicyVersion,
      ...(restarted !== undefined && { restart: restarted }) } as const;
    const interval = intervalKey(scope, checkout, lineage, optIn);
    if (recovered && (recovered.interval !== interval || !sameGenerationConsent(modelSelection, recovered.modelSelection)))
      return queued ? skipped('sources-changed') : unchanged;
    const rows = selected.sources.map(promptRow);
    // A saved plan names ranges of these same citations. Text can change since then, because a later
    // release removes more credentials, so a new plan could group the finished steps differently.
    const nodes = recovered?.workflow?.nodes ?? (configuration.multiStep ? planHostedSummary(rows, citations.map(({ role }) => role), promptLimit) :
      [{ kind: 'leaf' as const, start: 0, end: rows.length }]);
    const first = nodes?.[0];
    if (!nodes || !first || (nodes.length > 1 && workflowOutputBytes(promptLimit) <= 0)) return skipped('prompt-limit');
    const plannedNodes = [first, ...nodes.slice(1)] as const;
    stepsPlanned = nodes.length;
    const workflow = recovered?.workflow ??
      (configuration.multiStep ? { current: 0, nodes: plannedNodes, promptLimit } : undefined);
    const node = nodes[stepIndex];
    if (!node || nodes.some(({ end }) => end > rows.length)) return yield* storageReadError();
    const reservation = {
      status: 'reserved', scope, checkout, interval, policyVersion: summaryPolicyVersion,
      sources: citations, coverage, runId: run.id, ordinal: run.ordinal, modelSelection,
      ...(workflow && { workflow }), ...(restarted !== undefined && { restart: restarted }),
    } as const satisfies RecordValue;
    if (!recordIs(reservation) || !storageValueIs(reservation)) return skipped('evidence-limit');
    const latestKey = latestAttemptKey(scope);
    const leafPrompt = ({ start, end }: (typeof plannedNodes)[number]) => leafPromptPrefix + '[' + rows.slice(start, end).join(',') + ']';
    let prompt = leafPrompt(node);
    let allowedCitations = citations.slice(node.start, node.end);
    const outputBytes = workflow === undefined ? Infinity : workflowOutputBytes(promptLimit);
    const finishedStep = Effect.fn('TraceDecay.finishedSummaryStep')(function* (index: number) {
      const range = nodes[index];
      const child = index < stepIndex ? (yield* loadStep(interval, index)).value : null;
      if (!range || child?.outcome !== 'completed' || child.output === undefined ||
          !validCitations(child.output, citations.slice(range.start, range.end)) ||
          Buffer.byteLength(JSON.stringify(child.output)) > outputBytes) return yield* storageReadError();
      return withoutCredentials(child.output, outputBytes);
    });
    if (recovered?.workflow) {
      // Find out before paying for another step whether the rest of the plan can still finish.
      const remaining = nodes.slice(savedOutput === undefined ? stepIndex : stepIndex + 1);
      for (const next of remaining) if (next.kind === 'rollup') for (const index of next.children)
        if (index < stepIndex) yield* finishedStep(index);
      if (remaining.some(next => next.kind === 'leaf' && Buffer.byteLength(leafPrompt(next)) + summarySchemaBytes > promptLimit))
        return endRun(run.ordinal, 'text-changed', { saved: stepIndex + (answered ? 1 : 0) });
    }
    if (node.kind === 'rollup') {
      const children: (typeof SummaryOutput.Type)[] = [];
      for (const index of node.children) children.push(yield* finishedStep(index));
      const keys = new Set(children.flatMap(child => child.statements.flatMap(statement => statement.sourceKeys)));
      allowedCitations = allowedCitations.filter(citation => keys.has(citation.key));
      prompt = rollupPromptPrefix + JSON.stringify(children);
    }
    // A saved answer needs no request, so only a new one has to fit.
    if ((savedOutput === undefined && Buffer.byteLength(prompt) + summarySchemaBytes > promptLimit) || outputBytes <= 0)
      return failedGeneration('no-publication');
    const validOutput = (output: unknown): output is typeof SummaryOutput.Type => outputIs(output) &&
      validCitations(output, allowedCitations) && Buffer.byteLength(JSON.stringify(output)) <= outputBytes;
    const dispatchKey = workflow === undefined ? key : stepKey(interval, stepIndex);
    const dispatch = workflow === undefined ? reservation : { status: 'summary-step', interval, index: stepIndex,
      ...(resend !== undefined && { resend }) } as const;
    // The first step and its run share one reservation. A continuation must
    // still name the exact unclaimed step in the current run.
    let reservedRevision = before.revision;
    let ownsDispatch = false;
    let unreserved: Effect.Effect<FeatureDomainPlan, FeatureEvidenceError, FeatureEvidence> = Effect.succeed(unchanged);
    const reserve = Effect.gen(function* () {
      for (let attempt = 0; attempt < maxCommitAttempts; attempt++) {
        if (attempt > 0) {
          const current = yield* consentedLimits;
          if (current === null || current.promptLimit !== limits.promptLimit || current.timeoutMs !== timeoutMs ||
              current.outputLimit !== outputLimit) {
            unreserved = generatorUnavailable;
            return false;
          }
        }
        if (!sameWorkspace(workspace, yield* workspaceFor(scope))) {
          unreserved = stepIndex === 0 && !queued ? Effect.succeed(skipped('sources-changed'))
            : claim.attempt < hostedSummaryTask.maxAttempts ? Effect.fail(new FeatureEvidenceError({ reason: 'stale' })) : handOver;
          return false;
        }
        const current = yield* loadOwn;
        if (recovered) {
          if (current.value?.status !== 'reserved' || current.value.interval !== interval ||
              current.value.workflow?.current !== stepIndex ||
              !sameGenerationConsent(modelSelection, current.value.modelSelection)) return false;
        } else if (current.value !== null) return false;
        if (workflow) {
          const previous = yield* loadStep(interval, stepIndex);
          if (current.revision !== previous.revision) continue;
          if (previous.value !== null && previous.value.outcome !== 'not-dispatched' && !(replacing && previous.value.output === undefined && previous.value.resend !== resend)) return false;
        }
        const changes: FeatureProjectStorageCommit['changes'][number][] = [];
        if (!recovered) {
          // An unreadable pointer names no run. The newest result still orders this one.
          const known = Math.max(state.publication?.ordinal ?? 0, state.latestRun?.ordinal ?? 0);
          const { previous, ordinal } = yield* loadLatest(latestKey).pipe(Effect.map(({ value }) => ({ previous: value, ordinal: value ? value.ordinal : 0 })),
            Effect.catchIf(invalidRecord, () => Effect.succeed({ previous: null, ordinal: known })));
          const latestOrdinal = ordinal ?? (previous ? (yield* loadAttemptRun(scope, previous))?.ordinal : undefined);
          if (latestOrdinal === undefined) return yield* storageReadError();
          const missed = missedIn(previous, state);
          if (run.ordinal > latestOrdinal) changes.push({ type: 'put', key: latestKey,
            value: { status: 'latest-attempt', ...runPointer, ...missedRow(state, missed.runs, missed.dropped) } });
          if (workflow) changes.push({ type: 'put', key, value: reservation });
        }
        const committed = yield* commitUnlessConflict({
          mutationId: workflow ? `reserve-step-${interval}-${stepIndex}` : 'reserve-' + interval,
          expectedRevision: current.revision,
          changes: [{ type: 'put', key: dispatchKey, value: dispatch }, ...changes],
        });
        if (committed === null) continue;
        if (committed.replayed) return false;
        reservedRevision = committed.revision;
        ownsDispatch = true;
        return true;
      }
      return yield* new FeatureProjectStorageError({ reason: 'conflict' });
    });

    type Output = typeof SummaryOutput.Type;
    const complete = (completion: 'completed' | 'not-dispatched', output?: Output) => Effect.gen(function* () {
      for (let attempt = 0; attempt < maxCommitAttempts; attempt++) {
        const latest = workflow === undefined ? yield* loadRecord(key) : yield* loadStep(interval, stepIndex);
        if (latest.value?.status !== dispatch.status || latest.value.interval !== interval ||
            latest.value.outcome !== undefined) return yield* new FeatureProjectStorageError({ reason: 'stale' });
        const committed = yield* commitUnlessConflict({
          mutationId: completion + '-' + interval + (workflow ? '-' + stepIndex : ''), expectedRevision: latest.revision,
          changes: [{ type: 'put', key: dispatchKey, value: { ...dispatch, outcome: completion,
            ...(output === undefined ? {} : { output }),
          } }],
        });
        if (committed !== null) return;
      }
      // A single-step result can still publish atomically against its run record.
      if (workflow || output === undefined) return yield* new FeatureProjectStorageError({ reason: 'conflict' });
    });

    let refreshed = workspace;
    let publishing = savedOutput !== undefined;
    let sourcesChanged = false;
    const binding = digest([snapshot.revision, interval, modelSelection, stepIndex, prompt]);
    // T3 fences this task's original domain revision (including the selected
    // account and opt-in) at transport and settlement. Rehydrate the entire
    // interval here, including sources outside the current leaf.
    const readBinding = Effect.gen(function* () {
      const current = yield* workspaceFor(scope);
      if (!sameWorkspace(workspace, current)) {
        if (checkoutKey(current) !== checkout) sourcesChanged = true;
        if (!publishing || sourcesChanged) return null;
        occupied = blocks(yield* threadActivity(current));
        const starts = !occupied && more > 0 && waiting.some(({ runId }) => runId !== run.id) && claim.attempt < hostedSummaryTask.maxAttempts;
        // A refreshed task cannot enqueue work. Replay from the saved answer.
        if (workflow && stepIndex < nodes.length - 1 || starts) return null;
        if (!(yield* refresh)) return null;
        refreshed = yield* workspaceFor(scope);
        if (checkoutKey(refreshed) !== checkout) {
          sourcesChanged = true;
          return null;
        }
      }
      const freshRun = yield* readSummaryRun(refreshed, run.id);
      if (freshRun.ordinal !== run.ordinal || freshRun.completedAt === null ||
          DateTime.toEpochMillis(freshRun.completedAt) !== completedAt ||
          DateTime.toEpochMillis(freshRun.requestedAt) !== DateTime.toEpochMillis(run.requestedAt)) {
        sourcesChanged = true;
        return null;
      }
      const fresh = yield* readRunSources(refreshed, freshRun, configuration.includeTools);
      if (!fresh || !revalidateSummarySources(fresh, citations, coverage)) {
        sourcesChanged = true;
        return null;
      }
      if (node.kind === 'rollup') {
        const children = [];
        for (const index of node.children) {
          const child = (yield* loadStep(interval, index)).value;
          if (child?.outcome !== 'completed' || !child.output) return null;
          children.push(withoutCredentials(child.output, outputBytes));
        }
        if (rollupPromptPrefix + JSON.stringify(children) !== prompt) return null;
      }
      if (ownsDispatch && !publishing) {
        const marker = workflow ? (yield* loadStep(interval, stepIndex)).value : (yield* loadRecord(key)).value;
        if (marker?.status !== dispatch.status || marker.interval !== interval || marker.outcome !== undefined) return null;
      }
      return sameWorkspace(refreshed, yield* workspaceFor(scope)) ? binding : null;
    }).pipe(Effect.mapError(() => new FeatureGenerationError({ code: 'stale', retryable: false })));
    const request = { purpose: 'tracedecay.thread-summary', timeoutMs, prompt, output: SummaryOutput };
    if (source === 'provider' && !provider && !savedOutput) return yield* generatorUnavailable;
    const outcome = yield* runHostedAutomationGeneration({
      ...(provider ? { route: 'provider' as const, request: { ...request, modelSelection: provider } }
        : { route: 'configured' as const, request: { ...request, modelSelection: selection, policy, maxOutputTokens: outputLimit } }),
      binding, readBinding, reserve, accepts: validOutput,
      receipt: savedOutput ? { state: 'completed', output: savedOutput } : { state: 'ready' },
      checkpoint: (output: Output) => complete('completed', withoutCredentials(output, outputBytes)).pipe(Effect.tap(Effect.sync(() => { publishing = answered = true; }))),
    });
    if (outcome.state === 'refused') return yield* outcome.claimed ? handOver : pause(outcome.reason);
    if (outcome.state === 'uncertain') return !ownsDispatch ? yield* unreserved
      : stepIndex > 0 ? answerLost(run.ordinal) : failedGeneration('interrupted');
    if (outcome.state === 'unavailable' || (outcome.state === 'stale' && !outcome.dispatched)) {
      if (ownsDispatch) yield* complete('not-dispatched');
      if (outcome.state === 'stale' && !sourcesChanged && (workflow || !ownsDispatch)) {
        // T3 or the workspace check saw the thread move. Retry with a current view of it.
        if (claim.attempt < hostedSummaryTask.maxAttempts) return yield* new FeatureEvidenceError({ reason: 'stale' });
        return yield* handOver;
      }
      if (outcome.state === 'stale') return skipped('sources-changed');
      return ownsDispatch ? failedGeneration('generator-unavailable') : yield* generatorUnavailable;
    }
    if (outcome.state === 'stale') {
      // The answer is saved. If only the thread moved, a retry can still use it.
      if (!sourcesChanged) return !occupied && claim.attempt < hostedSummaryTask.maxAttempts
        ? yield* new FeatureEvidenceError({ reason: 'stale' }) : yield* pause('thread-changed', false);
      return skipped('sources-changed', 'no-publication');
    }
    // A saved answer that no longer passes its checks is a bad record, not a new failed request.
    if (outcome.state !== 'ready' && savedOutput) return yield* storageReadError();
    if (outcome.state !== 'ready') {
      if (ownsDispatch) yield* complete('completed');
      return stepIndex > 0 ? answerUnusable(run.ordinal) : failedGeneration('no-publication');
    }
    const generated = withoutCredentials(outcome.output, outputBytes);
    const latest = yield* loadRecord(key);
    if (latest.value?.status !== 'reserved' || latest.value.interval !== interval ||
        latest.revision < reservedRevision) return unchanged;
    if (!sameWorkspace(refreshed, yield* workspaceFor(scope))) return claim.attempt < hostedSummaryTask.maxAttempts
      ? yield* new FeatureEvidenceError({ reason: 'stale' }) : yield* pause('thread-changed', false);
    if (workflow && latest.value.workflow?.current !== stepIndex) return unchanged;
    const expectedRecord = 'expectedRecord' in FeatureProjectStorageWrite.fields
      ? { expectedRecord: { key, schemaVersion: hostedSummaryCollection.schemaVersion, value: latest.value } }
      : {};
    if (workflow && stepIndex < nodes.length - 1) {
      const next = stepIndex + 1;
      const advanced = pausedRun(next, next, nodes.length);
      const job = summaryJob(scope, { runId: run.id, completedAt: payload.completedAt }, next, digest([interval, next, claim.taskId]), payload);
      const progress = state.paused ? pausedState(state, waiting.map(run => run === entry ? advanced : run), state.paused) : state;
      return {
        ...emptyPlan(activate(progress, advanced, job, logicalTime, more)),
        projectWrites: [{
          collectionId: hostedSummaryCollection.localId,
          mutationId: `continue-${interval}-${next}`, expectedRevision: latest.revision, ...expectedRecord,
          changes: [{ type: 'put', key, value: { ...reservation, workflow: { ...workflow, current: next } } }],
        }],
        jobs: [job],
      } satisfies FeatureDomainPlan;
    }
    const result = { ...reservation, status: 'published', statements: generated.statements } as const;
    const revision = publicationRevision(result);
    const publication = { ...result, revision };
    if (!storageValueIs(publication)) return yield* storageReadError();
    // LIVE fences the original task, its domain snapshot (including opt-in), and thread core
    // revision. The only collection dependency here is this run's reservation. Newer
    // hosts compare it in the same transaction as the pointer, even when another thread
    // advanced the collection. Older hosts retain the strict collection revision check.
    // A waiting run takes its own place in the history. It never replaces a newer latest summary.
    const [newest, ...previousPublications] = [{ runId: run.id, ordinal: run.ordinal, revision },
      ...(state.publication === undefined ? [] : [state.publication, ...(state.previousPublications ?? [])]),
    ].sort((a, b) => b.ordinal - a.ordinal);
    if (newest === undefined) return yield* storageReadError();
    return {
      ...finish(emptyPlan({
        configuration, enabledSince, ...(optInRevision === undefined ? {} : { optInRevision }),
        ...(state.latestRun && state.latestRun.ordinal > run.ordinal && {
          latestRun: state.latestRun, ...(state.generationIssue && { generationIssue: state.generationIssue }),
        }),
        ...(state.stopped && { stopped: state.stopped }), ...(state.unlisted && { unlisted: state.unlisted }), ...(state.paused && { paused: state.paused }),
        ...(state.missedSeen && { missedSeen: state.missedSeen }),
        publication: newest,
        previousPublications: previousPublications.slice(0, maxHistoryPrevious),
      }, { revision })),
      projectWrites: [{
        collectionId: hostedSummaryCollection.localId,
        mutationId: 'publish-' + revision, expectedRevision: latest.revision,
        ...expectedRecord,
        changes: [{ type: 'put', key, value: publication }],
      }],
    } satisfies FeatureDomainPlan;
  }, (effect, payload) => Effect.gen(function* () {
    const { claim: { scope, generation, attempt }, snapshot } = yield* FeatureTaskContext;
    const covers = (state: unknown): state is State => stateIs(state) && state.configuration.enabled && payload.status === 'completed' &&
      Date.parse(payload.completedAt) > Date.parse(state.enabledSince ?? '');
    // The wait for a turn can outlast the task, so the record comes first.
    if (covers(snapshot.state)) yield* recordMissable(scope, snapshot.state, payload.runId).pipe(Effect.ignore);
    const plan = yield* inThreadTurn(
      { thread: scopeKey(scope), runId: payload.runId, ticket: payload.ticket, activation: generation, revision: snapshot.revision, attempt, retries: attempt < hostedSummaryTask.maxAttempts },
      effect.pipe(Effect.catch(error => stopUnreadable(payload, error))));
    // A result that T3 accepts settles the record.
    return covers(plan.state) ? { ...plan, state: withSeen(plan.state, [payload.runId]) } : plan;
  })),
});

export const hostedSummary = {
  declaration: hostedSummaryDomain,
  state: HostedSummaryState,
  initialState: initialHostedSummaryState,
  migrations: [{ ...hostedSummaryDomain.migrations[0], migrate: state => Result.succeed(state) }],
  events: [],
  tasks: [summarizeCompletedRun],
  commands: [implementFeatureDomainCommand(configureHostedSummary, ({ command, snapshot, logicalTime }) => {
    const state = stateIs(snapshot.state) ? snapshot.state : initialHostedSummaryState;
    const previous = state.configuration;
    if (command.enabled && previous.enabled && !!command.includeTools === !!previous.includeTools &&
        !!command.multiStep === !!previous.multiStep && sameGenerationConsent(command.modelSelection, configuredModel(previous))) {
      // A successful no-op would advance the domain revision under an in-flight task.
      return Result.fail('already-enabled' as const);
    }
    return Result.succeed({
      ...emptyPlan(command.enabled ? {
        configuration: { enabled: true, ...storeModel(command.modelSelection),
          ...(command.includeTools && { includeTools: true }), ...(command.multiStep && { multiStep: true }) },
        enabledSince: logicalTime, optInRevision: snapshot.revision,
      } : { configuration: command }, command),
      intents: [{ type: 'work.cancel' }],
    });
  }), implementFeatureDomainCommand(resumeHostedSummary, ({ command: { unfinished, restart, resend, lost }, snapshot, logicalTime }) => {
    const { scope } = snapshot;
    const saved: State = stateIs(snapshot.state) ? snapshot.state : initialHostedSummaryState;
    const now = Date.parse(logicalTime);
    // The panel found a run whose task ended during a request. If that was wrong, the run's own task
    // finds the saved step and never requests it again.
    if (threadBusy(scopeKey(scope))) return Result.fail('already-resuming' as const);
    const state = withoutDeadRun(lost && saved.configuration.enabled ? withLostRun(saved, lost) : saved, scope, now);
    if (state.active) return Result.fail('already-resuming' as const);
    const target = restart ?? resend;
    if (target !== undefined) {
      const chosen = state.configuration.enabled ? state.stopped?.find(({ runId, reason }) =>
        runId === target && keepsSteps(reason) === (resend !== undefined)) : undefined;
      if (!chosen) return Result.fail('nothing-paused' as const);
      if ((state.paused?.runs.length ?? 0) >= maxPausedRuns) return Result.fail('queue-full' as const);
      const { saved: steps, reason: _reason, ...run } = chosen;
      const choice = digest(['choice', target, snapshot.revision]);
      const selected: PausedRun = resend === undefined ? { runId: run.runId, ordinal: run.ordinal, completedAt: run.completedAt, step: 0, saved: 0, restart: choice }
        : { ...run, step: steps, saved: steps, resend: choice };
      const { runs, ...counts } = enqueueRun(state.paused, selected);
      const job = resumeJob(scope, selected, snapshot.revision, { asked: true });
      return Result.succeed({
        ...emptyPlan(activate(pausedState({ ...state, stopped: state.stopped?.filter(({ runId }) => runId !== target) ?? [] },
          runs, { reason: 'waiting', ...state.paused, ...counts }), selected, job, logicalTime, 0), { state: 'queued' }),
        jobs: [job],
      });
    }
    // The tasks check named runs against their records before they can send anything. The state is newer than the panel.
    const waits = (runId: RunId) => state.paused?.runs.find(run => run.runId === runId);
    const ended = new Set([state.publication, ...(state.previousPublications ?? []), ...(state.stopped ?? [])].map(run => run?.runId));
    const named = unfinished?.runs.filter(({ runId, saved }) => !ended.has(runId) && saved > (waits(runId)?.saved ?? (state.missedSeen?.includes(runId) ? 0 : -1))) ?? [];
    const { runs, ...counts } = enqueueRuns(state.paused, { runs: named, dropped: named.length > 0 ? unfinished?.dropped ?? 0 : 0 });
    const next = runs.at(-1);
    if (!state.configuration.enabled || !next) return Result.fail('nothing-paused' as const);
    // Without finished steps its attempts are over, so there is no chain left to wait for.
    if (named.includes(next) && !waits(next.runId) && next.saved > 0 && !(now - Date.parse(next.completedAt) > maxChainMs)) return Result.fail('already-resuming' as const);
    const queue = pausedState(withSeen(state, named.map(({ runId }) => runId)), runs,
      { reason: 'waiting', ...state.paused, ...counts });
    const started = startNext(queue, 1, logicalTime, run => resumeJob(scope, run, snapshot.revision, { asked: true }));
    return Result.succeed({ ...emptyPlan(started.state, { state: 'queued' }), jobs: started.jobs });
  })],
} satisfies FeatureDomainImplementation;

export const hostedSummaryStorage = {
  declaration: hostedSummaryCollection,
  schema: Schema.Union([HostedSummaryRecord, HostedSummaryStep, HostedSummaryLatestAttempt, RetiredSummaryRecord]),
  migrations: [{ ...hostedSummaryCollection.migrations[0], migrate: value => Result.succeed(value) }],
} satisfies FeatureProjectCollectionImplementation;

type SummaryInvocation = Pick<Effect.Success<typeof FeatureInvocation>, 'scope' | 'readDomainSnapshot'>;

export const openHostedSummaryRead = Effect.fn('TraceDecay.openHostedSummaryRead')(function* (invocation: SummaryInvocation) {
  const { scope } = invocation;
  const snapshot = yield* invocation.readDomainSnapshot(hostedSummaryDomain.localId);
  if (scopeKey(snapshot.scope) !== scopeKey(scope) || snapshot.domainId !== hostedSummaryDomain.localId ||
      snapshot.stateVersion !== hostedSummaryDomain.stateVersion || !stateIs(snapshot.state)) return unavailable;
  const { configuration, enabledSince } = snapshot.state;
  if (!configuration.enabled) return { state: 'disabled' } as const;
  const workspace = yield* workspaceFor(scope);
  const enabledAt = enabledSince === undefined ? NaN : Date.parse(enabledSince);
  if (!Number.isFinite(enabledAt)) return unavailable;
  // The thread domain can stay unchanged while another operation deletes a
  // publication. Pin the project collection across evidence hydration too.
  const latest = yield* loadLatest(latestAttemptKey(scope));
  return {
    state: 'enabled', scope, workspace, enabledAt, latest, domain: snapshot.state, modelSelection: configuredModel(configuration),
    revision: snapshot.revision,
  } as const;
});

type SummaryRead = Extract<Effect.Success<ReturnType<typeof openHostedSummaryRead>>, { state: 'enabled' }>;
type Publication = NonNullable<State['publication']>;

/** A run whose task ended during a request without a result, as after Stop. T3 no longer works on it. */
const lostRun = Effect.fn('TraceDecay.lostSummary')(function* ({ scope, workspace, domain, latest }: SummaryRead) {
  if (threadBusy(scopeKey(scope))) return undefined;
  const attempt = latest.value?.runId;
  const started = domain.paused?.runs.filter(({ step }) => step > 0).map(({ runId }) => runId) ?? [];
  for (const runId of new Set([domain.active?.runId, attempt, ...started])) {
    if (runId === undefined || domain.stopped?.some(run => run.runId === runId)) continue;
    const { value } = yield* loadRecord(runKey(scope, runId));
    if (value?.status !== 'reserved' || !value.workflow || value.workflow.current === 0 ||
        intervalKey(scope, value.checkout, value, optInKey(domain)) !== value.interval) continue;
    const { current, nodes } = value.workflow;
    const marker = (yield* loadStep(value.interval, current)).value;
    const entry = domain.paused?.runs.find(run => run.runId === runId);
    if (marker === null || marker.outcome !== undefined || (entry?.resend !== undefined && marker.resend !== entry.resend)) continue;
    const run = yield* readSummaryRun(workspace, runId);
    if (run.completedAt !== null && run.status === 'completed') return { runId, ordinal: value.ordinal,
      completedAt: DateTime.formatIso(run.completedAt), step: current, saved: current, calls: nodes.length - current } satisfies PausedRun;
  }
  return undefined;
});

const readLatestResult = Effect.fn('TraceDecay.summaryLatestResult')(function* (read: SummaryRead) {
  const { scope, workspace, modelSelection, latest } = read;
  const domain = yield* withSavedSteps(scope, read.domain);
  const now = yield* Clock.currentTimeMillis;
  const lost = yield* lostRun(read);
  // While a summary task runs here, its run is being worked on for as long as that takes.
  const busy = threadBusy(scopeKey(scope));
  const dead = domain.active && !busy && !lost && !isLive(domain.active, scope, now) ? domain.active : undefined;
  // A run that was rolled back can never publish.
  const over = dead !== undefined && (yield* readSummaryRun(workspace, dead.runId).pipe(
    Effect.map(({ status }) => status !== 'completed'), Effect.catch(() => Effect.succeed(false))));
  const { active, paused } = dead && !over ? withoutActiveRun(domain) : domain;
  const live = dead ? undefined : active;
  const stalled = dead !== undefined && !over;
  // Only a working run is certain to end. Otherwise the user must be able to continue.
  const occupied = paused?.reason === 'thread-busy' && (yield* threadActivity(workspace)) === 'working';
  const resuming = busy || (live !== undefined && !lost);
  const waiting = paused?.runs.filter(({ runId }) => runId !== live?.runId && runId !== lost?.runId) ?? [];
  const most = domain.configuration.enabled && domain.configuration.multiStep ? maxSummarySteps : 1;
  // Continuing adds the runs that only the records show to the queue, with the same limit.
  const pausedReport = (found: Queue) => {
    const [first, ...others] = found.runs;
    if (!first && !(paused && (waiting.length > 0 || resuming))) return {};
    const { runs, dropped = 0 } = enqueueRuns({ runs: waiting, dropped: paused?.dropped ?? 0 }, found);
    return { paused: {
      reason: stalled || !paused ? 'stalled' as const
        : paused.reason === 'thread-busy' && !occupied ? 'waiting' as const : paused.reason, resuming, runs: runs.length,
      savedSteps: runs.reduce((total, { saved }) => total + saved, 0), dropped,
      nextCalls: countedCalls(runs.at(-1)?.calls ?? most),
      ...(first && { unfinished: { runs: [first, ...others] as const, ...(found.dropped && { dropped: found.dropped }) } }),
    } };
  };
  // The task that works now recorded its own run. A paid run may still be in progress for a while after a restart.
  const open = busy ? { runs: [] } : yield* openRuns(scope, workspace, domain, latest.value);
  // Continuing also corrects the finished steps of the runs that already wait.
  const corrected = waiting.filter(({ runId, saved }) => read.domain.paused?.runs.some(run => run.runId === runId && run.saved < saved));
  const recorded = {
    ...pausedReport({ ...open, runs: [...corrected, ...open.runs.filter(({ saved, completedAt }) => saved === 0 || now - Date.parse(completedAt) > maxChainMs)] }),
    ...((domain.stopped?.length || lost) && { stopped: [...(domain.stopped ?? []), ...(lost ? [{ ...lost, reason: 'answer-lost' as const }] : [])]
      .map(({ runId, saved, reason, calls }) => ({ runId, saved, reason, calls: countedCalls(keepsSteps(reason) && calls !== undefined ? calls : most) })) }),
    ...(domain.unlisted && { unlisted: domain.unlisted }), ...(lost && { lost }),
    ...(domain.generationIssue && { generationIssue: domain.generationIssue }),
    ...(domain.latestRun && { latestRun: domain.latestRun }),
  };
  // Only this thread's pointer can establish an attempt. The active publication is read below.
  const attempt = latest.value;
  if (attempt === null || (attempt.runId === domain.publication?.runId && attempt.ordinal === domain.publication.ordinal) ||
      domain.stopped?.some(({ runId }) => runId === attempt.runId)) return recorded;
  const value = yield* loadAttemptRun(scope, attempt);
  const checkout = checkoutKey(workspace);
  if (value?.status !== 'reserved' || value.checkout !== checkout ||
      value.ordinal <= Math.max(domain.publication?.ordinal ?? 0, domain.latestRun?.ordinal ?? 0) ||
      !sameGenerationConsent(modelSelection, value.modelSelection)) return recorded;
  if (intervalKey(scope, checkout, value, optInKey(domain)) !== value.interval) return recorded;
  const step = value.workflow === undefined ? value : (yield* loadStep(value.interval, value.workflow.current)).value;
  // A step that can still continue is listed above.
  if (step === null || step.output !== undefined || (value.workflow && step.outcome === 'not-dispatched')) return recorded;
  const generationIssue = step.outcome === 'not-dispatched' ? undefined :
    step.outcome === 'completed' ? 'no-publication' as const : 'interrupted' as const;
  return {
    ...(recorded.paused && { paused: recorded.paused }), ...(recorded.stopped && { stopped: recorded.stopped }),
    ...(recorded.unlisted && { unlisted: recorded.unlisted }), ...(recorded.lost && { lost: recorded.lost }),
    ...(generationIssue && { generationIssue }),
    latestRun: { runId: value.runId, ordinal: value.ordinal, status: 'generation-failed' as const },
  };
});

export const loadHostedPublication = Effect.fn('TraceDecay.loadHostedPublication')(function* (
  read: SummaryRead, runId: RunId, pointer?: Publication,
) {
  const { scope, workspace, modelSelection, domain } = read;
  const { value } = yield* loadRecord(runKey(scope, runId));
  if (value?.status !== 'published' || value.runId !== runId ||
      (pointer !== undefined && (value.revision !== pointer.revision || value.ordinal !== pointer.ordinal)) ||
      scopeKey(value.scope) !== scopeKey(scope) || value.checkout !== checkoutKey(workspace) ||
      !sameGenerationConsent(modelSelection, value.modelSelection) || !validCitations(value, value.sources) ||
      publicationRevision(value) !== value.revision) return null;
  if (intervalKey(scope, value.checkout, value, optInKey(domain)) !== value.interval) return null;
  // Without an opt-in revision, enabledSince alone can also match a withdrawn opt-in.
  return domain.optInRevision !== undefined || pointer !== undefined ? { ...value, ...withoutCredentials(value) } : null;
});

export const readHostedStep = Effect.fn('TraceDecay.readHostedStep')(function* (publication: Published, index: number) {
  const node = publication.workflow?.nodes[index];
  if (node === undefined) return null;
  const { value } = yield* loadStep(publication.interval, index);
  const output = value?.outcome === 'completed' ? value.output : undefined;
  return output && validCitations(output, publication.sources.slice(node.start, node.end))
    ? { index, ...withoutCredentials(output) } : null;
});

export const validateHostedPublication = Effect.fn('TraceDecay.validateHostedPublication')(function* (
  read: SummaryRead, value: Published,
) {
  const run = yield* readSummaryRun(read.workspace, value.runId);
  if (run.ordinal !== value.ordinal || run.completedAt === null || DateTime.toEpochMillis(run.requestedAt) < read.enabledAt ||
      DateTime.toEpochMillis(run.completedAt) <= read.enabledAt) return staleRead;
  const current = yield* readRunSources(read.workspace, run, read.domain.configuration.enabled && read.domain.configuration.includeTools).pipe(Effect.catch(error =>
    ['invalid-input', 'not-found', 'internal'].includes(error.reason) ? Effect.succeed(null) : Effect.fail(error)));
  const verified = current === null ? null : revalidateSummarySources(current, value.sources, value.coverage);
  if (verified === null) return staleRead;
  return { state: 'ready', ...verified, summary: { ...value, coverage: verified.liveCoverage } } as const;
});

export const hostedSummaryReadCurrent = Effect.fn('TraceDecay.hostedSummaryReadCurrent')(function* (
  read: SummaryRead, invocation: SummaryInvocation,
) {
  if (!sameWorkspace(read.workspace, yield* workspaceFor(read.scope))) return false;
  const latest = yield* invocation.readDomainSnapshot(hostedSummaryDomain.localId);
  if (read.revision !== latest.revision || latest.domainId !== hostedSummaryDomain.localId ||
      latest.stateVersion !== hostedSummaryDomain.stateVersion || scopeKey(latest.scope) !== scopeKey(read.scope)) return false;
  const current = yield* loadLatest(latestAttemptKey(read.scope));
  return read.latest.revision === current.revision;
});

const readActive = Effect.fn('TraceDecay.readActiveSummary')(function* (requestedRevision?: string) {
  const invocation = yield* FeatureInvocation;
  const read = yield* openHostedSummaryRead(invocation);
  if (read.state !== 'enabled') return read;
  const { domain: { publication }, modelSelection } = read;
  const { configuration } = read.domain;
  const options = configuration.enabled ? {
    ...(configuration.includeTools && { includeTools: true }), ...(configuration.multiStep && { multiStep: true }),
  } : {};
  const issue = requestedRevision === undefined ? yield* readLatestResult(read) : {};
  if (!publication) return (yield* hostedSummaryReadCurrent(read, invocation)) ?
    { state: 'empty', modelSelection, ...options, ...issue } as const : unavailable;
  const stale = { state: 'stale', modelSelection, ...options, ...issue } as const;
  if (requestedRevision !== undefined && requestedRevision !== publication.revision) return stale;
  const value = yield* loadHostedPublication(read, publication.runId, publication);
  if (value === null) return stale;
  const result = yield* validateHostedPublication(read, value);
  if (result.state !== 'ready' || !(yield* hostedSummaryReadCurrent(read, invocation))) return stale;
  return { ...result, ...options, ...issue };
});

export const hostedSummaryReader = implementFeatureOperation(readHostedSummary, () => readActive().pipe(
  Effect.map(result => result.state === 'ready' ? {
    state: 'ready', summary: result.summary,
    ...(result.includeTools && { includeTools: true }), ...(result.multiStep && { multiStep: true }),
    ...(result.generationIssue && { generationIssue: result.generationIssue }),
    ...(result.latestRun && { latestRun: result.latestRun }), ...(result.paused && { paused: result.paused }),
    ...(result.stopped && { stopped: result.stopped }), ...(result.unlisted && { unlisted: result.unlisted }),
    ...(result.lost && { lost: result.lost }),
  } as const : result),
  Effect.catch(() => Effect.succeed(unavailable)),
));

export const hostedSummarySource = implementFeatureOperation(hostedSummarySourceDefinition, ({ revision, key }) =>
  readActive(revision).pipe(
    Effect.map(result => {
      if (result.state === 'stale') return staleRead;
      if (result.state !== 'ready') return unavailable;
      if (!result.summary.statements.some(({ sourceKeys }) => sourceKeys.includes(key))) return unavailable;
      const source = result.sources.find(({ citation }) => citation.key === key);
      if (!source) return staleRead;
      return { state: 'ready', text: summaryExcerpt(source.text, expansionBudget(maxSourceExcerpt)(source.text.length)) } as const;
    }),
    Effect.catch(() => Effect.succeed(unavailable)),
  ));
