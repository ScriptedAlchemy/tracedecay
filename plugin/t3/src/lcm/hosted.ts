import type { PluginOperationScope, RunId } from '@t3tools/contracts';
import {
  FeatureTaskContext, defineFeatureTask, implementFeatureDomainCommand, implementValidatedFeatureDomainCommand,
  type FeatureDomainPlan, type FeatureDomainImplementation,
} from '@t3tools/plugin-api/feature-domain';
import { FeatureEvidence, FeatureEvidenceError, type FeatureEvidencePage } from '@t3tools/plugin-api/feature-evidence';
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
  configureHostedSummary, DismissedSummaryRecord, hostedSummaryCollection, hostedSummaryDomain, hostedSummarySourceDefinition, hostedSummaryTask,
  HostedSummaryLatestAttempt, HostedSummaryRecord, HostedSummaryState, HostedSummaryStep, SummarySkipReason, initialHostedSummaryState, maxHistoryPrevious, maxSourceExcerpt,
  keepsSteps, readHostedSummary, resumeHostedSummary, RetiredSummaryRecord,
  maxHandovers, maxSummarySteps, SummaryOutput, summaryPolicyVersion,
} from './hostedDefinition.ts';
import { runHostedAutomationGeneration } from '../automation/hostedGeneration.ts';
import { configuredModel, sameGenerationConsent, storeModel } from '../generationModel.ts';
import { checkoutKey, digest, readRunSources, readSummaryRun, sameWorkspace, scopeKey, threadActivity, workspaceFor } from './hostedEvidence.ts';
import { promptRow, revalidateSummarySources, selectSummarySources, selectWorkflowSources, summaryExcerpt } from './hostedSelection.ts';
import {
  leafPromptPrefix, planHostedSummary, rollupPromptPrefix, summaryOutputTokens,
  summaryPromptBytes, summarySchemaBytes, summaryTimeoutMs, workflowOutputBytes, workflowSourceBytes,
} from './hostedWorkflow.ts';
import { expansionBudget } from './read.ts';
import { identifySummary, inThreadTurn, taskEnded, threadBusy, workingSummary } from './threadTurn.ts';

import { identity, initialProgress, progressOf, projectRuns, waiting,
  type Active, type Identity, type Progress, type Run, type Stopped, type Waiting } from './summaryRuns.ts';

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
const whileMoving = { times: 4, while: (error: { readonly reason: string }) => error.reason === 'stale' };
const whileMovingLast = { ...whileMoving, times: 200, schedule: Schedule.spaced('25 millis') };
const startGraceMs = 30_000;
const isLive = ({ at, ticket }: Active, scope: PluginOperationScope, now: number) =>
  now - Date.parse(at) < startGraceMs && !taskEnded(scopeKey(scope), ticket);
const activate = (run: Identity, job: SummaryJob, at: string, more: number): Active =>
  ({ ...identity(run), place: 'active', at, ticket: job.payload.ticket, more, ...(job.payload.asked && { chosen: true as const }) });
// A display label alone must never prevent re-enabling automatic summaries.
const held = (state: State) => Object.values(state.runs ?? {}).some(run =>
  run.place === 'waiting' ? run.manual : run.place === 'stopped' && run.runId === state.suspended?.runId);
const releaseHold = (state: State, id: RunId): State => {
  if (state.suspended?.runId !== id) return state;
  const { runId: _resolved, ...suspended } = state.suspended;
  return { ...state, suspended };
};
const startNext = (state: State, progress: ReadonlyMap<RunId, Progress>, more: number, at: string, jobFor: (run: Run) => SummaryJob, except?: RunId) => {
  const view = projectRuns(state, progress);
  const through = Math.max(state.publication?.ordinal ?? 0, state.latestRun?.ordinal ?? 0);
  const next = more > 0 && !view.active ? view.paused.findLast(run => run.runId !== except && !run.checkout &&
    // A later start cancelled while waiting for this task is not part of this event.
    (run.reason !== 'stalled' || run.ordinal <= through)) : undefined;
  if (!next) return { state: view.state, jobs: [] };
  const job = jobFor(next);
  return { state: projectRuns(view.state, progress, [activate(next, job, at, more - 1)]).state, jobs: [job] };
};
/** `asked`: the user clicked, so the run may start while another one only waits for something. */
interface JobOptions { readonly tries?: number | undefined; readonly asked?: boolean | undefined }
const summaryJob = (scope: PluginOperationScope, { runId, completedAt }: Pick<Run, 'runId' | 'completedAt'>, step: number, key: string, { tries = 0, asked = false }: JobOptions = {}) => ({
  localId: hostedSummaryTask.localId, version: hostedSummaryTask.version,
  key: 'summary-' + key, serializationKey: 'summary-' + digest([scopeKey(scope), runId]),
  payload: { phase: 'terminal', status: 'completed', runId, completedAt, checkpointId: null,
    resultText: '', resultTruncated: false, resultOmitted: true, step, ticket: key, ...(tries > 0 && { tries }), ...(asked && { asked }) },
});
/** A new task for one waiting run. T3 allows one request per task, so a retry of the refused task could not send. */
const resumeJob = (scope: PluginOperationScope, run: Pick<Run, 'runId' | 'completedAt' | 'step'>, cause: string | number, options?: JobOptions) =>
  summaryJob(scope, run, run.step, digest(['resume', run.runId, run.step, cause]), options);
type SummaryJob = ReturnType<typeof summaryJob>;
/** The most one action can add to T3's daily count for a run with this many steps left. A second refused
 * request ends the action with its step unsent, so there is never more than one extra. */
const countedCalls = (left: number) => left === 0 ? 0 : left + maxHandovers;
const storageReadError = () => new FeatureProjectStorageError({ reason: 'invalid-record' });
const runKey = (scope: PluginOperationScope, runId: RunId) => 'run/' + digest([scopeKey(scope), runId]);
const latestAttemptKey = (scope: PluginOperationScope) => 'latest-attempt/' + scopeKey(scope);
const stepKey = (interval: string, index: number) => `step/${interval}/${index}`;
const since = (state: State) => state.suspended?.since ?? state.enabledSince;
const optInKey = (state: State) => {
  const { optInRevision, configuration } = state;
  return [since(state), optInRevision ?? null,
    ...(configuration.enabled && configuration.includeTools ? ['public-tools'] : []),
    ...(configuration.enabled && configuration.multiStep ? ['multi-step'] : []),
  ] as const;
};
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
const loadStored = rowReader(Schema.Union([HostedSummaryRecord, RetiredSummaryRecord, DismissedSummaryRecord]));
const loadRecord = Effect.fn('TraceDecay.summaryRun')(function* (key: string) {
  const { revision, value } = yield* loadStored(key);
  if (value?.status === 'dismissed' || value?.policyVersion !== 1) return { revision, value };
  const { scope, runId, ordinal } = value;
  return { revision, value: { status: 'retired', scope, runId, ordinal } as const };
});
const readIndex = rowReader(HostedSummaryLatestAttempt);
const permanentEvidence = ['internal', 'not-found', 'invalid-input'];
const invalidRecord = (error: { readonly _tag: string; readonly reason: string }) =>
  error._tag === 'FeatureProjectStorageError' && error.reason === 'invalid-record';
