#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { addAbortSignal } from 'node:stream';
import { parseArgs } from 'node:util';
import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Schema from 'effect/Schema';
import * as Scope from 'effect/Scope';
import * as Semaphore from 'effect/Semaphore';

import { runGit } from './src/core/git.mjs';
import { Analysis, Decision, ImpactQuery, makeImpact, RememberInput } from './src/core/impact.ts';
import { ProjectCodeQuery, ProjectCodeQueryResult, queryFrameBytes } from './src/core/projectCode.ts';
import { clientMethods, ClientOptions } from './src/core/standaloneClient.ts';
import { DashboardPackageError, startDashboard } from './src/core/dashboard.mjs';
import { dashboardLand, defaultMapFile } from './src/core/dashboardLand.ts';
import { dashboardProjectMethods } from './src/core/dashboardProjectData.mjs';
import { openDashboardProjects } from './src/core/dashboardProjects.ts';
import { checkoutIdentity, verifyQueryCheckout } from './src/core/standaloneIdentity.ts';
import { acquireQueryReader, openStandaloneQuerySession } from './src/core/standaloneQuerySession.ts';
import { deadlineMs } from './src/core/deadline.ts';
import { makeReads, standaloneReads } from './src/core/readLimits.ts';
import { runCli, UsageError } from './src/core/exitStatus.ts';
import { AutomationError } from './src/automation/contracts.ts';
import { standaloneAutomationCli, standaloneAutomationProgram } from './src/standaloneAutomation.ts';
import { makeSourceLookup, readCheckoutFile } from './src/core/codeSource.ts';
import { makeReadPolicy } from './src/core/readPolicy.ts';
import { readSourceRange } from './src/core/sourceRange.ts';
import { captureHook } from './src/core/providerHook.ts';
import { describeOperations, operations, options, usageText } from './src/core/cliOperations.ts';
import { openEditorSources } from './src/core/lspSource.ts';
import { standaloneCommand } from './src/core/standaloneServerInfo.ts';
import { checkEvidence, readFileBytes } from './src/core/evidenceFreshness.ts';
import { redactCredentials } from './src/core/credentials.ts';
import { decisionTable, historySql, openHistoryFile, readDecisionHistoryFile, requireStandaloneHistory } from './src/historyFile.ts';
import { storedCredentials } from './src/historyCredentials.ts';
import { conversationHistory, conversationFrameBytes, decodeHistoryFrame } from './src/standaloneHistory.ts';
import { decisionHistory, retracted } from './src/standaloneDecisions.ts';

class StandaloneError extends Schema.TaggedError()('FeatureProjectStorageError', {
  reason: Schema.Literals(['unavailable', 'invalid-input', 'invalid-record', 'incompatible', 'conflict', 'denied', 'stale']),
  diagnostic: Schema.optionalKey(Schema.Struct({
    checkoutPath: Schema.String, query: Schema.Unknown, recovery: Schema.String,
  })),
}) {}

// The packed application and a source checkout keep the engine at the same relative path.
class EngineLoadError extends Schema.TaggedError()('EngineLoadError', { reason: Schema.Literal('unavailable') }) {}
const unloadable = () => new EngineLoadError({ reason: 'unavailable' });
const failed = error => error instanceof EngineLoadError ? 'engine' : undefined;
const engineAdvice = 'The code engine could not be loaded, so the request was not checked. If you installed TraceDecay, reinstall it on ' +
  'this machine. In a source checkout, run `bazel build //crates/tracedecay-engine-node:addon`, which writes ' +
  'bazel-bin/crates/tracedecay-engine-node/tracedecay_engine_node.node.';

const invalidInput = () => new StandaloneError({ reason: 'invalid-input' });
const invalidRecord = () => new StandaloneError({ reason: 'invalid-record' });
const unavailable = () => new StandaloneError({ reason: 'unavailable' });
const conflict = () => new StandaloneError({ reason: 'conflict' });
const { CodeAnalysis, DecisionHistory, inspect } = makeImpact('standalone', invalidRecord);
const parseDecision = Schema.decodeUnknownSync(Decision);
const decodeRecord = Schema.decodeUnknownEffect(Schema.fromJsonString(Decision));

