import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as Effect from 'effect/Effect';
import * as Logger from 'effect/Logger';
import * as Schema from 'effect/Schema';
import {
  AutomationError, AutomationSettings, Billing, GenerationFailure, generationUnavailable, SummaryKey, type FileJob,
} from './automation/contracts.ts';
import {
  AutomationRefused, decodeAutomationRequest, executeAutomationRequest, isAutomationRead, type AutomationResponse,
} from './automation/control.ts';
import { acquireAutomationLease } from './automation/lease.ts';
import { llamaCppGenerator, LlamaCppBinding } from './automation/llamaCpp.ts';
import { adapterJobs, automationHostLayer, automationStoreLayer, runAutomation, type AutomationHostAdapter } from './automation/runtime.ts';
import { standaloneSummaryGeneration, SummaryTarget, type StandaloneSummaryPort } from './automation/standaloneSummary.ts';
import { SummaryQueue } from './automation/summaryQueue.ts';
import { InvocationDeadline, layerInvocationDeadline } from './core/deadline.ts';
import { UsageError } from './core/exitStatus.ts';
import { historyFileIdentity, readDecisionHistoryFile, readInvalidations, type HistoryProfileError } from './historyFile.ts';
import { hash, type ConversationError } from './lcm/standaloneConversation.ts';

/**
 * Standalone automation: the shared control over a local SQLite store, an
 * operator-written JSON configuration and the generators the caller binds.
 * Each invocation is its own lease holder; nothing keeps running afterwards.
 */

export const automationRequestBytes = 65_536;
export const automationConfigBytes = 1_048_576;
export const defaultAutomationLeaseTtlMs = 30_000;
export const automationIntervalMs = Schema.Int.check(Schema.isBetween({ minimum: 1000, maximum: 60_000 }));

const typed = (error: unknown) => error instanceof AutomationError ? error : new AutomationError({ reason: 'unavailable' });

/**
 * The operator's configuration, read again at every boundary: before
 * admission, before each paid dispatch and before each consent check. A
 * missing file means automation is off.
 */
const ConfigFile = Schema.Struct({
  version: Schema.Literal(1),
  settings: AutomationSettings,
  /** Decoded as `FileJob[]` by the shared host layer. */
  jobs: Schema.Array(Schema.Unknown),
  /** Sessions whose owner opted in to summarization. Absent sessions are never summarized. */
  summaryConsent: Schema.Array(SummaryKey),
  /** The exact, previously captured exchanges the operator approved for a model. */
  summaryTargets: Schema.optionalKey(Schema.Array(SummaryTarget).check(Schema.isMaxLength(128), Schema.makeFilter(rows =>
    new Set(rows.map(row => JSON.stringify([row.provider, row.sessionId]))).size === rows.length))),
});
type ConfigFile = typeof ConfigFile.Type;

const off: ConfigFile = {
  version: 1, settings: { enabled: false, backend: null, paidGeneration: 'refused' }, jobs: [], summaryConsent: [],
};

const decodeConfig = Schema.decodeUnknownSync(ConfigFile);

export function readAutomationConfig(file: string): ConfigFile {
  let bytes: Buffer;
  try {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (stat === undefined) return off;
    if (!stat.isFile() || stat.size > automationConfigBytes) throw new AutomationError({ reason: 'invalid-record' });
    bytes = readFileSync(file);
  } catch (error) {
    if (error instanceof AutomationError) throw error;
    throw new AutomationError({ reason: 'unavailable' });
  }
  try {
    if (bytes.length > automationConfigBytes) throw new Error('oversized');
    return decodeConfig(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)), { onExcessProperty: 'error' });
  } catch {
    throw new AutomationError({ reason: 'invalid-record' });
  }
}

/**
 * A generator for one configured backend. Honor `signal`: cancellation is
 * bounded only by how quickly the request stops. Throw a `GenerationFailure`
 * with `sent: 'no'` only when the request provably never left; any other
 * failure is recorded as a possibly charged attempt and is never resent
 * without the operator's acknowledgement.
 */
export type StandaloneGenerator = {
  readonly content?: (job: FileJob, context: Parameters<StandaloneSummaryPort>[1] & { readonly runId: string }) =>
    Promise<{ readonly text: string; readonly billing: Billing }>;
  readonly summary?: StandaloneSummaryPort;
};

export type StandaloneAutomationOptions = {
  /** SQLite store for the run ledger, lease and summary queue. Created owner-only on first use. */
  readonly store: string;
  /** Operator configuration (see `ConfigFile`). */
  readonly config: string;
  /** Directory every job writes beneath. */
  readonly output: string;
  /** Generators explicitly bound to the exact `settings.backend` identity. */
  readonly generators?: Readonly<Record<string, StandaloneGenerator>>;
  /** Canonical history store and live checkout authority for configured summary targets. */
  readonly history?: { readonly file: string; readonly checkout: Effect.Effect<string, AutomationError> };
  readonly owner?: string;
  readonly leaseTtlMs?: number;
  readonly summaryLimit?: number;
};

