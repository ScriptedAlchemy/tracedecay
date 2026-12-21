import type { DatabaseSync } from 'node:sqlite';
import * as Effect from 'effect/Effect';
import * as Schedule from 'effect/Schedule';
import * as Schema from 'effect/Schema';
import { captureGapRequest, conversationFrameBytes, decodeHistoryBody, type EvidenceGapBody } from './historyArchive.ts';
import { advanceCapture, captureRequest, checkCapture, ensureCaptureSchema, handleCaptureRequest, requireCaptureLedger } from './historyCapture.ts';
import { exportHistory, exportRequest } from './historyExport.ts';
import {
  exchangeTable, historySql as database, openHistoryFile, recentIndex, requireStandaloneHistory, signalInvalidation,
} from './historyFile.ts';
import { handleHistoryImport, importRequest } from './historyImport.ts';
import {
  citations, ConversationError, exchangeRequest, hash, readExchange, readConversationWindow,
  type ConversationBody, type CurrentRun,
} from './lcm/standaloneConversation.ts';

const stale = () => new ConversationError({ reason: 'stale' });
const invalidRecord = () => new ConversationError({ reason: 'invalid-record' });
const invalidInput = () => new ConversationError({ reason: 'invalid-input' });
export { conversationFrameBytes };
export const standaloneHistoryRequest = Schema.Union([
  exchangeRequest, captureRequest, captureGapRequest, importRequest, exportRequest,
]);
export type StandaloneHistoryRequest = typeof standaloneHistoryRequest.Type;
const decodeRequest = Schema.decodeUnknownEffect(standaloneHistoryRequest, { onExcessProperty: 'error' });

export const decodeHistoryFrame = Effect.fn('TraceDecay.decodeHistoryFrame')(function* (frame: Uint8Array) {
  if (frame.byteLength > conversationFrameBytes) return yield* invalidInput();
  const json: unknown = yield* Effect.try({
    try: () => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(frame)),
    catch: invalidInput,
  });
  return yield* decodeRequest(json).pipe(Effect.mapError(invalidInput));
});

type GapRun = Omit<CurrentRun, 'body'> & { readonly body: EvidenceGapBody };
type HistoryRun = Omit<CurrentRun, 'body'> & { readonly body: ConversationBody | EvidenceGapBody };
const isExchange = (run: HistoryRun): run is CurrentRun => 'messages' in run.body;
const isGap = (run: HistoryRun): run is GapRun => 'gap' in run.body;
const evidenceGap = (run: GapRun) => ({
  runId: run.runId, revision: run.revision, gap: run.body.gap,
});

const loadRun = Effect.fn('TraceDecay.loadConversationRun')(function* (
  scope: string, row: Record<string, unknown>,
): Effect.fn.Return<HistoryRun, ConversationError> {
  const { runId, revision, record } = row;
  if (typeof runId !== 'string' || typeof revision !== 'string') return yield* invalidRecord();
  if (record === null) return yield* stale();
  if (typeof record !== 'string') return yield* invalidRecord();
  const body = yield* decodeHistoryBody(record).pipe(Effect.mapError(invalidRecord));
  if (hash([scope, runId, body]) !== revision) return yield* invalidRecord();
  return { runId, revision, body };
});

const findRun = (db: DatabaseSync, scope: string, runId: string) => database(() =>
  db.prepare('SELECT runId, revision, record FROM tracedecay_exchanges WHERE scope=? AND runId=?').get(scope, runId));

