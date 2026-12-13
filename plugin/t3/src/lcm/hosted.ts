import type { PluginOperationScope, RunId } from '@t3tools/contracts';
import {
  FeatureTaskContext, defineFeatureTask, implementFeatureDomainCommand,
  type FeatureDomainPlan, type FeatureDomainImplementation,
} from '@t3tools/plugin-api/feature-domain';
import { FeatureEvidenceError } from '@t3tools/plugin-api/feature-evidence';
import { FeatureFinalizationInput } from '@t3tools/plugin-api/feature-finalization';
import { FeatureGeneration, FeatureGenerationError, FeatureProviderSelection } from '@t3tools/plugin-api/feature-generation';
import {
  FeatureProjectStorage, FeatureProjectStorageError, FeatureProjectStorageJson, FeatureProjectStorageWriter,
  type FeatureProjectCollectionImplementation,
} from '@t3tools/plugin-api/feature-project-storage';
import { FeatureInvocation, implementFeatureOperation } from '@t3tools/plugin-api/feature-server';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import {
  configureHostedSummary, hostedSummaryCollection, hostedSummaryDomain, hostedSummarySourceDefinition, hostedSummaryTask,
  HostedSummaryLatestAttempt, HostedSummaryRecord, HostedSummaryState, HostedSummaryStep, HostedSummaryWorkflow,
  initialHostedSummaryState, maxHistoryPrevious, maxSourceExcerpt, maxSummarySteps, readHostedSummary,
  SummaryOutput, summaryPolicyVersion,
} from './hostedDefinition.ts';
import { configuredModel, sameGenerationConsent, storeModel } from '../generationModel.ts';
import { checkoutKey, citationKey, digest, readRunSources, sameWorkspace, scopeKey, workspaceFor } from './hostedEvidence.ts';
import {
  leafPromptPrefix, planHostedSummary, rollupPromptPrefix, summaryOutputTokens, summaryPromptBytes,
  summarySchemaBytes, summaryTimeoutMs, workflowOutputBytes,
} from './hostedWorkflow.ts';
import { expansionBudget } from './read.ts';
import { retryStorageConflict } from '../projectStorage.ts';

type State = typeof HostedSummaryState.Type;
type RecordValue = typeof HostedSummaryRecord.Type;
type Published = Extract<RecordValue, { status: 'published' }>;
type Reserved = Extract<RecordValue, { status: 'reserved' }>;
type Citation = RecordValue['sources'][number];
const decodeRecord = Schema.decodeUnknownEffect(HostedSummaryRecord);
const decodeStep = Schema.decodeUnknownEffect(HostedSummaryStep);
const decodeLatest = Schema.decodeUnknownEffect(HostedSummaryLatestAttempt);
const stateIs = Schema.is(HostedSummaryState);
const outputIs = Schema.is(SummaryOutput);
const providerSelectionIs = Schema.is(FeatureProviderSelection);
const sameNodes = Schema.toEquivalence(HostedSummaryWorkflow.fields.nodes);
const storageValueIs: (value: unknown) => boolean = Schema.is(FeatureProjectStorageJson);
const unavailable = { state: 'unavailable' } as const;
const staleRead = { state: 'stale' } as const;
const emptyPlan = (state: State, result: FeatureDomainPlan['result'] = null): FeatureDomainPlan =>
  ({ state, result, events: [], intents: [], jobs: [] });
const failedGeneration = (state: State, generationIssue: NonNullable<State['generationIssue']>) =>
  emptyPlan({ ...state, generationIssue });
const storageReadError = () => new FeatureProjectStorageError({ reason: 'invalid-record' });
const runKey = (scope: PluginOperationScope, runId: RunId) => 'run/' + digest([scopeKey(scope), runId]);
const latestAttemptKey = (scope: PluginOperationScope) => 'latest-attempt/' + scopeKey(scope);
const stepKey = (interval: string, index: number) => `step/${interval}/${index}`;
const optInKey = ({ enabledSince, optInRevision, configuration }: State) =>
  [enabledSince, optInRevision ?? null, ...(configuration.enabled && configuration.includeTools ? ['public-tools'] : []),
    ...(configuration.enabled && configuration.multiStep ? ['multi-step'] : [])] as const;
