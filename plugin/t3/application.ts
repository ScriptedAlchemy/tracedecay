import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import * as SchemaAST from 'effect/SchemaAST';
import * as SchemaGetter from 'effect/SchemaGetter';
import * as Scope from 'effect/Scope';
import * as Semaphore from 'effect/Semaphore';

import { worktreeList } from './src/core/git.ts';
import { Analysis, Decision, ImpactQuery, makeImpact, RememberInput } from './src/core/impact.ts';
import { ProjectCodeQuery, ProjectCodeQueryResult, queryFrameBytes } from './src/core/projectCode.ts';
import { clientMethods, ClientOptions } from './src/core/standaloneClient.ts';
import { DashboardPackageError, startDashboard, type DashboardClient } from './src/core/dashboard.ts';
import { dashboardLand, defaultMapFile } from './src/core/dashboardLand.ts';
import { dashboardProjectMethods } from './src/core/dashboardProjectData.ts';
import { openDashboardProjects } from './src/core/dashboardProjects.ts';
import { checkoutIdentity, verifyQueryCheckout } from './src/core/standaloneIdentity.ts';
import { acquireQueryReader, openRetained, openStandaloneQuerySession } from './src/core/standaloneQuerySession.ts';
import { deadlineMs } from './src/core/deadline.ts';
import { makeReads, standaloneReads, type Reads } from './src/core/readLimits.ts';
import { runCli, UsageError } from './src/core/exitStatus.ts';
import { readStdin } from './src/core/stdinFrame.ts';
import { AutomationError } from './src/automation/contracts.ts';
import { standaloneAutomationCli, standaloneAutomationProgram, type StandaloneAutomationOptions } from './src/standaloneAutomation.ts';
import { makeSourceLookup, readCheckoutFile } from './src/core/codeSource.ts';
import { makeReadPolicy } from './src/core/readPolicy.ts';
import { readSourceRange } from './src/core/sourceRange.ts';
import { hookProviders } from './src/core/hookProviders.ts';
import { describeOperations, operations, options, usageText } from './src/core/cliOperations.ts';
import type { EditorQueryScope } from './src/core/lspFeatures.ts';
import { openEditorSources } from './src/core/lspSource.ts';
import { standaloneCommand } from './src/core/standaloneServerInfo.ts';
import { checkEvidence, readFileBytes } from './src/core/evidenceFreshness.ts';
import { decisionTable, historySql, openHistoryFile, readDecisionHistoryFile, requireStandaloneHistory } from './src/historyFile.ts';
import { conversationHistory, conversationFrameBytes, decodeHistoryFrame } from './src/standaloneHistory.ts';
import { runHook } from './hook.ts';
import { decisionHistory, retracted } from './src/standaloneDecisions.ts';
import { failureDetails, isQueryFailure } from './src/core/queryFailure.ts';
import type { Places, RepositoryGraph } from './src/core/survey.ts';

class StandaloneError extends Schema.TaggedError<StandaloneError>()('FeatureProjectStorageError', {
  reason: Schema.Literals(['unavailable', 'invalid-input', 'invalid-record', 'incompatible', 'conflict', 'denied', 'stale']),
  diagnostic: Schema.optionalKey(Schema.Struct({
    checkoutPath: Schema.String, query: Schema.Unknown, recovery: Schema.String, ...failureDetails,
  })),
}) {}

// The packed application and a source checkout keep the engine at the same relative path.
class EngineLoadError extends Schema.TaggedError<EngineLoadError>()('EngineLoadError', { reason: Schema.Literal('unavailable') }) {}
const unloadable = () => new EngineLoadError({ reason: 'unavailable' });
const failed = (error: unknown) => error instanceof EngineLoadError ? 'engine' as const : undefined;
const engineAdvice = 'The code engine could not be loaded, so the request was not checked. If you installed TraceDecay, reinstall it on ' +
  'this machine. In a source checkout, run `bazel build //engine/node:addon`, which writes ' +
  'bazel-bin/engine/node/tracedecay_engine_node.node.';

const invalidInput = () => new StandaloneError({ reason: 'invalid-input' });
const invalidRecord = () => new StandaloneError({ reason: 'invalid-record' });
const unavailable = () => new StandaloneError({ reason: 'unavailable' });
const conflict = () => new StandaloneError({ reason: 'conflict' });
const { CodeAnalysis, DecisionHistory, inspect } = makeImpact<Effect.Error<ReturnType<typeof historyOperation>>>('standalone', invalidRecord);
const parseDecision = Schema.decodeUnknownSync(Decision);
const decodeRecord = Schema.decodeUnknownEffect(Schema.fromJsonString(Decision));

const identity = (root: string) => createHash('sha256').update(root).digest('hex');
const addon = resolve(import.meta.dirname, '../../bazel-bin/engine/node/tracedecay_engine_node.node');
/** Where a reader keeps the lots of a repository. */
type LotCache = { readonly lots: ReturnType<typeof dashboardLand>['lots']; readonly map: string };
const openReader = (project: { readonly workspaceRoot: string; readonly projectId: string; readonly projectFolder?: string | undefined }, cache?: LotCache) => Effect.tryPromise({
  try: () => import('./engine.ts'), catch: unloadable,
}).pipe(Effect.flatMap(({ createReader }) => acquireQueryReader(() => createReader(project, addon, undefined, cache),
  unavailable, unloadable)));
const strict = { onExcessProperty: 'error' } as const;

const decisionHistoryError = <E extends { readonly reason: StandaloneError['reason']; readonly diagnostic?: unknown }>(error: E) =>
  error.diagnostic ? error : new StandaloneError({ reason: error.reason });
/** What a caller's own signal threw, and what was refused here, keep their meaning. */
const isOwn = (error: unknown): error is StandaloneError | DOMException =>
  error instanceof StandaloneError || (error as { readonly name?: unknown } | null)?.name === 'AbortError';
const historyOperation = <A>(work: () => A) => historySql(work, isOwn)
  .pipe(Effect.mapError(error => isOwn(error) ? error : decisionHistoryError(error)));
const decisionFile = (file: string, options?: Parameters<typeof openHistoryFile>[1]) => (options
  ? openHistoryFile(file, options) : readDecisionHistoryFile(file)).pipe(Effect.mapError(decisionHistoryError));