const applyRequest = Effect.fn('TraceDecay.applyHistoryRequest')(function* (
  db: DatabaseSync, scope: string, input: StandaloneHistoryRequest,
) {
  const capturing = input.operation === 'record' || input.operation === 'capture-gap';
  switch (input.operation) {
    case 'capture-status':
    case 'capture-grant':
    case 'capture-revoke': {
      yield* requireCaptureLedger(db);
      const state = yield* handleCaptureRequest(db, scope, input);
      return state.state === 'enabled'
        ? { state: state.state, consentRevision: state.revision, cursor: state.cursor }
        : state;
    }
    case 'export':
      return yield* exportHistory(db, scope, input);
    case 'import':
      yield* requireCaptureLedger(db);
      return yield* handleHistoryImport(db, scope, input);
    case 'erase':
      yield* handleCaptureRequest(db, scope, { ...input, operation: 'capture-revoke' });
      return yield* handleHistoryImport(db, scope, input);
    case 'record':
    case 'capture-gap':
      yield* requireCaptureLedger(db);
      yield* checkCapture(db, scope, input.consentRevision, input.cursor);
  }
  if (input.operation === 'recall' || input.operation === 'handoff') {
    const rows = yield* database(() => db.prepare(`SELECT runId, revision, record FROM tracedecay_exchanges
      WHERE scope=? AND record IS NOT NULL ORDER BY sequence DESC LIMIT 25`).all(scope));
    if (!rows.length) return yield* new ConversationError({ reason: 'unavailable' });
    const recent = yield* Effect.forEach(rows.slice(0, 24), row => loadRun(scope, row));
    const gaps = recent.filter(isGap).map(evidenceGap);
    const window = yield* readConversationWindow(input, recent.filter(isExchange), rows.length > 24);
    return gaps.length ? { ...window, gaps } : window;
  }

  const { runId } = input;
  const insert = capturing && input.revision === null;
  const row = yield* findRun(db, scope, runId);
  if (!row && !insert) return yield* new ConversationError({ reason: 'denied' });
  const current = row ? yield* loadRun(scope, row) : null;
  if (input.operation !== 'plan' && input.revision !== (current?.revision ?? null)) return yield* stale();
  if (input.operation === 'plan' || input.operation === 'expand') {
    if (!current) return yield* new ConversationError({ reason: 'denied' });
    const { body } = current;
    if ('gap' in body) return { state: 'evidence-gap', ...evidenceGap({ ...current, body }) };
    return yield* readExchange(input, { ...current, body });
  }

  const previous = input.revision;
  let body: ConversationBody | EvidenceGapBody | null = null;
  if (input.operation === 'record') body = { previous, messages: input.messages, summary: null };
  if (input.operation === 'capture-gap') body = { previous, gap: input.gap };
  if (input.operation === 'publish') {
    if (!current || !isExchange(current)) return yield* new ConversationError({ reason: 'denied' });
    body = { previous, messages: current.body.messages, summary: input.summary };
  }
  const revision = hash([scope, runId, body ?? { previous }]);
  const record = body && JSON.stringify(body);
  const result = yield* database(() => insert
    ? db.prepare('INSERT INTO tracedecay_exchanges(scope, runId, revision, record) VALUES (?,?,?,?)')
      .run(scope, runId, revision, record)
    : db.prepare('UPDATE tracedecay_exchanges SET revision=?, record=? WHERE scope=? AND runId=? AND revision=?')
      .run(revision, record, scope, runId, previous));
  if (result.changes !== 1) return yield* stale();
  if (!body) {
    yield* signalInvalidation(db, scope, 'redact');
    return { runId, revision, redacted: true };
  }
  if (capturing) {
    const cursor = yield* advanceCapture(db, scope, input.consentRevision, input.cursor);
    return 'gap' in body ? { state: 'evidence-gap', ...evidenceGap({ runId, revision, body }), cursor }
      : { runId, revision, sources: citations({ runId, revision, body }), published: false, cursor };
  }
  if ('gap' in body) return yield* invalidRecord();
  return { runId, revision, sources: citations({ runId, revision, body }), published: true };
});

const backoff = Schedule.spaced(25).pipe(Schedule.jittered);
const waitForLock = <A, E, R>(effect: Effect.Effect<A, E, R>, until?: number) =>
  until === undefined ? effect : effect.pipe(Effect.retry({
    while: error => error instanceof ConversationError && error.reason === 'conflict' && performance.now() < until,
    schedule: backoff,
  }));

type CaptureSession = { readonly provider: string; readonly sessionId: string };
const enabledCapture = Effect.fn('TraceDecay.enabledCapture')(function* (
  db: DatabaseSync, scope: string, session: CaptureSession,
) {
  yield* requireCaptureLedger(db);
  const state = yield* handleCaptureRequest(db, scope, { ...session, operation: 'capture-status' });
  if (state.state !== 'enabled') return yield* new ConversationError({ reason: 'denied' });
  return state;
});

