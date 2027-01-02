import { summaryPrompt, summaryRetry, validSummary } from '../automation/summaryPolicy.ts';
import type { PluginOperationScope, RunId } from '@t3tools/contracts';
import {
  defineFeatureTask, FeatureTaskContext, implementFeatureDomainCommand, implementFeatureProjectCommand,
  type FeatureDomainImplementation, type FeatureDomainPlan, type FeatureProjectDecisionInput, type FeatureProjectPlan, type FeatureStoredRecord, type FeatureTaskRequest,
} from '@t3tools/plugin-api/feature-domain';
import { FeatureEvidence, FeatureEvidenceError } from '@t3tools/plugin-api/feature-evidence';
import { FeatureFinalizationInput } from '@t3tools/plugin-api/feature-finalization';
import { FeatureGenerationError } from '@t3tools/plugin-api/feature-generation';
import {
  FeatureProjectStorage, FeatureProjectStorageError, FeatureProjectStorageWriter,
  type FeatureProjectCollectionImplementation, type FeatureProjectStorageCommit,
} from '@t3tools/plugin-api/feature-project-storage';
import * as Clock from 'effect/Clock';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import * as SchemaTransformation from 'effect/SchemaTransformation';
import * as Semaphore from 'effect/Semaphore';
import { runHostedAutomationGeneration } from '../automation/hostedGeneration.ts';
import { jsonDigest } from '../core/digest.ts';
import { sameProviderChoice } from '../generationModel.ts';
import { readRunSources, readSummaryRun, scopeKey, threadActivity, workspaceFor } from './turnEvidence.ts';
import { halveSummarySources, promptMessage, selectSummarySources, summaryExcerpt } from './turnSelection.ts';
import { readCited } from './projectEvidence.ts';
import { afterRefusal } from './summaryRefusal.ts';
import {
  conversationSummariesScreen, deleteProjectSummaries, prepareProjectSummary, ProjectSummaryChange,
  projectSummaryCollection, projectSummaryDomain, projectSummaryFinalization, ProjectSummaryRecord, saveConversationSummaries, SummaryCleanupIds,
  ProjectSummarySettings, ProjectSummaryState, ProjectSummaryUsage, setProjectSummaries, type StopReason, SummaryId, SummaryOutput,
  summarizeEarlierTurns, writeProjectSummary,
} from './projectDefinition.ts';
import { afterSkip, reviewHolds, sameSave, sentUnder, turnWaits, wasSent } from './summaryAccounting.ts';

type Settings = typeof ProjectSummarySettings.Type;
type Usage = typeof ProjectSummaryUsage.Type;
type Record = typeof ProjectSummaryRecord.Type;
type State = typeof ProjectSummaryState.Type;
type Stop = typeof StopReason.Type;
const collectionId = projectSummaryCollection.localId;
const settingsKey = 'settings';
const usageKey = 'usage';
export const summaryPrefix = 'summary/';
export const summaryId = (scope: PluginOperationScope, runId: string) => jsonDigest([scopeKey(scope), runId]);
const summaryKey = (id: string) => summaryPrefix + id;

/**
 * The most message text one request carries. A task has 30 seconds. A local model may need about 4 to
 * start and 8 to read 8,000 bytes (some 2,300 tokens at 300 a second). The four short statements asked
 * for are about 350 tokens, or 12 seconds at 30 a second. That leaves a few seconds to spare.
 */
export const maxInputBytes = 8_000;
const savingMs = 1_500;
const hourMs = 3_600_000;
const keptDurations = 50;
const maxWaiting = 32;
const maxCommits = 8;
/** A task that failed for good leaves its mark behind. After this long, its turn counts as waiting without a task. */
const queuedMs = 600_000;

const decodeSettings = Schema.decodeUnknownOption(ProjectSummarySettings);
const decodeUsage = Schema.decodeUnknownOption(ProjectSummaryUsage);
export const decodeSummary = Schema.decodeUnknownOption(ProjectSummaryRecord);
const stateIs = Schema.is(ProjectSummaryState);
const noneWaiting: State = { waiting: [] };
const noUsage: Usage = { sent: [], took: [], failedInRow: 0, skipped: 0 };

export const projectSummaryStorage = {
  // T3 fails a whole page if this schema rejects one record. The readers decode each record they use.
  declaration: projectSummaryCollection, schema: Schema.Json, migrations: [],
} satisfies FeatureProjectCollectionImplementation;

