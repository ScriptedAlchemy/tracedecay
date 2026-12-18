import type { PluginOperationScope, RunId } from '@t3tools/contracts';
import {
  FeatureTaskContext, defineFeatureTask, implementFeatureDomainCommand,
  type FeatureDomainPlan, type FeatureDomainImplementation,
} from '@t3tools/plugin-api/feature-domain';
import { FeatureEvidenceError } from '@t3tools/plugin-api/feature-evidence';
import { FeatureFinalizationInput } from '@t3tools/plugin-api/feature-finalization';
import { FeatureGeneration, FeatureGenerationError, FeatureProviderSelection } from '@t3tools/plugin-api/feature-generation';
import {
  FeatureProjectStorage, FeatureProjectStorageError, FeatureProjectStorageJson, FeatureProjectStorageWrite, FeatureProjectStorageWriter,
  type FeatureProjectCollectionImplementation, type FeatureProjectStorageCommit,
} from '@t3tools/plugin-api/feature-project-storage';
import { FeatureInvocation, implementFeatureOperation } from '@t3tools/plugin-api/feature-server';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import {
  configureHostedSummary, hostedSummaryCollection, hostedSummaryDomain, hostedSummarySourceDefinition, hostedSummaryTask,
  HostedSummaryLatestAttempt, HostedSummaryRecord, HostedSummaryState, HostedSummaryStep, HostedSummaryWorkflow, initialHostedSummaryState, maxHistoryPrevious, maxSourceExcerpt,
  readHostedSummary,
  maxSummarySteps, SummaryOutput, summaryPolicyVersion,
} from './hostedDefinition.ts';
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
type Reserved = Extract<RecordValue, { status: 'reserved' }>;
const decodeRecord = Schema.decodeUnknownEffect(HostedSummaryRecord);
const recordIs = Schema.is(HostedSummaryRecord);
const decodeStep = Schema.decodeUnknownEffect(HostedSummaryStep);
const sameNodes = Schema.toEquivalence(HostedSummaryWorkflow.fields.nodes);
const decodeLatest = Schema.decodeUnknownEffect(HostedSummaryLatestAttempt);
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
  optIn?: ReturnType<typeof optInKey>) => digest([
  policyVersion, scopeKey(scope), checkout, sources.map(source => source.key), ...(optIn ?? []),
  ...(coverage === undefined ? [] : [coverage]),
]);
const publicationRevision = ({ interval, modelSelection, statements, workflow }: Omit<Published, 'revision'>) =>
  digest([interval, ...(modelSelection.source ? [modelSelection.source] : []), modelSelection.instanceId, modelSelection.model,
    ...(modelSelection.revision === undefined ? [] : [modelSelection.revision]), ...(workflow ? [workflow.nodes] : []), statements.map(({ text, sourceKeys }) => [text, sourceKeys])]);
const validCitations = (output: typeof SummaryOutput.Type, sources: readonly RecordValue['sources'][number][]) => {
  const keys = new Set(sources.map(({ key }) => key));
  return output.statements.every(({ sourceKeys }) => new Set(sourceKeys).size === sourceKeys.length &&
    sourceKeys.every(key => keys.has(key)));
};

const loadRecord = Effect.fn('TraceDecay.summaryRecord')(function* (key: string) {
  const storage = yield* FeatureProjectStorage;
  const row = yield* storage.read(hostedSummaryCollection.localId, key);
  if (row.record === null) return { revision: row.revision, value: null };
  if (row.record.key !== key || row.record.schemaVersion !== hostedSummaryCollection.schemaVersion)
    return yield* storageReadError();
  const value = yield* decodeRecord(row.record.value).pipe(Effect.mapError(storageReadError));
  return { revision: row.revision, value };
});

