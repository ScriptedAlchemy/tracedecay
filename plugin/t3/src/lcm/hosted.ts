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
import * as Schema from 'effect/Schema';
import {
  configureHostedSummary, hostedSummaryCollection, hostedSummaryDomain, hostedSummarySourceDefinition, hostedSummaryTask,
  HostedSummaryLatestAttempt, HostedSummaryRecord, HostedSummaryState, HostedSummaryStep, HostedSummaryWorkflow, initialHostedSummaryState, maxHistoryPrevious, maxPausedRuns, maxSourceExcerpt,
  readHostedSummary, resumeHostedSummary, RetiredSummaryRecord,
  maxSummarySteps, SummaryOutput, summaryPolicyVersion,
} from './hostedDefinition.ts';
import { redactCredentials } from '../core/credentials.ts';
import { runHostedAutomationGeneration } from '../automation/hostedGeneration.ts';
import { configuredModel, sameGenerationConsent, storeModel } from '../generationModel.ts';
import { checkoutKey, digest, readRunSources, readSummaryRun, sameWorkspace, scopeKey, workspaceFor } from './hostedEvidence.ts';
import { promptRow, revalidateSummarySources, selectSummarySources, selectWorkflowSources, summaryExcerpt } from './hostedSelection.ts';
import {
  leafPromptPrefix, planHostedSummary, rollupPromptPrefix, summaryOutputTokens,
  summaryPromptBytes, summarySchemaBytes, summaryTimeoutMs, workflowOutputBytes, workflowSourceBytes,
} from './hostedWorkflow.ts';
import { expansionBudget } from './read.ts';

export { summaryExcerpt } from './hostedSelection.ts';

type State = typeof HostedSummaryState.Type;
type RecordValue = typeof HostedSummaryRecord.Type;
type Published = Extract<RecordValue, { status: 'published' }>;
const recordIs = Schema.is(HostedSummaryRecord);
const sameNodes = Schema.toEquivalence(HostedSummaryWorkflow.fields.nodes);
const stateIs = Schema.is(HostedSummaryState);
const outputIs = Schema.is(SummaryOutput);
const providerSelectionIs = Schema.is(FeatureProviderSelection);
const storageValueIs: (value: unknown) => boolean = Schema.is(FeatureProjectStorageJson);
const unavailable = { state: 'unavailable' } as const;
const staleRead = { state: 'stale' } as const;
const emptyPlan = (state: State, result: FeatureDomainPlan['result'] = null): FeatureDomainPlan =>
  ({ state, result, events: [], intents: [], jobs: [] });
type LatestRun = NonNullable<State['latestRun']>;
type SkipReason = Extract<LatestRun, { status: 'skipped' }>['reason'];
const reportRun = (state: State, latestRun: LatestRun, generationIssue?: State['generationIssue']) => {
  if (latestRun.ordinal < (state.latestRun?.ordinal ?? 0)) return emptyPlan(state);
  const { generationIssue: _previous, ...rest } = state;
  return emptyPlan({ ...rest, latestRun, ...(generationIssue && { generationIssue }) });
};
type Paused = NonNullable<State['paused']>;
type PausedRun = Paused['runs'][number];
const pausedState = (state: State, runs: readonly PausedRun[], details: Omit<Paused, 'runs'>): State => {
  const { paused: _previous, ...rest } = state;
  const [head, ...others] = runs;
  return head === undefined ? rest : { ...rest, paused: { ...details, runs: [head, ...others] } };
};
type Queue = { readonly runs: readonly PausedRun[]; readonly dropped?: number };
/** Oldest first, so publications keep their order. Past the limit, the oldest run without a finished step goes first. */
const enqueueRun = (paused: Queue | undefined, run: PausedRun): Queue => {
  const runs = [...(paused?.runs ?? []).filter(({ runId }) => runId !== run.runId), run].sort((a, b) => a.ordinal - b.ordinal);
  let dropped = paused?.dropped ?? 0;
  while (runs.length > maxPausedRuns) {
    runs.splice(Math.max(0, runs.findIndex(({ saved }) => saved === 0)), 1);
    dropped++;
  }
  return { runs, ...(dropped > 0 && { dropped }) };
};
// A step can wait for another task and use all its attempts. After this long without progress the
// job was lost, and the user may ask again.
const resumeGraceMs = 300_000;
const isResuming = ({ resumedAt }: Paused, now: number) =>
  resumedAt !== undefined && now - Date.parse(resumedAt) < resumeGraceMs;