const settingsOf = (row: FeatureStoredRecord | undefined) => Option.getOrUndefined(decodeSettings(row?.record?.value));
export const readProjectSettingsSnapshot = Effect.fn('TraceDecay.projectSummarySettings')(function* () {
  const { record, revision } = yield* (yield* FeatureProjectStorage).read(collectionId, settingsKey);
  return { revision, settings: Option.getOrUndefined(decodeSettings(record?.value)) };
});
/** Undefined until the user first turns summaries on, or when the record cannot be read. */
export const readProjectSettings = () => Effect.map(readProjectSettingsSnapshot(), ({ settings }) => settings);
export const readProjectUsage = Effect.fn('TraceDecay.projectSummaryUsage')(function* () {
  const { record } = yield* (yield* FeatureProjectStorage).read(collectionId, usageKey);
  return Option.getOrElse(decodeUsage(record?.value), () => noUsage);
});
export const sentLastHour = ({ sent }: Usage, now: number) => sent.filter(at => at > now - hourMs).length;
const runs = (settings: Settings | undefined): settings is Settings => !!settings?.enabled && !settings.stopped;

interface Rows { readonly record: Record | undefined; readonly usage: Usage; readonly settings: Settings | undefined }
type Change = { readonly record?: Record | null; readonly usage?: Usage; readonly settings?: Settings };
/** Changes one summary, the usage and the settings together. The change is worked out again if another thread
 * wrote first. False means that `change` declined. */
const commit = Effect.fn('TraceDecay.commitProjectSummary')(function* (id: string, mutationId: string, change: (rows: Rows) => Change | undefined) {
  const storage = yield* FeatureProjectStorage;
  const writer = yield* FeatureProjectStorageWriter;
  for (let attempt = 0; attempt < maxCommits; attempt++) {
    const rows = [];
    for (const key of [summaryKey(id), usageKey, settingsKey]) rows.push(yield* storage.read(collectionId, key));
    const [record, usage, settings] = rows.map(row => row.record?.value);
    const { revision: expectedRevision } = rows[0]!;
    if (rows.some(row => row.revision !== expectedRevision)) continue;
    const next = change({ record: Option.getOrUndefined(decodeSummary(record)),
      usage: Option.getOrElse(decodeUsage(usage), () => noUsage), settings: Option.getOrUndefined(decodeSettings(settings)) });
    if (!next) return false;
    const changes: FeatureProjectStorageCommit['changes'][number][] = [];
    if (next.record === null) changes.push({ type: 'delete', key: summaryKey(id) });
    else if (next.record) changes.push({ type: 'put', key: summaryKey(id), value: next.record });
    if (next.usage) changes.push({ type: 'put', key: usageKey, value: next.usage });
    if (next.settings) changes.push({ type: 'put', key: settingsKey, value: next.settings });
    const [first, ...others] = changes;
    if (!first) return true;
    const saved = yield* writer.commit(collectionId, { mutationId, expectedRevision, changes: [first, ...others] }).pipe(
      Effect.as(true), Effect.catchIf(error => error.reason === 'conflict', () => Effect.succeed(false)));
    if (saved) return true;
  }
  return yield* new FeatureProjectStorageError({ reason: 'conflict' });
});

// The host can admit two generation tasks across threads. Project summaries share one model slot.
const modelSlot = Semaphore.makeUnsafe(1);

const plan = (state: State, jobs: readonly FeatureTaskRequest[] = []): FeatureDomainPlan => ({ state, events: [], intents: [], jobs, result: null });
const without = ({ waiting }: State, id: string): State => ({ waiting: waiting.filter(other => other.id !== id) });
const queued = (state: State, id: string, now: number): State => ({ waiting: [...without(state, id).waiting, { id, queuedAt: now }].slice(-maxWaiting) });
const held = ({ waiting }: State, id: string): State => ({ waiting: waiting.map(other => other.id === id ? { id } : other) });
/** Whether a task is still on its way to send this one. */
export const isQueued = ({ queuedAt }: State['waiting'][number], now: number) => queuedAt !== undefined && now - queuedAt < queuedMs;
const taskKey = (prefix: string, ...cause: readonly unknown[]) => prefix + jsonDigest(cause);
const prepareJob = (run: { readonly runId: RunId; readonly completedAt: string }, optIn: number, cause: unknown): FeatureTaskRequest => ({
  localId: prepareProjectSummary.localId, version: prepareProjectSummary.version,
  key: taskKey('earlier-', run.runId, cause), serializationKey: projectSummaryFinalization.serializationKey,
  payload: { phase: 'terminal', status: 'completed', runId: run.runId, completedAt: run.completedAt, checkpointId: null,
    resultText: '', resultTruncated: false, resultOmitted: true, earlier: optIn },
});
/** T3 allows one model request for each task, so every further try needs a task of its own. */
const writeJob = (id: string, cause: unknown, again?: true): FeatureTaskRequest => ({
  localId: writeProjectSummary.localId, version: writeProjectSummary.version,
  key: taskKey('write-', id, cause), serializationKey: projectSummaryFinalization.serializationKey, payload: { id, ...(again && { again }) },
});
const stale = () => new FeatureEvidenceError({ reason: 'stale' });
const taskErrors = Schema.Union([FeatureEvidenceError, FeatureProjectStorageError, FeatureGenerationError]);