const beginDecisionWrite = (db: DatabaseSync) => historyOperation(() => db.exec('BEGIN IMMEDIATE')).pipe(
  Effect.andThen(requireStandaloneHistory(db)),
);

const decodeCodeQuery = Schema.decodeUnknownEffect(ProjectCodeQuery, strict);
const decodeCodeResult = Schema.decodeUnknownEffect(ProjectCodeQueryResult, strict);
const decodeSurveyInput = Schema.decodeUnknownEffect(clientMethods.survey.input, strict);
const decodeSurvey = Schema.decodeUnknownEffect(clientMethods.survey.result, strict);
type ReadAnalysis = (input: typeof ImpactQuery.Type) => Effect.Effect<typeof Analysis.Type>;
const readAnalysis = (query: (input: unknown) => Effect.Effect<unknown, unknown>): ReadAnalysis => input => query(input).pipe(
  Effect.flatMap(Schema.decodeUnknownEffect(Analysis)),
  Effect.orElseSucceed(() => ({ state: 'unavailable' as const })),
);

const checkoutDirectory = Effect.fn('TraceDecay.checkoutDirectory')(function* (root: unknown) {
  if (typeof root !== 'string' || !root || root.includes('\0') || Buffer.byteLength(root) > 4096)
    return yield* invalidInput();
  const workspaceRoot = yield* Effect.tryPromise({ try: () => realpath(root), catch: unavailable });
  const directory = yield* Effect.tryPromise({ try: () => lstat(workspaceRoot), catch: unavailable });
  if (!directory.isDirectory()) return yield* invalidInput();
  return workspaceRoot;
});

const guidance: Readonly<Record<string, string | undefined>> = {
  stale: 'The checkout changed during the read. Retry after edits have settled.',
  'invalid-input': 'Check the requested operation and arguments.',
  internal: 'The code engine failed. Report the failure to TraceDecay.',
  unreadable: 'Check that Git can read the checkout and verify file permissions and encoding.',
  limit: 'Narrow the request or lower the result limit.',
  'engine-timeout': 'The code engine used up its 30 second work budget before the answer was ready. ' +
    'Retry when the machine is less busy, or narrow the request.',
};
// A Git or discovery timeout is not evidence about the selector, so it never
// gets path or symbol advice.
const unansweredAt = (root: string) => (request: { readonly operation?: string; readonly directory?: string }, why?: unknown) => new StandaloneError({ reason: 'unavailable', diagnostic: {
  checkoutPath: root, query: request,
  ...(isQueryFailure(why) && { cause: why.cause, retryable: why.retryable }),
  recovery: guidance[isQueryFailure(why) ? why.cause : ''] ?? (why === 'engine' ? engineAdvice : isQueryFailure(why) && why.cause === 'timeout'
    ? `Git did not finish reading ${JSON.stringify(root)} in time, so the request was not checked. ` +
      'Retry the query once other Git work in the checkout has finished.'
    : request.operation === 'freshness' || request.operation === 'status'
      ? `Retry the ${request.operation} query in ${JSON.stringify(root)}. ` +
        'If it fails again, verify that Git can read the checkout.'
      : `Check that the requested path or symbol exists in ${JSON.stringify(root)}, ` +
        `or run ${standaloneCommand} with the checkout that contains it.`),
} });

// A code query binds the exact Git root it names. A refused checkout carries
// the searched path, the problem and a rerun command. An answer whose cited
// files changed after indexing is withheld as `stale`.
const surveyReader = (root: string, query: (input: unknown) => Effect.Effect<unknown, unknown>) => (input: unknown) => Effect.gen(function* () {
  const unanswered = unansweredAt(root);
  const survey = yield* decodeSurveyInput(input).pipe(Effect.mapError(invalidInput));
  const { continuation, limit, ...request } = survey;
  const refused = (reason: StandaloneError['reason']) => new StandaloneError({ reason, diagnostic: {
    checkoutPath: root, query: survey,
    recovery: 'Restart the survey at offset 0 without a continuation. Copy next from the new page to continue.',
  } });
  if ((request.offset > 0) !== (continuation !== undefined)) return yield* refused('invalid-input');
  const unverified = (error: unknown) => request.offset > 0 && !failed(error) ? refused('unavailable') : unanswered(survey, failed(error));
  const value = yield* query({ survey: {
    ...request, environmentId: 'standalone', standalone: { continuation: continuation ?? null, ...(limit !== undefined && { limit }) },
  } }).pipe(Effect.mapError(unverified));
  if (isQueryFailure(value)) {
    // The next page of a list that changed is gone. The same request cannot succeed later.
    if (request.offset > 0 && ['stale', 'missing'].includes(value.cause)) return yield* refused('unavailable');
    return yield* unanswered(survey, value);
  }
  if ((value as { readonly state?: unknown } | null | undefined)?.state === 'stale') return yield* refused('stale');
  return yield* decodeSurvey(value).pipe(Effect.mapError(unverified));
});

/** A folder without Git answers surveys only. The caller authorizes the folder around each read. */
const openFolderQueries = Effect.fn('TraceDecay.openFolderQueries')(function* ({ root, checkoutId, cache, projectFolder }: {
  readonly root: string; readonly checkoutId: string; readonly cache?: LotCache | undefined; readonly projectFolder: string;
}) {
  const query = yield* openReader({ workspaceRoot: root, projectId: checkoutId, projectFolder }, cache);
  // The dashboard asks a folder for nothing else, because nothing else could be tied to a revision.
  return { checkoutId, survey: surveyReader(root, query) } as Queries;
});

