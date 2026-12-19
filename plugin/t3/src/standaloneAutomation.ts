import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Schema from 'effect/Schema';
import {
  AutomationError, Billing, GenerationFailure, SummaryKey, type FileJob, type SummaryClaim,
} from './automation/contracts.ts';
import {
  AutomationRefused, decodeAutomationRequest, executeAutomationRequest, type AutomationResponse,
} from './automation/control.ts';
import { adapterJobs, automationHostLayer, automationStoreLayer, type AutomationHostAdapter } from './automation/runtime.ts';
import { InvocationDeadline, layerInvocationDeadline } from './core/deadline.ts';
import { UsageError } from './core/exitStatus.ts';

/**
 * Standalone automation: the shared control over a local SQLite store, an
 * operator-written JSON configuration and the generators the caller binds.
 * Each invocation is its own lease holder; nothing keeps running afterwards.
 */

export const automationRequestBytes = 65_536;
export const automationConfigBytes = 1_048_576;
export const defaultAutomationLeaseTtlMs = 30_000;

const typed = (error: unknown) => error instanceof AutomationError ? error : new AutomationError({ reason: 'unavailable' });

/**
 * The operator's configuration, read again at every boundary: before
 * admission, before each paid dispatch and before each consent check. A
 * missing file means automation is off.
 */