/** T3 claims this task after the previous result commits. Check consent before reading the thread. */
const withSummarySettings = <E, R>(subject: string, task: (state: State, settings: Settings) => Effect.Effect<FeatureDomainPlan, E, R>) => Effect.gen(function* () {
  const { snapshot } = yield* FeatureTaskContext;
  const state = stateIs(snapshot.state) ? snapshot.state : noneWaiting;
  return yield* readProjectSettings().pipe(
    Effect.flatMap(settings => runs(settings) ? task(state, settings) : Effect.succeed(plan(held(state, subject)))),
    // An archived or deleted thread has nothing to summarize.
    Effect.catchIf(error => error instanceof FeatureEvidenceError && error.reason === 'invalid-scope', () => Effect.succeed(plan(state))));
});

/** Chooses the messages of a finished turn. The request gets a task of its own, with nearly all of its 30 seconds. */
const prepareTurn = defineFeatureTask({
  ...prepareProjectSummary, error: taskErrors,
  payload: Schema.Struct({ ...FeatureFinalizationInput.fields, earlier: Schema.optionalKey(Schema.Int) }),
  run: ({ runId, completedAt, earlier }) => withSummarySettings(runId, Effect.fn('TraceDecay.prepareProjectSummary')(function* (state, settings) {
    const { claim } = yield* FeatureTaskContext;
    const id = summaryId(claim.scope, runId);
    const { optIn, modelSelection } = settings;
    // The user asked for this earlier turn under another choice.
    if (earlier !== undefined && earlier !== optIn) return plan(state);
    const workspace = yield* workspaceFor(claim.scope);
    const run = yield* readSummaryRun(workspace, runId);
    if (run.status !== 'completed' || run.completedAt === null || DateTime.toEpochMillis(run.completedAt) !== Date.parse(completedAt) ||
        (earlier === undefined && DateTime.toEpochMillis(run.requestedAt) < Date.parse(settings.since))) return plan(state);
    const evidence = yield* readRunSources(workspace, run).pipe(
      // More rows or text than one turn may have will not change. The other two may pass.
      Effect.catchIf(({ reason }) => reason === 'invalid-input', () => Effect.succeed(null)),
      Effect.catchIf(({ reason }) => reason === 'not-found' || reason === 'internal', () => Effect.succeed('unreadable' as const)));
    const now = yield* Clock.currentTimeMillis;
    const turn = { threadId: claim.scope.threadId, runId, ordinal: run.ordinal, completedAt: DateTime.formatIso(run.completedAt), optIn };
    const chosen = (): Record => {
      if (evidence === 'unreadable') return { ...turn, status: 'unreadable', triedAt: now };
      const selected = evidence && selectSummarySources(evidence.sources, maxInputBytes);
      if (!selected) return { ...turn, status: 'ineligible' };
      const [first, ...rest] = selected;
      const leftOut = evidence.leftOut + evidence.sources.length - selected.length;
      return { ...turn, status: 'prepared', ...(leftOut && { leftOut }), modelSelection, sources: [first.citation, ...rest.map(source => source.citation)] };
    };
    const record = chosen();
    let ready = false;
    yield* commit(id, taskKey('prepare-', claim.taskId, claim.attempt), ({ record: saved }) => {
      ready = saved?.status === 'prepared' && saved.optIn === optIn;
      // A finished turn is never paid for twice. Asking for earlier turns tries a skipped one again.
      if (ready || saved?.status === 'published' || (saved?.status === 'skipped' && earlier === undefined)) return undefined;
      ready = record.status === 'prepared';
      return { record };
    });
    return ready ? plan(queued(state, id, now), [writeJob(id, claim.taskId)]) : plan(state);
  })),
});