/** Each open checkout holds an engine and its index. The ones read longest ago make room for the next. */
const openSessions = 8;
/** What an open checkout answers. */
type Queries = Effect.Success<ReturnType<typeof openStandaloneQueries>>;
type UseQueries = <A, E>(use: (queries: Queries) => Effect.Effect<A, E, Scope.Scope>) => Effect.Effect<A, unknown>;
type Projects = Effect.Success<ReturnType<typeof openDashboardProjects>>;
type Session = {
  readonly checkoutId: string; readonly scope: Scope.Closeable; active: number;
  readonly use: UseQueries;
};
export const checkoutSessions = Effect.fn('TraceDecay.checkoutSessions')(function* (
  projects: Pick<Projects, 'checkouts'>, saved: Pick<ReturnType<typeof dashboardLand>, 'lots'> | undefined, budget: number,
) {
  const owner = yield* Effect.scope;
  const sessions = new Map<string, Session>();
  type Place = { readonly root: string; readonly checkoutId: string };
  const open = Effect.fn('TraceDecay.openCheckoutSession')(function* ({ root, checkoutId }: Place) {
    // Repositories can take turns at one path, and one that returns keeps its row. Every authorized checkout has one.
    const { mapId, git, projectFolder } = projects.checkouts.find(row => row.checkoutId === checkoutId)!;
    const held = sessions.get(root);
    sessions.delete(root);
    if (held?.checkoutId === checkoutId) {
      sessions.set(root, held);
      return held;
    }
    if (held) yield* Effect.forkIn(Scope.close(held.scope, Exit.void), owner);
    const cache = saved && { lots: saved.lots, map: mapId };
    const reads = makeReads({ ...standaloneReads, deadlineMs: budget });
    const scope = yield* Scope.fork(owner);
    const session: Session = { checkoutId, scope, active: 0, use: yield* Scope.provide(openStandaloneQuerySession<Queries, unknown>({ root, reads, ...(git
      ? { open: (options: { readonly root: string }) => openStandaloneQueries({ ...options, projectFolder, ...(cache && { cache }) }).pipe(
        // Another repository can take the path after this one was authorized.
        Effect.filterOrFail(queries => queries.checkoutId === checkoutId, unavailable)) }
      : { open: () => openFolderQueries({ root, checkoutId, cache, projectFolder }), verify: () => Effect.void }) }), scope) };
    sessions.set(root, session);
    for (const [path, { active, scope }] of sessions) {
      if (sessions.size <= openSessions) break;
      if (active || path === root) continue;
      sessions.delete(path);
      yield* Effect.forkIn(Scope.close(scope, Exit.void), owner);
    }
    return session;
  });
  const opening = Semaphore.makeUnsafe(1);
  // Each project has its own queue, so a slow read in one never delays another.
  return <A, E>(place: Place, use: (reader: Queries) => Effect.Effect<A, E, Scope.Scope>) => Effect.acquireUseRelease(
    opening.withPermit(Effect.tap(open(place), session => Effect.sync(() => { session.active++; }))),
    session => session.use(use), session => Effect.sync(() => { session.active--; }));
});

type OpenOptions = {
  readonly root: string;
  /** The folder whose `t3.json` applies, when the checkout is one of several in a project. */
  readonly projectFolder?: string; readonly cache?: LotCache;
  readonly readSource?: typeof readFileBytes;
};
export const openStandaloneQueries = Effect.fn('TraceDecay.openStandaloneQueries')(function* (options: OpenOptions) {
  // The native scope is the physical checkout, so a repository recreated at
  // this path or reached through an alias never shares a prior scope.
  const { root: workspaceRoot, checkoutId } = yield* checkoutIdentity(options?.root);
  const reader = yield* openRetained(
    openReader({ workspaceRoot, projectId: checkoutId, projectFolder: options.projectFolder }, options.cache)
      .pipe(Effect.tap(() => verifyQueryCheckout(workspaceRoot, checkoutId))));
  const worldAddress = { environmentId: 'standalone', checkoutId: identity(JSON.stringify(['standalone', workspaceRoot])) };
  const unanswered = unansweredAt(workspaceRoot);
  const readFile = options?.readSource ?? readFileBytes;
  const readCheckoutSource = readCheckoutFile(workspaceRoot);
  /** With `editorSources`, open files answer from their unsaved text. */
  const queriesOver = (editorSources?: Effect.Success<ReturnType<typeof openEditorSources>>) => {
    const query = (input: unknown) => Effect.flatMap(reader, execute => execute(input, editorSources?.documents));
    const evidence = checkEvidence({ checkoutPath: workspaceRoot, readFile: editorSources?.evidence(readFile) ?? readFile });
    // The native answer before its citations are checked. Source lookup checks
    // its own file against the same generation.
    const nativeCode = (input: unknown, partial = false) => Effect.gen(function* () {
      const projectCode = yield* decodeCodeQuery(input).pipe(Effect.mapError(invalidInput));
      // Each operation has its own fields.
      const { filePath, symbol }: { readonly operation: string; readonly filePath?: string; readonly symbol?: { readonly filePath?: string } } = projectCode;
      const refusal = editorSources?.refusal(filePath ?? symbol?.filePath);
      if (refusal) return yield* refusal;
      const value = yield* query({ projectCode, ...(partial && { partial }) })
        .pipe(Effect.mapError(error => unanswered(projectCode, failed(error))));
      if (isQueryFailure(value)) return yield* unanswered(projectCode, value);
      const result = yield* decodeCodeResult(value).pipe(Effect.mapError(() => unanswered(projectCode)));
      if (result.operation !== projectCode.operation || result.checkoutPath !== workspaceRoot)
        return yield* unanswered(projectCode);
      return result;
    });
    const checkedCode = (partial: boolean) => (input: unknown) => Effect.gen(function* () {
      const result = yield* nativeCode(input, partial);
      const checked = yield* evidence(result);
      if (checked.state === 'current') return result;
      const { operation, changed, unverified } = checked;
      return { state: 'stale' as const, checkoutPath: workspaceRoot, operation, changed, unverified };
    });
    const sources = makeSourceLookup({
      checkoutPath: workspaceRoot, projectCode: nativeCode,
      readFile: editorSources ? (path: string) => editorSources.read(path, () => readCheckoutSource(path)) : readCheckoutSource,
    });
    const readRangeFile = editorSources?.range ?? ((path: string) =>
      Effect.flatMap(makeReadPolicy(workspaceRoot, options.projectFolder), policy => policy.readAllowed(path)));
    return {
      analysis: readAnalysis(query),
      source: sources.lookup,
      // Caller-supplied paths pass the read policy: tracked or untracked files
      // only, never ignored files, Git internals or paths outside the checkout.
      sourceRange: (input: unknown) => readSourceRange(input, readRangeFile),
      projectCode: checkedCode(false),
      // For callers that show the whole answer, including its coverage limitations.
      partialProjectCode: checkedCode(true),
      // The reader answers these two only in the shape of their schema.
      worldGraph: ({ head, paths, reviewUnused }: { readonly head: string | null; readonly paths: readonly string[]; readonly reviewUnused?: boolean }) => query({
        worldGraph: { paths, head, ...worldAddress, ...(reviewUnused === true && { reviewUnused }) },
      }) as Effect.Effect<typeof RepositoryGraph.Type, Effect.Error<ReturnType<typeof query>>>,
      worldPlaces: (input: object) => query({ worldPlaces: { ...input, ...worldAddress } }) as
        Effect.Effect<typeof Places.Type, Effect.Error<ReturnType<typeof query>>>,
      survey: surveyReader(workspaceRoot, query),
    };
  };
  return {
    checkoutId, ...queriesOver(),
    // The graph is kept between requests, the open documents never are.
    withEditor: <A, E>(editor: EditorQueryScope, use: (queries: ReturnType<typeof queriesOver>) => Effect.Effect<A, E, Scope.Scope>) => Effect.gen(function* () {
      if (editor.checkoutId !== checkoutId) return yield* unavailable();
      if (!editor.documents.size) return yield* use(queriesOver());
      const editorSources = yield* openEditorSources(options.root, workspaceRoot, editor);
      const result = yield* use(queriesOver(editorSources));
      yield* editorSources.verify;
      return result;
    }),
  };
});