const contentResult = Schema.is(Schema.Struct({ text: Schema.NonEmptyString, billing: Billing }));

export function standaloneAutomationAdapter(options: StandaloneAutomationOptions): AutomationHostAdapter {
  const config = Effect.try({ try: () => readAutomationConfig(options.config), catch: typed });
  const generator = (backend: string | null) => backend !== null && Object.hasOwn(options.generators ?? {}, backend)
    ? options.generators?.[backend] : undefined;
  return {
    settings: Effect.map(config, file => file.settings),
    jobs: Effect.map(config, file => file.jobs),
    summaryConsent: key => Effect.map(config, file =>
      file.summaryConsent.some(entry => entry.provider === key.provider && entry.sessionId === key.sessionId)),
    generateContent: (job, runId, { backend, beforeDispatch, reportUsage }) => Effect.suspend(() => {
      const bound = generator(backend)?.content;
      if (bound === undefined) return Effect.fail(generationUnavailable());
      return beforeDispatch.pipe(Effect.andThen(Effect.tryPromise({
        try: signal => bound(job, {
          runId, signal, beforeDispatch: () => Effect.runPromise(beforeDispatch, { signal }),
          reportUsage: usage => Effect.runPromise(Effect.uninterruptible(reportUsage(usage))),
        }),
        catch: error => error instanceof GenerationFailure ? error : new GenerationFailure({ code: 'generation-failed', retryable: false }),
      })), Effect.flatMap(value => contentResult(value) ? Effect.succeed(value)
        : Effect.fail(new GenerationFailure({ code: 'invalid-generation-result', retryable: false }))));
    }),
    summary: standaloneSummaryGeneration({
      config,
      ...(options.history === undefined ? {} : { history: options.history }),
      port: backend => generator(backend)?.summary,
    }),
  };
}

type HistoryBinding = NonNullable<StandaloneAutomationOptions['history']>;

const historyFailure = (error: ConversationError | HistoryProfileError) => error._tag === 'HistoryProfileError' ? error
  : new AutomationError({ reason: error.reason === 'conflict' ? 'busy' : error.reason === 'denied' || error.reason === 'stale' ||
    error.reason === 'invalid-record' ? error.reason : 'unavailable' });

/**
 * Binds the store's summaries to this checkout and history file. Once bound,
 * a request naming another checkout or history file, or a missing history
 * file, is `denied`. An operator request without history claims no checkout
 * and is not bound. A read only verifies the binding. A command, holding
 * the lease as the store's one writer, records it and applies the history's
 * erasure, redaction and withdrawal signals before anything reads or
 * dispatches. Every later history access by the summary path requires the same
 * file, so a replaced history is never read.
 */
const bindHistory = (history: HistoryBinding, mode: 'verify' | 'bind') => Effect.scoped(Effect.gen(function* () {
  const queue = yield* SummaryQueue;
  const checkoutId = yield* history.checkout;
  const opened = yield* readDecisionHistoryFile(history.file).pipe(Effect.mapError(historyFailure));
  if (opened === null) {
    yield* queue.bindOwner(null, 'verify');
    return null;
  }
  const owner = { owner: hash([checkoutId, opened.identity]), checkoutId };
  let cursor = yield* queue.bindOwner(owner.owner, mode);
  while (mode === 'bind' && cursor !== null) {
    const signals = yield* readInvalidations(opened.db, cursor, 64).pipe(Effect.mapError(historyFailure));
    if (signals.length === 0) break;
    cursor = yield* queue.drain(owner, cursor, signals);
  }
  return opened.identity;
})).pipe(Effect.withSpan('TraceDecay.bindStandaloneSummaryHistory'));

const boundHistory = (history: HistoryBinding, identity: string | null): HistoryBinding => {
  const sameFile = historyFileIdentity(history.file).pipe(
    Effect.filterOrFail(current => current === identity, () => new AutomationError({ reason: 'unavailable' })),
    Effect.mapError(() => new AutomationError({ reason: 'unavailable' })),
  );
  return { file: history.file, checkout: Effect.tap(history.checkout, () => sameFile) };
};

const usable = (path: unknown): path is string => typeof path === 'string' && path !== '' && path !== ':memory:' && !path.includes('\0');

/**
 * Serves one decoded or raw request. Reads need no lease. A command holds the
 * store's lease for its own duration and fails `busy` while another process
 * holds it.
 */