/** The model cites messages by number. It would spend most of a short answer on their digests. */
const answerFor = (keys: readonly string[]) => Schema.Struct({
  statements: Schema.Array(Schema.Struct({
    text: Schema.String,
    sources: Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: keys.length }))),
  })),
}).pipe(Schema.decodeTo(SummaryOutput, SchemaTransformation.transform({
  decode: ({ statements }): typeof SummaryOutput.Encoded => ({ statements: statements.slice(0, 8).map(({ text, sources }) => ({
    text: summaryExcerpt(text.trim(), 600).trimEnd(),
    sourceKeys: [...new Set(sources)].map(number => keys[number - 1]!),
  })) }),
  encode: ({ statements }) => ({ statements: statements.map(({ text, sourceKeys }) => ({
    text, sources: sourceKeys.map(key => keys.indexOf(key) + 1),
  })) }),
})));

const writeTurn = defineFeatureTask({
  ...writeProjectSummary, error: taskErrors,
  payload: Schema.Struct({ id: SummaryId, again: Schema.optionalKey(Schema.Literal(true)) }),
  run: Effect.fn('TraceDecay.writeProjectSummary')(function* ({ id, again }) {
    const startedAt = yield* Clock.currentTimeMillis;
    const { claim } = yield* FeatureTaskContext;
    const mutation = (purpose: string) => taskKey(purpose, claim.taskId, claim.attempt);
    const lastAttempt = claim.attempt >= writeProjectSummary.maxAttempts;
    return yield* withSummarySettings(id, Effect.fnUntraced(function* (state, settings) {
      const { optIn, modelSelection } = settings;
      const done = without(state, id);
      /** Nothing was sent. The turn waits until this thread completes another one or the user starts it. */
      const wait = plan(held(state, id));
      let sentAt = 0;
      let requestSettings: Pick<Settings, 'changedAt' | 'savedBy'> | undefined;
      let halt: Stop | undefined;
      const now = yield* Clock.currentTimeMillis;
      const took = (usage: Usage, at: number) => sentAt ? [...usage.took, at - sentAt].slice(-keptDurations) : usage.took;
      const currentChoice = (choice: Settings | undefined) => sameSave(choice, requestSettings, optIn);
      const halted = (rows: Rows, reason: Stop | undefined, at: number) => reason && currentChoice(rows.settings) && runs(rows.settings)
        ? { settings: { ...rows.settings, stopped: { reason, at: DateTime.formatIso(DateTime.makeUnsafe(at)) } } } : {};
      const stop = Effect.fnUntraced(function* (reason: Stop) {
        const at = yield* Clock.currentTimeMillis;
        yield* commit(id, mutation('stop-'), rows => {
          // This task's own mark goes with the request that T3 refused, so the turn can still be sent later.
          const { sentBy, sentSettings: _settings, ...unsent } = rows.record?.status === 'prepared' ? rows.record : { sentBy: undefined };
          return { ...(sentBy === claim.taskId && 'status' in unsent && { record: unsent }), usage: { ...rows.usage, took: took(rows.usage, at) }, ...halted(rows, reason, at) };
        });
        return wait;
      });
      /** The turn stays without a summary. Repeated failures of the model stop everything. */
      const skip = Effect.fnUntraced(function* (reason: Extract<Record, { status: 'skipped' }>['reason'], options: { readonly stop?: Stop; readonly inRow?: Stop } = {}) {
        const at = yield* Clock.currentTimeMillis;
        yield* commit(id, mutation('skip-'), rows => {
          if (rows.record?.status !== 'prepared') return undefined;
          const { sentBy: _sent, sentSettings: _settings, halved: _halved, leftOut: _leftOut, ...record } = rows.record;
          const inRow = currentChoice(rows.settings) ? options.inRow : undefined;
          const { failedInRow, halts } = afterSkip(rows.usage.failedInRow, inRow !== undefined);
          halt = options.stop ?? (halts ? inRow : undefined);
          return { record: { ...record, status: 'skipped', reason, triedAt: at },
            usage: { ...rows.usage, took: took(rows.usage, at), failedInRow, skipped: rows.usage.skipped + 1 }, ...halted(rows, halt, at) };
        });
        return halt ? plan(done) : next();
      });
      /** One waiting turn without a task may follow, and only after a request. */
      const next = () => {
        const other = done.waiting.filter(turn => !isQueued(turn, now)).at(-1);
        return other ? plan(queued(done, other.id, now), [writeJob(other.id, claim.taskId)]) : plan(done);
      };
      const once = (again?: true) => plan(queued(state, id, now), [writeJob(id, claim.taskId, again)]);

      const storage = yield* FeatureProjectStorage;
      const record = Option.getOrUndefined(decodeSummary((yield* storage.read(collectionId, summaryKey(id))).record?.value));
      if (!turnWaits(record, optIn)) return plan(done);
      // An earlier attempt sent this request and its answer never arrived. It may have been charged.
      requestSettings = sentUnder(record, settings);
      if (wasSent(record)) return yield* skip('no-answer', { inRow: 'model-failed' });
      if (sentLastHour(yield* readProjectUsage(), now) >= settings.hourlyLimit) return wait;

      const workspace = yield* workspaceFor(claim.scope);
      // T3 refuses a request while the thread is being written to.
      if ((yield* threadActivity(workspace)) === 'working') return wait;
      const texts = (yield* readCited(yield* FeatureEvidence, workspace.revision, [record]))[0];
      if (!texts) {
        yield* commit(id, mutation('changed-'), () => ({ record: null }));
        return plan(done);
      }
      const sources = record.sources.map((citation, index) => ({ citation, text: texts[index]!.text }));
      const prompt = summaryPrompt(sources.map((source, index) => promptMessage(source, index + 1)), 'numbers', record.leftOut);
      const keys = record.sources.map(({ key }) => key);
      const binding = jsonDigest([id, optIn, prompt]);
      // T3 itself rechecks the thread before it sends. Only the project's switch is unknown to it.
      const readBinding = readProjectSettings().pipe(
        Effect.map(current => runs(current) && current.optIn === optIn ? binding : null),
        Effect.mapError(() => new FeatureGenerationError({ code: 'stale', retryable: false })));
      const reserve = Effect.gen(function* () {
        const at = yield* Clock.currentTimeMillis;
        let sentSettings: Pick<Settings, 'changedAt' | 'savedBy'> | undefined;
        const reserved = yield* commit(id, mutation('send-'), ({ record: saved, usage, settings: current }) => {
          if (saved?.status !== 'prepared' || wasSent(saved) || !runs(current) || current.optIn !== optIn ||
            sentLastHour(usage, at) >= current.hourlyLimit) return undefined;
          sentSettings = { changedAt: current.changedAt, ...(current.savedBy !== undefined && { savedBy: current.savedBy }) };
          return { record: { ...saved, sentBy: claim.taskId, sentSettings }, usage: { ...usage, sent: [...usage.sent.filter(time => time > at - hourMs), at] } };
        });
        if (reserved) {
          sentAt = at;
          requestSettings = sentSettings;
        }
        return reserved;
      });
      const checkpoint = Effect.fnUntraced(function* ({ statements }: typeof SummaryOutput.Type) {
        const at = yield* Clock.currentTimeMillis;
        yield* commit(id, mutation('publish-'), ({ record: saved, usage }) => {
          if (saved?.status !== 'prepared' || saved.sentBy !== claim.taskId) return undefined;
          const { sentBy: _sent, sentSettings: _settings, halved: _halved, leftOut: _leftOut, ...rest } = saved;
          return { record: { ...rest, status: 'published', statements }, usage: { ...usage, took: took(usage, at), failedInRow: 0 } };
        });
      });
      const elapsed = (yield* Clock.currentTimeMillis) - startedAt;
      const outcome = yield* runHostedAutomationGeneration({
        route: 'provider', binding, readBinding, reserve, checkpoint, receipt: { state: 'ready' },
        accepts: ({ statements }) => statements.every(row => validSummary(row.text, row.sourceKeys, keys, 'subset')),
        request: { purpose: 'tracedecay.project-summary', prompt, output: answerFor(keys),
          modelSelection, timeoutMs: Math.max(1, writeProjectSummary.timeoutMs - savingMs - elapsed) },
      });

      if (outcome.state === 'ready' || (outcome.state === 'stale' && outcome.dispatched)) return next();
      if (outcome.state === 'invalid-output') return yield* skip('bad-answer', { inRow: 'bad-answers' });
      if (outcome.state === 'unavailable') {
        if (outcome.code !== 'unavailable') return yield* stop('request-refused');
        // Just after a start, T3 may still be connecting to this provider.
        if (outcome.retryable && !lastAttempt) return yield* new FeatureGenerationError({ code: 'unavailable', retryable: true });
        return yield* stop('provider-unavailable');
      }
      const code = 'code' in outcome ? outcome.code : undefined;
      if (code === 'model-not-listed' || code === 'provider-changed' || code === 'provider') {
        const reason = code === 'provider' ? 'request-refused' : code;
        return yield* outcome.state === 'uncertain' && !outcome.notSent ? skip('failed', { stop: reason }) : stop(reason);
      }
      if (code === 'background-off' || code === 'daily-limit') {
        const reason = code === 'daily-limit' ? code : 'model-use-off';
        // Only T3 can say that a refused request had not already been sent once.
        return yield* outcome.state === 'uncertain' && !outcome.notSent ? skip('no-answer', { stop: reason }) : stop(reason);
      }
      if (code === 'deadline') {
        // T3's limit also covers the provider's start. Less text does not make that faster, and nothing was paid for.
        const unsent = !sentAt || ('notSent' in outcome && outcome.notSent === true);
        if (unsent) sentAt = 0;
        const retry = summaryRetry({ sent: unsent ? 'no' : 'yes', code, retryable: true, canReduce: true, retried: unsent ? again : record.halved });
        const selected = retry === 'reduce' ? halveSummarySources(sources) : sources;
        // A short turn can already fit the reduced budget. Its citation keys include the exact ranges sent.
        if (retry === 'stop' || (retry === 'reduce' && selected.length === keys.length &&
          selected.every(({ citation }, index) => citation.key === keys[index]))) {
          return yield* skip('too-slow', { inRow: 'too-slow' });
        }
        const [first, ...others] = selected.map(({ citation }) => citation);
        const leftOut = (record.leftOut ?? 0) + sources.length - others.length - 1;
        const at = yield* Clock.currentTimeMillis;
        yield* commit(id, mutation('halve-'), ({ record: saved, usage }) => {
          if (saved?.status !== 'prepared' || !first) return undefined;
          const { sentBy: _sent, sentSettings: _settings, ...rest } = saved;
          return retry === 'retry' ? { record: rest } : { record: { ...rest, halved: true, ...(leftOut && { leftOut }), sources: [first, ...others] }, usage: { ...usage, took: took(usage, at) } };
        });
        return once(retry === 'retry' || undefined);
      }
      const after = afterRefusal(outcome, { reserved: sentAt > 0, again: again === true, lastAttempt });
      if (after.kind === 'stop') return yield* stop('model-failed');
      if (after.kind === 'failed') return yield* skip('failed', { stop: 'model-failed' });
      if (after.kind === 'no-answer') return yield* skip('no-answer');
      yield* commit(id, mutation('unsend-'), ({ record: saved, usage }) => {
        if (saved?.status !== 'prepared' || saved.sentBy !== claim.taskId) return undefined;
        const { sentBy: _sent, sentSettings: _settings, ...rest } = saved;
        const counted = after.refund ? usage.sent.indexOf(sentAt) : -1;
        return { record: rest, ...(counted >= 0 && { usage: { ...usage, sent: usage.sent.filter((_, index) => index !== counted) } }) };
      });
      if (after.next === 'again') return once(true);
      return after.next === 'wait' ? wait : yield* stale();
    })).pipe(modelSlot.withPermits(1));
  }),
});