// Git lists the main checkout first, including when called from a detached worktree.
// Without a history file, this path alone names the project.
const projectRoot = Effect.fn('TraceDecay.projectRoot')(function* (workspaceRoot: string) {
  const stdout = yield* worktreeList(workspaceRoot).pipe(Effect.mapError(unavailable));
  const paths = stdout.split('\0').filter(line => line.startsWith('worktree ')).map(line => resolve(line.slice(9)));
  if (!paths[0] || !paths.includes(workspaceRoot)) return yield* invalidInput();
  return yield* checkoutDirectory(paths[0]);
});

const historyCheckout = (root: string) => checkoutIdentity(root).pipe(Effect.mapError(unavailable));
const historyCheckoutId = (root: string) => Effect.map(historyCheckout(root), checkout => checkout.checkoutId);

// Embedders supply their own signal. CLI and MCP run these same effects inside
// their invocation scope so interruption waits for open stores and readers.
const asPromise = <Options extends { readonly signal?: AbortSignal | undefined }, A, E>(
  program: (options: Options) => Effect.Effect<A, E, Scope.Scope>,
) => async (options: Options) => {
  const signal = options?.signal;
  signal?.throwIfAborted();
  const exit = await Effect.runPromiseExit(Effect.scoped(program(options)), { signal });
  if (Exit.isSuccess(exit)) return exit.value;
  if (signal?.aborted && Cause.hasInterruptsOnly(exit.cause)) {
    if (signal.reason?.name === 'AbortError') throw new DOMException('Operation interrupted', 'AbortError');
    throw signal.reason;
  }
  throw Cause.squash(exit.cause);
};