const identity = root => createHash('sha256').update(root).digest('hex');
const addon = resolve(import.meta.dirname, '../../bazel-bin/crates/tracedecay-engine-node/tracedecay_engine_node.node');
const openReader = (project, documents, cache) => Effect.tryPromise({
  try: () => import(/* webpackIgnore: true */ './engine.mjs'), catch: unloadable,
}).pipe(Effect.flatMap(({ createReader }) => acquireQueryReader(() => createReader(project, addon, documents, undefined, cache),
  unavailable, unloadable)));
const strict = { onExcessProperty: 'error' };

const decisionHistoryError = error => error.diagnostic ? error : new StandaloneError({ reason: error.reason });
const historyOperation = work => historySql(work, error => error instanceof StandaloneError || error?.name === 'AbortError')
  .pipe(Effect.mapError(error => error instanceof StandaloneError || error?.name === 'AbortError'
    ? error : decisionHistoryError(error)));
const decisionFile = (file, options) => (options
  ? openHistoryFile(file, options) : readDecisionHistoryFile(file)).pipe(Effect.mapError(decisionHistoryError));

const beginDecisionWrite = db => historyOperation(() => db.exec('BEGIN IMMEDIATE')).pipe(
  Effect.andThen(requireStandaloneHistory(db)),
);

const decodeCodeQuery = Schema.decodeUnknownEffect(ProjectCodeQuery, strict);
const decodeCodeResult = Schema.decodeUnknownEffect(ProjectCodeQueryResult, strict);
const decodeSurveyInput = Schema.decodeUnknownEffect(clientMethods.survey.input, strict);
const decodeSurvey = Schema.decodeUnknownEffect(clientMethods.survey.result, strict);
const readAnalysis = query => input => query(input).pipe(
  Effect.flatMap(Schema.decodeUnknownEffect(Analysis)),
  Effect.orElseSucceed(() => ({ state: 'unavailable' })),
);

const checkoutDirectory = Effect.fn('TraceDecay.checkoutDirectory')(function* (root) {
  if (typeof root !== 'string' || !root || root.includes('\0') || Buffer.byteLength(root) > 4096)
    return yield* invalidInput();
  const workspaceRoot = yield* Effect.tryPromise({ try: () => realpath(root), catch: unavailable });
  const directory = yield* Effect.tryPromise({ try: () => lstat(workspaceRoot), catch: unavailable });
  if (!directory.isDirectory()) return yield* invalidInput();
  return workspaceRoot;
});

const outOfTime = value => value?.state === 'unavailable' && value.cause === 'timeout';
// A Git or discovery timeout is not evidence about the selector, so it never
// gets path or symbol advice.
const unansweredAt = root => (request, why) => new StandaloneError({ reason: 'unavailable', diagnostic: {
  checkoutPath: root, query: request,
  recovery: why === 'engine' ? engineAdvice : why === 'timeout'
    ? `Git did not finish reading ${JSON.stringify(root)} in time, so the request was not checked. ` +
      'Retry the query once other Git work in the checkout has finished.'
    : request.operation === 'freshness' || request.operation === 'status'
      ? `Retry the ${request.operation} query in ${JSON.stringify(root)}. ` +
        'If it fails again, verify that Git can read the checkout.'
      : `Check that the requested path or symbol exists in ${JSON.stringify(root)}, ` +
        `or run ${standaloneCommand} with the checkout that contains it.`,
} });

// A code query binds the exact Git root it names. A refused checkout carries
// the searched path, the problem and a rerun command. An answer whose cited
// files changed after indexing is withheld as `stale`.
const surveyReader = (root, query) => input => Effect.gen(function* () {
  const unanswered = unansweredAt(root);
  const survey = yield* decodeSurveyInput(input).pipe(Effect.mapError(invalidInput));
  const { continuation, ...request } = survey;
  const refused = reason => new StandaloneError({ reason, diagnostic: {
    checkoutPath: root, query: survey,
    recovery: 'Restart the survey at offset 0 without a continuation. Copy next from the new page to continue.',
  } });
  if ((request.offset > 0) !== (continuation !== undefined)) return yield* refused('invalid-input');
  const unverified = error => request.offset > 0 && !failed(error) ? refused('unavailable') : unanswered(survey, failed(error));
  const value = yield* query({ survey: {
    ...request, environmentId: 'standalone', standalone: { continuation: continuation ?? null },
  } }).pipe(Effect.mapError(unverified));
  if (outOfTime(value)) return yield* unanswered(survey, 'timeout');
  if (value?.state === 'stale') return yield* refused('stale');
  return yield* decodeSurvey(value).pipe(Effect.mapError(unverified));
});