// Closing the connection rolls back any pending write, including interruption
// during the final Git check. Reads don't hold a writer lock across that check.
const historyTransaction = Effect.fn('TraceDecay.historyTransaction')(function* <A, E, B, R>(
  file: string, options: {
    readonly create: boolean;
    readonly write: boolean;
    readonly waitUntil?: number;
    readonly replay?: { readonly scope: string; readonly session: CaptureSession; readonly runId: string };
  },
  project: string, checkout: Effect.Effect<string, E>,
  body: (db: DatabaseSync) => Effect.Effect<A, B, R>,
) {
  const { create, write, waitUntil } = options;
  const { db, identity, verifyIdentity } = yield* openHistoryFile(file, {
    create, write, busyTimeoutMs: waitUntil === undefined ? 0 : 250,
  });
  const dataVersion = () => {
    const version = db.prepare('PRAGMA data_version').get()?.data_version;
    if (typeof version !== 'number') throw invalidRecord();
    return version;
  };
  if (options.replay) {
    const { scope, session, runId } = options.replay;
    const exists = yield* database(() =>
      db.prepare('SELECT 1 FROM tracedecay_exchanges WHERE scope=? AND runId=?').get(scope, runId));
    if (exists) {
      const before = yield* database(dataVersion);
      yield* enabledCapture(db, scope, session);
      const row = yield* findRun(db, scope, runId);
      if (row && row.record !== null) yield* loadRun(scope, row);
      if ((yield* checkout) !== project || (yield* verifyIdentity) !== identity) return yield* stale();
      if (row && (yield* database(dataVersion)) === before) return yield* stale();
    }
  }
  if (write) {
    // Before the first commit SQLite may spill evidence pages while page one
    // is still empty. A restarted reader cannot distinguish that file from an
    // unsupported store. Keep this bounded initialization in the pager cache.
    if (create && (yield* database(() => db.prepare('PRAGMA page_count').get()?.page_count)) === 0)
      yield* database(() => db.exec('PRAGMA cache_spill = OFF'));
    yield* waitForLock(database(() => db.exec('BEGIN IMMEDIATE')), waitUntil);
    yield* requireStandaloneHistory(db);
  }
  const initial = yield* database(dataVersion);
  const result = yield* body(db);
  // SQLITE_BUSY at COMMIT leaves the transaction open. Recheck its ownership
  // after each wait without admitting the observation again.
  yield* waitForLock(Effect.gen(function* () {
    if ((yield* checkout) !== project || (yield* verifyIdentity) !== identity ||
        (yield* database(dataVersion)) !== initial) return yield* stale();
    if (write) yield* database(() => db.exec('COMMIT'));
  }), waitUntil);
  return result;
});

export const conversationHistory = Effect.fn('TraceDecay.conversationHistory')(function* <E>(
  file: string, request: unknown, checkout: Effect.Effect<string, E>,
) {
  const input = yield* decodeRequest(request).pipe(Effect.mapError(invalidInput));
  const project = yield* checkout;
  const scope = hash([project, input.provider, input.sessionId]);
  if (input.operation === 'import') {
    if (Buffer.byteLength(JSON.stringify(input)) > conversationFrameBytes)
      return yield* invalidInput();
    if (input.archive.scope !== scope) return yield* new ConversationError({ reason: 'denied' });
  }
  const create = input.operation === 'capture-grant' || input.operation === 'import';
  const capturing = input.operation === 'record' || input.operation === 'capture-gap';
  const write = create || input.operation === 'capture-revoke' || capturing ||
    input.operation === 'publish' || input.operation === 'redact' || input.operation === 'erase';
  return yield* historyTransaction(file, { create, write }, project, checkout, db => Effect.gen(function* () {
    if ((create || input.operation === 'erase') && !(yield* database(() =>
      db.prepare("SELECT 1 FROM sqlite_schema WHERE name='tracedecay_exchanges'").get()))) {
      yield* ensureCaptureSchema(db);
      yield* database(() => db.exec(`${exchangeTable}; ${recentIndex}`));
    }
    return yield* applyRequest(db, scope, input);
  }));
});

export type CaptureAdmission = (state: { readonly cursor: number; readonly consentRevision: string }) => unknown;

export const captureHistory = Effect.fn('TraceDecay.captureHistory')(function* <E>(
  file: string, session: CaptureSession,
  checkout: Effect.Effect<string, E>, admit: CaptureAdmission, replayRunId?: string,
) {
  const project = yield* checkout;
  const scope = hash([project, session.provider, session.sessionId]);
  const options = {
    create: false, write: true, waitUntil: performance.now() + 2_000,
    ...(replayRunId && { replay: { scope, session, runId: replayRunId } }),
  };
  const attempt = historyTransaction(file, options, project, checkout, db => Effect.gen(function* () {
    const state = yield* enabledCapture(db, scope, session);
    const input = yield* decodeRequest(admit({ cursor: state.cursor, consentRevision: state.revision }))
      .pipe(Effect.mapError(invalidInput));
    if ((input.operation !== 'record' && input.operation !== 'capture-gap') ||
        input.provider !== session.provider || input.sessionId !== session.sessionId ||
        (replayRunId !== undefined && input.runId !== replayRunId)) return yield* invalidInput();
    return yield* applyRequest(db, scope, input);
  }));
  return yield* waitForLock(Effect.scoped(attempt), options.waitUntil);
});