const intervalKey = (scope: PluginOperationScope, checkout: string, sources: readonly Citation[], optIn?: ReturnType<typeof optInKey>) =>
  digest([summaryPolicyVersion, scopeKey(scope), checkout, sources.map(source => source.key), ...(optIn ?? [])]);
const publicationRevision = ({ interval, modelSelection, statements }: Omit<Published, 'revision'>) =>
  digest([interval, ...(modelSelection.source ? [modelSelection.source] : []), modelSelection.instanceId, modelSelection.model,
    ...(modelSelection.revision === undefined ? [] : [modelSelection.revision]), statements.map(({ text, sourceKeys }) => [text, sourceKeys])]);
const validCitations = (output: typeof SummaryOutput.Type, sources: readonly Citation[]) => {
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
    const state: State = snapshot.state;
    const unchanged = emptyPlan(state);
    const { configuration, enabledSince, optInRevision } = state;
    const completedAt = Date.parse(payload.completedAt);
    if (payload.phase !== 'terminal' || payload.status !== 'completed' ||
        !configuration.enabled || enabledSince === undefined || !(completedAt > Date.parse(enabledSince))) return unchanged;

    const key = runKey(scope, payload.runId);
    const before = yield* loadRecord(key);
    // A reservation without a verified response is potentially spent. Only a
    // saved completion can resume publication; an uncertain send is never retried.
    if (before.value !== null && (before.value.status !== 'reserved' ||
        (before.value.workflow === undefined && (before.value.outcome !== 'completed' || before.value.output === undefined))))
      return unchanged;
    const recovered = before.value?.status === 'reserved' ? before.value : undefined;
    const stepIndex = payload.step ?? 0;
    if (stepIndex !== (recovered?.workflow?.current ?? 0)) return unchanged;
    const previousStep = recovered?.workflow === undefined ? undefined :
      (yield* loadStep(recovered.interval, stepIndex)).value;
    if (previousStep && (previousStep.outcome !== 'completed' || previousStep.output === undefined)) return unchanged;
    const recoveredOutput = recovered?.workflow === undefined ? recovered?.output : previousStep?.output;
    const workspace = yield* workspaceFor(scope);
    const current = yield* readRunSources(workspace, payload.runId, configuration.includeTools);
    if (current === null || current.run.completedAt === null ||
        DateTime.toEpochMillis(current.run.requestedAt) < Date.parse(enabledSince) ||
        DateTime.toEpochMillis(current.run.completedAt) !== completedAt ||
        (state.publication !== undefined && current.run.ordinal <= state.publication.ordinal)) return unchanged;

    const { run, sources } = current;
    const promptSources = sources.map(({ citation, text }) => JSON.stringify({ key: citation.key, role: citation.role, text }));
    const [head, ...tail] = sources.map(({ citation }) => citation);
    if (head === undefined) return unchanged;
    const citations = [head, ...tail] as const;
    const checkout = checkoutKey(workspace);
    const optIn = optInKey(state);
    const interval = intervalKey(scope, checkout, citations, optIn);
    const generation = yield* FeatureGeneration;
    const providerGeneration = generation.provider;
    const modelSelection = configuredModel(configuration);
    if (recovered !== undefined && (recovered.interval !== interval || recovered.checkout !== checkout ||
        !sameGenerationConsent(recovered.modelSelection, modelSelection))) return unchanged;
    const { source, ...selection } = modelSelection;
    const provider = source === 'provider' && providerSelectionIs(selection) ? selection : undefined;
    const generatorUnavailable = failedGeneration(state, 'generator-unavailable');
    const policy = { tools: 'none', history: 'isolated', workspace: 'none', userInstructions: 'none' } as const;
    let promptLimit = recovered?.workflow?.promptLimit ?? summaryPromptBytes;
    let timeoutMs = summaryTimeoutMs;
    let outputLimit = summaryOutputTokens;
    if (recoveredOutput === undefined && source === 'provider') {
      if (!provider || !providerGeneration) return generatorUnavailable;
      const models = yield* providerGeneration.models.pipe(Effect.result);
      if (Result.isFailure(models) || !models.success.some(candidate =>
        sameGenerationConsent(modelSelection, { ...candidate, source }))) return generatorUnavailable;
    } else if (recoveredOutput === undefined) {
      const capability = yield* generation.capabilities(selection).pipe(Effect.result);
      if (Result.isFailure(capability)) return generatorUnavailable;
      const capabilities = capability.success;
      if (!capabilities.tools.includes(policy.tools) || !capabilities.history.includes(policy.history) ||
          !capabilities.workspace.includes(policy.workspace) || !capabilities.userInstructions.includes(policy.userInstructions)) {
        return generatorUnavailable;
      }
      const available = Math.min(capabilities.maxPromptBytes, summaryPromptBytes);
      if (recovered?.workflow && available < recovered.workflow.promptLimit) return generatorUnavailable;
      promptLimit = recovered?.workflow?.promptLimit ?? available;
      timeoutMs = Math.min(capabilities.maxTimeoutMs, summaryTimeoutMs);
      outputLimit = Math.min(capabilities.maxOutputTokens, summaryOutputTokens);
    }
    const nodes = planHostedSummary(promptSources, sources.map(({ citation }) => citation.role), promptLimit);
    if (!nodes) return failedGeneration(state, 'no-publication');
    if (nodes.length > 1 && !configuration.multiStep) return failedGeneration(state, 'no-publication');
    const plannedNodes = [nodes[0]!, ...nodes.slice(1)] as const;
    if (recovered?.workflow && !sameNodes(recovered.workflow.nodes, plannedNodes)) return yield* storageReadError();
    const workflow: typeof HostedSummaryWorkflow.Type | undefined = recovered?.workflow ??
      (nodes.length > 1 ? { current: 0, nodes: plannedNodes, promptLimit } : undefined);
    const node = nodes[stepIndex];
    if (!node) return yield* storageReadError();

    const reservation: Reserved = {
      status: 'reserved', scope, checkout, interval, policyVersion: summaryPolicyVersion,
      sources: citations, runId: run.id, ordinal: run.ordinal, modelSelection,
      ...(workflow && { workflow }),
    };
    if (!storageValueIs(reservation)) return failedGeneration(state, 'no-publication');
    const writer = yield* FeatureProjectStorageWriter;
    const reserved = recovered === undefined ? yield* Effect.gen(function* () {
      const latest = yield* loadRecord(key);
      if (latest.value !== null || !sameWorkspace(workspace, yield* workspaceFor(scope))) return null;
      return yield* writer.commit(hostedSummaryCollection.localId, {
        mutationId: 'reserve-' + interval, expectedRevision: latest.revision,
        changes: [
          { type: 'put', key, value: reservation },
          { type: 'put', key: latestAttemptKey(scope), value: { status: 'latest-attempt', runId: run.id } },
        ],
      });
    }).pipe(retryStorageConflict) : { revision: before.revision, replayed: false };
    if (reserved === null || reserved.replayed) return unchanged;

    let prompt = leafPromptPrefix + '[' + promptSources.slice(node.start, node.end).join(',') + ']';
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
      return failedGeneration(state, 'no-publication');
    const validOutput = (output: unknown): output is typeof SummaryOutput.Type => outputIs(output) &&
      validCitations(output, allowedCitations) && Buffer.byteLength(JSON.stringify(output)) <= outputBytes;
    const dispatchKey = workflow === undefined ? key : stepKey(interval, stepIndex);
    const dispatch = workflow === undefined ? reservation : { status: 'summary-step', interval, index: stepIndex } as const;
    if (workflow !== undefined && previousStep == null) {
      const claimed = yield* Effect.gen(function* () {
        const current = yield* loadRecord(key);
        const step = yield* loadStep(interval, stepIndex);
        if (current.revision !== step.revision) return yield* new FeatureProjectStorageError({ reason: 'conflict' });
        if (step.value !== null || current.value?.status !== 'reserved' || current.value.interval !== interval ||
            current.value.workflow?.current !== stepIndex || !sameWorkspace(workspace, yield* workspaceFor(scope))) return false;
        const claim = yield* writer.commit(hostedSummaryCollection.localId, {
          mutationId: `reserve-step-${interval}-${stepIndex}`, expectedRevision: step.revision,
          changes: [{ type: 'put', key: dispatchKey, value: dispatch }],
        });
        return !claim.replayed;
      }).pipe(retryStorageConflict);
      if (!claimed) return unchanged;
    }
    const request = {
      modelSelection: selection, purpose: 'tracedecay.thread-summary', timeoutMs,
      prompt, output: SummaryOutput,
    };
    const outcome = recoveredOutput !== undefined ? Result.succeed(recoveredOutput) : yield* Effect.gen(function* () {
      if (!sameWorkspace(workspace, yield* workspaceFor(scope))) return null;
      return yield* (provider && providerGeneration
        ? providerGeneration.generate({ ...request, modelSelection: provider })
        : generation.generate({ ...request, policy, maxOutputTokens: outputLimit })).pipe(Effect.result);
    });
    const completion = outcome === null || (Result.isFailure(outcome) &&
      ['invalid-input', 'unsupported'].includes(outcome.failure.code)) ? 'not-dispatched' :
      Result.isSuccess(outcome) || outcome.failure.code === 'invalid-output' ? 'completed' : undefined;
    if (completion !== undefined && recoveredOutput === undefined) {
      const output = outcome !== null && Result.isSuccess(outcome) && validOutput(outcome.success) ? outcome.success : undefined;
      const recorded = yield* Effect.gen(function* () {
        const latest = workflow === undefined ? yield* loadRecord(key) : yield* loadStep(interval, stepIndex);
        if (latest.value?.status !== dispatch.status || latest.value.interval !== interval) return false;
        yield* writer.commit(hostedSummaryCollection.localId, {
          mutationId: completion + '-' + interval + (workflow ? '-' + stepIndex : ''), expectedRevision: latest.revision,
          changes: [{ type: 'put', key: dispatchKey, value: { ...dispatch, outcome: completion,
            ...(output === undefined ? {} : { output }),
          } }],
        });
        return true;
      }).pipe(retryStorageConflict);
      if (!recorded) return unchanged;
    }
    if (outcome === null) return unchanged;
    if (completion === 'not-dispatched') return generatorUnavailable;
    if (completion === undefined) return failedGeneration(state, 'interrupted');
    if (Result.isFailure(outcome) || !validOutput(outcome.success))
      return failedGeneration(state, 'no-publication');
    const generated = outcome.success;

    let refreshed = yield* workspaceFor(scope);
    if (!sameWorkspace(workspace, refreshed)) {
      if (checkoutKey(refreshed) !== checkout) return unchanged;
      // T3 forbids new jobs after late thread revalidation. A continuation must retry
      // under a fresh task snapshot, recovering this saved output without another send.
      if (workflow && stepIndex < nodes.length - 1) return yield* new FeatureEvidenceError({ reason: 'stale' });
      // A new turn can start while the generator is running. T3 must pin a new
      // revision before we read the entire source interval again.
      if (checkoutKey(refreshed) !== checkout || !beginThreadRevalidation || !(yield* beginThreadRevalidation))
        return unchanged;
      refreshed = yield* workspaceFor(scope);
      if (checkoutKey(refreshed) !== checkout) return unchanged;
    }
    const fresh = yield* readRunSources(refreshed, run.id, configuration.includeTools);
    if (fresh === null || fresh.run.ordinal !== run.ordinal || fresh.run.completedAt === null ||
        DateTime.toEpochMillis(fresh.run.completedAt) !== completedAt ||
        DateTime.toEpochMillis(fresh.run.requestedAt) !== DateTime.toEpochMillis(run.requestedAt) ||
        intervalKey(scope, checkout, fresh.sources.map(({ citation }) => citation), optIn) !== interval) return unchanged;
    const latest = yield* loadRecord(key);
    if (latest.value?.status !== 'reserved' || latest.value.interval !== interval ||
        (workflow && latest.value.workflow?.current !== stepIndex) ||
        latest.revision < reserved.revision || !sameWorkspace(refreshed, yield* workspaceFor(scope))) return unchanged;
    if (workflow && stepIndex < nodes.length - 1) {
      const next = stepIndex + 1;
      const { generationIssue: _issue, ...continuing } = state;
      return {
        ...emptyPlan(continuing),
        projectWrites: [{
          collectionId: hostedSummaryCollection.localId, mutationId: `continue-${interval}-${next}`,
          expectedRevision: latest.revision,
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
    const { workflow: _workflow, ...lineage } = reservation;
    const result = { ...lineage, status: 'published', statements: generated.statements } as const;
    const revision = publicationRevision(result);
    const publication = { ...result, revision };
    if (!storageValueIs(publication)) return yield* storageReadError();
    // LIVE fences the original task, its domain snapshot (including opt-in), and thread core
    // revision. This collection CAS and the pointer settle atomically with those checks.
    const previousPublications = state.publication === undefined ? [] : [state.publication, ...(state.previousPublications ?? [])];
    return {
      ...emptyPlan({
        configuration, enabledSince, ...(optInRevision === undefined ? {} : { optInRevision }),
        tracksLatestAttempt: true,
        publication: { runId: run.id, ordinal: run.ordinal, revision },
        previousPublications: previousPublications.slice(0, maxHistoryPrevious),
      }, { revision }),
      projectWrites: [{
        collectionId: hostedSummaryCollection.localId,
        mutationId: 'publish-' + revision, expectedRevision: latest.revision,
        changes: [
          { type: 'put', key, value: publication },
          ...(workflow ? nodes.map((_, index) => ({ type: 'delete' as const, key: stepKey(interval, index) })) : []),
        ],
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
        !!command.multiStep === !!previous.multiStep &&
        sameGenerationConsent(command.modelSelection, configuredModel(previous))) {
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

const readGenerationIssue = Effect.fn('TraceDecay.summaryGenerationIssue')(function* (read: SummaryRead) {
  const { scope, workspace, domain, modelSelection, latest } = read;
  const checkout = checkoutKey(workspace);
  const eligible = (value: RecordValue): value is Reserved => value.status === 'reserved' &&
    scopeKey(value.scope) === scopeKey(scope) && value.checkout === checkout &&
    value.ordinal > (domain.publication?.ordinal ?? -1) && sameGenerationConsent(modelSelection, value.modelSelection) &&
    (intervalKey(scope, checkout, value.sources, optInKey(domain)) === value.interval ||
      (domain.optInRevision === undefined && intervalKey(scope, checkout, value.sources) === value.interval));
  const issue = Effect.fn('TraceDecay.summaryAttemptIssue')(function* (value: Reserved) {
    if (value.workflow) {
      const step = (yield* loadStep(value.interval, value.workflow.current)).value;
      if (step === null) return domain.generationIssue;
      const node = value.workflow.nodes[value.workflow.current];
      if (step.outcome === 'completed' && step.output && node &&
          validCitations(step.output, value.sources.slice(node.start, node.end)) &&
          Buffer.byteLength(JSON.stringify(step.output)) <= workflowOutputBytes(value.workflow.promptLimit)) return undefined;
      return step.outcome === 'not-dispatched' ? domain.generationIssue :
        step.outcome === 'completed' ? 'no-publication' as const : 'interrupted' as const;
    }
    return value.outcome === 'not-dispatched' ? domain.generationIssue :
      value.outcome === 'completed' ? 'no-publication' as const : 'interrupted' as const;
  });
  if (latest.record !== null) {
    const { runId } = yield* decodeLatest(latest.record.value).pipe(Effect.mapError(storageReadError));
    const { value } = yield* loadRecord(runKey(scope, runId));
    return value?.runId === runId && eligible(value) ? yield* issue(value) : domain.generationIssue;
  }
  if (domain.tracksLatestAttempt) return domain.generationIssue;

  const candidate = yield* findLegacyReservation(eligible);
  return candidate ? domain.generationIssue ?? (yield* issue(candidate)) : domain.generationIssue;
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
  const validInterval = intervalKey(scope, value.checkout, value.sources, optInKey(domain)) === value.interval;
  if (domain.optInRevision !== undefined) return validInterval ? value : null;
  // An unbound interval can also match a withdrawn opt-in. Require a live pointer even
  // when a later writer included enabledSince in the digest.
  return pointer !== undefined &&
    (validInterval || intervalKey(scope, value.checkout, value.sources) === value.interval) ? value : null;
});

export const validateHostedPublication = Effect.fn('TraceDecay.validateHostedPublication')(function* (
  read: SummaryRead, value: Published,
) {
  const current = yield* readRunSources(read.workspace, value.runId,
    read.domain.configuration.enabled && read.domain.configuration.includeTools);
  if (current === null || current.run.ordinal !== value.ordinal || current.run.completedAt === null ||
      DateTime.toEpochMillis(current.run.requestedAt) < read.enabledAt ||
      DateTime.toEpochMillis(current.run.completedAt) <= read.enabledAt || current.sources.length !== value.sources.length ||
      value.sources.some((citation, index) => citation.key !== current.sources[index]?.citation.key ||
        citation.key !== citationKey(citation))) return staleRead;
  return { state: 'ready', summary: value, sources: current.sources, hasOtherItems: current.hasOtherItems } as const;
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
  const includeTools = read.domain.configuration.enabled && read.domain.configuration.includeTools === true;
  const multiStep = read.domain.configuration.enabled && read.domain.configuration.multiStep === true;
  const generationIssue = requestedRevision === undefined ? yield* readGenerationIssue(read) : undefined;
  const issue = generationIssue ? { generationIssue } : {};
  if (!publication) return { state: 'empty', modelSelection, includeTools, multiStep, ...issue } as const;
  const stale = { state: 'stale', modelSelection, includeTools, multiStep, ...issue } as const;
  if (requestedRevision !== undefined && requestedRevision !== publication.revision) return stale;
  const value = yield* loadHostedPublication(read, publication.runId, publication);
  if (value === null) return stale;
  const result = yield* validateHostedPublication(read, value);
  if (result.state !== 'ready' || !(yield* hostedSummaryReadCurrent(read, invocation))) return stale;
  return { ...result, includeTools, multiStep, ...issue };
});

export function summaryExcerpt(text: string, end: number) {
  const split = end < text.length && (text.codePointAt(end - 1) ?? 0) > 0xffff;
  return text.slice(0, split ? end - 1 : end);
}

export const hostedSummaryReader = implementFeatureOperation(readHostedSummary, () => readActive().pipe(
  Effect.map(result => result.state === 'ready' ? {
    state: 'ready', summary: result.summary, includeTools: result.includeTools, multiStep: result.multiStep,
    ...(result.generationIssue && { generationIssue: result.generationIssue }),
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