/** A folder without Git answers surveys only. The caller authorizes the folder around each read. */
const openFolderQueries = Effect.fn('TraceDecay.openFolderQueries')(function* ({ root, checkoutId, cache, projectFolder }) {
  const query = yield* openReader({ workspaceRoot: root, projectId: checkoutId, projectFolder }, undefined, cache);
  return { checkoutId, survey: surveyReader(root, query) };
});

/** Each open checkout holds an engine and its index. The ones read longest ago make room for the next. */
const openSessions = 8;
export const checkoutSessions = Effect.fn('TraceDecay.checkoutSessions')(function* (projects, saved, budget) {
  const owner = yield* Effect.scope;
  const sessions = new Map();
  const open = Effect.fn('TraceDecay.openCheckoutSession')(function* (root) {
    const { checkoutId, mapId, git, projectFolder } = projects.checkouts.findLast(row => row.root === root);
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
    const session = { checkoutId, scope, active: 0 };
    session.use = yield* Scope.provide(openStandaloneQuerySession({ root, reads, ...(git
      ? { open: options => openStandaloneQueries({ ...options, projectFolder, ...(cache && { cache }) }) }
      : { open: () => openFolderQueries({ root, checkoutId, cache, projectFolder }), verify: () => Effect.void }) }), scope);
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
  return (root, use) => Effect.acquireUseRelease(
    opening.withPermit(Effect.tap(open(root), session => Effect.sync(() => { session.active++; }))),
    session => session.use(use), session => Effect.sync(() => { session.active--; }));
});

export const openStandaloneQueries = Effect.fn('TraceDecay.openStandaloneQueries')(function* (options) {
  // The native scope is the physical checkout, so a repository recreated at
  // this path or reached through an alias never shares a prior scope.
  const { root: workspaceRoot, checkoutId } = yield* checkoutIdentity(options?.root);
  const editor = options?.editor;
  if (editor && editor.checkoutId !== checkoutId) return yield* unavailable();
  const editorSources = editor && (yield* openEditorSources(options.root, workspaceRoot, editor));
  const readFile = options?.readSource ?? readFileBytes;
  const evidence = checkEvidence({ checkoutPath: workspaceRoot, readFile: editorSources?.evidence(readFile) ?? readFile });
  const owner = yield* Effect.scope;
  const reader = yield* Effect.cached(Scope.provide(
    openReader({ workspaceRoot, projectId: checkoutId, projectFolder: options.projectFolder }, editorSources?.documents, options.cache)
      .pipe(Effect.tap(() => verifyQueryCheckout(workspaceRoot, checkoutId))),
    owner,
  ));
  const query = input => Effect.flatMap(reader, execute => execute(input));
  const worldAddress = { environmentId: 'standalone', checkoutId: identity(JSON.stringify(['standalone', workspaceRoot])) };
  const unanswered = unansweredAt(workspaceRoot);
  // The native answer before its citations are checked. Source lookup checks
  // its own file against the same generation.
  const nativeCode = (input, partial = false) => Effect.gen(function* () {
    const projectCode = yield* decodeCodeQuery(input).pipe(Effect.mapError(invalidInput));
    const refusal = editorSources?.refusal(projectCode.filePath ?? projectCode.symbol?.filePath);
    if (refusal) return yield* refusal;
    const value = yield* query({ projectCode, ...(partial && { partial }) })
      .pipe(Effect.mapError(error => unanswered(projectCode, failed(error))));
    if (outOfTime(value)) return yield* unanswered(projectCode, 'timeout');
    const result = yield* decodeCodeResult(value).pipe(Effect.mapError(() => unanswered(projectCode)));
    if (result.operation !== projectCode.operation || result.checkoutPath !== workspaceRoot)
      return yield* unanswered(projectCode);
    return result;
  });
  const checkedCode = partial => input => Effect.gen(function* () {
    const result = yield* nativeCode(input, partial);
    const checked = yield* evidence(result);
    if (checked.state === 'current') return result;
    const { operation, changed, unverified } = checked;
    return { state: 'stale', checkoutPath: workspaceRoot, operation, changed, unverified };
  });
  const readCheckoutSource = readCheckoutFile(workspaceRoot);
  const sources = makeSourceLookup({
    checkoutPath: workspaceRoot, projectCode: nativeCode,
    readFile: editorSources ? path => editorSources.read(path, () => readCheckoutSource(path)) : readCheckoutSource,
  });
  const readRangeFile = editorSources?.range ?? (path =>
    Effect.flatMap(makeReadPolicy(workspaceRoot, options.projectFolder), policy => policy.readAllowed(path)));
  return {
    checkoutId,
    analysis: readAnalysis(query),
    source: sources.lookup,
    // Caller-supplied paths pass the read policy: tracked or untracked files
    // only, never ignored files, Git internals or paths outside the checkout.
    sourceRange: input => readSourceRange(input, readRangeFile),
    verifyEditor: editorSources?.verify,
    projectCode: checkedCode(false),
    // For callers that show the whole answer, including its coverage limitations.
    partialProjectCode: checkedCode(true),
    worldGraph: ({ head, paths }) => query({ worldGraph: { paths, head, ...worldAddress } }),
    worldPlaces: input => query({ worldPlaces: { ...input, ...worldAddress } }),
    survey: surveyReader(workspaceRoot, query),
  };
});

// Git lists the main checkout first, including when called from a detached worktree.
// Older versions keyed shared histories solely by this path.
const projectRoot = Effect.fn('TraceDecay.projectRoot')(function* (workspaceRoot) {
  const stdout = yield* Effect.tryPromise({
    try: signal => runGit(workspaceRoot, ['worktree', 'list', '--porcelain', '-z'], { signal }),
    catch: unavailable,
  });
  const paths = stdout.split('\0').filter(line => line.startsWith('worktree ')).map(line => resolve(line.slice(9)));
  if (!paths[0] || !paths.includes(workspaceRoot)) return yield* invalidInput();
  return yield* checkoutDirectory(paths[0]);
});

const historyCheckout = root => checkoutIdentity(root).pipe(Effect.mapError(unavailable));
const historyCheckoutId = root => Effect.map(historyCheckout(root), checkout => checkout.checkoutId);

// Embedders supply their own signal. CLI and MCP run these same effects inside
// their invocation scope so interruption waits for open stores and readers.
const asPromise = program => async options => {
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

// Explicit adoption is separate from an inspection. A checkout's old revision is
// preserved alongside the new shared sequence, even when both started at one.
const adopt = Effect.fn('TraceDecay.adoptHistory')(function* ({ root, history, signal }) {
  if (!history || history === ':memory:') return yield* invalidInput();
  const { root: workspaceRoot, projectId: project, checkoutId } = yield* historyCheckout(root);
  const primary = yield* projectRoot(workspaceRoot);
  const checkout = identity(workspaceRoot);
  const shared = primary === workspaceRoot;
  const { db, verifyIdentity } = yield* decisionFile(history, { create: false, write: true });
  yield* beginDecisionWrite(db);
  signal?.throwIfAborted();
  const result = yield* historyOperation(() => {
    const { latest } = db.prepare(`SELECT coalesce(max(revision), 0) AS latest
      FROM tracedecay_decisions WHERE project=?`).get(project);
    if (!shared && db.prepare('SELECT 1 FROM tracedecay_decisions WHERE project=? LIMIT 1').get(identity(primary)))
      throw new StandaloneError({ reason: 'incompatible' });
    const old = db.prepare(`SELECT revision, path, record FROM tracedecay_decisions
      WHERE project=? ORDER BY revision`);
    let count = 0;
    for (const row of old.iterate(checkout)) {
      signal?.throwIfAborted();
      let decision;
      try {
        decision = parseDecision(JSON.parse(row.record), strict);
      } catch {
        throw invalidRecord();
      }
      count++;
      if (decision.threadId !== null || decision.path !== row.path || decision.revision !== row.revision ||
          (!shared && (decision.worktree !== checkout || decision.checkoutRevision !== undefined)) ||
          row.revision !== count || !Number.isSafeInteger(latest + count)) throw invalidRecord();
    }
    signal?.throwIfAborted();
    if (shared && count && latest) throw conflict();
    // The main sequence may already include linked decisions and adoption revisions.
    const moved = shared ? db.prepare('UPDATE tracedecay_decisions SET project=? WHERE project=?')
      .run(project, checkout) : db.prepare(`UPDATE tracedecay_decisions
      SET project=?, revision=revision+?,
          record=json_set(record, '$.checkoutRevision', revision, '$.revision', revision+?)
      WHERE project=?`).run(project, latest, latest, checkout);
    if (moved.changes !== count) throw invalidRecord();
    return { moved: count, projectRevision: latest + count };
  });
  if ((yield* historyCheckout(workspaceRoot)).checkoutId !== checkoutId) return yield* unavailable();
  yield* verifyIdentity.pipe(Effect.mapError(decisionHistoryError));
  yield* historyOperation(() => db.exec('COMMIT'));
  return result;
});

export const adoptHistory = asPromise(adopt);

const prepareImpact = Effect.fn('TraceDecay.prepareImpact')(function* ({ root, history, path, symbol, note, signal, analysis, expected }) {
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
      // Path-only rows cannot prove which repository created them. Require explicit adoption.
      throw new StandaloneError({ reason: 'incompatible' });
    }
    // The collection revision and the path's records must come from the same SQLite snapshot.
    return db.prepare(`SELECT latest.revision AS projectRevision, recent.revision, recent.record
      FROM (SELECT coalesce(max(revision), 0) AS revision FROM tracedecay_decisions WHERE project=?) latest
      LEFT JOIN (SELECT revision, record FROM tracedecay_decisions WHERE project=? AND path=? AND record<>?
        ORDER BY revision DESC LIMIT 5) recent ON true
      ORDER BY recent.revision DESC`);
  });
  let list = yield* prepareList;
  const decisions = {
    read: path => Effect.gen(function* () {
      if (!list) return { revision: 0, more: false, items: [] };
      const rows = yield* historyOperation(() => list.all(projectId, projectId, path, retracted));
      const items = [];
      for (const row of rows.slice(0, 4)) {
        if (row.record === null) break;
        const item = yield* decodeRecord(row.record).pipe(Effect.mapError(invalidRecord));
        if (row.revision !== item.revision) return yield* invalidRecord();
        items.push(item);
      }
      return { revision: rows[0].projectRevision, more: rows.length > 4, items };
    }),
  };
  if (analysis === undefined) {
    analysis = yield* openReader({ workspaceRoot, projectId }).pipe(
      Effect.match({
        onFailure: () => () => Effect.succeed({ state: 'unavailable' }),
        onSuccess: readAnalysis,
      }),
    );
  }
  const checkedRead = (code = analysis) => Effect.gen(function* () {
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
  if (!db || result.analysis.state !== 'ready') return yield* unavailable();
  const { digest, worktree } = result.analysis;
  if (expected && (expected.digest !== digest || expected.worktree !== worktree))
    return yield* new StandaloneError({ reason: 'stale' });
  if (expected && expected.projectRevision !== result.projectRevision) return yield* conflict();
  const safeNote = redactCredentials(note);
  const input = yield* Schema.decodeUnknownEffect(RememberInput)({
    path, digest, worktree, note: safeNote, projectRevision: result.projectRevision,
  }).pipe(Effect.mapError(invalidInput));
  const record = parseDecision({ ...input, revision: result.projectRevision + 1,
    threadId: null, authoredAt: new Date().toISOString() });
  // Reading the checkout can index it natively. Do that without the writer
  // lock, which would refuse every other writer of this history while it is
  // held. The final read reuses this analysis to check the citation, and the
  // revision comparison refuses a save when another decision was appended
  // after the sequence was read above.
  const current = yield* analysis(request);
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
    return { result: { ...recorded, ...(safeNote !== note && { credentialsRedacted: true }) }, transaction: db };
  }).pipe(Effect.onError(() => rollback));
});