const summaryJob = (scope: PluginOperationScope, { runId, completedAt }: Pick<PausedRun, 'runId' | 'completedAt'>, step: number, key: string) => ({
  localId: hostedSummaryTask.localId, version: hostedSummaryTask.version,
  key: 'summary-' + key, serializationKey: 'summary-' + digest([scopeKey(scope), runId]),
  payload: { phase: 'terminal', status: 'completed', runId, completedAt, checkpointId: null,
    resultText: '', resultTruncated: false, resultOmitted: true, step },
});
/** A new task for the oldest paused run. T3 allows one request per task, so a retry of the refused task could not send. */
const resumeJob = (scope: PluginOperationScope, run: PausedRun, cause: string | number) =>
  summaryJob(scope, run, run.step, digest(['resume', run.runId, run.step, cause]));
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
const intervalKey = (scope: PluginOperationScope, checkout: string, { sources, coverage, policyVersion }: Pick<RecordValue, 'sources' | 'coverage' | 'policyVersion'>,
  optIn: ReturnType<typeof optInKey>) => digest([policyVersion, scopeKey(scope), checkout, sources.map(source => source.key), ...optIn, coverage]);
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
const loadStepRecord = rowReader(HostedSummaryStep);

const loadStep = Effect.fn('TraceDecay.summaryStep')(function* (interval: string, index: number) {
  const row = yield* loadStepRecord(stepKey(interval, index));
  if (row.value && (row.value.interval !== interval || row.value.index !== index)) return yield* storageReadError();
  return row;
});

const loadAttemptRun = Effect.fn('TraceDecay.summaryAttemptRun')(function* (
  scope: PluginOperationScope, { runId, ordinal }: typeof HostedSummaryLatestAttempt.Type,
) {
  const { value } = yield* loadRecord(runKey(scope, runId));
  if (value && (value.runId !== runId || scopeKey(value.scope) !== scopeKey(scope) ||
      (ordinal !== undefined && ordinal !== value.ordinal))) return yield* storageReadError();
  return value;
});

/**
 * The latest attempt when it holds finished steps and nothing with an unknown outcome. T3 does not
 * retry a task after a refusal, so a pause that failed to save is only visible in these records.
 */