type ImpactOptions = {
  readonly root: string; readonly history?: string | undefined; readonly path: string; readonly symbol?: string | undefined;
  /** Saves this decision about the file. Needs a history. */
  readonly note?: string | undefined; readonly signal?: AbortSignal | undefined;
  readonly analysis?: ReadAnalysis;
  /** What the caller read before it decided. A save over anything else is refused. */
  readonly expected?: { readonly digest: string; readonly worktree: string; readonly projectRevision: number } | undefined;
};
const prepareImpact = Effect.fn('TraceDecay.prepareImpact')(function* ({ root, history, path, symbol, note, signal, analysis, expected }: ImpactOptions) {
  const request = yield* Schema.decodeUnknownEffect(ImpactQuery)({
    path, ...(symbol !== undefined && { symbol }),
  }).pipe(Effect.mapError(invalidInput));
  if (note !== undefined && (history === undefined || !Schema.is(RememberInput.fields.note)(note)))
    return yield* invalidInput();
  const checkout = history === undefined ? null : yield* historyCheckout(root);
  const workspaceRoot = checkout ? checkout.root : yield* checkoutDirectory(root);
  const primary = checkout ? yield* projectRoot(workspaceRoot) : workspaceRoot;
  const projectId = checkout?.projectId ?? identity(primary);
  const write = history !== undefined && note !== undefined;
  const opened = history === undefined ? null : yield* decisionFile(history, write ? { create: true, write: true } : undefined);
  const db = opened?.db;
  const prepareList = historyOperation(() => {
    if (!db) return null;
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='tracedecay_decisions' AND type='table'").get()) return null;
    if (history && db.prepare(
      'SELECT 1 FROM tracedecay_decisions WHERE project IN (?, ?) LIMIT 1',
    ).get(identity(primary), identity(workspaceRoot))) {
      // Path-only rows cannot prove which repository created them.
      throw new StandaloneError({ reason: 'incompatible' });
    }
    // The collection revision and the path's records must come from the same SQLite snapshot.
    return db.prepare(`SELECT latest.revision AS projectRevision, recent.revision, recent.record
      FROM (SELECT coalesce(max(revision), 0) AS revision FROM tracedecay_decisions WHERE project=?) latest
      LEFT JOIN (SELECT revision, record FROM tracedecay_decisions WHERE project=? AND path=? AND record<>?
        ORDER BY revision DESC LIMIT 5) recent ON true
      ORDER BY recent.revision DESC`);
  });
  type SavedRow = { readonly projectRevision: number; readonly revision: number | null; readonly record: string | null };
  let list = yield* prepareList;
  const decisions = {
    read: (path: string) => Effect.gen(function* () {
      const reading = list;
      if (!reading) return { revision: 0, more: false, items: [] };
      // The statement names these columns, and gives a row even without a decision.
      const rows = yield* historyOperation(() => reading.all(projectId, projectId, path, retracted) as [SavedRow, ...SavedRow[]]);
      const items: (typeof Decision.Type)[] = [];
      for (const row of rows.slice(0, 4)) {
        if (row.record === null) break;
        const item = yield* decodeRecord(row.record).pipe(Effect.mapError(invalidRecord));
        if (row.revision !== item.revision) return yield* invalidRecord();
        items.push(item);
      }
      return { revision: rows[0].projectRevision, more: rows.length > 4, items };
    }),
  };
  let read = analysis;
  if (read === undefined) {
    read = yield* openReader({ workspaceRoot, projectId }).pipe(
      Effect.match({
        onFailure: (): ReadAnalysis => () => Effect.succeed({ state: 'unavailable' }),
        onSuccess: readAnalysis,
      }),
    );
  }
  const reader = read;
  const checkedRead = (code: ReadAnalysis = reader) => Effect.gen(function* () {
    const result = yield* inspect(request).pipe(
      Effect.provideService(DecisionHistory, decisions),
      Effect.provideService(CodeAnalysis, { read: code }),
    );
    if (checkout && (yield* historyCheckout(workspaceRoot)).checkoutId !== checkout.checkoutId)
      return yield* unavailable();
    if (opened) yield* opened.verifyIdentity.pipe(Effect.mapError(decisionHistoryError));
    return result;
  });
  const result = yield* checkedRead();
  if (note === undefined) return { result };
  if (!opened || !db || result.analysis.state !== 'ready') return yield* unavailable();
  const { digest, worktree } = result.analysis;
  if (expected && (expected.digest !== digest || expected.worktree !== worktree))
    return yield* new StandaloneError({ reason: 'stale' });
  if (expected && expected.projectRevision !== result.projectRevision) return yield* conflict();
  const input = yield* Schema.decodeUnknownEffect(RememberInput)({
    path, digest, worktree, note, projectRevision: result.projectRevision,
  }).pipe(Effect.mapError(invalidInput));
  const record = parseDecision({ ...input, revision: result.projectRevision + 1,
    threadId: null, authoredAt: new Date().toISOString() });
  // Reading the checkout can index it natively. Do that without the writer
  // lock, which would refuse every other writer of this history while it is
  // held. The final read reuses this analysis to check the citation, and the
  // revision comparison refuses a save when another decision was appended
  // after the sequence was read above.
  const current = yield* reader(request);
  signal?.throwIfAborted();
  // A refused save releases the lock at once rather than when the scope
  // closes, which happens only after the native reader is torn down. Closing
  // the file still rolls back if this statement fails.
  const rollback = historyOperation(() => db.isTransaction && db.exec('ROLLBACK')).pipe(Effect.ignore);
  return yield* Effect.gen(function* () {
    yield* beginDecisionWrite(db);
    // The file may have been replaced during the unlocked analysis. SQLite
    // then refuses the write, which would surface as `unavailable`.
    yield* opened.verifyIdentity.pipe(Effect.mapError(decisionHistoryError));
    yield* historyOperation(() => db.exec(decisionTable));
    list = yield* prepareList;
    const saved = yield* historyOperation(() => db.prepare(`INSERT INTO tracedecay_decisions (project,revision,path,record)
      SELECT ?,?,?,? WHERE (SELECT coalesce(max(revision), 0) FROM tracedecay_decisions WHERE project=?)=?`)
      .run(projectId, record.revision, path, JSON.stringify(record), projectId, result.projectRevision));
    if (!saved.changes) return yield* conflict();
    const recorded = yield* checkedRead(() => Effect.succeed(current));
    if (expected && recorded.decisions[0]?.source !== 'matching')
      return yield* new StandaloneError({ reason: 'stale' });
    return { result: recorded, transaction: db };
  }).pipe(Effect.onError(() => rollback));
});

const finishImpact = Effect.fn('TraceDecay.finishImpact')(function* <Result>({ result, transaction }: { readonly result: Result; readonly transaction?: DatabaseSync }) {
  if (transaction) yield* historyOperation(() => transaction.exec('COMMIT'));
  return result;
});

const impact = (input: ImpactOptions, reads?: Reads) => {
  const read = prepareImpact(input);
  return Effect.flatMap(reads ? reads.within('file-impact', read) : read, finishImpact);
};

export const standalone = asPromise(({ root, history, path, symbol, note, signal }: Omit<ImpactOptions, 'analysis' | 'expected'>) =>
  impact({ root, history, path, symbol, note, signal }));

const isStruct = (schema: Schema.Top): schema is Schema.Struct<Record<string, Schema.Top>> => 'mapFields' in schema;
const isUnion = (schema: Schema.Top): schema is Schema.Union<readonly Schema.Top[]> => 'mapMembers' in schema;
// SDK callers can pass an optional variable directly. Treat undefined as a missing
// key only where the encoded schema permits omission, before defaults are applied.
function sdkInput<Input extends Schema.Top>(schema: Input): Input {
  // The decoded shapes are unchanged, including nested symbol selectors and each operation's own keys.
  return sdkSchema(schema) as Input;
}
function sdkSchema(schema: Schema.Top): Schema.Top {
  if (SchemaAST.isOptional(Schema.toEncoded(schema).ast)) {
    return Schema.optionalKey(Schema.Unknown).pipe(Schema.decodeTo(schema, {
      decode: SchemaGetter.transformOptional((value: Option.Option<unknown>) => Option.filter(value, item => item !== undefined)),
      encode: SchemaGetter.passthrough<unknown>(),
    }));
  }
  if (isStruct(schema)) return schema.mapFields(fields => Object.fromEntries(
    Object.entries(fields).map(([key, field]) => [key, sdkInput(field)])), { unsafePreserveChecks: true });
  if (isUnion(schema)) return schema.mapMembers(members => members.map(member => sdkInput(member)), { unsafePreserveChecks: true });
  return schema;
}

/** An SDK caller can pass a variable that is not set. */
type OpenClient = { readonly root: string; readonly history?: string | undefined; readonly deadlineMs?: number | undefined; readonly signal?: AbortSignal | undefined };
type Methods = typeof clientMethods;
type Client = { readonly [Method in keyof Methods]:
  (input: Methods[Method]['input']['Encoded'], signal?: AbortSignal) => Promise<Methods[Method]['result']['Type']> };