const finishImpact = Effect.fn('TraceDecay.finishImpact')(function* ({ result, transaction }) {
  if (transaction) yield* historyOperation(() => transaction.exec('COMMIT'));
  return result;
});

const impact = (input, reads) => {
  const read = prepareImpact(input);
  return Effect.flatMap(reads ? reads.within('file-impact', read) : read, finishImpact);
};

export const standalone = asPromise(({ root, history, path, symbol, note, signal }) =>
  impact({ root, history, path, symbol, note, signal }));

const openClient = Effect.fn('TraceDecay.openClient')(function* (options, session) {
  const { root, history, deadlineMs = standaloneReads.deadlineMs } = yield* Schema.decodeUnknownEffect(ClientOptions, strict)(options)
    .pipe(Effect.mapError(invalidInput));
  const reads = makeReads({ ...standaloneReads, deadlineMs });
  const checkout = yield* reads.within('checkout', checkoutIdentity(root));
  if (history === ':memory:' || history?.includes('\0')) return yield* invalidInput();
  const store = history === undefined ? undefined : resolve(history);
  const invoke = asPromise(({ method, input, signal }) => Effect.gen(function* () {
    const request = yield* Schema.decodeUnknownEffect(clientMethods[method].input, strict)(input)
      .pipe(Effect.mapError(invalidInput));
    if (method === 'remember' && history === undefined) return yield* invalidInput();
    const useQueries = session ?? (yield* openStandaloneQuerySession({ root: checkout.root, open: openStandaloneQueries, reads }));
    if (method === 'fileImpact' || method === 'remember') {
      const owner = yield* Effect.scope;
      const read = useQueries(reader => {
        if (reader.checkoutId !== checkout.checkoutId) return Effect.fail(unavailable());
        return Scope.provide(prepareImpact({
          root: checkout.root, history: store, path: request.path, symbol: request.symbol,
          note: request.note, expected: method === 'remember' ? request : undefined, analysis: reader.analysis, signal,
        }), owner);
      });
      return yield* finishImpact(yield* reads.within(method, read));
    }
    const answer = yield* reads.within(method, useQueries(reader =>
      reader.checkoutId === checkout.checkoutId ? reader[method](request) : Effect.fail(unavailable())));
    if (method === 'projectCode' && answer.state === 'stale')
      return yield* Effect.fail({ ...answer, reason: 'stale' });
    return answer;
  }));
  return Object.fromEntries(Object.keys(clientMethods).map(method =>
    [method, (input, signal) => invoke({ method, input, signal })]));
});