const keys = (...names: readonly string[]) => names.map(key => ({ collectionId, key }));
const settingsPlan = (
  { command, records, logicalTime, allocatedIds }: FeatureProjectDecisionInput<typeof ProjectSummaryChange.Type>,
  result: FeatureProjectPlan['result'],
): Result.Result<FeatureProjectPlan, { message: string }> => {
  const [row, usageRow] = records ?? [];
  const previous = settingsOf(row);
  // T3 replans on any collection conflict. Only another settings save invalidates the reviewed choice.
  if (!reviewHolds(command.expectedSavedBy, previous?.savedBy ?? null)) {
    return Result.fail({ message: 'Summary settings changed. Review the current settings and try again.' });
  }
  const savedBy = allocatedIds[0]!;
  const save = (settings: Settings) => Result.succeed<FeatureProjectPlan>({ result, projectWrites: [{
    collectionId, mutationId: 'set-project-summaries', expectedRevision: row?.revision ?? 0,
    changes: [{ type: 'put', key: settingsKey, value: settings }, { type: 'put', key: usageKey,
      value: { ...Option.getOrElse(decodeUsage(usageRow?.record?.value), () => noUsage), failedInRow: 0 } }],
  }] });
  if (!command.enabled) {
    if (!previous) return Result.succeed({ result });
    const { stopped: _stopped, ...rest } = previous;
    return save({ ...rest, enabled: false, changedAt: logicalTime, savedBy });
  }
  const { modelSelection, hourlyLimit } = command;
  // The same model goes on with the turns that wait. Anything else starts with new turns only.
  const goesOn = previous?.enabled && sameProviderChoice(previous.modelSelection, modelSelection);
  return save({ enabled: true, modelSelection, hourlyLimit, changedAt: logicalTime, savedBy,
    ...(goesOn ? { since: previous.since, optIn: previous.optIn } : { since: logicalTime, optIn: (row?.revision ?? 0) + 1 }) });
};