const loadStep = Effect.fn('TraceDecay.summaryStep')(function* (interval: string, index: number) {
  const storage = yield* FeatureProjectStorage;
  const key = stepKey(interval, index);
  const row = yield* storage.read(hostedSummaryCollection.localId, key);
  if (row.record === null) return { revision: row.revision, value: null };
  if (row.record.key !== key || row.record.schemaVersion !== hostedSummaryCollection.schemaVersion)
    return yield* storageReadError();
  const value = yield* decodeStep(row.record.value).pipe(Effect.mapError(storageReadError));
  if (value.interval !== interval || value.index !== index) return yield* storageReadError();
  return { revision: row.revision, value };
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
    const { claim, snapshot, beginThreadRevalidation } = yield* FeatureTaskContext;
    if (claim.domainId !== hostedSummaryDomain.localId || snapshot.domainId !== claim.domainId ||
        snapshot.pluginId !== claim.pluginId || snapshot.stateVersion !== hostedSummaryDomain.stateVersion ||
        scopeKey(claim.scope) !== scopeKey(snapshot.scope) || !stateIs(snapshot.state)) {
      return yield* new FeatureEvidenceError({ reason: 'invalid-scope' });
    }
    const { scope } = claim;
    const state = snapshot.state;
    const unchanged = emptyPlan(state);
    const { configuration, enabledSince, optInRevision } = state;
    const completedAt = Date.parse(payload.completedAt);
    if (payload.phase !== 'terminal' ||
        !configuration.enabled || enabledSince === undefined || !(completedAt > Date.parse(enabledSince))) return unchanged;

    const key = runKey(scope, payload.runId);
    const before = yield* loadRecord(key);
    // Only saved output or the next unclaimed step can make progress on a replay.
    const recovered = before.value?.status === 'reserved' ? before.value : undefined;
    if ((before.value !== null && recovered === undefined) || (before.value === null && claim.attempt !== 1)) return unchanged;
    const stepIndex = payload.step ?? 0;
    if (stepIndex !== (recovered?.workflow?.current ?? 0)) return unchanged;
    const step = recovered?.workflow === undefined ? undefined : (yield* loadStep(recovered.interval, stepIndex)).value;
    const savedOutput = recovered?.workflow === undefined ? recovered?.output : step?.output;
    if (recovered && savedOutput === undefined && (recovered.workflow === undefined || step !== null)) return unchanged;
    const workspace = yield* workspaceFor(scope);
    const run = yield* readSummaryRun(workspace, payload.runId);
    if (run.completedAt === null || run.status !== payload.status ||
        DateTime.toEpochMillis(run.requestedAt) < Date.parse(enabledSince) ||
        DateTime.toEpochMillis(run.completedAt) !== completedAt ||
        run.ordinal <= (state.publication?.ordinal ?? 0)) return unchanged;

    const runPointer = { runId: run.id, ordinal: run.ordinal };
    const skipped = (reason: SkipReason, issue?: State['generationIssue']) =>
      reportRun(state, { ...runPointer, status: 'skipped', reason }, issue);
    if (payload.status !== 'completed') return reportRun(state, { ...runPointer, status: payload.status });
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
      reportRun(state, { ...runPointer, status: 'generation-failed' }, issue);
    const generatorUnavailable = failedGeneration('generator-unavailable');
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
      return generatorUnavailable;
    const { timeoutMs, outputLimit } = limits;
    const promptLimit = recovered?.workflow?.promptLimit ?? limits.promptLimit;
    const budget = workflowSourceBytes(promptLimit);
    const selected = recovered
      ? revalidateSummarySources(evidence, recovered.sources, recovered.coverage)
      : configuration.multiStep ? selectWorkflowSources(evidence, budget) : selectSummarySources(evidence, budget);
    if (!selected) return skipped(recovered ? 'sources-changed' : 'prompt-limit');
    const [head, ...tail] = selected.sources;
    if (!head) return skipped('no-verified-exchange');
    const citations = [head.citation, ...tail.map(({ citation }) => citation)] as const;
    const checkout = checkoutKey(workspace);
    const optIn = optInKey(state);
    // Older and interrupted single calls keep their exact citation range and identity.
    const coverage = recovered?.coverage ?? ('coverage' in selected ? selected.coverage : undefined);
    const lineage = { sources: citations, ...(coverage && { coverage }), policyVersion: summaryPolicyVersion } as const;
    const interval = intervalKey(scope, checkout, lineage, optIn);
    if (recovered && (recovered.interval !== interval || !sameGenerationConsent(modelSelection, recovered.modelSelection))) return unchanged;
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
    if (!node || coverage === undefined) return yield* storageReadError();
    const reservation = {
      status: 'reserved', scope, checkout, interval, policyVersion: summaryPolicyVersion,
      sources: citations, coverage, runId: run.id, ordinal: run.ordinal, modelSelection,
      ...(workflow && { workflow }),
    } as const satisfies RecordValue;
    if (!recordIs(reservation) || !storageValueIs(reservation)) return skipped('evidence-limit');
    const storage = yield* FeatureProjectStorage;
    const latestKey = latestAttemptKey(scope);
    // Nothing has been sent yet, so a conflict leaves this run free to reserve again. Each
    // attempt checks the generator consent, the scope and the evidence revision again. It
    // then expects the revision of its first collection read, which fences the later ones.
    let reserved: { readonly revision: number } | undefined = recovered ? before : undefined;
    for (let attempt = 0; attempt < maxCommitAttempts && reserved === undefined; attempt++) {
      if (attempt > 0) {
        const current = yield* consentedLimits;
        if (current === null || current.promptLimit !== limits.promptLimit || current.timeoutMs !== timeoutMs ||
            current.outputLimit !== outputLimit) return generatorUnavailable;
      }
      if (!sameWorkspace(workspace, yield* workspaceFor(scope))) return skipped('sources-changed');
      const current = yield* loadRecord(key);
      if (current.value !== null) return unchanged;
      const previous = yield* storage.read(hostedSummaryCollection.localId, latestKey);
      const latestAttempt = previous.record === null ? null :
        yield* decodeLatest(previous.record.value).pipe(Effect.mapError(storageReadError));
      const legacy = latestAttempt === null || latestAttempt.ordinal !== undefined ? undefined :
        yield* loadRecord(runKey(scope, latestAttempt.runId));
      const latestOrdinal = latestAttempt?.ordinal ?? legacy?.value?.ordinal;
      const committed = yield* commitUnlessConflict({
        mutationId: 'reserve-' + interval, expectedRevision: current.revision,
        changes: [
          { type: 'put', key, value: reservation },
          ...(run.ordinal > (latestOrdinal ?? 0) ? [{ type: 'put' as const, key: latestKey,
            value: { status: 'latest-attempt', ...runPointer } }] : []),
        ],
      });
      if (committed === null) continue;
      if (committed.replayed) return unchanged;
      reserved = committed;
    }
    if (reserved === undefined) return yield* new FeatureProjectStorageError({ reason: 'conflict' });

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
        children.push(child.output);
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
    if (workflow !== undefined && savedOutput === undefined) {
      let claimed = false;
      for (let attempt = 0; attempt < maxCommitAttempts; attempt++) {
        const current = yield* loadRecord(key);
        const previous = yield* loadStep(interval, stepIndex);
        if (current.revision !== previous.revision) continue;
        if (previous.value !== null || current.value?.status !== 'reserved' || current.value.interval !== interval ||
            current.value.workflow?.current !== stepIndex || !sameWorkspace(workspace, yield* workspaceFor(scope))) return unchanged;
        const committed = yield* commitUnlessConflict({
          mutationId: `reserve-step-${interval}-${stepIndex}`, expectedRevision: previous.revision,
          changes: [{ type: 'put', key: dispatchKey, value: dispatch }],
        });
        if (committed === null) continue;
        if (committed.replayed) return unchanged;
        claimed = true;
        break;
      }
      if (!claimed) return yield* new FeatureProjectStorageError({ reason: 'conflict' });
    }
    const request = {
      modelSelection: selection, purpose: 'tracedecay.thread-summary', timeoutMs,
      prompt, output: SummaryOutput,
    };
    const outcome = savedOutput !== undefined ? Result.succeed(savedOutput) : yield* Effect.gen(function* () {
      if (!sameWorkspace(workspace, yield* workspaceFor(scope))) return null;
      return yield* (provider && providerGeneration
        ? providerGeneration.generate({ ...request, modelSelection: provider })
        : generation.generate({ ...request, policy, maxOutputTokens: outputLimit })).pipe(Effect.result);
    });
    const completion = outcome === null || (Result.isFailure(outcome) &&
      ['invalid-input', 'unsupported'].includes(outcome.failure.code)) ? 'not-dispatched' :
      Result.isSuccess(outcome) || outcome.failure.code === 'invalid-output' ? 'completed' : undefined;
    if (completion !== undefined && savedOutput === undefined) {
      const output = outcome !== null && Result.isSuccess(outcome) && validOutput(outcome.success) ? outcome.success : undefined;
      let recorded = false;
      for (let attempt = 0; attempt < maxCommitAttempts; attempt++) {
        const latest = workflow === undefined ? yield* loadRecord(key) : yield* loadStep(interval, stepIndex);
        if (latest.value?.status !== dispatch.status || latest.value.interval !== interval) return unchanged;
        const committed = yield* commitUnlessConflict({
          mutationId: completion + '-' + interval + (workflow ? '-' + stepIndex : ''), expectedRevision: latest.revision,
          changes: [{ type: 'put', key: dispatchKey, value: { ...dispatch, outcome: completion,
            ...(output === undefined ? {} : { output }),
          } }],
        });
        if (committed === null) continue;
        recorded = true;
        break;
      }
      // A single-step result can still publish atomically against its run record.
      // A continuation needs its completed child saved before it can enqueue.
      if (!recorded && (workflow || output === undefined))
        return yield* new FeatureProjectStorageError({ reason: 'conflict' });
    }
    if (outcome === null) return skipped('sources-changed');
    if (completion === 'not-dispatched') return generatorUnavailable;
    if (completion === undefined) return failedGeneration('interrupted');
    if (Result.isFailure(outcome) || !validOutput(outcome.success))
      return failedGeneration('no-publication');
    const generated = outcome.success;

    let refreshed = yield* workspaceFor(scope);
    if (!sameWorkspace(workspace, refreshed)) {
      // A refreshed task cannot enqueue work. Retry the claim from its saved output.
      if (workflow && stepIndex < nodes.length - 1 && checkoutKey(refreshed) === checkout)
        return yield* new FeatureEvidenceError({ reason: 'stale' });
      // A new turn can start while the generator is running. T3 must pin a new
      // revision before we read the entire source interval again.
      if (checkoutKey(refreshed) !== checkout || !beginThreadRevalidation || !(yield* beginThreadRevalidation))
        return unchanged;
      refreshed = yield* workspaceFor(scope);
      if (checkoutKey(refreshed) !== checkout) return unchanged;
    }
    const freshRun = yield* readSummaryRun(refreshed, run.id);
    if (freshRun.ordinal !== run.ordinal || freshRun.completedAt === null ||
        DateTime.toEpochMillis(freshRun.completedAt) !== completedAt ||
        DateTime.toEpochMillis(freshRun.requestedAt) !== DateTime.toEpochMillis(run.requestedAt)) return skipped('sources-changed', 'no-publication');
    const fresh = yield* readRunSources(refreshed, freshRun, configuration.includeTools);
    if (fresh === null || revalidateSummarySources(fresh, citations, coverage) === null) return skipped('sources-changed', 'no-publication');
    const latest = yield* loadRecord(key);
    if (latest.value?.status !== 'reserved' || latest.value.interval !== interval ||
        latest.revision < reserved.revision || !sameWorkspace(refreshed, yield* workspaceFor(scope))) return unchanged;
    if (workflow && latest.value.workflow?.current !== stepIndex) return unchanged;
    const expectedRecord = 'expectedRecord' in FeatureProjectStorageWrite.fields
      ? { expectedRecord: { key, schemaVersion: hostedSummaryCollection.schemaVersion, value: latest.value } }
      : {};
    if (workflow && stepIndex < nodes.length - 1) {
      const next = stepIndex + 1;
      return {
        ...emptyPlan(state),
        projectWrites: [{
          collectionId: hostedSummaryCollection.localId,
          mutationId: `continue-${interval}-${next}`, expectedRevision: latest.revision, ...expectedRecord,
          changes: [{ type: 'put', key, value: { ...reservation, workflow: { ...workflow, current: next } } }],
        }],
        jobs: [{
          localId: hostedSummaryTask.localId, version: hostedSummaryTask.version,
          key: 'summary-' + digest([interval, next]), serializationKey: 'summary-' + digest([scopeKey(scope), run.id]),
          payload: { phase: 'terminal', status: 'completed', runId: run.id, completedAt: payload.completedAt,
            checkpointId: payload.checkpointId, resultText: '', resultTruncated: false, resultOmitted: true, step: next },
        }],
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
      ...emptyPlan({
        configuration, enabledSince, ...(optInRevision === undefined ? {} : { optInRevision }),
        tracksLatestAttempt: true,
        ...(state.latestRun && state.latestRun.ordinal > run.ordinal && {
          latestRun: state.latestRun, ...(state.generationIssue && { generationIssue: state.generationIssue }),
        }),
        publication: { runId: run.id, ordinal: run.ordinal, revision },
        previousPublications: previousPublications.slice(0, maxHistoryPrevious),
      }, { revision }),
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
        enabledSince: logicalTime, optInRevision: snapshot.revision, tracksLatestAttempt: true,
      } : { configuration: command }, command),
      intents: [{ type: 'work.cancel' }],
    });
  })],
} satisfies FeatureDomainImplementation;