const openClient = Effect.fn('TraceDecay.openClient')(function* (options: OpenClient, session?: UseQueries) {
  const decoder = <Input>(schema: Schema.Decoder<Input>) => Schema.decodeUnknownEffect(session ? schema : sdkInput(schema), strict);
  const { root, history, deadlineMs = standaloneReads.deadlineMs } = yield* decoder(ClientOptions)(options).pipe(Effect.mapError(invalidInput));
  const reads = makeReads({ ...standaloneReads, deadlineMs });
  const checkout = yield* reads.within('checkout', checkoutIdentity(root));
  if (history === ':memory:' || history?.includes('\0')) return yield* invalidInput();
  const store = history === undefined ? undefined : resolve(history);
  const inputs = Object.fromEntries(Object.entries(clientMethods).map(([method, { input }]) => [method, decoder<unknown>(input)])) as
    Record<keyof Methods, ReturnType<typeof decoder<unknown>>>;
  const invoke = asPromise(({ method, input, signal }: { readonly method: keyof Methods; readonly input: unknown; readonly signal?: AbortSignal | undefined }) => Effect.gen(function* () {
    const request = yield* inputs[method](input).pipe(Effect.mapError(invalidInput));
    if (method === 'remember' && history === undefined) return yield* invalidInput();
    const useQueries = session ?? (yield* openStandaloneQuerySession({ root: checkout.root, open: openStandaloneQueries, reads }));
    if (method === 'fileImpact' || method === 'remember') {
      const owner = yield* Effect.scope;
      // The schema of the method has just decoded these.
      const file = request as typeof ImpactQuery.Type & { readonly note?: string };
      const expected = method === 'remember' ? request as typeof RememberInput.Type : undefined;
      const read = useQueries((reader): Effect.Effect<Effect.Success<ReturnType<typeof prepareImpact>>, unknown> => {
        if (reader.checkoutId !== checkout.checkoutId) return Effect.fail(unavailable());
        return Scope.provide(prepareImpact({
          root: checkout.root, history: store, path: file.path, symbol: file.symbol,
          note: file.note, expected, analysis: reader.analysis, signal,
        }), owner);
      });
      return yield* finishImpact(yield* reads.within(method, read));
    }
    const answer = yield* reads.within(method, useQueries((reader): Effect.Effect<object, unknown> =>
      reader.checkoutId === checkout.checkoutId ? reader[method](request) : Effect.fail(unavailable())));
    if (method === 'projectCode' && 'state' in answer && answer.state === 'stale')
      return yield* Effect.fail({ ...answer, reason: 'stale' });
    return answer;
  }));
  // Each method answers in the shape of its result schema.
  return Object.fromEntries((Object.keys(clientMethods) as (keyof Methods)[]).map(method =>
    [method, (input: unknown, signal?: AbortSignal) => invoke({ method, input, signal })])) as unknown as Client;
});

export const createClient = asPromise((options: OpenClient) => openClient(options));

// Admit the checkout once per invocation. Every subsequent check verifies the
// original argument and Git common directory without resolving HEAD again.
const checkedHistoryCheckout = (root: string) => {
  let checkoutId: string | undefined;
  return Effect.gen(function* () {
    if (checkoutId === undefined) checkoutId = yield* historyCheckoutId(root);
    else yield* verifyQueryCheckout(root, checkoutId).pipe(Effect.mapError(unavailable));
    return checkoutId;
  });
};

type HistoryOptions = { readonly root: string; readonly history: string; readonly request: unknown; readonly signal?: AbortSignal };
const conversation = Effect.fn('TraceDecay.standaloneConversation')(function* ({ root, history, request }: HistoryOptions) {
  if (typeof history !== 'string' || !history || history === ':memory:' || history.includes('\0'))
    return yield* invalidInput();
  const operation = (request as { readonly operation?: unknown } | null | undefined)?.operation;
  const reading = operation === 'recall' || operation === 'handoff';
  return yield* conversationHistory(history, request, reading ? checkedHistoryCheckout(root) : historyCheckoutId(root));
});

export const standaloneConversation = asPromise(conversation);

// Saved decisions are shared by every worktree of the repository. Each one
// cites the bytes of the checkout that saved it.
const decisions = Effect.fn('TraceDecay.standaloneDecisions')(function* ({ root, history, request }: HistoryOptions) {
  if (typeof history !== 'string' || !history || history === ':memory:' || history.includes('\0'))
    return yield* invalidInput();
  return yield* decisionHistory(history, request, Effect.map(historyCheckout(root),
    ({ root, projectId, checkoutId }) => ({ root, projectId, checkoutId, worktree: identity(root) })))
    .pipe(Effect.mapError(decisionHistoryError));
});

export const standaloneDecisions = asPromise(decisions);

type AutomationOptions = Pick<StandaloneAutomationOptions, 'store' | 'config' | 'output' | 'generators'> & {
  /** Both or neither. */
  readonly root?: string | undefined; readonly history?: string | undefined;
};
const automationOptions = ({ root, history, store, config, output, generators }: AutomationOptions): StandaloneAutomationOptions => ({
  store, config, output, ...(generators && { generators }),
  ...(root !== undefined && history !== undefined && { history: {
    file: history,
    checkout: checkedHistoryCheckout(root).pipe(Effect.mapError(() => new AutomationError({ reason: 'unavailable' }))),
  } }),
});

export const standaloneAutomation = asPromise((options: AutomationOptions & { readonly request: unknown; readonly signal?: AbortSignal }):
  Effect.Effect<Effect.Success<ReturnType<typeof standaloneAutomationProgram>>, unknown> => {
  if ((options.root === undefined) !== (options.history === undefined)) return Effect.fail(invalidInput());
  return standaloneAutomationProgram(automationOptions(options), options.request);
});

const conversationInput = (signal: AbortSignal) => readStdin(signal, conversationFrameBytes, invalidInput);

const streams = { stdout: process.stdout, stderr: process.stderr };
// Hosts can still hold hooks the Rust application registered. They read exit
// status 2, a usage error, as a decision to block the prompt or the stop.
const retiredHook = /^hook-[a-z-]+$/;
const usage = (message: string) => retiredHook.test(process.argv[2] ?? '')
  ? runCli(Effect.fail({ reason: 'retired-command', diagnostic: { recovery: 'The Rust application registered this hook. ' +
    'This version does not have the command, so nothing was recorded. Remove this hook from the host, then register the current one. See ' +
    'https://github.com/ScriptedAlchemy/tracedecay/blob/master/docs/USER-GUIDE.md#upgrade-from-the-rust-application' } }),
  { ...streams, stdout: process.stderr })
  : runCli(Effect.fail(new UsageError({ message: 'Usage: ' + message })), streams);