const decodeScreenChange = Schema.decodeUnknownOption(Schema.fromJsonString(ProjectSummaryChange));
const decodeCleanupIds = Schema.decodeUnknownOption(SummaryCleanupIds);
const cleanupIds = ({ ids }: typeof deleteProjectSummaries.input.Type['parameters']) =>
  typeof ids === 'string' ? Option.getOrUndefined(decodeCleanupIds(ids.split(','))) : undefined;
const screenMatchesProject = ({ command, scope }: FeatureProjectDecisionInput<typeof saveConversationSummaries.input.Type>) =>
  command.screenId === conversationSummariesScreen.localId && command.parameters.projectId === scope.projectId;
const wrongScreen = { message: 'Open Conversation summaries for this project and try again.' };
const readSettingsRows = { reads: () => keys(settingsKey, usageKey) };
export const projectSummaries = {
  declaration: projectSummaryDomain, state: ProjectSummaryState, initialState: noneWaiting, events: [], tasks: [prepareTurn, writeTurn],
  commands: [
    implementFeatureProjectCommand(setProjectSummaries, input =>
      settingsPlan(input, { enabled: input.command.enabled }), undefined, readSettingsRows),
    implementFeatureProjectCommand(saveConversationSummaries, input => {
      if (!screenMatchesProject(input)) return Result.fail(wrongScreen);
      const command = Option.getOrUndefined(decodeScreenChange(input.command.parameters.change));
      if (command === undefined) return Result.fail({ message: 'Review your model and hourly limit and try again.' });
      return settingsPlan({ ...input, command }, {
        message: command.enabled ? 'Summary settings saved.' : 'Summaries paused.',
      });
    }, undefined, readSettingsRows),
    implementFeatureProjectCommand(deleteProjectSummaries, input => {
      if (!screenMatchesProject(input)) return Result.fail(wrongScreen);
      const ids = cleanupIds(input.command.parameters);
      if (ids === undefined) return Result.fail({ message: 'Refresh the list of summaries to delete and try again.' });
      const [first, ...others] = ids;
      const remove = (id: string) => ({ type: 'delete', key: summaryKey(id) } as const);
      return Result.succeed({ result: { message: 'Saved summaries deleted.' }, projectWrites: [{
        collectionId, mutationId: 'delete-project-summaries', expectedRevision: input.records?.[0]?.revision ?? 0,
        changes: [remove(first), ...others.map(remove)],
      }] });
    }, undefined, {
      reads: ({ parameters }) => {
        const ids = cleanupIds(parameters);
        return ids ? keys(summaryKey(ids[0])) : [];
      },
    }),
    implementFeatureDomainCommand(summarizeEarlierTurns, ({ command: { optIn, turns }, snapshot, allocatedIds, records }) => {
      const settings = settingsOf(records?.[0]);
      if (!runs(settings)) return Result.fail('off' as const);
      if (settings.optIn !== optIn || !stateIs(snapshot.state)) return Result.fail('changed' as const);
      // Enqueuing does not change the revision. Use a command-stable ID for a fresh request.
      const jobs = turns.map(turn => prepareJob(turn, optIn, allocatedIds[0]));
      return Result.succeed({ ...plan(snapshot.state, jobs), enqueueOnly: true, result: { queued: turns.length } });
    }, { reads: () => keys(settingsKey) }),
  ],
} satisfies FeatureDomainImplementation;