// An invalid index is repairable from this thread's run records. Read a
// collection revision before rebuilding so a concurrent repair wins the CAS.
const loadLatest = (key: string) => {
  const read = readIndex(key).pipe(Effect.map(row => ({ ...row, damaged: false })));
  return read.pipe(Effect.catchIf(invalidRecord, () => Effect.gen(function* () {
    const storage = yield* FeatureProjectStorage;
    const { revision } = yield* storage.read(hostedSummaryCollection.localId, 'revision/' + key);
    // A repair may have landed between the invalid read and the revision lookup.
    return yield* read.pipe(Effect.catchIf(invalidRecord, () => Effect.succeed({ revision, value: null, damaged: true })));
  })));
};
// The user chose to replace this run's records. Until the replacement exists, treat them as absent,
// even if they cannot be read. Every row reports the same collection revision.
const loadRestarted = (scope: PluginOperationScope, key: string, restart: string) => Effect.gen(function* () {
  const { revision, value } = yield* loadRecord(key);
  return { revision, value: value?.status === 'dismissed' || value?.status === 'published' || (value?.status === 'reserved' && value.restart === restart) ? value : null };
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
  if (value?.status === 'reserved' && value.origin &&
      checkoutKey({ ...value.origin, cwd: value.origin.worktreePath ?? value.origin.workspaceRoot }) !== value.checkout)
    return yield* storageReadError();
  return value;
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

/** Independent project writes survive Stop and rejected settlements. Until a task commits
 * its domain plan, the start event is the only way to discover a run with no accepted job.
 * The watermark consumes these events atomically with the corresponding run changes. */
const optInId = (state: State) => `${since(state)}/${state.optInRevision ?? ''}`;
const startsFor = (row: LatestAttempt | null, state: State) =>
  row?.starts?.since === optInId(state) ? row.starts : { since: optInId(state), sequence: state.through ?? 0, entries: [] };
const settledRun = (state: State, id: RunId) => state.publication?.runId === id ||
  state.previousPublications?.some(run => run.runId === id) || state.latestRun?.runId === id;
const recordStart = Effect.fn('TraceDecay.recordSummaryStart')(function* (scope: PluginOperationScope, state: State, runId: RunId) {
  if (state.runs?.[runId] || settledRun(state, runId)) return;
  const key = latestAttemptKey(scope);
  for (let attempt = 0; attempt < maxCommitAttempts; attempt++) {
    const { revision, value, damaged } = yield* loadLatest(key);
    const starts = startsFor(value, state);
    if (starts.entries.some(entry => entry.runId === runId)) return;
    // A replay of an evicted or published run cannot re-admit an old paid plan.
    const prior = (yield* loadRecord(runKey(scope, runId))).value;
    if (prior?.status === 'dismissed') return;
    if (prior && prior.status !== 'retired' && intervalKey(scope, prior.checkout, prior, optInKey(state)) === prior.interval) return;
    const entries = starts.entries.filter(entry => entry.sequence > (state.through ?? 0));
    let sequence = starts.sequence;
    if (damaged || value && !value.starts && (state.through ?? 0) > 0) {
      const { reservations } = yield* recoverRuns(scope, state, yield* workspaceFor(scope));
      for (const id of reservations)
        if (id !== runId && !state.runs?.[id]) entries.push({ runId: id, sequence: ++sequence });
    }
    entries.push({ runId, sequence: ++sequence });
    const row = { ...(value ?? { status: 'latest-attempt', runId, ordinal: 0 }), starts: { since: starts.since, sequence, entries } };
    if (!storageValueIs(row)) return yield* storageReadError();
    const committed = yield* commitUnlessConflict({
      mutationId: 'start-' + digest([scopeKey(scope), runId]), expectedRevision: revision,
      changes: [{ type: 'put', key, value: row }],
    });
    if (committed !== null) return;
  }
  return yield* new FeatureProjectStorageError({ reason: 'conflict' });
});

type Entry = NonNullable<State['runs']>[string];
type Workspace = Effect.Success<ReturnType<typeof workspaceFor>>;
// Beta.142 stored only a latest pointer. Find older reservations by this
// thread's evidence, never by listing the entire project's summary collection.
const recoverRuns = Effect.fn('TraceDecay.recoverSummaryRuns')(function* (
  scope: PluginOperationScope, state: State, workspace: Workspace,
) {
  const evidence = yield* FeatureEvidence;
  const reservations = new Set<RunId>();
  const unstarted = new Set<RunId>();
  const cursors = new Set<string>();
  let cursor: string | null = null;
  for (;;) {
    const page: FeatureEvidencePage = yield* evidence.query({ kind: 'run', revision: workspace.revision, limit: 100, ...(cursor && { cursor }) });
    if (page.revision !== workspace.revision) return yield* new FeatureEvidenceError({ reason: 'stale' });
    for (const item of page.items) {
      const runId = item.id as RunId;
      if (state.runs?.[runId]) continue;
      const value = yield* loadAttemptRun(scope, { runId }).pipe(Effect.catchIf(invalidRecord, () => Effect.succeed(undefined)));
      if (value?.status === 'reserved' && value.interval === intervalKey(scope, value.checkout, value, optInKey(state)))
        reservations.add(runId);
      // T3 cancels the old release's terminal task before invoking the plugin.
      // Its completed run is the only evidence left when no intent was written.
      if (state.through === undefined && value === null && !settledRun(state, runId)) unstarted.add(runId);
    }
    cursor = page.nextCursor;
    if (page.completeness === 'complete' && cursor === null) return { reservations, unstarted };
    if (page.completeness !== 'more' || !cursor || cursors.has(cursor))
      return yield* new FeatureEvidenceError({ reason: 'internal' });
    cursors.add(cursor);
  }
});

// A different run settling must not invalidate this choice. Until the first
// settlement gives a provisional start its own entry, fence its domain snapshot.
const runRevision = (state: State, id: RunId, revision: number) => {
  const run = state.runs?.[id];
  return digest([optInId(state), state.suspended?.revision, id, run ? [run.ordinal, run.completedAt, run.place, run.lastChoice,
    run.restart, run.resend, run.place === 'waiting' && run.manual, run.place === 'active' ? run.ticket : run.reason] : revision]);
};
const runStamp = (value: RecordValue | null, answer: typeof HostedSummaryStep.Type | null) => digest([value, answer]);
const stepMarker = (value: Extract<RecordValue, { status: 'reserved' }>, answer: typeof HostedSummaryStep.Type | null) =>
  value.workflow ? answer ?? (value.requestId ? value : null) : value;
const emptyStamp = runStamp(null, null);
const unreadableStamp = digest('unreadable');

const inspectRun = Effect.fn('TraceDecay.inspectSummaryRun')(function* (scope: PluginOperationScope, state: State, run: Entry, workspace: Workspace) {
  const value = yield* loadAttemptRun(scope, run).pipe(Effect.catchIf(
    error => !!run.restart && invalidRecord(error), () => Effect.succeed(null)));
  if (value?.status === 'published' || value?.status === 'dismissed') return null;
  if (value?.status !== 'reserved' ||
      intervalKey(scope, value.checkout, value, optInKey(state)) !== value.interval) return { run, progress: initialProgress };
  // A refused restart still points at the plan being replaced. Its damaged
  // answers cannot participate in the new plan or block an explicit restart.
  if (run.restart && run.restart !== value.restart)
    return { run, progress: { ...initialProgress, stamp: digest(['replacing', value]) } };
  const step = value.workflow?.current ?? 0;
  const answer = value.workflow ? (yield* loadStep(value.interval, step)).value : null;
  const marker = stepMarker(value, answer);
  // T3 identifies the current checkout only. A mismatch says nothing about whether the original still exists.
  const { origin } = value;
  const path = origin?.worktreePath ?? origin?.workspaceRoot;
  const checkout = value.checkout === checkoutKey(workspace) ? undefined
    : !origin ? 'the original branch or worktree'
    : !origin.branch ? `the original checkout at ${path}`
    : `branch ${origin.branch}${path === workspace.cwd ? '' : ' in worktree ' + path}`;
  const progress = { ...progressOf(step, marker?.outcome === 'completed' && !!marker.output, value.workflow?.nodes.length ?? 1, checkout),
    stamp: runStamp(value, answer), uncertain: !!marker && marker.outcome !== 'not-dispatched' && !marker.output };
  const unknown = marker && marker.outcome !== 'not-dispatched' && !marker.output && (!run.resend || marker.resend === run.resend);
  if (run.completedAt === null) return { run, progress };
  if (unknown && (run.place !== 'stopped' || keepsSteps(run.reason))) {
    return { run: { ...identity(run), place: 'stopped', reason: marker.outcome ? 'answer-unusable' : 'answer-lost' } as Stopped, progress };
  }
  if (run.place === 'stopped' && keepsSteps(run.reason) && marker?.output) return { run: waiting(run), progress };
  if (run.place === 'waiting' && (checkout || run.reason === 'checkout-changed'))
    return { run: { ...run, reason: checkout ? 'checkout-changed' as const : 'waiting' as const }, progress };
  return { run, progress };
});

// Operations are read-only. Reuse only the beta discovery result within a host
// activation, and only while all three snapshots match. Re-read plans and answers.
type Discovery = Effect.Success<ReturnType<typeof recoverRuns>>;
const discoveries = new WeakMap<Effect.Success<typeof FeatureProjectStorage>, { key: string; runs: Discovery }>();

/** Project every record from its own plan and current answer, including the answer written
 * immediately before cancellation. No grace period is needed to see a checkpoint. */
const readRuns = Effect.fn('TraceDecay.readSummaryRuns')(function* (
  scope: PluginOperationScope, state: State, workspace: Workspace, row: LatestAttempt | null, now: number,
  own?: { readonly runId: RunId; readonly ticket?: string | undefined; readonly status: string; readonly attempt: number }, damaged = false, collection?: number,
) {
  const starts = startsFor(row, state);
  const pending = new Set(starts.entries.filter(e => e.sequence > (state.through ?? 0)).map(e => e.runId));
  const records = new Map(Object.values(state.runs ?? {}).map(run => [run.runId, run]));
  const legacy = state.through === undefined || state.through > 0 && row && !row.starts || damaged;
  const reader = legacy && collection !== undefined ? yield* FeatureProjectStorage : undefined;
  const key = reader ? digest([scopeKey(scope), state, workspace.revision, collection]) : '';
  const cached = reader && discoveries.get(reader);
  const recovered = cached && cached.key === key ? cached.runs : legacy ? yield* recoverRuns(scope, state, workspace) : undefined;
  if (recovered) {
    if (row && row.ordinal !== 0 && !records.has(row.runId)) {
      const prior = yield* loadAttemptRun(scope, { runId: row.runId }).pipe(Effect.catchIf(invalidRecord, () => Effect.succeed('invalid' as const)));
      if (prior === 'invalid' || prior?.status === 'reserved' && prior.interval === intervalKey(scope, prior.checkout, prior, optInKey(state)))
        recovered.reservations.add(row.runId);
    }
    for (const id of recovered.reservations) pending.add(id);
    for (const id of recovered.unstarted) pending.add(id);
  }
  for (const entry of records.values()) if (entry.completedAt === null) pending.add(entry.runId);
  for (const id of pending) {
    if (records.get(id)?.completedAt || own?.runId === id && own.status === 'completed' && !recovered?.reservations.has(id) ||
        state.publication?.runId === id || state.previousPublications?.some(run => run.runId === id)) continue;
    const run = yield* readSummaryRun(workspace, id).pipe(Effect.catchIf(
      error => permanentEvidence.includes(error.reason) && (!own || own.attempt === hostedSummaryTask.maxAttempts),
      () => Effect.succeed(null)));
    if (!run) {
      const plan = (yield* loadRecord(runKey(scope, id))).value;
      if (plan?.status === 'reserved' && plan.runId === id && scopeKey(plan.scope) === scopeKey(scope) &&
          plan.interval === intervalKey(scope, plan.checkout, plan, optInKey(state)))
        records.set(id, { runId: id, ordinal: plan.ordinal, completedAt: null, place: 'stopped', reason: 'sources-missing' });
      continue;
    }
    const unstarted = recovered?.unstarted.has(id);
    if (unstarted && run.ordinal <= Math.max(state.latestRun?.ordinal ?? 0, state.publication?.ordinal ?? 0)) continue;
    if (run.status === 'completed' && run.completedAt && DateTime.toEpochMillis(run.requestedAt) >= Date.parse(since(state) ?? ''))
      records.set(id, waiting({ runId: id, ordinal: run.ordinal, completedAt: DateTime.formatIso(run.completedAt) },
        unstarted ? 'not-started' : 'stalled'));
  }
  if (reader && recovered && cached?.key !== key) {
    const unstarted = new Set([...recovered.unstarted].filter(id => records.has(id)));
    discoveries.set(reader, { key, runs: { reservations: recovered.reservations, unstarted } });
  }
  const changes: (Entry | RunId)[] = [];
  const progress = new Map<RunId, Progress>();
  let chosen: Active | undefined;
  for (const entry of records.values()) {
    // Discovery has already proved there is no plan for an unstarted run.
    const result = recovered?.unstarted.has(entry.runId) ? { run: entry, progress: initialProgress }
      : yield* inspectRun(scope, state, entry, workspace).pipe(Effect.catchIf(invalidRecord, () =>
        Effect.succeed({ run: entry.completedAt === null ? entry : { ...identity(entry), place: 'stopped', reason: 'records-unreadable' } as Stopped,
          progress: { ...initialProgress, stamp: unreadableStamp } })));
    if (!result) { changes.push(entry.runId); continue; }
    const { run } = result;
    progress.set(run.runId, result.progress);
    if (run.place === 'active' && run.from) {
      const { from, ...activated } = run;
      chosen = activated;
      changes.push(from === 'waiting' ? waiting(run) : { ...identity(run), place: 'stopped', reason: 'answer-lost' });
    } else if (run.place === 'active' && run.ticket !== own?.ticket && (result.progress.saved > result.progress.step || !isLive(run, scope, now))) {
      const evidence = yield* readSummaryRun(workspace, run.runId);
      changes.push(evidence.status === 'completed' ? waiting(run, 'stalled') : run.runId);
    } else changes.push(run);
  }
  // An in-flight dispatch is not an unanswered request until its task has ended.
  const working = own ? undefined : workingSummary(scopeKey(scope))?.runId;
  let projected = projectRuns({ ...state, through: starts.sequence }, progress, changes, working);
  if (chosen && projected.state.runs?.[chosen.runId]) {
    const live = chosen.ticket === own?.ticket || isLive(chosen, scope, now);
    projected = projectRuns(projected.state, progress, [live ? chosen : waiting(chosen, 'stalled')], working);
  }
  return { ...projected, progress, pending };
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
    const original = snapshot.state;
    const { configuration } = original;
    // While stopped, only the ticket issued by an explicit choice may run.
    const enabledSince = payload.asked && payload.ticket ? since(original) : original.enabledSince;
    const completedAt = Date.parse(payload.completedAt);
    if (payload.phase !== 'terminal' || !configuration.enabled || enabledSince === undefined ||
        !(completedAt > Date.parse(enabledSince))) return emptyPlan(original);
    const previous = original.runs?.[payload.runId];
    if (payload.ticket !== undefined && (previous?.place !== 'active' || previous.ticket !== payload.ticket))
      return emptyPlan(original);
    const initialWorkspace = yield* workspaceFor(scope);
    const index = yield* loadLatest(latestAttemptKey(scope));
    const view = yield* readRuns(scope, original, initialWorkspace, index.value, Date.parse(logicalTime), { ...payload, attempt: claim.attempt }, index.damaged);
    const { state, progress, active } = view;
    const change = (...updates: (Entry | RunId)[]) => projectRuns(state, progress, updates).state;
    const unchanged = emptyPlan(state);
    const key = runKey(scope, payload.runId);
    const entry = state.runs?.[payload.runId];
    const queued = entry !== undefined;
    if (entry?.place === 'stopped' || payload.ticket && active?.ticket !== payload.ticket) return unchanged;
    // A completion already consumed by a Stop or a later job no longer authorizes a send.
    if (payload.status === 'completed' && !payload.ticket && previous &&
        !((claim.attempt > 1 || (payload.step ?? 0) > 0) && previous.place === 'waiting' && previous.reason === 'stalled')) return unchanged;
    const restart = entry?.restart;
    const loadOwn = restart === undefined ? loadRecord(key) : loadRestarted(scope, key, restart);
    const before = yield* loadOwn;
    let threadRefreshed = false;
    let occupied = false;
    const blocks = (activity: Effect.Success<ReturnType<typeof threadActivity>>) => activity === 'working' || (activity === 'pending' && !payload.asked);
    // T3 allows one refresh per task. A plan without jobs can then commit although the thread moved.
    const refresh = Effect.suspend(() => threadRefreshed ? Effect.succeed(true) : beginThreadRevalidation
      ? beginThreadRevalidation.pipe(Effect.tap(done => Effect.sync(() => { threadRefreshed = done; }))) : Effect.succeed(false));
    // While suspended only explicit tickets enter here. A click always starts with zero follow-ups.
    const more = payload.ticket === undefined ? 1 : active?.more ?? 0;
    const finish = (plan: FeatureDomainPlan, allowed = more) => {
      if (!stateIs(plan.state)) return plan;
      const result = plan.state.runs?.[payload.runId]?.place === 'stopped' ? plan.state
        : projectRuns(plan.state, progress, [payload.runId]).state;
      return { ...plan, ...startNext(result, progress, occupied || threadRefreshed ? 0 : allowed, logicalTime,
        run => resumeJob(scope, run, claim.taskId)) };
    };
    const settled = () => queued ? finish(unchanged) : unchanged;
    // Only saved output or the next unclaimed step can make progress on a replay.
    const recovered = before.value?.status === 'reserved' ? before.value : undefined;
    if (before.value !== null && recovered === undefined) return settled();
    // Every send commits its reservation first. An earlier attempt that left none sent nothing and
    // may start over, unless it already settled this run.
    if (before.value === null && !queued && state.latestRun?.runId === payload.runId) return unchanged;
    const stepIndex = payload.step ?? 0;
    const current = recovered?.workflow?.current ?? 0;
    if (recovered && !queued && !view.pending.has(payload.runId)) return unchanged;
    if (stepIndex !== current) {
      if (!entry || !recovered) return unchanged;
      const job = resumeJob(scope, { ...entry, step: current }, claim.taskId, payload);
      return { ...emptyPlan(change(activate(entry, job, logicalTime, more))), jobs: [job] };
    }
    const marker = recovered?.workflow === undefined ? undefined : (yield* loadStep(recovered.interval, stepIndex)).value;
    // The thread moved after this step was reserved and before it was sent, so the step is still open.
    const step = marker?.outcome === 'not-dispatched' ? null : marker;
    const previousDispatch = recovered?.workflow === undefined ? recovered : step ?? (!marker && recovered.requestId ? recovered : null);
    const savedOutput = previousDispatch?.outcome === 'completed' ? previousDispatch.output : undefined;
    // The user accepted that this one request may be charged again. That covers the lost request only.
    const resend = entry?.resend;
    const replacing = resend !== undefined && previousDispatch != null && savedOutput === undefined && previousDispatch.resend !== resend;
    let answered = savedOutput !== undefined;
    const newestResult = Math.max(state.publication?.ordinal ?? 0, state.latestRun?.ordinal ?? 0);
    const restarted = restart ?? recovered?.restart;
    /** Ends this run without a summary. The thread's latest result shows why, unless it belongs to a newer run
     * or the user started this one again. The run then keeps its own reason, as it does when only the user
     * can decide what happens to its finished steps. */
    const endRun = (ordinal: number, reason: Stopped['reason'], { issue }: { readonly issue?: State['generationIssue'] } = {}) => {
      const late = restarted !== undefined || ordinal < newestResult;
      const undecided = keepsSteps(reason);
      const result = skipIs(reason) ? { status: 'skipped', reason } as const : { status: 'generation-failed' } as const;
      const reported = undecided || (!late && reason !== 'text-changed')
        ? reportRun(state, { runId: payload.runId, ordinal, ...result }, issue) : state;
      // Nothing was requested for a run that has nothing to summarize, so another waiting run may start instead.
      const allowed = !payload.asked && recovered === undefined && ['no-verified-exchange', 'evidence-limit', 'prompt-limit'].includes(reason) ? more + 1 : more;
      if (!late && !undecided && reason !== 'text-changed' && !stepIndex && !answered) return finish(emptyPlan(reported), allowed);
      progress.set(payload.runId, { ...progressOf(stepIndex, answered), uncertain: undecided });
      const stopped: Stopped = { runId: payload.runId, completedAt: payload.completedAt, ordinal, place: 'stopped', ...(entry?.chosen && { chosen: true }),
        reason: restarted === undefined || undecided || reason === 'text-changed' ? reason : 'restart-failed' };
      return finish(emptyPlan(projectRuns(reported, progress, [stopped]).state), allowed);
    };
    // The finished steps stay, and the user decides whether to request the missing one again.
    const answerLost = (ordinal: number) => endRun(ordinal, 'answer-lost', { issue: 'interrupted' });
    const answerUnusable = (ordinal: number) => endRun(ordinal, 'answer-unusable', { issue: 'no-publication' });
    // A marker without a validated answer cannot authorize another send, even on a new claim.
    // T3 runs one task at a time for a paused run, so its spent step belongs to a task that ended.
    if (recovered && previousDispatch && !savedOutput && previousDispatch.outcome !== 'not-dispatched' && !replacing)
      return previousDispatch.outcome === undefined ? answerLost(recovered.ordinal) : answerUnusable(recovered.ordinal);
    const evidenceView = yield* Effect.gen(function* () {
      const workspace = yield* workspaceFor(scope);
      return { workspace, run: yield* readSummaryRun(workspace, payload.runId), activity: yield* threadActivity(workspace) };
    }).pipe(Effect.retry(claim.attempt < hostedSummaryTask.maxAttempts ? whileMoving : whileMovingLast));
    const { workspace, run } = evidenceView;
    occupied = blocks(evidenceView.activity);
    const { status } = payload;
    if (run.completedAt === null || run.status !== status ||
        DateTime.toEpochMillis(run.requestedAt) < Date.parse(enabledSince) ||
        DateTime.toEpochMillis(run.completedAt) !== completedAt ||
        run.ordinal === state.publication?.ordinal ||
        // A completed run joins the history behind a newer publication. T3 can start the newer task first.
        (run.ordinal < (state.publication?.ordinal ?? 0) && status !== 'completed')) return settled();

    const runPointer = { runId: run.id, ordinal: run.ordinal };
    const skipped = (reason: SkipReason, issue?: State['generationIssue']) => endRun(run.ordinal, reason, { ...(issue && { issue }) });
    if (status !== 'completed') {
      if (occupied && !(yield* refresh)) return yield* new FeatureEvidenceError({ reason: 'stale' });
      const reported = (from: State) => emptyPlan(reportRun(from, { ...runPointer, status }));
      // The thread is quiet again. This run has no summary of its own, so two waiting runs may get theirs.
      if (status === 'failed') return view.paused.some(run => run.reason === 'thread-busy') ? finish(reported(state), 2) : reported(state);
      return reported(change(...view.paused.filter(run => run.reason === 'stalled').map(run => waiting(run)),
        ...(active ? [waiting(active)] : [])));
    }
    const own = entry ?? { ...runPointer, completedAt: payload.completedAt };
    // A new completion may wake one older interrupted run. An existing ticket always has priority.
    if (!queued && !recovered) {
      const older = view.paused.findLast(other => other.ordinal < run.ordinal && other.reason === 'stalled' && !other.checkout);
      if (active || older) {
        if (occupied && !(yield* refresh)) return yield* new FeatureEvidenceError({ reason: 'stale' });
        const joined = waiting(own, occupied ? 'thread-busy' : 'waiting');
        if (active) return emptyPlan(change(joined, { ...identity(active), place: 'active', at: active.at, ticket: active.ticket, more: 2 }));
        if (!older || occupied) return emptyPlan(change(joined));
        const job = resumeJob(scope, older, claim.taskId);
        return { ...emptyPlan(change(joined, activate(older, job, logicalTime, 1))), jobs: [job] };
      }
    }
    identifySummary(scopeKey(scope), own);
    // Keep the run and its finished steps without scheduling anything. The current workspace may have
    // moved while T3 prepared the request, and this outcome depends only on the run.
    const pause = Effect.fn('TraceDecay.pauseSummary')(function* (reason: Waiting['reason'], refused = true) {
      const current = yield* Effect.gen(function* () {
        const workspace = yield* workspaceFor(scope);
        return { workspace, occupied: !refused && blocks(yield* threadActivity(workspace)) };
      }).pipe(Effect.retry(whileMoving));
      const moved = !sameWorkspace(workspace, current.workspace);
      if ((moved || current.occupied) && !(yield* refresh)) return yield* new FeatureEvidenceError({ reason: 'stale' });
      progress.set(run.id, progressOf(stepIndex, answered));
      const { latestRun, generationIssue, ...rest } = change(waiting(own, current.occupied ? 'thread-busy' : reason));
      const base = { ...rest, ...(latestRun && latestRun.ordinal > run.ordinal && { latestRun, ...(generationIssue && { generationIssue }) }) };
      const next = startNext(base, progress, refused || moved || current.occupied ? 0 : more, logicalTime,
        run => resumeJob(scope, run, claim.taskId), run.id);
      return { ...emptyPlan(next.state), jobs: next.jobs };
    });
    if (recovered && recovered.checkout !== checkoutKey(workspace)) return yield* pause('checkout-changed');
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
      return { ...emptyPlan(change(activate(own, job, logicalTime, more))), jobs: [job] };
    });
    const evidence = yield* readRunSources(workspace, run, configuration.includeTools).pipe(Effect.catch(error => {
      if (error.reason === 'invalid-input') return Effect.succeed('evidence-limit' as const);
      if (error.reason === 'internal' || error.reason === 'not-found') return Effect.succeed('no-verified-exchange' as const);
      return Effect.fail(error);
    }));
    if (typeof evidence === 'string' || evidence === null) return skipped(recovered ? 'sources-changed' : evidence ?? 'no-verified-exchange');
    const generation = yield* FeatureGeneration;
    const providerGeneration = generation.provider;
    const modelSelection = configuredModel(configuration);
    const { source, ...selection } = modelSelection;
    const provider = source === 'provider' && providerSelectionIs(selection) ? selection : undefined;
    const failedGeneration = (issue: NonNullable<State['generationIssue']>) => endRun(run.ordinal, issue, { issue });
    const generatorUnavailable = Effect.suspend<FeatureDomainPlan, FeatureEvidenceError, FeatureEvidence>(() => stepIndex > 0 || queued ? pause('model-unavailable')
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
      ? revalidateSummarySources(evidence, recovered)
      : configuration.multiStep ? selectWorkflowSources(evidence, promptLimit) : selectSummarySources(evidence, budget);
    if (!selected) return skipped(recovered ? 'sources-changed' : 'prompt-limit');
    const [head, ...tail] = selected.sources;
    if (!head) return skipped('no-verified-exchange');
    const citations = [head.citation, ...tail.map(({ citation }) => citation)] as const;
    const checkout = checkoutKey(workspace);
    const optIn = optInKey(state);
    const { coverage } = selected;
    const verbatim = !recovered || recovered.verbatim === true;
    // A saved plan keeps the format of its paid steps.
    const citationFormat = recovered ? recovered.citationFormat : 'raw' as const;
    const lineage = { sources: citations, coverage, policyVersion: summaryPolicyVersion,
      ...(restarted !== undefined && { restart: restarted }) } as const;
    const interval = intervalKey(scope, checkout, lineage, optIn);
    if (recovered && (recovered.interval !== interval || !sameGenerationConsent(modelSelection, recovered.modelSelection)))
      return queued ? skipped('sources-changed') : unchanged;
    const rows = selected.sources.map(promptRow);
    // The saved plan fixes the source ranges of every paid step across upgrades.
    const nodes = recovered?.workflow?.nodes ?? (configuration.multiStep ? planHostedSummary(rows, citations.map(({ role }) => role), promptLimit) :
      [{ kind: 'leaf' as const, start: 0, end: rows.length }]);
    const first = nodes?.[0];
    if (!nodes || !first || (nodes.length > 1 && workflowOutputBytes(promptLimit) <= 0)) return skipped('prompt-limit');
    const plannedNodes = [first, ...nodes.slice(1)] as const;
    const workflow = recovered?.workflow ??
      (configuration.multiStep ? { current: 0, nodes: plannedNodes, promptLimit } : undefined);
    const node = nodes[stepIndex];
    if (!node || nodes.some(({ end }) => end > rows.length)) return yield* storageReadError();
    const reservation = {
      status: 'reserved', scope, checkout, interval, policyVersion: summaryPolicyVersion,
      sources: citations, coverage, runId: run.id, ordinal: run.ordinal, modelSelection,
      ...(verbatim && { verbatim }), ...(citationFormat && { citationFormat }),
      ...(workflow && { workflow }), ...(restarted !== undefined && { restart: restarted }),
    } as const satisfies RecordValue;
    if (!recordIs(reservation) || !storageValueIs(reservation)) return skipped('evidence-limit');
    const origin = { branch: workspace.branch, worktreePath: workspace.worktreePath, workspaceRoot: workspace.workspaceRoot };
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
      return child.output;
    });
    if (recovered?.workflow) {
      // Find out before paying for another step whether the rest of the plan can still finish.
      const remaining = nodes.slice(savedOutput === undefined ? stepIndex : stepIndex + 1);
      for (const next of remaining) if (next.kind === 'rollup') for (const index of next.children)
        if (index < stepIndex) yield* finishedStep(index);
      if (remaining.some(next => next.kind === 'leaf' && Buffer.byteLength(leafPrompt(next)) + summarySchemaBytes > promptLimit))
        return endRun(run.ordinal, 'text-changed');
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
    const requestId = digest([interval, stepIndex, resend ?? null]);
    const intent = { requestId, ...(resend !== undefined && { resend }) };
    const dispatch = workflow === undefined ? { ...reservation, origin, ...intent }
      : { status: 'summary-step', interval, index: stepIndex, ...intent } as const;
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
              (current.value.workflow?.current ?? 0) !== stepIndex ||
              !workflow && (current.value.output || current.value.outcome !== 'not-dispatched' && (!replacing || current.value.resend === resend)) ||
              !sameGenerationConsent(modelSelection, current.value.modelSelection)) return false;
        } else if (current.value !== null) return false;
        if (workflow) {
          const previous = yield* loadStep(interval, stepIndex);
          if (current.revision !== previous.revision) continue;
          if (previous.value !== null && previous.value.outcome !== 'not-dispatched' && !(replacing && previous.value.output === undefined && previous.value.resend !== resend)) return false;
        }
        const changes: FeatureProjectStorageCommit['changes'][number][] = [];
        // Publish the pointer and the intent together. A missing answer with a surviving
        // pointer is uncertain, and an answer without the pointer is found by interval.
        if (workflow) changes.push({ type: 'put', key, value: { ...reservation, origin, ...intent } });
        const committed = yield* commitUnlessConflict({
          mutationId: 'reserve-' + requestId,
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
            latest.value.requestId !== requestId || latest.value.outcome !== undefined) return yield* new FeatureProjectStorageError({ reason: 'stale' });
        const committed = yield* commitUnlessConflict({
          mutationId: completion + '-' + requestId, expectedRevision: latest.revision,
          changes: [{ type: 'put', key: dispatchKey, value: { ...dispatch, outcome: completion,
            ...(output === undefined ? {} : { output }),
          } }],
        });
        if (committed !== null) return;
      }
      // A single-step publication can still save the validated answer atomically
      // against this exact intent. A workflow cannot advance without its answer row.
      if (workflow || !output) return yield* new FeatureProjectStorageError({ reason: 'conflict' });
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
        const starts = !occupied && more > 0 && view.paused.some(({ runId }) => runId !== run.id) && claim.attempt < hostedSummaryTask.maxAttempts;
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
      if (!fresh || !revalidateSummarySources(fresh, reservation)) {
        sourcesChanged = true;
        return null;
      }
      if (node.kind === 'rollup') {
        const children = [];
        for (const index of node.children) {
          const child = (yield* loadStep(interval, index)).value;
          if (child?.outcome !== 'completed' || !child.output) return null;
          children.push(child.output);
        }
        if (rollupPromptPrefix + JSON.stringify(children) !== prompt) return null;
      }
      if (ownsDispatch && !publishing) {
        const marker = workflow ? (yield* loadStep(interval, stepIndex)).value : (yield* loadRecord(key)).value;
        if (marker?.status !== dispatch.status || marker.interval !== interval || marker.requestId !== requestId || marker.outcome !== undefined) return null;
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
      checkpoint: (output: Output) => complete('completed', output).pipe(Effect.tap(Effect.sync(() => { publishing = answered = true; }))),
    });
    if (outcome.state === 'refused') return yield* (outcome.claimed ? handOver : pause(outcome.reason));
    if (outcome.state === 'uncertain') return !ownsDispatch ? yield* unreserved
      : answerLost(run.ordinal);
    if (outcome.state === 'unavailable' || (outcome.state === 'stale' && !outcome.dispatched)) {
      if (ownsDispatch) yield* complete('not-dispatched');
      if (outcome.state === 'stale' && !sourcesChanged) {
        // T3 or the workspace check saw the thread move. Retry with a current view of it.
        if (claim.attempt < hostedSummaryTask.maxAttempts) return yield* new FeatureEvidenceError({ reason: 'stale' });
        return yield* handOver;
      }
      if (outcome.state === 'stale' && recovered && checkoutKey(yield* workspaceFor(scope)) !== checkout)
        return yield* pause('checkout-changed');
      if (outcome.state === 'stale') return skipped('sources-changed');
      return ownsDispatch ? failedGeneration('generator-unavailable') : yield* generatorUnavailable;
    }
    if (outcome.state === 'stale') {
      if (checkoutKey(yield* workspaceFor(scope)) !== checkout) return yield* pause('checkout-changed');
      // The answer is saved. If only the thread moved, a retry can still use it.
      if (!sourcesChanged) return !occupied && claim.attempt < hostedSummaryTask.maxAttempts
        ? yield* new FeatureEvidenceError({ reason: 'stale' }) : yield* pause('thread-changed', false);
      return skipped('sources-changed', 'no-publication');
    }
    // A saved answer that no longer passes its checks is a bad record, not a new failed request.
    if (outcome.state !== 'ready' && savedOutput) return yield* storageReadError();
    if (outcome.state !== 'ready') {
      if (ownsDispatch) yield* complete('completed');
      return answerUnusable(run.ordinal);
    }
    const generated = outcome.output;
    const latest = yield* loadRecord(key);
    if (latest.value?.status !== 'reserved' || latest.value.interval !== interval ||
        latest.revision < reservedRevision) return unchanged;
    if (!sameWorkspace(refreshed, yield* workspaceFor(scope))) return claim.attempt < hostedSummaryTask.maxAttempts
      ? yield* new FeatureEvidenceError({ reason: 'stale' }) : yield* pause('thread-changed', false);
    if (workflow ? latest.value.workflow?.current !== stepIndex : latest.value.requestId !== (savedOutput ? recovered?.requestId : requestId)) return unchanged;
    const expectedRecord = 'expectedRecord' in FeatureProjectStorageWrite.fields
      ? { expectedRecord: { key, schemaVersion: hostedSummaryCollection.schemaVersion, value: latest.value } }
      : {};
    if (workflow && stepIndex < nodes.length - 1) {
      const next = stepIndex + 1;
      const advanced = { ...runPointer, completedAt: payload.completedAt };
      const job = summaryJob(scope, { runId: run.id, completedAt: payload.completedAt }, next, digest([interval, next, claim.taskId]), payload);
      return {
        ...emptyPlan(change(activate(advanced, job, logicalTime, more))),
        projectWrites: [{
          collectionId: hostedSummaryCollection.localId,
          mutationId: `continue-${interval}-${next}`, expectedRevision: latest.revision, ...expectedRecord,
          changes: [{ type: 'put', key, value: { ...reservation, origin, workflow: { ...workflow, current: next } } }],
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
    ].slice(0, maxHistoryPrevious + 1).sort((a, b) => b.ordinal - a.ordinal);
    if (newest === undefined) return yield* storageReadError();
    const { latestRun: _latest, generationIssue: _issue, ...base } = state;
    return {
      ...finish(emptyPlan({
        ...base,
        ...(state.latestRun && state.latestRun.ordinal > run.ordinal && {
          latestRun: state.latestRun, ...(state.generationIssue && { generationIssue: state.generationIssue }),
        }),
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
    if (payload.ticket === undefined && covers(snapshot.state)) yield* recordStart(scope, snapshot.state, payload.runId);
    return yield* inThreadTurn(
      { thread: scopeKey(scope), runId: payload.runId, ticket: payload.ticket, activation: generation, revision: snapshot.revision, attempt, retries: attempt < hostedSummaryTask.maxAttempts },
      effect.pipe(Effect.catch(error => {
        if (!stateIs(snapshot.state)) return Effect.fail(error);
        const entry = snapshot.state.runs?.[payload.runId];
        if (!entry || entry.completedAt === null || !(error._tag === 'FeatureProjectStorageError' && invalidRecord(error) || (error._tag === 'FeatureEvidenceError' &&
            permanentEvidence.includes(error.reason) && attempt >= hostedSummaryTask.maxAttempts))) return Effect.fail(error);
        // A corrupt answer or vanished evidence must not consume another run's slot.
        const state = snapshot.state;
        return Effect.gen(function* () {
          const { claim, logicalTime } = yield* FeatureTaskContext;
          const stopped: Stopped = { ...identity(entry), place: 'stopped', reason: 'records-unreadable' };
          const blocked = projectRuns(state, undefined, [stopped]).state;
          if (entry.place !== 'active' || !entry.more) return emptyPlan(blocked);
          const workspace = yield* workspaceFor(scope);
          const view = yield* readRuns(scope, blocked, workspace, (yield* loadLatest(latestAttemptKey(scope))).value, Date.parse(logicalTime));
          const next = startNext(view.state, view.progress, entry.more, logicalTime, run => resumeJob(scope, run, claim.taskId));
          return { ...emptyPlan(next.state), jobs: next.jobs };
        });
      })));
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
        enabledSince: logicalTime, optInRevision: snapshot.revision, through: 0,
      } : { configuration: command }, command),
      intents: [{ type: 'work.cancel' }],
    });
  }), implementValidatedFeatureDomainCommand(resumeHostedSummary, Effect.fn('TraceDecay.validateContinuation')(
    function* ({ command, readProjectRecord }) {
      const { action, continuation, target } = command;
      // Stop never adds spend. It must not depend on a project read or a prior revision.
      if (action === 'stop' || action === 'automatic' || action === 'restart' && target.stamp === unreadableStamp) return;
      // A damaged record cannot pass the host reader. A confirmed dismissal
      // still compares its collection revision atomically with the terminal marker.
      if (action === 'dismiss' && target.unreadable && command.confirmed) return;
      if (!readProjectRecord) return yield* Effect.fail('unavailable' as const);
      const key = 'run/' + digest([continuation.key, target.runId]);
      const row = yield* readProjectRecord(hostedSummaryCollection.localId, key);
      const value = row.record ? Schema.decodeUnknownResult(HostedSummaryRecord)(row.record.value) : Result.succeed(null);
      if (Result.isFailure(value)) return yield* Effect.fail('conflict' as const);
      const plan = value.success;
      if (action === 'dismiss') {
        if (row.revision !== target.collection || plan && (plan.status !== 'reserved' ||
            plan.runId !== target.runId || plan.ordinal !== target.ordinal || scopeKey(plan.scope) !== continuation.key))
          return yield* Effect.fail('conflict' as const);
        if (command.confirmed) return;
        if (target.confirm || plan?.workflow?.current) return yield* Effect.fail('conflict' as const);
      } else if (target.stamp === digest(['replacing', plan])) return;
      const step = plan?.status === 'reserved' && plan.workflow
        ? yield* readProjectRecord(hostedSummaryCollection.localId, stepKey(plan.interval, plan.workflow.current)) : null;
      const answer = step?.record ? Schema.decodeUnknownResult(HostedSummaryStep)(step.record.value) : Result.succeed(null);
      if (Result.isFailure(answer)) return yield* Effect.fail('conflict' as const);
      if (action === 'dismiss') {
        const marker = plan?.status === 'reserved' ? stepMarker(plan, answer.success) : null;
        if (marker && marker.outcome !== 'not-dispatched') return yield* Effect.fail('conflict' as const);
      } else if (runStamp(plan, answer.success) !== target.stamp) return yield* Effect.fail('conflict' as const);
    },
  ), ({ command: { continuation, action, target }, snapshot, logicalTime }) => {
    const { scope } = snapshot;
    if (!stateIs(snapshot.state) || !snapshot.state.configuration.enabled) return Result.fail('stale-view' as const);
    const state: State = snapshot.state;
    const owner = Object.values(state.runs ?? {}).find(run => run.place === 'active');
    if (action === 'stop') {
      const working = workingSummary(scopeKey(scope));
      const stopping = working && !settledRun(state, working.runId) ? working : owner;
      const runId = stopping?.runId;
      const start = since(state);
      if (!start) return Result.fail('stale-view' as const);
      // Record the verified first task even if T3 never accepts its result.
      // Cancel and park the ticket too if it belongs to a different summary.
      const park = (run: Identity): Waiting => {
        // Stop withdraws an unused retry choice. A still-missing answer must
        // show its charge warning again before it can be requested.
        const { resend: _withdrawn, ...paused } = waiting(run);
        return { ...paused, manual: true };
      };
      const changes = owner ? [park(owner)] : [];
      if (stopping && stopping.runId !== owner?.runId) changes.push(park(stopping));
      const { enabledSince: _enabled, ...parked } = projectRuns(state, undefined, changes).state;
      const stoppedId = runId ?? state.suspended?.runId;
      const stopped = { ...parked, suspended: { since: start, revision: snapshot.revision,
        ...(stoppedId && { runId: stoppedId }) } };
      return Result.succeed({ ...emptyPlan(stopped, { state: 'stopped', ...(runId && { runId }) }), intents: [{ type: 'work.cancel' }] });
    }
    if (action === 'automatic') {
      const { suspended, ...rest } = state;
      if (!suspended || held(state) || owner || threadBusy(scopeKey(scope)) || target.revision !== snapshot.revision || continuation.key !== scopeKey(scope))
        return Result.fail('stale-view' as const);
      return Result.succeed(emptyPlan({ ...rest, enabledSince: suspended.since }, { state: 'automatic' }));
    }
    const stored = state.runs?.[target.runId];
    const current = stored?.completedAt === null ? undefined : stored;
    if (target.revision !== runRevision(state, target.runId, snapshot.revision) || continuation.key !== scopeKey(scope) ||
        stored && stored.ordinal !== target.ordinal || current && action !== 'dismiss' && current.completedAt !== target.completedAt)
      return Result.fail('stale-view' as const);
    if (action === 'dismiss') {
      const { runId, ordinal } = target;
      if (state.publication?.runId === runId || state.previousPublications?.some(item => item.runId === runId))
        return Result.fail('stale-view' as const);
      if (threadBusy(scopeKey(scope)) || owner && owner.runId === runId && isLive(owner, scope, Date.parse(logicalTime)))
        return Result.fail('already-resuming' as const);
      const { latestRun, generationIssue, ...rest } = projectRuns(state, undefined, [runId]).state;
      const kept = latestRun && latestRun.runId !== runId ? { ...rest, latestRun, ...(generationIssue && { generationIssue }) } : rest;
      return Result.succeed({
        ...emptyPlan(kept, { state: 'dismissed', runId }),
        projectWrites: [{ collectionId: hostedSummaryCollection.localId, expectedRevision: target.collection,
          mutationId: 'dismiss-' + target.revision,
          changes: [{ type: 'put', key: runKey(scope, runId), value: { status: 'dismissed', scope, runId, ordinal } }] }],
      });
    }
    if (threadBusy(scopeKey(scope)) || (owner && isLive(owner, scope, Date.parse(logicalTime)) && action === 'continue' && !target.checkpointed))
      return Result.fail('already-resuming' as const);
    if (action === 'restart' && (current?.place !== 'stopped' || keepsSteps(current.reason)) ||
        current?.place === 'stopped' && !keepsSteps(current.reason) && action !== 'restart')
      return Result.fail('nothing-paused' as const);
    const choice = digest(['choice', target.runId, snapshot.revision]);
    const run = action === 'restart' ? { ...target, step: 0, restart: choice }
      : { ...identity(current ?? target), step: target.step, ...(action === 'resend' && { resend: choice }) };
    const job = resumeJob(scope, run, snapshot.revision, { asked: true });
    const started = projectRuns(releaseHold(state, target.runId), undefined, [{ ...activate(run, job, logicalTime, 0), lastChoice: snapshot.revision,
      from: action === 'continue' ? 'waiting' : 'stopped' }]);
    return Result.succeed({ ...emptyPlan(started.state, { state: 'queued' }), jobs: [job] });
  })],
} satisfies FeatureDomainImplementation;