export const createClient = asPromise(openClient);

// Admit the checkout once per invocation. Every subsequent check verifies the
// original argument and Git common directory without resolving HEAD again.
const checkedHistoryCheckout = root => {
  let checkoutId;
  return Effect.gen(function* () {
    if (checkoutId === undefined) checkoutId = yield* historyCheckoutId(root);
    else yield* verifyQueryCheckout(root, checkoutId).pipe(Effect.mapError(unavailable));
    return checkoutId;
  });
};

const conversation = Effect.fn('TraceDecay.standaloneConversation')(function* ({ root, history, request }) {
  if (typeof history !== 'string' || !history || history === ':memory:' || history.includes('\0'))
    return yield* invalidInput();
  const reading = request?.operation === 'recall' || request?.operation === 'handoff';
  return yield* conversationHistory(history, request, reading ? checkedHistoryCheckout(root) : historyCheckoutId(root));
});

export const standaloneConversation = asPromise(conversation);

// Saved decisions are shared by every worktree of the repository. Each one
// cites the bytes of the checkout that saved it.
const decisions = Effect.fn('TraceDecay.standaloneDecisions')(function* ({ root, history, request }) {
  if (typeof history !== 'string' || !history || history === ':memory:' || history.includes('\0'))
    return yield* invalidInput();
  return yield* decisionHistory(history, request, Effect.map(historyCheckout(root),
    ({ root, projectId, checkoutId }) => ({ root, projectId, checkoutId, worktree: identity(root) })))
    .pipe(Effect.mapError(decisionHistoryError));
});