export const standaloneAutomationProgram = (options: StandaloneAutomationOptions, request: unknown, tickEveryMs?: number):
  Effect.Effect<AutomationResponse, AutomationError | AutomationRefused | HistoryProfileError | UsageError> => Effect.gen(function* () {
  if (!usable(options.store) || !usable(options.config) || !usable(options.output))
    return yield* new UsageError({ message: 'Usage: automation needs a store file, a config file and an output directory' });
  const store = resolve(options.store);
  const decoded = yield* decodeAutomationRequest(request);
  if (store === resolve(options.config) || store === resolve(options.output))
    return yield* new UsageError({ message: 'Usage: use a separate file for the automation store' });
  if (options.history && (!usable(options.history.file) || store === resolve(options.history.file)))
    return yield* new UsageError({ message: 'Usage: use a separate file for conversation history' });
  if (tickEveryMs !== undefined && (decoded.operation !== 'tick' || !Schema.is(automationIntervalMs)(tickEveryMs)))
    return yield* new UsageError({ message: 'Usage: --automation-every-ms requires a tick and an interval from 1000 to 60000' });
  const { history, ...unbound } = options;
  const bind = (mode: 'verify' | 'bind') => history === undefined ? Effect.succeed(options)
    : Effect.map(bindHistory(history, mode), identity => ({ ...options, history: boundHistory(history, identity) }));
  const control = {
    owner: options.owner ?? `standalone:${process.pid}:${randomUUID()}`,
    leaseTtlMs: options.leaseTtlMs ?? defaultAutomationLeaseTtlMs,
    summaryLimit: options.summaryLimit ?? 8,
  };
  const run = (bound: StandaloneAutomationOptions) => {
    const adapter = standaloneAutomationAdapter(bound);
    const settings = { ...control, jobs: adapterJobs(adapter) };
    const program = tickEveryMs === undefined ? executeAutomationRequest(decoded, settings)
      : runAutomation({ ...settings, tickEveryMs });
    return program.pipe(Effect.provide(automationHostLayer(adapter)));
  };
  // A command verifies the binding before the lease, so a refused caller
  // never runs recovery. The command's own lease uses the same owner, so it
  // re-enters the lease this scope already holds and no other writer runs
  // between the drain and the command. Recovery never reads history.
  const program = isAutomationRead(decoded) ? Effect.flatMap(bind('verify'), run) : Effect.andThen(bind('verify'), Effect.scoped(
    acquireAutomationLease(control).pipe(
      Effect.flatMap(lease => lease.guard(bind('bind'))),
      Effect.provide(automationHostLayer(standaloneAutomationAdapter(unbound))),
      Effect.flatMap(run),
    )));
  return yield* program.pipe(Effect.provide(automationStoreLayer({ file: store, outputRoot: resolve(options.output) })));
});

/**
 * Single commands have one deadline. The foreground scheduler lives until
 * interrupted and applies the deadline to each generation request.
 */
export const standaloneAutomationCli = (options: StandaloneAutomationOptions & {
  readonly request: string; readonly deadlineMs: number;
  readonly provider?: string; readonly everyMs?: string;
}) => Effect.gen(function* () {
  if (Buffer.byteLength(options.request) > automationRequestBytes) return yield* new AutomationError({ reason: 'invalid-input' });
  const request = yield* Effect.try({ try: () => JSON.parse(options.request) as unknown, catch: () => new AutomationError({ reason: 'invalid-input' }) });
  const { provider, everyMs, deadlineMs } = options;
  if (provider !== undefined && !Schema.is(LlamaCppBinding)(provider))
    return yield* new UsageError({ message: 'Usage: --automation-provider llama.cpp:<port>:<model-alias>' });
  const bound = provider === undefined ? options : {
    ...options, generators: { [provider]: llamaCppGenerator(provider, deadlineMs) },
  };
  if (everyMs !== undefined) {
    if (!/^\d+$/.test(everyMs)) return yield* new UsageError({ message: 'Usage: --automation-every-ms takes an integer' });
    return yield* standaloneAutomationProgram(bound, request, Number(everyMs));
  }
  const deadline = yield* InvocationDeadline;
  return yield* deadline.within('automation', standaloneAutomationProgram(bound, request));
}).pipe(
  Effect.provide(layerInvocationDeadline(options.deadlineMs)),
  Effect.provideService(Logger.CurrentLoggers, new Set([Logger.withConsoleError(Logger.formatSimple)])),
);

/** Promise API. Rejects with the typed failure; `signal` interrupts like the CLI's first SIGINT. */
export function standaloneAutomation(options: StandaloneAutomationOptions & { readonly request: unknown; readonly signal?: AbortSignal }) {
  return Effect.runPromise(standaloneAutomationProgram(options, options.request), { signal: options.signal });
}