export const hostedSummaryStorage = {
  declaration: hostedSummaryCollection, schema: Schema.Union([HostedSummaryRecord, HostedSummaryStep, HostedSummaryLatestAttempt]),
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
  const storage = yield* FeatureProjectStorage;
  const latest = yield* storage.read(hostedSummaryCollection.localId, latestAttemptKey(scope));
  return {
    state: 'enabled', scope, workspace, enabledAt, latest, domain: snapshot.state, modelSelection: configuredModel(configuration),
    revision: snapshot.revision,
  } as const;
});

type SummaryRead = Extract<Effect.Success<ReturnType<typeof openHostedSummaryRead>>, { state: 'enabled' }>;
type Publication = NonNullable<State['publication']>;

const findLegacyReservation = Effect.fn('TraceDecay.findLegacyReservation')(function* (
  eligible: (value: RecordValue) => value is Reserved,
) {
  const storage = yield* FeatureProjectStorage;
  let candidate: Reserved | undefined;
  let cursor: Parameters<typeof storage.list>[1]['cursor'];
  do {
    const page = yield* storage.list(hostedSummaryCollection.localId, { prefix: 'run/', limit: 64,
      ...(cursor === undefined ? {} : { cursor }),
    });
    for (const row of page.records) {
      const value = yield* decodeRecord(row.value).pipe(Effect.mapError(storageReadError));
      if (eligible(value) && (candidate === undefined || value.ordinal > candidate.ordinal)) candidate = value;
    }
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return candidate;
});

const readLatestResult = Effect.fn('TraceDecay.summaryLatestResult')(function* (read: SummaryRead) {
  const { scope, workspace, domain, modelSelection, latest } = read;
  const checkout = checkoutKey(workspace);
  const eligible = (value: RecordValue): value is Reserved => value.status === 'reserved' &&
    scopeKey(value.scope) === scopeKey(scope) && value.checkout === checkout &&
    value.ordinal > Math.max(domain.publication?.ordinal ?? 0, domain.latestRun?.ordinal ?? 0) &&
    sameGenerationConsent(modelSelection, value.modelSelection) &&
    (intervalKey(scope, checkout, value, optInKey(domain)) === value.interval ||
      (domain.optInRevision === undefined && intervalKey(scope, checkout, value) === value.interval));
  const recorded = {
    ...(domain.generationIssue && { generationIssue: domain.generationIssue }),
    ...(domain.latestRun && { latestRun: domain.latestRun }),
  };
  const issue = Effect.fn('TraceDecay.summaryAttemptIssue')(function* (value: Reserved) {
    const step = value.workflow === undefined ? value : (yield* loadStep(value.interval, value.workflow.current)).value;
    if (step === null) return recorded;
    // A saved output can still be waiting on a retried task settlement.
    if (value.workflow && step.output !== undefined) return recorded;
    const generationIssue = step.outcome === 'not-dispatched' ? undefined :
      step.outcome === 'completed' ? 'no-publication' as const : 'interrupted' as const;
    return {
      ...(generationIssue && { generationIssue }),
      latestRun: { runId: value.runId, ordinal: value.ordinal, status: 'generation-failed' as const },
    };
  });
  if (latest.record !== null) {
    const { runId } = yield* decodeLatest(latest.record.value).pipe(Effect.mapError(storageReadError));
    const { value } = yield* loadRecord(runKey(scope, runId));
    return value?.runId === runId && eligible(value) ? yield* issue(value) : recorded;
  }
  if (domain.tracksLatestAttempt) return recorded;

  const candidate = yield* findLegacyReservation(eligible);
  return candidate ? yield* issue(candidate) : recorded;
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
  const validInterval = intervalKey(scope, value.checkout, value, optInKey(domain)) === value.interval;
  if (domain.optInRevision !== undefined) return validInterval ? value : null;
  // An unbound interval can also match a withdrawn opt-in. Require a live pointer even
  // when a later writer included enabledSince in the digest.
  return pointer !== undefined &&
    (validInterval || intervalKey(scope, value.checkout, value) === value.interval) ? value : null;
});

export const readHostedStep = Effect.fn('TraceDecay.readHostedStep')(function* (publication: Published, index: number) {
  const node = publication.workflow?.nodes[index];
  if (node === undefined) return null;
  const { value } = yield* loadStep(publication.interval, index);
  const output = value?.outcome === 'completed' ? value.output : undefined;
  return output && validCitations(output, publication.sources.slice(node.start, node.end))
    ? { index, statements: output.statements } : null;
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
  const storage = yield* FeatureProjectStorage;
  const current = yield* storage.read(hostedSummaryCollection.localId, latestAttemptKey(read.scope));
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
    ...(result.latestRun && { latestRun: result.latestRun }),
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