export const standaloneDecisions = asPromise(decisions);

const automationOptions = ({ root, history, store, config, output, generators }) => ({
  store, config, output, generators,
  ...(history !== undefined && { history: {
    file: history,
    checkout: checkedHistoryCheckout(root).pipe(Effect.mapError(() => new AutomationError({ reason: 'unavailable' }))),
  } }),
});

export const standaloneAutomation = asPromise(options => {
  if ((options.root === undefined) !== (options.history === undefined)) return Effect.fail(invalidInput());
  return standaloneAutomationProgram(automationOptions(options), options.request);
});

const hookRecovery = {
  denied: 'Check the checkout root and private history file. Use capture-status for this provider and session to verify consent.',
  unavailable: 'Check TRACEDECAY_HOOK_HISTORY. For a new private history, use capture-grant only for a session you want to record.',
  'invalid-input': 'Use an absolute TRACEDECAY_HOOK_HISTORY path and check the native event format.',
  'invalid-record': 'Keep the damaged history intact. Export readable exchanges and choose a separate private history file.',
  conflict: 'History is busy. Check capture-status after the other writer finishes.',
  stale: 'Check capture-status and the existing event before resubmitting. This delivery may be a duplicate.',
};

function nativeHookError(provider, history, error) {
  if ((provider !== 'codex' && provider !== 'pi') || error.diagnostic) return error;
  const recovery = !history && error.reason === 'denied'
    ? 'To record events, set TRACEDECAY_HOOK_HISTORY to an absolute private file outside the checkout.'
    : hookRecovery[error.reason];
  return recovery ? { ...error, diagnostic: { recovery } } : error;
}