const unfinishedRun = Effect.fn('TraceDecay.unfinishedSummary')(function* (
  scope: PluginOperationScope, workspace: Effect.Success<ReturnType<typeof workspaceFor>>, state: State,
  attempt: typeof HostedSummaryLatestAttempt.Type | null,
) {
  if (attempt === null || attempt.runId === state.publication?.runId) return null;
  const value = yield* loadAttemptRun(scope, attempt);
  if (value?.status !== 'reserved' || intervalKey(scope, value.checkout, value, optInKey(state)) !== value.interval) return null;
  const step = value.workflow?.current ?? 0;
  const marker = value.workflow ? (yield* loadStep(value.interval, step)).value : value;
  if (marker !== null && marker.output === undefined) return null;
  const saved = step + (marker === null ? 0 : 1);
  const { completedAt } = yield* readSummaryRun(workspace, value.runId);
  return saved === 0 || completedAt === null ? null : {
    runId: value.runId, ordinal: value.ordinal, completedAt: DateTime.formatIso(completedAt), step, saved,
  } satisfies PausedRun;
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

const summarizeCompletedRun = defineFeatureTask({
  ...hostedSummaryTask,
  payload: Schema.Struct({
    ...FeatureFinalizationInput.fields,
    step: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: maxSummarySteps - 1 }))),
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
    const state: State = snapshot.state;
    const unchanged = emptyPlan(state);
    const { configuration, enabledSince, optInRevision } = state;
    const completedAt = Date.parse(payload.completedAt);
    if (payload.phase !== 'terminal' ||
        !configuration.enabled || enabledSince === undefined || !(completedAt > Date.parse(enabledSince))) return unchanged;

    const key = runKey(scope, payload.runId);
    const before = yield* loadRecord(key);
    const waiting = state.paused?.runs ?? [];
    const entry = waiting.find(({ runId }) => runId === payload.runId);
    const queued = entry !== undefined;
    let threadRefreshed = false;
    // This run is settled, so continue with the next paused one. T3 forbids new jobs after a thread
    // refresh; those runs then wait for the next completed run or the user.
    const finish = (plan: FeatureDomainPlan): FeatureDomainPlan => {
      const rest = waiting.filter(({ runId }) => runId !== payload.runId);
      const [next] = rest;
      if (!state.paused || !stateIs(plan.state)) return plan;
      const { resumedAt: _resumedAt, runs: _runs, ...details } = state.paused;
      const resume = next !== undefined && !threadRefreshed;
      return {
        ...plan, state: pausedState(plan.state, rest, resume ? { ...details, resumedAt: logicalTime }
          : { ...details, reason: 'not-started' }),
        jobs: resume ? [resumeJob(scope, next, claim.taskId)] : [],
      };
    };
    const settled = queued ? finish(unchanged) : unchanged;
    // Only saved output or the next unclaimed step can make progress on a replay.
    const recovered = before.value?.status === 'reserved' ? before.value : undefined;
    if (before.value !== null && recovered === undefined) return settled;
    // Every send commits its reservation first. An earlier attempt that left none sent nothing and
    // may start over, unless it already settled this run.
    if (before.value === null && !queued && state.latestRun?.runId === payload.runId) return unchanged;
    const stepIndex = payload.step ?? 0;
    const current = recovered?.workflow?.current ?? 0;
    if (stepIndex !== current) {
      if (!state.paused || entry?.step !== stepIndex) return unchanged;
      if (!recovered) return finish(unchanged);
      // The records moved on after this run was queued. Continue from them.
      const next = { ...entry, step: current, saved: current };
      return { ...emptyPlan(pausedState(state, waiting.map(run => run === entry ? next : run), { ...state.paused, resumedAt: logicalTime })),
        jobs: [resumeJob(scope, next, claim.taskId)] };
    }
    const step = recovered?.workflow === undefined ? undefined : (yield* loadStep(recovered.interval, stepIndex)).value;
    const previousDispatch = recovered?.workflow === undefined ? recovered : step;
    const savedOutput = previousDispatch?.outcome === 'completed' ? previousDispatch.output : undefined;
    // A marker without a validated answer cannot authorize another send, even on a new claim.
    // T3 runs one task at a time for a paused run, so its spent step belongs to a task that ended.
    if (recovered && previousDispatch && savedOutput === undefined) return queued ? finish(reportRun(state, {
      runId: recovered.runId, ordinal: recovered.ordinal, status: 'generation-failed',
    }, previousDispatch.outcome === undefined ? 'interrupted' :
      previousDispatch.outcome === 'completed' ? 'no-publication' : undefined)) : unchanged;
    const workspace = yield* workspaceFor(scope);
    const run = yield* readSummaryRun(workspace, payload.runId);
    if (run.completedAt === null || run.status !== payload.status ||
        DateTime.toEpochMillis(run.requestedAt) < Date.parse(enabledSince) ||
        DateTime.toEpochMillis(run.completedAt) !== completedAt ||
        run.ordinal <= (state.publication?.ordinal ?? 0)) return settled;

    const runPointer = { runId: run.id, ordinal: run.ordinal };
    const skipped = (reason: SkipReason, issue?: State['generationIssue']) =>
      finish(reportRun(state, { ...runPointer, status: 'skipped', reason }, issue));
    if (payload.status !== 'completed') return reportRun(state, { ...runPointer, status: payload.status });
    const pausedRun = (saved: number): PausedRun =>
      ({ ...runPointer, completedAt: payload.completedAt, step: stepIndex, saved });
    const unfinished = queued || recovered ? null
      : yield* unfinishedRun(scope, workspace, state, (yield* loadLatest(latestAttemptKey(scope))).value);
    const older = unfinished && unfinished.ordinal < run.ordinal && !waiting.some(({ runId }) => runId === unfinished.runId)
      ? { reason: 'not-started' as const, ...state.paused, ...enqueueRun(state.paused, unfinished) } : state.paused;
    if (older && !queued && !recovered) {
      // A completed run lets the oldest waiting run ask T3 once more. This run waits its turn.
      const { runs, ...counts } = enqueueRun(older, pausedRun(0));
      return { ...emptyPlan(pausedState(state, runs, { ...counts, reason: older.reason, resumedAt: logicalTime })),
        jobs: runs.slice(0, 1).map(next => resumeJob(scope, next, claim.taskId)) };
    }
    let answered = savedOutput !== undefined;
    // Keep the run and its finished steps without scheduling anything. The current workspace may have
    // moved while T3 prepared the request, and this outcome depends only on the run.
    const pause = Effect.fn('TraceDecay.pauseSummary')(function* (reason: Paused['reason']) {
      if (!sameWorkspace(workspace, yield* workspaceFor(scope)) &&
          (!beginThreadRevalidation || !(yield* beginThreadRevalidation))) return yield* new FeatureEvidenceError({ reason: 'stale' });
      const { runs, ...counts } = enqueueRun(state.paused, pausedRun(stepIndex + (answered ? 1 : 0)));
      const { latestRun, generationIssue, ...rest } = state;
      return emptyPlan(pausedState({ ...rest,
        ...(latestRun && latestRun.ordinal > run.ordinal && { latestRun, ...(generationIssue && { generationIssue }) }),
      }, runs, { ...counts, reason }));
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
    const failedGeneration = (issue: NonNullable<State['generationIssue']>) =>
      finish(reportRun(state, { ...runPointer, status: 'generation-failed' }, issue));
    const generatorUnavailable = Effect.suspend(() => stepIndex > 0 ? pause('model-unavailable')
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
    const lineage = { sources: citations, coverage, policyVersion: summaryPolicyVersion } as const;
    const interval = intervalKey(scope, checkout, lineage, optIn);
    if (recovered && (recovered.interval !== interval || !sameGenerationConsent(modelSelection, recovered.modelSelection)))
      return queued ? skipped('sources-changed') : unchanged;
    const rows = selected.sources.map(promptRow);
    const nodes = configuration.multiStep ? planHostedSummary(rows, citations.map(({ role }) => role), promptLimit) :
      [{ kind: 'leaf' as const, start: 0, end: rows.length }];
    const first = nodes?.[0];
    if (!nodes || !first || (nodes.length > 1 && workflowOutputBytes(promptLimit) <= 0)) return skipped('prompt-limit');
    const plannedNodes = [first, ...nodes.slice(1)] as const;
    if (recovered?.workflow && !sameNodes(recovered.workflow.nodes, plannedNodes)) return yield* storageReadError();
    const workflow = recovered?.workflow ??
      (configuration.multiStep ? { current: 0, nodes: plannedNodes, promptLimit } : undefined);
    const node = nodes[stepIndex];
    if (!node) return yield* storageReadError();
    const reservation = {
      status: 'reserved', scope, checkout, interval, policyVersion: summaryPolicyVersion,
      sources: citations, coverage, runId: run.id, ordinal: run.ordinal, modelSelection,
      ...(workflow && { workflow }),
    } as const satisfies RecordValue;
    if (!recordIs(reservation) || !storageValueIs(reservation)) return skipped('evidence-limit');
    const latestKey = latestAttemptKey(scope);
    let prompt = leafPromptPrefix + '[' + rows.slice(node.start, node.end).join(',') + ']';
    let allowedCitations = citations.slice(node.start, node.end);
    const outputBytes = workflow === undefined ? Infinity : workflowOutputBytes(promptLimit);
    if (node.kind === 'rollup') {
      const children: (typeof SummaryOutput.Type)[] = [];
      for (const index of node.children) {
        const child = (yield* loadStep(interval, index)).value;
        const range = nodes[index];
        if (!range || index >= stepIndex || child?.outcome !== 'completed' || child.output === undefined ||
            !validCitations(child.output, citations.slice(range.start, range.end)) ||
            Buffer.byteLength(JSON.stringify(child.output)) > outputBytes) return yield* storageReadError();
        children.push(withoutCredentials(child.output, outputBytes));
      }
      const keys = new Set(children.flatMap(child => child.statements.flatMap(statement => statement.sourceKeys)));
      allowedCitations = allowedCitations.filter(citation => keys.has(citation.key));
      prompt = rollupPromptPrefix + JSON.stringify(children);
    }
    if (Buffer.byteLength(prompt) + summarySchemaBytes > promptLimit || outputBytes <= 0)
      return failedGeneration('no-publication');
    const validOutput = (output: unknown): output is typeof SummaryOutput.Type => outputIs(output) &&
      validCitations(output, allowedCitations) && Buffer.byteLength(JSON.stringify(output)) <= outputBytes;
    const dispatchKey = workflow === undefined ? key : stepKey(interval, stepIndex);
    const dispatch = workflow === undefined ? reservation : { status: 'summary-step', interval, index: stepIndex } as const;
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
          unreserved = Effect.succeed(skipped('sources-changed'));
          return false;
        }
        const current = yield* loadRecord(key);
        if (recovered) {
          if (current.value?.status !== 'reserved' || current.value.interval !== interval ||
              current.value.workflow?.current !== stepIndex ||
              !sameGenerationConsent(modelSelection, current.value.modelSelection)) return false;
        } else if (current.value !== null) return false;
        if (workflow) {
          const previous = yield* loadStep(interval, stepIndex);
          if (current.revision !== previous.revision) continue;
          if (previous.value !== null) return false;
        }
        const changes: FeatureProjectStorageCommit['changes'][number][] = [];
        if (!recovered) {
          const { value: previous } = yield* loadLatest(latestKey);
          const latestOrdinal = previous === null ? 0 : previous.ordinal ?? (yield* loadAttemptRun(scope, previous))?.ordinal;
          if (latestOrdinal === undefined) return yield* storageReadError();
          if (run.ordinal > latestOrdinal) changes.push({ type: 'put', key: latestKey,
            value: { status: 'latest-attempt', ...runPointer } });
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
    let retryContinuation = false;
    const binding = digest([snapshot.revision, interval, modelSelection, stepIndex, prompt]);
    // T3 fences this task's original domain revision (including the selected
    // account and opt-in) at transport and settlement. Rehydrate the entire
    // interval here, including sources outside the current leaf.
    const readBinding = Effect.gen(function* () {
      const current = yield* workspaceFor(scope);
      if (!sameWorkspace(workspace, current)) {
        if (!publishing || checkoutKey(current) !== checkout) return null;
        if (workflow && stepIndex < nodes.length - 1) {
          // A refreshed task cannot enqueue work. Replay from the saved answer.
          retryContinuation = true;
          return null;
        }
        if (!beginThreadRevalidation || !(yield* beginThreadRevalidation)) return null;
        threadRefreshed = true;
        refreshed = yield* workspaceFor(scope);
        if (checkoutKey(refreshed) !== checkout) return null;
      }
      const freshRun = yield* readSummaryRun(refreshed, run.id);
      if (freshRun.ordinal !== run.ordinal || freshRun.completedAt === null ||
          DateTime.toEpochMillis(freshRun.completedAt) !== completedAt ||
          DateTime.toEpochMillis(freshRun.requestedAt) !== DateTime.toEpochMillis(run.requestedAt)) return null;
      const fresh = yield* readRunSources(refreshed, freshRun, configuration.includeTools);
      if (!fresh || !revalidateSummarySources(fresh, citations, coverage)) return null;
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
    if (outcome.state === 'refused') return yield* pause(outcome.reason);
    if (outcome.state === 'uncertain') return ownsDispatch ? failedGeneration('interrupted') : yield* unreserved;
    if (outcome.state === 'unavailable' || (outcome.state === 'stale' && !outcome.dispatched)) {
      if (ownsDispatch) yield* complete('not-dispatched');
      else if (outcome.state === 'stale' && (stepIndex > 0 || queued)) return yield* pause('not-started');
      if (outcome.state === 'stale') return skipped('sources-changed');
      return ownsDispatch ? failedGeneration('generator-unavailable') : yield* generatorUnavailable;
    }
    if (outcome.state === 'stale') {
      if (retryContinuation) return claim.attempt < hostedSummaryTask.maxAttempts
        ? yield* new FeatureEvidenceError({ reason: 'stale' }) : yield* pause('not-started');
      return skipped('sources-changed', 'no-publication');
    }
    if (outcome.state !== 'ready') {
      if (ownsDispatch) yield* complete('completed');
      return failedGeneration('no-publication');
    }
    const generated = withoutCredentials(outcome.output, outputBytes);
    const latest = yield* loadRecord(key);
    if (latest.value?.status !== 'reserved' || latest.value.interval !== interval ||
        latest.revision < reservedRevision || !sameWorkspace(refreshed, yield* workspaceFor(scope))) return unchanged;
    if (workflow && latest.value.workflow?.current !== stepIndex) return unchanged;
    const expectedRecord = 'expectedRecord' in FeatureProjectStorageWrite.fields
      ? { expectedRecord: { key, schemaVersion: hostedSummaryCollection.schemaVersion, value: latest.value } }
      : {};
    if (workflow && stepIndex < nodes.length - 1) {
      const next = stepIndex + 1;
      const progress = state.paused && queued ? pausedState(state, waiting.map(entry => entry.runId === run.id
        ? { ...pausedRun(next), step: next } : entry), { ...state.paused, resumedAt: logicalTime }) : state;
      return {
        ...emptyPlan(progress),
        projectWrites: [{
          collectionId: hostedSummaryCollection.localId,
          mutationId: `continue-${interval}-${next}`, expectedRevision: latest.revision, ...expectedRecord,
          changes: [{ type: 'put', key, value: { ...reservation, workflow: { ...workflow, current: next } } }],
        }],
        jobs: [summaryJob(scope, { runId: run.id, completedAt: payload.completedAt }, next, digest([interval, next]))],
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
    const previousPublications = state.publication === undefined ? [] : [state.publication, ...(state.previousPublications ?? [])];
    return {
      ...finish(emptyPlan({
        configuration, enabledSince, ...(optInRevision === undefined ? {} : { optInRevision }),
        ...(state.latestRun && state.latestRun.ordinal > run.ordinal && {
          latestRun: state.latestRun, ...(state.generationIssue && { generationIssue: state.generationIssue }),
        }),
        publication: { runId: run.id, ordinal: run.ordinal, revision },
        previousPublications: previousPublications.slice(0, maxHistoryPrevious),
      }, { revision })),
      projectWrites: [{
        collectionId: hostedSummaryCollection.localId,
        mutationId: 'publish-' + revision, expectedRevision: latest.revision,
        ...expectedRecord,
        changes: [{ type: 'put', key, value: publication }],
      }],
    } satisfies FeatureDomainPlan;
  }),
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
  }), implementFeatureDomainCommand(resumeHostedSummary, ({ command: { unfinished }, snapshot, logicalTime }) => {
    const { scope } = snapshot;
    const state: State = stateIs(snapshot.state) ? snapshot.state : initialHostedSummaryState;
    const now = Date.parse(logicalTime);
    // The task checks a named run against its records before it can send anything.
    const paused: Paused | undefined = state.paused ?? (unfinished && { reason: 'not-started', runs: [unfinished] });
    if (!state.configuration.enabled || !paused) return Result.fail('nothing-paused' as const);
    // Another commit would fence the answer of a request already in progress.
    if (isResuming(paused, now) || (!state.paused && !(now - Date.parse(paused.runs[0].completedAt) > maxChainMs)))
      return Result.fail('already-resuming' as const);
    return Result.succeed({
      ...emptyPlan({ ...state, paused: { ...paused, resumedAt: logicalTime } }, { state: 'queued' }),
      jobs: [resumeJob(scope, paused.runs[0], snapshot.revision)],
    });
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

const readLatestResult = Effect.fn('TraceDecay.summaryLatestResult')(function* (read: SummaryRead) {
  const { scope, workspace, domain, modelSelection, latest } = read;
  const { paused } = domain;
  const now = yield* Clock.currentTimeMillis;
  const resuming = paused !== undefined && isResuming(paused, now);
  const recorded = {
    ...(paused && { paused: {
      reason: paused.resumedAt !== undefined && !resuming ? 'stalled' as const : paused.reason, resuming, runs: paused.runs.length,
      savedSteps: paused.runs.reduce((total, { saved }) => total + saved, 0), dropped: paused.dropped ?? 0,
    } }),
    ...(domain.generationIssue && { generationIssue: domain.generationIssue }),
    ...(domain.latestRun && { latestRun: domain.latestRun }),
  };
  // Only this thread's pointer can establish an attempt. The active publication is read below.
  const attempt = latest.value;
  if (attempt === null || (attempt.runId === domain.publication?.runId && attempt.ordinal === domain.publication.ordinal))
    return recorded;
  const value = yield* loadAttemptRun(scope, attempt);
  const checkout = checkoutKey(workspace);
  if (value?.status !== 'reserved' || value.checkout !== checkout ||
      value.ordinal <= Math.max(domain.publication?.ordinal ?? 0, domain.latestRun?.ordinal ?? 0) ||
      !sameGenerationConsent(modelSelection, value.modelSelection)) return recorded;
  if (intervalKey(scope, checkout, value, optInKey(domain)) !== value.interval) return recorded;
  const step = value.workflow === undefined ? value : (yield* loadStep(value.interval, value.workflow.current)).value;
  // A saved output can still be waiting on a retried task settlement.
  if (step === null || (value.workflow && step.output !== undefined)) {
    const unfinished = paused ? null : yield* unfinishedRun(scope, workspace, domain, attempt);
    return unfinished && now - Date.parse(unfinished.completedAt) > maxChainMs ? { ...recorded, paused: {
      reason: 'stalled' as const, resuming: false, runs: 1, savedSteps: unfinished.saved, dropped: 0, unfinished,
    } } : recorded;
  }
  const generationIssue = step.outcome === 'not-dispatched' ? undefined :
    step.outcome === 'completed' ? 'no-publication' as const : 'interrupted' as const;
  return {
    ...(recorded.paused && { paused: recorded.paused }),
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
  return { state: 'ready', summary: value, ...verified } as const;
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
