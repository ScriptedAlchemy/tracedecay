#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { addAbortSignal } from 'node:stream';
import { parseArgs, promisify } from 'node:util';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import * as Semaphore from 'effect/Semaphore';

import { createReader, repositoryIdentity } from './engine.mjs';
import { Analysis, Decision, ImpactQuery, makeImpact, RememberInput } from './src/core/impact.ts';
import { ProjectCodeQuery, ProjectCodeQueryResult, queryFrameBytes } from './src/core/projectCode.ts';
import { checkoutIdentity } from './src/core/standaloneIdentity.ts';
import { deadlineMs, deadlineState, defaultDeadlineMs, InvocationDeadline, layerInvocationDeadline } from './src/core/deadline.ts';
import { runCli, UsageError } from './src/core/exitStatus.ts';
import { makeSourceLookup, readCheckoutFile } from './src/core/codeSource.ts';
import { makeReadPolicy } from './src/core/readPolicy.ts';
import { readSourceRange } from './src/core/sourceRange.ts';
import { describeOperations, usageText } from './src/core/cliOperations.ts';
import { makeMcpSurface, serveMcpStdio } from './src/core/mcpSurface.ts';
import { checkEvidence, readFileBytes } from './src/core/evidenceFreshness.ts';
import { historySql, openHistoryFile, readDecisionHistoryFile } from './src/historyFile.ts';
import { conversationHistory, conversationFrameBytes } from './src/standaloneHistory.ts';
import { Survey, surveyInput } from './src/core/survey.ts';

class StandaloneError extends Schema.TaggedError()('FeatureProjectStorageError', {
  reason: Schema.Literals(['unavailable', 'invalid-input', 'invalid-record', 'incompatible', 'conflict', 'denied', 'stale']),
  diagnostic: Schema.optionalKey(Schema.Struct({
    checkoutPath: Schema.String, query: Schema.Unknown, recovery: Schema.String,
  })),
}) {}

const invalidInput = () => new StandaloneError({ reason: 'invalid-input' });
const invalidRecord = () => new StandaloneError({ reason: 'invalid-record' });
const unavailable = () => new StandaloneError({ reason: 'unavailable' });
const conflict = () => new StandaloneError({ reason: 'conflict' });
const { CodeAnalysis, DecisionHistory, inspect } = makeImpact('standalone', invalidRecord);
const parseDecision = Schema.decodeUnknownSync(Decision);
const decodeRecord = Schema.decodeUnknownEffect(Schema.fromJsonString(Decision));

const execute = promisify(execFile);
const identity = root => createHash('sha256').update(root).digest('hex');
const addon = resolve(import.meta.dirname, '../../bazel-bin/crates/tracedecay-engine-node/tracedecay_engine_node.node');
const strict = { onExcessProperty: 'error' };

const decisionHistoryError = error => new StandaloneError({ reason: error.reason });
const historyOperation = work => historySql(work, error => error instanceof StandaloneError || error?.name === 'AbortError')
  .pipe(Effect.mapError(error => error instanceof StandaloneError || error?.name === 'AbortError'
    ? error : decisionHistoryError(error)));
const decisionFile = (file, options) => (options
  ? openHistoryFile(file, options) : readDecisionHistoryFile(file)).pipe(Effect.mapError(decisionHistoryError));

const decodeCodeQuery = Schema.decodeUnknownEffect(ProjectCodeQuery, strict);
const decodeCodeResult = Schema.decodeUnknownEffect(ProjectCodeQueryResult, strict);
const decodeSurveyInput = Schema.decodeUnknownEffect(surveyInput, strict);
const decodeSurvey = Schema.decodeUnknownEffect(Survey);

const checkoutDirectory = Effect.fn('TraceDecay.checkoutDirectory')(function* (root) {
  if (typeof root !== 'string' || !root || root.includes('\0') || Buffer.byteLength(root) > 4096)
    return yield* invalidInput();
  const workspaceRoot = yield* Effect.tryPromise({ try: () => realpath(root), catch: unavailable });
  const directory = yield* Effect.tryPromise({ try: () => lstat(workspaceRoot), catch: unavailable });
  if (!directory.isDirectory()) return yield* invalidInput();
  return workspaceRoot;
});