async function conversationInput(signal) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of addAbortSignal(signal, process.stdin)) {
    bytes += chunk.length;
    if (bytes > conversationFrameBytes) throw invalidInput();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

const streams = { stdout: process.stdout, stderr: process.stderr };
const usage = message => runCli(Effect.fail(new UsageError({ message: 'Usage: ' + message })), streams);

async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true, tokens: true,
      options: Object.fromEntries([
        ...operations.filter(op => op.flag).map(op => [op.name, { type: op.inputFrom === 'argument' ? 'string' : 'boolean' }]),
        ...options.map(option => [option.name, { type: option.value ? 'string' : 'boolean' }]),
      ]),
    });
  } catch (error) {
    if (!error.code?.startsWith('ERR_PARSE_ARGS_')) throw error;
    return usage('tracedecay <checkout> <operation> [options]. Run tracedecay --help for details.');
  }
  const { positionals, values, tokens } = parsed;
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
  const operation = selected[0] ?? operations.find(op => op.flag === null);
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
    if (positionals.length !== (history === undefined ? 0 : 1) || !store || !config || !output)
      return usage('tracedecay ' + operation.usage);
    return runCli(standaloneAutomationCli({
      ...automationOptions({ root, history, store, config, output }), request: values.automation, deadlineMs: budget,
      provider: values['automation-provider'], everyMs: values['automation-every-ms'],
    }), streams);
  }
  if (operation.name === 'file-impact') {
    if (positionals.length < 2 || positionals.length > 3 || (note !== undefined && !history))
      return usage('tracedecay <checkout> <file> [symbol] [--history file [--remember text]]');
    return runCli(Effect.scoped(impact({ root, history, path, symbol, note }, reads).pipe(Effect.tap(result =>
      Effect.sync(() => result.credentialsRedacted && console.warn('The note appeared to contain a credential, so a ' +
        'redacted note was saved. To reword it, retract this decision and save a new one.'))))), streams);
  }
  if (operation.name === 'stored-credentials') {
    if (positionals.length || !history) return usage('tracedecay ' + operation.usage);
    return runCli(Effect.scoped(storedCredentials(history, values['stored-credentials'])), streams);
  }
  if (positionals.length !== 1) return usage('tracedecay ' + operation.usage);
  if (operation.name === 'hook') {
    const file = history ?? process.env.TRACEDECAY_HOOK_HISTORY;
    const program = Effect.scoped(Effect.gen(function* () {
      const frame = yield* Effect.tryPromise({ try: conversationInput, catch: invalidInput });
      return yield* captureHook(root, file, values.hook, frame);
    }));
    if (history !== undefined) return runCli(program, streams);
    // Native hooks must not interpret a receipt as model guidance or a decision.
    const delivery = program.pipe(Effect.asVoid, Effect.mapError(error => nativeHookError(values.hook, file, error)));
    const status = await runCli(delivery, { ...streams, stdout: streams.stderr });
    if (status === 0 && values.hook === 'kiro') streams.stdout.write('{}\n');
    return status;
  }
  if (operation.name === 'decisions') {
    if (!history) return usage('tracedecay ' + operation.usage);
    const program = Effect.gen(function* () {
      if (Buffer.byteLength(values.decisions) > queryFrameBytes) return yield* invalidInput();
      const request = yield* Effect.try({ try: () => JSON.parse(values.decisions), catch: invalidInput });
      return yield* decisions({ root, history, request });
    });
    return runCli(Effect.scoped(program), streams);
  }
  if (operation.name === 'conversation' || operation.name === 'adopt-history') {
    if (!history) return usage('tracedecay ' + operation.usage);
    const program = operation.name === 'adopt-history' ? adopt({ root, history }) : Effect.gen(function* () {
      const frame = yield* Effect.tryPromise({ try: conversationInput, catch: invalidInput });
      const request = yield* decodeHistoryFrame(frame);
      const result = yield* conversation({ root, history, request });
      if (request.provider === 'codex' && result.state === 'enabled' &&
          (request.operation === 'capture-grant' || request.operation === 'capture-status')) {
        console.warn('Capture consent is enabled. Codex hook registration and trust are unverified. ' +
          'Review disabled or modified hooks in /hooks and compare the capture-status cursor before and after a turn.');
      }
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
      const { source, projectCode, fileImpact, remember } = projects.main.git ? yield* openClient(
        { root, ...(history !== undefined && { history }), deadlineMs: budget },
        use => useReader(projects.main.root, use),
      ) : {};
      const run = operation => {
        const invoke = asPromise(({ input }) => reads.within('dashboard', operation(input)));
        return (input, signal) => invoke({ input, signal });
      };
      const data = dashboardProjectMethods(projects, useReader, run, invalidInput, saved);
      const dashboard = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () => startDashboard({ ...(projects.main.git && { source, projectCode, fileImpact, remember }), ...data }, history !== undefined),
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
      const withQueries = (stage, use, editor) => {
        const request = editor?.documents.size
          ? Effect.scoped(Effect.gen(function* () {
              const queries = yield* openStandaloneQueries({ root, editor });
              const result = yield* use(queries);
              yield* queries.verifyEditor;
              return result;
            }))
          : useQueries(queries => editor && queries.checkoutId !== editor.checkoutId ? Effect.fail(unavailable()) : use(queries));
        return reads.within(stage, request);
      };
      if (operation.name === 'lsp') {
        const { serveLspStdio } = yield* Effect.promise(() => import(/* webpackMode: "eager" */ './src/core/lsp.ts'));
        return yield* serveLspStdio({ checkoutPath, withQueries }, stdio);
      }
      const { makeMcpSurface, serveMcpStdio } = yield* Effect.promise(() =>
        import(/* webpackMode: "eager" */ './src/core/mcpSurface.ts'));
      const read = (stage, method) => input => withQueries(stage, queries => queries[method](input));
      const surface = makeMcpSurface({ checkoutPath, queries: {
        source: read('source', 'source'), projectCode: read('project-code', 'partialProjectCode'),
        survey: read('survey', 'survey'),
        fileImpact: input => withQueries('file-impact', queries =>
          impact({ root, history, path: input.path, symbol: input.symbol, analysis: queries.analysis })),
        ...(history !== undefined && {
          decisions: request => withQueries('decisions', () => decisions({ root, history, request })),
          history: input => withQueries('history', queries =>
            conversationHistory(history, input, Effect.succeed(queries.checkoutId))),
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
  const methods = { 'project-code': 'partialProjectCode', survey: 'survey', source: 'source', 'source-range': 'sourceRange' };
  const read = Effect.gen(function* () {
    const json = values[operation.name];
    if (Buffer.byteLength(json) > queryFrameBytes) return yield* invalidInput();
    const input = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(operation.input), strict)(json)
      .pipe(Effect.mapError(invalidInput));
    const reader = yield* openStandaloneQueries({ root });
    const answer = yield* reader[methods[operation.name]](input);
    if (answer.state === 'stale' || answer.state === 'unavailable') {
      const { state, ...citations } = answer;
      return yield* Effect.fail({ reason: state, ...citations });
    }
    return answer;
  });
  return runCli(reads.within(operation.name, Effect.scoped(read)), streams);
}

// The npm launcher runs this from its own entry point.
export async function runCommand() {
  const code = await main();
  // runCli has flushed its output. A second signal can leave a stuck finalizer
  // holding the event loop open even though the operator asked to stop now.
  if (code >= 128) process.exit(code);
  process.exitCode = code;
}

if (import.meta.main) await runCommand();