// Only the host knows whether it runs its hooks. The cursor counts what arrived.
function captureNotice({ operation, provider }: { readonly operation: string; readonly provider: string }, cursor: unknown) {
  const unverified = provider === 'codex'
    ? 'Codex hook registration and trust are unverified. Review disabled or modified hooks in /hooks and compare'
    : 'Whether the host runs its hooks is unverified. Compare';
  const silent = operation === 'capture-status' && cursor === 0
    ? ' No event has been recorded for this session. If it has finished a turn since the grant, its hooks do not reach this history. ' +
      'Check that the host runs them, finds tracedecay on its PATH and sets TRACEDECAY_HOOK_HISTORY to this file.' : '';
  return `Capture consent is enabled. ${unverified} the capture-status cursor before and after a turn.${silent}`;
}

const parseCommand = () => parseArgs({
  allowPositionals: true, tokens: true,
  options: Object.fromEntries([
    ...operations.filter(op => op.flag).map(op => [op.name, { type: op.inputFrom === 'argument' ? 'string' : 'boolean' }] as const),
    ...options.map(option => [option.name, { type: option.value ? 'string' : 'boolean' }] as const),
  ]),
});
/** What the page asks of the checkout it was opened on. Each decodes its own input. */
const dashboardAnswers = ({ source, projectCode, fileImpact, remember }: Client) => ({ source, projectCode, fileImpact, remember }) as unknown as DashboardClient;