const ConfigFile = Schema.Struct({
  version: Schema.Literal(1),
  /** Decoded as `AutomationSettings` by the shared host layer. */
  settings: Schema.Unknown,
  /** Decoded as `FileJob[]` by the shared host layer. */
  jobs: Schema.Array(Schema.Unknown),
  /** Sessions whose owner opted in to summarization. Absent sessions are never summarized. */
  summaryConsent: Schema.Array(SummaryKey),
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
  readonly content?: (job: FileJob, context: { readonly runId: string; readonly signal: AbortSignal }) =>
    Promise<{ readonly text: string; readonly billing: Billing }>;
  readonly summary?: (claim: SummaryClaim, context: { readonly signal: AbortSignal }) =>
    Promise<{ readonly billing: Billing }>;
};

export type StandaloneAutomationOptions = {
  /** SQLite store for the run ledger, lease and summary queue. Created owner-only on first use. */
  readonly store: string;
  /** Operator configuration (see `ConfigFile`). */
  readonly config: string;
  /** Directory every job writes beneath. */
  readonly output: string;
  /** Generators keyed by `settings.backend`. The CLI binds none. */
  readonly generators?: Readonly<Record<string, StandaloneGenerator>>;
  readonly owner?: string;
  readonly leaseTtlMs?: number;
  readonly summaryLimit?: number;
};

/** Nothing was sent: the configured backend has no generator in this process. */
const unavailable = () => new GenerationFailure({ code: 'generation-unavailable', sent: 'no', retryable: false });

const isBilling = Schema.is(Billing);

function generation<A>(
  pick: (generator: StandaloneGenerator) => ((signal: AbortSignal) => Promise<A>) | undefined,
  valid: (value: unknown) => value is A,
  options: StandaloneAutomationOptions,
): Effect.Effect<A, GenerationFailure> {
  return Effect.suspend(() => {
    let backend: unknown;
    try {
      backend = (readAutomationConfig(options.config).settings as { backend?: unknown } | null)?.backend;
    } catch {
      return Effect.fail(new GenerationFailure({ code: 'config-unavailable', sent: 'no', retryable: true }));
    }
    const generators = options.generators ?? {};
    const bound = typeof backend === 'string' && Object.hasOwn(generators, backend) ? pick(generators[backend]!) : undefined;
    if (bound === undefined) return Effect.fail(unavailable());
    // From here the request may have left: only the generator's own evidence can say otherwise.
    return Effect.tryPromise({
      try: signal => bound(signal),
      catch: error => error instanceof GenerationFailure ? error : new GenerationFailure({ code: 'generation-failed', retryable: false }),
    }).pipe(Effect.flatMap(value => valid(value)
      ? Effect.succeed(value) : Effect.fail(new GenerationFailure({ code: 'invalid-generation-result', retryable: false }))));
  });
}

const contentResult = (value: unknown): value is { text: string; billing: Billing } =>
  typeof (value as { text?: unknown } | null)?.text === 'string' && isBilling((value as { billing?: unknown }).billing);
const summaryResult = (value: unknown): value is { billing: Billing } =>
  isBilling((value as { billing?: unknown } | null)?.billing);

export function standaloneAutomationAdapter(options: StandaloneAutomationOptions): AutomationHostAdapter {
  const config = Effect.try({ try: () => readAutomationConfig(options.config), catch: typed });
  return {
    settings: Effect.map(config, file => file.settings),
    jobs: Effect.map(config, file => file.jobs),
    summaryConsent: key => Effect.map(config, file =>
      file.summaryConsent.some(entry => entry.provider === key.provider && entry.sessionId === key.sessionId)),
    generateContent: (job, runId) => generation(
      generator => generator.content && (signal => generator.content!(job, { runId, signal })), contentResult, options),
    generateSummary: claim => generation(
      generator => generator.summary && (signal => generator.summary!(claim, { signal })), summaryResult, options),
  };
}

const usable = (path: unknown): path is string => typeof path === 'string' && path !== '' && path !== ':memory:' && !path.includes('\0');

/**
 * Serves one decoded or raw request. Reads need no lease. A command holds the
 * store's lease for its own duration and fails `busy` while another process
 * holds it.
 */
export const standaloneAutomationProgram = (options: StandaloneAutomationOptions, request: unknown):
  Effect.Effect<AutomationResponse, AutomationError | AutomationRefused | UsageError> => Effect.gen(function* () {
  if (!usable(options.store) || !usable(options.config) || !usable(options.output))
    return yield* new UsageError({ message: 'Usage: automation needs a store file, a config file and an output directory' });
  const store = resolve(options.store);
  const decoded = yield* decodeAutomationRequest(request);
  if (store === resolve(options.config) || store === resolve(options.output))
    return yield* new UsageError({ message: 'Usage: use a separate file for the automation store' });
  const adapter = standaloneAutomationAdapter(options);
  const services = Layer.mergeAll(
    automationStoreLayer({ file: store, outputRoot: resolve(options.output) }), automationHostLayer(adapter),
  );
  return yield* Effect.scoped(executeAutomationRequest(decoded, {
    owner: options.owner ?? `standalone:${process.pid}:${randomUUID()}`,
    leaseTtlMs: options.leaseTtlMs ?? defaultAutomationLeaseTtlMs,
    summaryLimit: options.summaryLimit ?? 8,
    jobs: adapterJobs(adapter),
  }).pipe(Effect.provide(services)));
});

/**
 * The CLI entry: one JSON request from a flag, one budget for the whole
 * invocation. On expiry the running command is interrupted and its runners
 * settle before the result is printed. Run it with `runCli`.
 */
export const standaloneAutomationCli = (options: StandaloneAutomationOptions & {
  readonly request: string; readonly deadlineMs: number;
}) => Effect.gen(function* () {
  if (Buffer.byteLength(options.request) > automationRequestBytes) return yield* new AutomationError({ reason: 'invalid-input' });
  const request = yield* Effect.try({ try: () => JSON.parse(options.request) as unknown, catch: () => new AutomationError({ reason: 'invalid-input' }) });
  const deadline = yield* InvocationDeadline;
  return yield* deadline.within('automation', standaloneAutomationProgram(options, request));
}).pipe(Effect.provide(layerInvocationDeadline(options.deadlineMs)));

/** Promise API. Rejects with the typed failure; `signal` interrupts like the CLI's first SIGINT. */
export function standaloneAutomation(options: StandaloneAutomationOptions & { readonly request: unknown; readonly signal?: AbortSignal }) {
  return Effect.runPromise(standaloneAutomationProgram(options, options.request), { signal: options.signal });
}