// A code query binds the exact Git root it names. A refused checkout carries
// the searched path, the problem and a rerun command. An answer whose cited
// files changed after indexing is withheld as `stale`.
export const openStandaloneQueries = Effect.fn('TraceDecay.openStandaloneQueries')(function* (options) {
  // The native scope is the physical checkout, so a repository recreated at
  // this path or reached through an alias never shares a prior scope.
  const { root: workspaceRoot, checkoutId } = yield* checkoutIdentity(options?.root);
  const evidence = checkEvidence({ checkoutPath: workspaceRoot, readFile: options?.readSource ?? readFileBytes });
  const closeReader = reader => Effect.sync(() => reader.close());
  const reader = yield* Effect.acquireRelease(
    Effect.try({ try: () => createReader({ workspaceRoot, projectId: checkoutId }, addon), catch: unavailable }),
    closeReader,
  );
  yield* Effect.promise(() => reader.ready);
  const access = yield* Semaphore.make(1);
  const query = input => access.withPermit(Effect.tryPromise({
    try: () => reader.query(null, input),
    catch: unavailable,
  }).pipe(Effect.onInterrupt(() => closeReader(reader))));
  // The reader searches only this checkout. Name it and the failed request so
  // the caller can rerun in the checkout that holds the path or symbol.
  const unanswered = request => new StandaloneError({ reason: 'unavailable', diagnostic: {
    checkoutPath: workspaceRoot, query: request,
    recovery: `Check that the requested path or symbol exists in ${JSON.stringify(workspaceRoot)}, ` +
      'or run standalone.mjs with the checkout that contains it.',
  } });
  // The native answer before its citations are checked. Source lookup checks
  // its own file against the same generation.
  const nativeCode = input => Effect.gen(function* () {
    const projectCode = yield* decodeCodeQuery(input).pipe(Effect.mapError(invalidInput));
    const result = yield* decodeCodeResult(yield* query({ projectCode }).pipe(Effect.mapError(() => unanswered(projectCode))))
      .pipe(Effect.mapError(() => unanswered(projectCode)));
    if (result.operation !== projectCode.operation || result.checkoutPath !== workspaceRoot)
      return yield* unanswered(projectCode);
    return result;
  });
  const sources = makeSourceLookup({
    checkoutPath: workspaceRoot, projectCode: nativeCode, readFile: readCheckoutFile(workspaceRoot),
  });
  return {
    source: sources.lookup,
    // Caller-supplied paths pass the read policy: tracked or untracked files
    // only, never ignored files, Git internals or paths outside the checkout.
    sourceRange: input => Effect.flatMap(makeReadPolicy(workspaceRoot), policy => readSourceRange(input, policy.readAllowed)),
    projectCode: input => Effect.gen(function* () {
      const result = yield* nativeCode(input);
      const checked = yield* evidence(result);
      if (checked.state === 'current') return result;
      const { operation, changed, unverified } = checked;
      return { state: 'stale', checkoutPath: workspaceRoot, operation, changed, unverified };
    }),
    survey: input => Effect.gen(function* () {
      const survey = yield* decodeSurveyInput(input).pipe(Effect.mapError(invalidInput));
      const value = yield* query({ survey: { ...survey, environmentId: 'standalone' } })
        .pipe(Effect.mapError(() => unanswered(survey)));
      return yield* decodeSurvey(value).pipe(Effect.mapError(() => unanswered(survey)));
    }),
  };
});