async function main(): Promise<number> {
  let parsed: ReturnType<typeof parseCommand>;
  try {
    parsed = parseCommand();
  } catch (error) {
    if (!(error as NodeJS.ErrnoException).code?.startsWith('ERR_PARSE_ARGS_')) throw error;
    return usage('tracedecay <checkout> <operation> [options]. Run tracedecay --help for details.');
  }
  const { positionals, tokens } = parsed;
  // Those with a value are strings. Of the others, only whether they were given is ever asked.
  const values = parsed.values as Readonly<Record<string, string | undefined>>;
  const flags = tokens.filter(token => token.kind === 'option').map(token => token.name);
  if (new Set(flags).size !== flags.length) return usage('Supply each option only once.');
  if (values.help || values['list-operations']) {
    if (values.help) {
      process.stdout.write(usageText());
      return 0;
    }
    return runCli(Effect.succeed(describeOperations()), streams);
  }
  const selected = operations.filter(op => op.flag && values[op.name] !== undefined);
  if (selected.length > 1) return usage('Choose one operation per invocation.');
  const operation = selected[0] ?? operations.find(op => op.flag === null)!; // The table has one without a flag.
  const [root, path, symbol] = positionals;
  const { history, remember: note } = values;
  if ([history, values['dashboard-map']].some(file => file === '' || file === ':memory:')) return usage('tracedecay ' + operation.usage);
  const budget = values['deadline-ms'] === undefined ? standaloneReads.deadlineMs : Number(values['deadline-ms']);
  if (!/^\d+$/.test(values['deadline-ms'] ?? '1') || !Schema.is(deadlineMs)(budget))
    return usage('--deadline-ms takes an integer from 1 to 600000');
  const reads = makeReads({ ...standaloneReads, deadlineMs: budget });
  for (const option of options) {
    if (values[option.name] === undefined || option.appliesTo === 'all' || option.appliesTo.includes(operation.name)) continue;
    return usage('tracedecay ' + operation.usage);
  }
  if (operation.name === 'automation') {
    const store = values['automation-store'];
    const config = values['automation-config'];
    const output = values['automation-output'];
    const provider = values['automation-provider'], everyMs = values['automation-every-ms'];
    if (positionals.length !== (history === undefined ? 0 : 1) || !store || !config || !output)
      return usage('tracedecay ' + operation.usage);
    return runCli(standaloneAutomationCli({
      ...automationOptions({ root, history, store, config, output }), request: values.automation ?? '', deadlineMs: budget,
      ...(provider !== undefined && { provider }), ...(everyMs !== undefined && { everyMs }),
    }), streams);
  }
  if (operation.name === 'file-impact') {
    if (root === undefined || path === undefined || positionals.length > 3 || (note !== undefined && !history))
      return usage('tracedecay <checkout> <file> [symbol] [--history file [--remember text]]');
    return runCli(Effect.scoped(impact({ root, history, path, symbol, note }, reads)), streams);
  }
  if (root === undefined || positionals.length !== 1) return usage('tracedecay ' + operation.usage);
  /** What an operation with a JSON argument was given. */
  const argument = values[operation.name] ?? '';
  if (operation.name === 'hook') return runHook({ root, history, provider: argument }, streams);
  if (operation.name === 'decisions') {
    if (!history) return usage('tracedecay ' + operation.usage);
    const program = Effect.gen(function* () {
      if (Buffer.byteLength(argument) > queryFrameBytes) return yield* invalidInput();
      const request: unknown = yield* Effect.try({ try: () => JSON.parse(argument), catch: invalidInput });
      return yield* decisions({ root, history, request });
    });
    return runCli(Effect.scoped(program), streams);
  }
  if (operation.name === 'conversation') {
    if (!history) return usage('tracedecay ' + operation.usage);
    const program = Effect.gen(function* () {
      const frame = yield* Effect.tryPromise({ try: conversationInput, catch: invalidInput });
      const request = yield* decodeHistoryFrame(frame);
      const result = yield* conversation({ root, history, request });
      if (hookProviders.some(name => name === request.provider) && 'state' in result && result.state === 'enabled' &&
          (request.operation === 'capture-grant' || request.operation === 'capture-status'))
        console.warn(captureNotice(request, 'cursor' in result ? result.cursor : undefined));
      return result;
    });
    return runCli(Effect.scoped(program), streams);
  }
  if (operation.name === 'dashboard') {
    const serve = Effect.gen(function* () {
      const { 'dashboard-projects': registry, 'dashboard-map': mapFile } = values;
      const projects = yield* reads.within('checkout', openDashboardProjects(root, registry));
      const files = {
        map: mapFile === 'off' ? undefined : mapFile === undefined ? defaultMapFile() : resolve(mapFile),
        history: history === undefined ? undefined : resolve(history),
      };
      const saved = (files.map ?? files.history) === undefined ? undefined : dashboardLand(files, projects.checkouts, (reason, role) => {
        streams.stderr.write(JSON.stringify(reason === 'newer' ? { state: 'map-refused', file: files[role], reason,
          recovery: 'A newer TraceDecay saved this map. Update TraceDecay to open its streets. The file is unchanged. ' +
            'Name another with --dashboard-map FILE to start a separate map.' } : { state: 'map-not-saved', file: files[role], reason,
          recovery: 'Buildings can move when this dashboard restarts. Keep this file private and writable, or name another ' +
            'outside every checkout with --dashboard-map FILE. Use --dashboard-map off to stop saving it.' }) + '\n');
      });
      const useReader = yield* checkoutSessions(projects, saved, budget);
      // Symbol lookups and saved decisions belong to a checkout, which a folder is not.
      const client = projects.main.git ? yield* openClient(
        { root, ...(history !== undefined && { history }), deadlineMs: budget },
        use => useReader(projects.main, use),
      ) : undefined;
      const run = <A>(operation: (input: unknown) => Effect.Effect<A, unknown>) => {
        const invoke = asPromise(({ input }: { readonly input: unknown; readonly signal?: AbortSignal | undefined }) => reads.within('dashboard', operation(input)));
        return (input: unknown, signal?: AbortSignal) => invoke({ input, signal });
      };
      const data = dashboardProjectMethods(projects, useReader, run, invalidInput, saved);
      const dashboard = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () => startDashboard({ ...(client && dashboardAnswers(client)), ...data }, history !== undefined),
          catch: error => error instanceof DashboardPackageError ? new StandaloneError({ reason: error.reason }) : unavailable(),
        }),
        server => Effect.promise(() => server.close()),
      );
      streams.stdout.write(JSON.stringify({ url: dashboard.url }) + '\n');
      return yield* Effect.never;
    });
    return runCli(Effect.scoped(serve), streams);
  }
  if (operation.name === 'mcp' || operation.name === 'lsp') {
    const stdio = { input: process.stdin, output: process.stdout };
    const checkoutPath = resolve(root);
    const serve = Effect.scoped(Effect.gen(function* () {
      const useQueries = yield* openStandaloneQuerySession({ root, open: openStandaloneQueries, reads });
      const withQueries = <A, E>(
        stage: string, use: (queries: Omit<Queries, 'checkoutId' | 'withEditor'>) => Effect.Effect<A, E, Scope.Scope>, editor?: EditorQueryScope,
      ) => reads.within(stage, useQueries((queries): Effect.Effect<A, unknown, Scope.Scope> => editor ? queries.withEditor(editor, use) : use(queries)));
      if (operation.name === 'lsp') {
        const { serveLspStdio } = yield* Effect.promise(() => import(/* webpackMode: "eager" */ './src/core/lsp.ts'));
        return yield* serveLspStdio({ checkoutPath, withQueries }, stdio);
      }
      const { makeMcpSurface, serveMcpStdio } = yield* Effect.promise(() =>
        import(/* webpackMode: "eager" */ './src/core/mcpSurface.ts'));
      const read = (stage: string, method: 'source' | 'partialProjectCode' | 'survey') => (input: unknown) =>
        withQueries(stage, (queries): Effect.Effect<unknown, unknown> => queries[method](input));
      const surface = makeMcpSurface({ checkoutPath, answers: process.env.TRACEDECAY_MCP_ANSWERS === 'text' ? 'text' : 'json', queries: {
        source: read('source', 'source'), projectCode: read('project-code', 'partialProjectCode'),
        survey: read('survey', 'survey'),
        fileImpact: input => withQueries('file-impact', queries =>
          impact({ root, history, path: input.path, symbol: input.symbol, analysis: queries.analysis })),
        ...(history !== undefined && {
          decisions: request => withQueries('decisions', () => decisions({ root, history, request })),
          history: input => reads.within('history', useQueries(queries =>
            conversationHistory(history, input, Effect.succeed(queries.checkoutId)))),
        }),
      } });
      yield* serveMcpStdio(surface, stdio);
      return 0;
    }));
    const controller = new AbortController();
    process.once('SIGINT', () => controller.abort(130));
    process.once('SIGTERM', () => controller.abort(143));
    const exit = await Effect.runPromiseExit(serve, { signal: controller.signal });
    if (Exit.isSuccess(exit)) return exit.value;
    if (controller.signal.aborted && Cause.hasInterruptsOnly(exit.cause)) return controller.signal.reason;
    throw Cause.squash(exit.cause);
  }
  // The operations that are left each have a schema for their argument and a method that takes it.
  const methods = { 'project-code': 'partialProjectCode', survey: 'survey', source: 'source', 'source-range': 'sourceRange' } as const;
  const method = methods[operation.name as keyof typeof methods], schema = operation.input as Schema.Decoder<unknown>;
  const read = Effect.gen(function* () {
    if (Buffer.byteLength(argument) > queryFrameBytes) return yield* invalidInput();
    const input = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(schema), strict)(argument)
      .pipe(Effect.mapError(invalidInput));
    const reader = yield* openStandaloneQueries({ root });
    const answer: object = yield* reader[method](input);
    if ('state' in answer && (answer.state === 'stale' || answer.state === 'unavailable')) {
      const { state, ...citations } = answer;
      return yield* Effect.fail({ reason: state, ...citations });
    }
    return answer;
  });
  return runCli(reads.within(operation.name, Effect.scoped(read)), streams);
}

// standalone.ts and the npm launcher run this for every command except a hook.
export async function runCommand() {
  const code = await main();
  // runCli has flushed its output. A second signal can leave a stuck finalizer
  // holding the event loop open even though the operator asked to stop now.
  if (code >= 128) process.exit(code);
  process.exitCode = code;
}