export const hostedSummaryStorage = {
  declaration: hostedSummaryCollection,
  schema: Schema.Union([HostedSummaryRecord, HostedSummaryStep, HostedSummaryLatestAttempt, RetiredSummaryRecord, DismissedSummaryRecord]),
  migrations: [{ ...hostedSummaryCollection.migrations[0], migrate: value => Result.succeed(value) }],
} satisfies FeatureProjectCollectionImplementation;

type SummaryInvocation = Pick<Effect.Success<typeof FeatureInvocation>, 'scope' | 'readDomainSnapshot'>;

export const openHostedSummaryRead = Effect.fn('TraceDecay.openHostedSummaryRead')(function* (invocation: SummaryInvocation) {
  const { scope } = invocation;
  const snapshot = yield* invocation.readDomainSnapshot(hostedSummaryDomain.localId);
  if (scopeKey(snapshot.scope) !== scopeKey(scope) || snapshot.domainId !== hostedSummaryDomain.localId ||
      snapshot.stateVersion !== hostedSummaryDomain.stateVersion || !stateIs(snapshot.state)) return unavailable;
  const { configuration } = snapshot.state;
  const enabledSince = since(snapshot.state);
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

const readLatestResult = Effect.fn('TraceDecay.summaryLatestResult')(function* (read: SummaryRead) {
  const { scope, workspace, domain, latest } = read;
  const now = yield* Clock.currentTimeMillis;
  const { active, current: inFlight, paused, stopped, omitted } = yield* readRuns(scope, domain, workspace, latest.value, now, undefined, latest.damaged, latest.revision);
  const current = inFlight?.completedAt === null ? active : inFlight ?? active;
  const busy = threadBusy(scopeKey(scope));
  const next = paused.find(run => run.runId === domain.suspended?.runId && !run.checkout)
    ?? paused.findLast(run => run.manual && !run.checkout) ?? paused.findLast(run => !run.checkout) ?? paused.at(-1);
  const occupied = next?.reason === 'thread-busy' && (yield* threadActivity(workspace)) === 'working';
  const most = domain.configuration.enabled && domain.configuration.multiStep ? maxSummarySteps : 1;
  const target = ({ runId, ordinal, completedAt, step, saved, stamp = emptyStamp }: Run) => ({
    runId, ordinal, completedAt, step, stamp, revision: runRevision(domain, runId, read.revision), ...(saved > step && { checkpointed: true as const }),
  });
  const unanswered = stopped.findLast(run => keepsSteps(run.reason) &&
    run.ordinal > Math.max(domain.publication?.ordinal ?? 0, domain.latestRun?.ordinal ?? 0));
  const latestRun = domain.latestRun;
  const latestEvidence = latestRun && !unanswered && !stopped.some(item => item.runId === latestRun.runId)
    ? yield* readSummaryRun(workspace, latestRun.runId).pipe(Effect.catchIf(
      error => permanentEvidence.includes(error.reason), () => Effect.succeed(null))) : null;
  return {
    ...(latestEvidence?.completedAt && { latestCompletedAt: DateTime.formatIso(latestEvidence.completedAt) }),
    ...((next || stopped.length || current || domain.suspended) && { continuation: { key: scopeKey(scope) } }),
    ...(domain.suspended && { suspended: { revision: read.revision, held: held(domain),
      ...(domain.suspended.runId && domain.runs?.[domain.suspended.runId] && { runId: domain.suspended.runId }) } }),
    ...((next || stopped.length) && { dismissible: [...paused, ...stopped].map(({ runId, ordinal, completedAt, checkout, saved, uncertain, stamp }) => ({
      runId, ordinal, completedAt, ...(checkout && { checkout }), saved, revision: runRevision(domain, runId, read.revision), collection: latest.revision,
      confirm: saved > 0 || !!uncertain || stamp === unreadableStamp, ...(stamp === unreadableStamp && { unreadable: true as const }),
    })) }),
    ...(next && { next: target(next) }), ...(current && { current: target(current) }),
    ...((next || current || omitted.waiting > 0) && { paused: {
      reason: next?.reason === 'thread-busy' && !occupied ? 'waiting' as const : next?.reason ?? 'waiting' as const,
      resuming: busy || !!current, runs: paused.length, savedSteps: paused.reduce((n, run) => n + run.saved, (active?.saved ?? 0) + (inFlight?.saved ?? 0)),
      dropped: omitted.waiting, nextCalls: countedCalls(next?.calls ?? most), ...(next?.checkout && { checkout: next.checkout }),
    } }),
    ...(stopped.length > 0 && {
      choices: stopped.flatMap(run => run.completedAt === null ? [] : [target(run)]),
      stopped: stopped.map(({ runId, saved, reason, calls }) => ({ runId, saved, reason,
        calls: countedCalls(keepsSteps(reason) && calls !== undefined ? calls : most) })),
    }),
    ...(omitted.stopped > 0 && { unlisted: omitted.stopped }),
    ...(omitted.steps > 0 && { omittedSteps: omitted.steps }),
    ...(unanswered ? {
      generationIssue: unanswered.reason === 'answer-lost' ? 'interrupted' as const : 'no-publication' as const,
      latestRun: { runId: unanswered.runId, ordinal: unanswered.ordinal, status: 'generation-failed' as const },
    } : { ...(domain.generationIssue && { generationIssue: domain.generationIssue }), ...(domain.latestRun && { latestRun: domain.latestRun }) }),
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
  return domain.optInRevision !== undefined || pointer !== undefined ? value : null;
});

export const readHostedStep = Effect.fn('TraceDecay.readHostedStep')(function* (publication: RecordValue, index: number) {
  const node = publication.workflow?.nodes[index];
  if (node === undefined) return null;
  const { value } = yield* loadStep(publication.interval, index);
  const output = value?.outcome === 'completed' ? value.output : undefined;
  return output && validCitations(output, publication.sources.slice(node.start, node.end))
    ? { index, statements: output.statements } : null;
});

const verifySummarySources = Effect.fn('TraceDecay.verifySummarySources')(function* (read: SummaryRead, value: RecordValue) {
  const run = yield* readSummaryRun(read.workspace, value.runId);
  if (run.ordinal !== value.ordinal || run.completedAt === null || DateTime.toEpochMillis(run.requestedAt) < read.enabledAt ||
      DateTime.toEpochMillis(run.completedAt) <= read.enabledAt) return staleRead;
  const current = yield* readRunSources(read.workspace, run, read.domain.configuration.enabled && read.domain.configuration.includeTools).pipe(Effect.catch(error =>
    ['invalid-input', 'not-found', 'internal'].includes(error.reason) ? Effect.succeed(null) : Effect.fail(error)));
  const verified = current === null ? null : revalidateSummarySources(current, value);
  if (verified === null) return staleRead;
  // Readers show the text that T3 holds. Only a resumed plan needs the text its model was given.
  const { excerpts: sources, ...rest } = verified;
  return { state: 'ready', completedAt: DateTime.formatIso(run.completedAt), ...rest, sources } as const;
});

export const validateHostedPublication = Effect.fn('TraceDecay.validateHostedPublication')(function* (read: SummaryRead, value: Published) {
  const verified = yield* verifySummarySources(read, value);
  return verified.state === 'ready' ? { ...verified, summary: { ...value, coverage: verified.liveCoverage } } : verified;
});

// Finished steps from an unavailable checkout stay readable in this thread. They
// never become publications, handoffs or search results merely by being read.
export const readRetainedStep = Effect.fn('TraceDecay.readRetainedStep')(function* (read: SummaryRead, runId: RunId, index: number) {
  const { scope, workspace, modelSelection, domain } = read;
  const value = yield* loadAttemptRun(scope, { runId });
  if (value?.status !== 'reserved' || domain.optInRevision === undefined ||
      !sameGenerationConsent(modelSelection, value.modelSelection) ||
      intervalKey(scope, value.checkout, value, optInKey(domain)) !== value.interval ||
      value.checkout === checkoutKey(workspace) || (yield* verifySummarySources(read, value)).state !== 'ready') return null;
  if (value.workflow) return index <= value.workflow.current ? yield* readHostedStep(value, index) : null;
  return index === 0 && value.outcome === 'completed' && value.output && validCitations(value.output, value.sources)
    ? { index, statements: value.output.statements } : null;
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
  Effect.map(result => {
    if (result.state !== 'ready') return result;
    const { sources: _sources, liveCoverage: _live, coverage: _coverage, ...report } = result;
    return report;
  }),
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