// Git lists the main checkout first, including when called from a detached worktree.
// Older versions keyed shared histories solely by this path.
async function projectRoot(workspaceRoot, signal) {
  const { stdout } = await execute('git', [
    '--no-optional-locks', '-c', 'core.fsmonitor=false', 'worktree', 'list', '--porcelain', '-z',
  ], {
    cwd: workspaceRoot, signal, timeout: 5000,
    env: { SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' },
  }).catch(() => {
    signal?.throwIfAborted();
    throw unavailable();
  });
  const paths = stdout.split('\0').filter(line => line.startsWith('worktree ')).map(line => line.slice(9));
  if (!paths[0] || !paths.includes(workspaceRoot)) throw invalidInput();
  return Effect.runPromise(checkoutDirectory(paths[0]));
}

const historyProject = (root, signal) => Effect.tryPromise({
  try: () => repositoryIdentity(root, signal), catch: unavailable,
});

// Explicit adoption is separate from an inspection. A checkout's old revision is
// preserved alongside the new shared sequence, even when both started at one.
export async function adoptHistory({ root, history, signal }) {
  signal?.throwIfAborted();
  if (!history || history === ':memory:') throw invalidInput();
  const workspaceRoot = await Effect.runPromise(checkoutDirectory(root));
  const primary = await projectRoot(workspaceRoot, signal);
  const project = await Effect.runPromise(historyProject(workspaceRoot, signal), { signal });
  const checkout = identity(workspaceRoot);
  const shared = primary === workspaceRoot;
  const program = Effect.gen(function* () {
    const { db, verifyIdentity } = yield* decisionFile(history, { create: false, write: true });
    yield* historyOperation(() => db.exec('BEGIN IMMEDIATE'));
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
    yield* verifyIdentity.pipe(Effect.mapError(decisionHistoryError));
    yield* historyOperation(() => db.exec('COMMIT'));
    return result;
  });
  return Effect.runPromise(Effect.scoped(program), { signal });
}

export async function standalone({ root, history, path, symbol, note, signal }) {
  signal?.throwIfAborted();
  const request = Schema.decodeUnknownSync(ImpactQuery)({ path, ...(symbol && { symbol }) });
  const workspaceRoot = await Effect.runPromise(checkoutDirectory(root));
  const primary = history ? await projectRoot(workspaceRoot, signal) : workspaceRoot;
  const projectId = history
    ? await Effect.runPromise(historyProject(workspaceRoot, signal), { signal })
    : identity(primary);
  signal?.throwIfAborted();
  const program = Effect.gen(function* () {
    const write = history !== undefined && note !== undefined;
    const opened = history === undefined ? null : yield* decisionFile(history, write ? { create: true, write: true } : undefined);
    const db = opened?.db;
    const list = yield* historyOperation(() => {
      if (!db) return null;
      if (write) db.exec(`BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS tracedecay_decisions (
        project TEXT NOT NULL, revision INTEGER NOT NULL, path TEXT NOT NULL, record TEXT NOT NULL,
        PRIMARY KEY (project, revision)
      ) STRICT`);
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
        LEFT JOIN (SELECT revision, record FROM tracedecay_decisions WHERE project=? AND path=?
          ORDER BY revision DESC LIMIT 5) recent ON true
        ORDER BY recent.revision DESC`);
    });
    const decisions = {
      read: path => Effect.gen(function* () {
        if (!list) return { revision: 0, more: false, items: [] };
        const rows = yield* historyOperation(() => list.all(projectId, projectId, path));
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
    const reader = yield* Effect.acquireRelease(
      Effect.try(() => createReader({ workspaceRoot, projectId }, addon)).pipe(Effect.orElseSucceed(() => null)),
      reader => Effect.sync(() => reader?.close()),
    );
    const read = inspect(request).pipe(
      Effect.provideService(DecisionHistory, decisions),
      Effect.provideService(CodeAnalysis, {
        read: input => reader ? Effect.tryPromise(() => reader.query(null, input)).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Analysis)),
          Effect.orElseSucceed(() => ({ state: 'unavailable' })),
        ) : Effect.succeed({ state: 'unavailable' }),
      }),
    );
    const checkedRead = Effect.gen(function* () {
      const result = yield* read;
      if (history && (yield* historyProject(workspaceRoot, signal)) !== projectId)
        return yield* unavailable();
      if (opened) yield* opened.verifyIdentity.pipe(Effect.mapError(decisionHistoryError));
      return result;
    });
    const result = yield* checkedRead;
    if (note === undefined) return result;
    if (!db || result.analysis.state !== 'ready')
      return yield* Effect.fail(new Error('Saving a decision requires --history and an indexed source.'));
    const { digest, worktree } = result.analysis;
    const input = Schema.decodeUnknownSync(RememberInput)({
      path, digest, worktree, note, projectRevision: result.projectRevision,
    });
    const record = parseDecision({ ...input, revision: result.projectRevision + 1,
      threadId: null, authoredAt: new Date().toISOString() });
    signal?.throwIfAborted();
    const saved = yield* historyOperation(() => db.prepare(`INSERT INTO tracedecay_decisions (project,revision,path,record)
      SELECT ?,?,?,? WHERE (SELECT coalesce(max(revision), 0) FROM tracedecay_decisions WHERE project=?)=?`)
      .run(projectId, record.revision, path, JSON.stringify(record), projectId, result.projectRevision));
    if (!saved.changes) return yield* conflict();
    const recorded = yield* checkedRead;
    yield* historyOperation(() => db.exec('COMMIT'));
    return recorded;
  });
  return Effect.runPromise(Effect.scoped(program), { signal });
}

// A conversation belongs to this physical checkout, including when a linked
// worktree is later removed and another is created at the same path.
export async function standaloneConversation({ root, history, request, signal }) {
  signal?.throwIfAborted();
  if (typeof history !== 'string' || !history || history === ':memory:' || history.includes('\0'))
    throw invalidInput();
  const checkout = Effect.gen(function* () {
    const directory = yield* checkoutDirectory(root);
    const stat = yield* Effect.tryPromise({ try: () => lstat(directory, { bigint: true }), catch: unavailable });
    const project = yield* historyProject(directory, signal);
    return identity(JSON.stringify([project, directory, String(stat.dev), String(stat.ino), String(stat.birthtimeNs)]));
  });
  return Effect.runPromise(Effect.scoped(conversationHistory(history, request, checkout)), { signal });
}

async function conversationInput(signal) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of addAbortSignal(signal, process.stdin)) {
    bytes += chunk.length;
    if (bytes > conversationFrameBytes) throw invalidInput();
    chunks.push(chunk);
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw invalidInput();
  }
}

async function historyResult(signal, run) {
  try {
    return await run();
  } catch (error) {
    if (!signal.aborted && !error.reason && !deadlineState(error)) throw error;
    process.exitCode = 1;
    if (signal.aborted) return { state: 'cancelled' };
    const deadline = deadlineState(error);
    if (deadline) return deadline;
    return { state: error.reason, ...(error.diagnostic && { diagnostic: error.diagnostic }) };
  }
}

if (import.meta.main) {
  const { positionals, values } = parseArgs({
    allowPositionals: true, options: {
      history: { type: 'string' }, remember: { type: 'string' }, 'adopt-history': { type: 'boolean' },
      conversation: { type: 'boolean' },
      'project-code': { type: 'string', multiple: true }, survey: { type: 'string', multiple: true },
      source: { type: 'string', multiple: true }, 'source-range': { type: 'string', multiple: true },
      'deadline-ms': { type: 'string' }, help: { type: 'boolean' }, 'list-operations': { type: 'boolean' },
      mcp: { type: 'boolean' },
    },
  });
  if (values.help || values['list-operations']) {
    process.stdout.write(values.help ? usageText() : JSON.stringify(describeOperations()) + '\n');
    process.exit(0);
  }
  // Each code operation flag and the reader method that serves it.
  const codeFlags = { 'project-code': 'projectCode', survey: 'survey', source: 'source', 'source-range': 'sourceRange' };
  const codeFlag = Object.keys(codeFlags).find(flag => values[flag]);
  const adopt = values['adopt-history'];
  const [root, path, symbol] = positionals;
  if (values.mcp) {
    const budget = values['deadline-ms'] === undefined ? defaultDeadlineMs : Number(values['deadline-ms']);
    const others = Object.entries(values).filter(([name, value]) => value !== undefined && !['mcp', 'deadline-ms'].includes(name));
    if (positionals.length !== 1 || others.length)
      throw new Error('Usage: standalone.mjs <checkout> --mcp [--deadline-ms n]');
    if (!/^\d+$/.test(values['deadline-ms'] ?? '1') || !Schema.is(deadlineMs)(budget))
      throw new Error('Usage: --deadline-ms takes an integer from 1 to 600000');
    // Each tool call opens, indexes and answers within its own scope and
    // deadline, so a cancelled call never leaves a closed reader behind.
    const bounded = (stage, effect) => Effect.gen(function* () {
      const deadline = yield* InvocationDeadline;
      return yield* deadline.within(stage, Effect.scoped(effect));
    }).pipe(Effect.provide(layerInvocationDeadline(budget)));
    const read = (stage, method) => input =>
      bounded(stage, Effect.flatMap(openStandaloneQueries({ root }), reader => reader[method](input)));
    const surface = makeMcpSurface({ checkoutPath: resolve(root), queries: {
      source: read('source', 'source'), projectCode: read('project-code', 'projectCode'),
      survey: read('survey', 'survey'),
      // File impact reads with an in-memory decision history; MCP never writes decisions.
      fileImpact: input => bounded('file-impact', Effect.tryPromise({
        try: signal => standalone({ root, path: input.path, symbol: input.symbol, signal }), catch: error => error,
      })),
    } });
    const controller = new AbortController();
    process.once('SIGINT', () => controller.abort());
    process.once('SIGTERM', () => controller.abort());
    await Effect.runPromise(serveMcpStdio(surface, { input: process.stdin, output: process.stdout }),
      { signal: controller.signal }).catch(error => {
      if (!controller.signal.aborted) throw error;
    });
    process.exit(0);
  }
  const controller = new AbortController();
  const options = { root, history: values.history, signal: controller.signal };
  let result;
  if (values['deadline-ms'] !== undefined && !codeFlag)
    throw new Error('Usage: --deadline-ms applies to --project-code, --source, --source-range and --survey');
  if (!codeFlag) process.once('SIGINT', () => controller.abort());
  if (codeFlag) {
    // Code queries run under runCli: one JSON line, exit 0 or 1, 2 for usage,
    // 130/143 after a signal once the reader is closed.
    const inputs = Object.keys(codeFlags).flatMap(flag => values[flag] ?? []);
    const method = codeFlags[codeFlag];
    const budget = values['deadline-ms'] === undefined ? defaultDeadlineMs : Number(values['deadline-ms']);
    const usage = positionals.length !== 1 || inputs.length !== 1 || adopt || values.conversation ||
        values.history !== undefined || values.remember !== undefined
      ? 'Usage: standalone.mjs <checkout> (--project-code | --source | --source-range | --survey) JSON [--deadline-ms n]'
      : !/^\d+$/.test(values['deadline-ms'] ?? '1') || !Schema.is(deadlineMs)(budget)
        ? 'Usage: --deadline-ms takes an integer from 1 to 600000' : undefined;
    // One budget covers opening, indexing and answering. On expiry the reader
    // is cancelled and closed before the typed result is printed.
    const read = Effect.gen(function* () {
      if (Buffer.byteLength(inputs[0]) > queryFrameBytes) return yield* invalidInput();
      const input = yield* Effect.try({ try: () => JSON.parse(inputs[0]), catch: invalidInput });
      const reader = yield* openStandaloneQueries({ root });
      const answer = yield* reader[method](input);
      // A stale or unavailable answer is a typed failure on the CLI, carrying its evidence.
      if (answer.state === 'stale' || answer.state === 'unavailable') {
        const { state, ...citations } = answer;
        return yield* Effect.fail({ reason: state, ...citations });
      }
      return answer;
    });
    const program = usage ? Effect.fail(new UsageError({ message: usage })) : Effect.gen(function* () {
      const deadline = yield* InvocationDeadline;
      return yield* deadline.within(codeFlag, Effect.scoped(read));
    }).pipe(Effect.provide(layerInvocationDeadline(budget)));
    process.exit(await runCli(program, { stdout: process.stdout, stderr: process.stderr }));
  }
  if (values.conversation) {
    if (positionals.length !== 1 || !values.history || adopt || values.remember !== undefined ||
        values['project-code'] || values.survey)
      throw new Error('Usage: standalone.mjs <checkout> --history file --conversation < request.json');
    result = await historyResult(options.signal, async () => {
      const request = await conversationInput(options.signal);
      return standaloneConversation({ ...options, request });
    });
  } else {
    if (adopt && (positionals.length !== 1 || !values.history || values.remember !== undefined))
      throw new Error('Usage: standalone.mjs <checkout> --history file --adopt-history');
    if (!adopt && (positionals.length < 2 || positionals.length > 3))
      throw new Error('Usage: standalone.mjs <checkout> <relative path> [symbol] [--history file] [--remember text]');
    const run = () => adopt ? adoptHistory(options) : standalone({ ...options, path, symbol, note: values.remember });
    result = options.history ? await historyResult(options.signal, run) : await run();
  }
  process.stdout.write(JSON.stringify(result) + '\n');
}
