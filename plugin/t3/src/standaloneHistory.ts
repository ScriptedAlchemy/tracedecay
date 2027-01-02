import { lstatSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import * as Data from 'effect/Data';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import * as Schedule from 'effect/Schedule';
import * as Schema from 'effect/Schema';
import { ownerHolds, replaceable, settles } from './captureSettled.ts';
import { jsonDigest } from './core/digest.ts';
import { captureGapRequest, conversationFrameBytes, decodeHistoryBody, type EvidenceGapBody } from './historyArchive.ts';
import { advanceCapture, captureRequest, checkCapture, ensureCaptureSchema, handleCaptureRequest, ledgerPresent, requireCaptureLedger } from './historyCapture.ts';
import { abandonedHooks, forgetWithdrawn, lostRunId, markHook, removeHooks, type Marker } from './hookMarkers.ts';
import { exportHistory, exportRequest } from './historyExport.ts';
import {
  exchangeTable, historyFileKey, historySql as database, openHistoryFile, privateFileIdentity, recentIndex, requireStandaloneHistory, signalInvalidation,
} from './historyFile.ts';
import { handleHistoryImport, importRequest, requireCompleteHistoryImport } from './historyImport.ts';
import {
  citations, ConversationError, exchangeRequest, readExchange, readConversationWindow,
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

/** A delivery that did not fail on its own merits. Sending it again can succeed. */
export class DeliveryError extends Data.TaggedError('DeliveryError')<{
  readonly reason: 'incomplete-input' | 'storage-failed';
  readonly diagnostic: { readonly recovery: string };
}> {}
const incompleteInput = () => new DeliveryError({ reason: 'incomplete-input', diagnostic: {
  recovery: 'The input ended early and nothing was saved. Send the complete event again.',
} });
const storageFailed = () => new DeliveryError({ reason: 'storage-failed', diagnostic: {
  recovery: 'The history could not be written and nothing was saved. Check free space and file access, then send the event again.',
} });

// A frame cut short is a delivery fault. Any other malformed frame stays
// invalid however often it is sent. The parser's message can quote the input,
// so only the position at which it stopped is used.
export const parseHistoryFrame = (frame: Uint8Array) => Effect.suspend(() => {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text: string;
  try {
    text = decoder.decode(frame, { stream: true });
  } catch {
    return Effect.fail(invalidInput());
  }
  try {
    const json: unknown = JSON.parse(text);
    decoder.decode();
    return Effect.succeed(json);
  } catch (error) {
    const message = error instanceof SyntaxError ? error.message : '';
    const position = / in JSON at position (\d+) \(line \d+ column \d+\)$/u.exec(message)?.[1];
    return Effect.fail(message === 'Unexpected end of JSON input' ||
      (position !== undefined && Number(position) >= text.length) ? incompleteInput() : invalidInput());
  }
});

export const decodeHistoryFrame = Effect.fn('TraceDecay.decodeHistoryFrame')(function* (frame: Uint8Array) {
  if (frame.byteLength > conversationFrameBytes) return yield* invalidInput();
  const json = yield* parseHistoryFrame(frame);
  return yield* decodeRequest(json).pipe(Effect.mapError(invalidInput));
});

type GapRun = Omit<CurrentRun, 'body'> & { readonly body: EvidenceGapBody };
type HistoryRun = Omit<CurrentRun, 'body'> & { readonly body: ConversationBody | EvidenceGapBody };
const isExchange = (run: HistoryRun): run is CurrentRun => 'messages' in run.body;
const isGap = (run: HistoryRun): run is GapRun => 'gap' in run.body;
const evidenceGap = (run: GapRun) => ({
  runId: run.runId, revision: run.revision, gap: run.body.gap,
});

export class RedactedRun extends ConversationError {}

const loadRun = Effect.fn('TraceDecay.loadConversationRun')(function* (
  scope: string, row: Record<string, unknown>,
): Effect.fn.Return<HistoryRun, ConversationError> {
  const { runId, revision, record } = row;
  if (typeof runId !== 'string' || typeof revision !== 'string') return yield* invalidRecord();
  if (record === null) return yield* new RedactedRun({ reason: 'stale' });
  if (typeof record !== 'string') return yield* invalidRecord();
  const body = yield* decodeHistoryBody(record).pipe(Effect.mapError(invalidRecord));
  if (jsonDigest([scope, runId, body]) !== revision) return yield* invalidRecord();
  return { runId, revision, body };
});

const findRun = (db: DatabaseSync, scope: string, runId: string) => database(() =>
  db.prepare('SELECT runId, revision, record FROM tracedecay_exchanges WHERE scope=? AND runId=?').get(scope, runId));

// Saving an event ends the loss reported for it under the same grant.
const supersedeLoss = Effect.fn('TraceDecay.supersedeHookLoss')(function* (
  db: DatabaseSync, scope: string, consentRevision: string, runId: string,
) {
  const row = yield* findRun(db, scope, lostRunId(consentRevision, runId));
  if (!row || row.record === null) return;
  const lost = yield* loadRun(scope, row);
  const { changes } = yield* database(() => db.prepare(
    'UPDATE tracedecay_exchanges SET revision=?, record=NULL WHERE scope=? AND runId=? AND revision=?')
    .run(jsonDigest([scope, lost.runId, { previous: lost.revision }]), scope, lost.runId, lost.revision));
  if (changes !== 1) return yield* stale();
  yield* signalInvalidation(db, scope, 'redact');
});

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
      if (input.operation === 'capture-status' && state.state === 'enabled') {
        const rows = yield* database(() => db.prepare(`SELECT runId, revision, record FROM tracedecay_exchanges
          WHERE scope=? AND runId GLOB 'hook-lost:*' AND record IS NOT NULL ORDER BY sequence DESC LIMIT 24`).all(scope));
        const gaps = (yield* Effect.forEach(rows, row => loadRun(scope, row))).filter(isGap).map(evidenceGap);
        if (gaps.length) return { state: state.state, consentRevision: state.revision, cursor: state.cursor, gaps };
      }
      return state.state === 'enabled'
        ? { state: state.state, consentRevision: state.revision, cursor: state.cursor }
        : state;
    }
    case 'export':
      yield* requireCompleteHistoryImport(db, scope);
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
  if (input.operation !== 'redact') yield* requireCompleteHistoryImport(db, scope);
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
  const revision = jsonDigest([scope, runId, body ?? { previous }]);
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
    yield* supersedeLoss(db, scope, input.consentRevision, runId);
    const cursor = yield* advanceCapture(db, scope, input.consentRevision, input.cursor);
    return 'gap' in body ? { state: 'evidence-gap', ...evidenceGap({ runId, revision, body }), cursor }
      : { runId, revision, sources: citations({ runId, revision, body }), published: false, cursor };
  }
  if ('gap' in body) return yield* invalidRecord();
  return { runId, revision, sources: citations({ runId, revision, body }), published: true };
});

const backoff = Schedule.spaced(25).pipe(Schedule.jittered);
const isConflict = (error: unknown) => error instanceof ConversationError && error.reason === 'conflict';
const waitForLock = <A, E, R>(effect: Effect.Effect<A, E, R>, until?: number) =>
  until === undefined ? effect : effect.pipe(Effect.retry({
    while: error => isConflict(error) && performance.now() < until,
    schedule: backoff,
  }));

// How long a withdrawal waits for overlapping hooks, once at its own COMMIT and
// once more to clear their markers.
const withdrawalWaitMs = 2_000;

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
    /** Retry a busy COMMIT for this long, counted from the first attempt. */
    readonly commitWaitMs?: number;
    readonly replay?: { readonly scope: string; readonly session: CaptureSession; readonly runId: string };
  },
  project: string, checkout: Effect.Effect<string, E>,
  body: (db: DatabaseSync) => Effect.Effect<A, B, R>,
  capture?: {
    readonly identity: string | null;
    readonly beforeWait: (db: DatabaseSync, identity: string) => Effect.Effect<void, ConversationError>;
    readonly retry: (error: unknown, committed?: Effect.Effect<boolean, ConversationError>) =>
      Effect.Effect<boolean, ConversationError>;
  },
) {
  const { create, write, waitUntil } = options;
  const { db, identity, verifyIdentity } = yield* openHistoryFile(file, {
    create, write, busyTimeoutMs: waitUntil === undefined ? 0 : 250,
    ...(capture && { expectedIdentity: capture.identity }),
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
    const begin = database(() => db.exec('BEGIN IMMEDIATE'));
    if (capture) {
      yield* capture.beforeWait(db, identity);
      // SQLite data_version is comparable only on the same connection.
      let previous = yield* database(dataVersion);
      const committed = database(dataVersion).pipe(
        Effect.map(version => {
          const changed = version !== previous;
          previous = version;
          return changed;
        }),
        Effect.catchIf(isConflict, () => Effect.succeed(false)),
      );
      yield* begin.pipe(Effect.tapError(() => verifyIdentity), Effect.retry({
        while: error => capture.retry(error, committed),
        schedule: backoff,
      }));
    } else yield* begin;
    yield* requireStandaloneHistory(db);
  }
  const initial = yield* database(dataVersion);
  const result = yield* body(db);
  // SQLITE_BUSY at COMMIT leaves the transaction open. Recheck its ownership
  // after each wait without admitting the observation again.
  yield* waitForLock(Effect.gen(function* () {
    if (!ownerHolds({ project, identity }, { project: yield* checkout, identity: yield* verifyIdentity }) ||
        (yield* database(dataVersion)) !== initial) return yield* stale();
    // The history can be replaced while COMMIT waits for a reader.
    if (write) yield* database(() => db.exec('COMMIT')).pipe(Effect.tapError(() => verifyIdentity));
  }), options.commitWaitMs === undefined ? options.waitUntil : performance.now() + options.commitWaitMs);
  return result;
});

export const conversationHistory = Effect.fn('TraceDecay.conversationHistory')(function* <E>(
  file: string, request: unknown, checkout: Effect.Effect<string, E>,
) {
  const input = yield* decodeRequest(request).pipe(Effect.mapError(invalidInput));
  const project = yield* checkout;
  const scope = jsonDigest([project, input.provider, input.sessionId]);
  if (input.operation === 'import') {
    if (Buffer.byteLength(JSON.stringify(input)) > conversationFrameBytes)
      return yield* invalidInput();
    if (input.archive.scope !== scope) return yield* new ConversationError({ reason: 'denied' });
  }
  const create = input.operation === 'capture-grant' || input.operation === 'import';
  const capturing = input.operation === 'record' || input.operation === 'capture-gap';
  const withdrawing = input.operation === 'capture-revoke' || input.operation === 'erase' ||
    (input.operation === 'import' && input.archive.scopeErased === true);
  const write = create || withdrawing || capturing || input.operation === 'publish' || input.operation === 'redact';

  // A hook reads consent and writes its marker under one read lock, which makes
  // this COMMIT busy. Waiting for it lets the sweep below see that marker.
  const result = yield* historyTransaction(file, {
    create, write, ...(withdrawing && { commitWaitMs: withdrawalWaitMs }),
  }, project, checkout, db => Effect.gen(function* () {
    if ((create || input.operation === 'erase') && !(yield* database(() =>
      db.prepare("SELECT 1 FROM sqlite_schema WHERE name='tracedecay_exchanges'").get()))) {
      yield* ensureCaptureSchema(db);
      yield* database(() => db.exec(`${exchangeTable}; ${recentIndex}`));
    }
    return yield* applyRequest(db, scope, input);
  }));
  if (input.operation === 'capture-grant' || withdrawing) {
    const sweep = Effect.scoped(Effect.gen(function* () {
      // A missing database with a surviving rollback journal still needs cleanup.
      if ((yield* privateFileIdentity(file + '.hooks')) === null) return;
      const { db, verifyIdentity } = yield* openHistoryFile(file, { create: false, write: false, busyTimeoutMs: 0 });
      yield* database(() => db.exec('BEGIN'));
      // A history can be erased after its consent ledger was lost.
      const consent = yield* ledgerPresent(db);
      yield* verifyIdentity;
      yield* forgetWithdrawn(file, consent ? db : undefined);
      yield* database(() => db.exec('COMMIT'));
    }));
    // The request has committed, so a cleanup error must not replace its result.
    // An error would read as a refusal and lose the count of erased runs. A
    // withdrawal reports the markers it left. A new grant ignores them.
    const cleaned = yield* waitForLock(sweep, withdrawing ? performance.now() + withdrawalWaitMs : undefined).pipe(
      Effect.as(true),
      Effect.catch(() => Effect.logDebug('Hook cleanup deferred').pipe(Effect.as(false))));
    if (withdrawing && !cleaned) return { ...result, markerCleanup: 'pending' as const };
  }
  return result;
});

const savedCapture = (scope: string, row: Record<string, unknown>) => row.record === null
  ? Effect.succeed('redacted' as const)
  : Effect.map(loadRun(scope, row), run => isGap(run) ? 'gap' as const : 'text' as const);

/**
 * Runs while the writer lock is held. `delivery` marks an event without a native ID.
 * `gap` is the revision of the evidence gap saved for this native event, if any. A
 * delivery with the missing text records it over that revision. Saved text and
 * redactions have no such revision, so they stay as they are.
 */
export type CaptureAdmission = (state: {
  readonly cursor: number; readonly consentRevision: string; readonly delivery?: string; readonly gap: string | null;
}) => unknown;

export const captureHistory = Effect.fn('TraceDecay.captureHistory')(function* <E>(
  file: string, session: CaptureSession,
  checkout: Effect.Effect<string, E>,
  { nativeRunId, replay, hasText = false, deadline = performance.now() + 16_000, answerBy }: {
    readonly nativeRunId: string | undefined;
    readonly replay?: boolean;
    /** A gap saved for this event does not count as saving this delivery. */
    readonly hasText?: boolean;
    /** When to stop waiting for other writers, on this process's clock. */
    readonly deadline?: number;
    /** When to stop checking whether a competing hook saved this native event. */
    readonly answerBy?: number;
  },
  admit: CaptureAdmission,
) {
  const project = yield* checkout;
  const stat = database(() => lstatSync(file, { bigint: true, throwIfNoEntry: false }));
  const before = yield* stat;
  // A busy journal probe closes its connection. Every retry must still open
  // the original history, even if the new file grants the same session.
  const expectedIdentity = before ? historyFileKey(before) : null;
  let admitted = false;
  let journal: string | null | undefined;
  const retry = (error: unknown, committed?: Effect.Effect<boolean, ConversationError>) => Effect.gen(function* () {
    if (admitted || !isConflict(error)) return false;
    if (performance.now() < options.waitUntil) return true;
    const after = yield* stat;
    if (!after || historyFileKey(after) !== expectedIdentity) return yield* stale();
    if (performance.now() >= deadline) return false;
    // A writer can create and remove its entire journal between checks.
    // An exclusive lock can also prevent reading data_version altogether.
    const changed = committed && (yield* committed);
    const rollback = yield* database(() => lstatSync(file + '-journal', { bigint: true, throwIfNoEntry: false }));
    const current = rollback?.isFile() && rollback.size > 0n
      ? `${historyFileKey(rollback)}:${rollback.mtimeNs}` : null;
    if (!changed && (current === journal || (current === null && after.mtimeNs === before?.mtimeNs))) return false;
    journal = current;
    options.waitUntil = Math.min(options.waitUntil + 2_000, deadline);
    return performance.now() < options.waitUntil;
  });
  const scope = jsonDigest([project, session.provider, session.sessionId]);
  const replayRunId = replay ? nativeRunId : undefined;
  const options = {
    create: false, write: true, waitUntil: Math.min(performance.now() + 2_000, deadline),
    ...(replayRunId && { replay: { scope, session, runId: replayRunId } }),
  };
  let originalGrant: string | undefined;
  let marker: Marker | undefined;
  let recovered = new Set<string>();
  const beforeWait = (db: DatabaseSync, identity: string) => Effect.gen(function* () {
    if (originalGrant !== undefined) return;
    // Keep the consent snapshot pinned until the marker is visible to a revoker.
    yield* database(() => db.exec('BEGIN'));
    const state = yield* enabledCapture(db, scope, session);
    originalGrant = state.revision;
    if (!nativeRunId || !(yield* findRun(db, scope, nativeRunId))) {
      const after = yield* database(() => db.prepare(
        'SELECT coalesce(max(sequence), 0) AS n FROM tracedecay_exchanges WHERE scope=?').get(scope)?.n);
      if (typeof after !== 'number' || !Number.isSafeInteger(after)) return yield* invalidRecord();
      marker = yield* markHook(file, identity, state.revision, nativeRunId, after, db);
    }
    yield* database(() => db.exec('END'));
  });
  const attempt = historyTransaction(file, options, project, checkout, db => Effect.gen(function* () {
    const state = yield* enabledCapture(db, scope, session);
    if (originalGrant !== undefined && originalGrant !== state.revision)
      return yield* new ConversationError({ reason: 'denied' });
    let cursor = state.cursor;
    // An earlier attempt rolled back its gaps, so their markers must stay.
    recovered = new Set();
    if (marker) {
      const abandoned = yield* abandonedHooks(file, marker).pipe(
        Effect.catch(() => Effect.logDebug('Hook journal unavailable').pipe(Effect.as(undefined))));
      if (abandoned?.events.size) {
        recovered = abandoned.events;
        const missing = new Set([...recovered].map(event => 'hook-lost:' + event));
        yield* database(() => {
          for (const row of db.prepare('SELECT runId FROM tracedecay_exchanges WHERE scope=? AND sequence>?')
            .iterate(scope, abandoned.since)) {
            if (typeof row.runId !== 'string') throw invalidRecord();
            missing.delete(lostRunId(state.revision, row.runId));
            if (!missing.size) break;
          }
        });
        for (const runId of missing) {
          if (yield* findRun(db, scope, runId)) continue;
          yield* applyRequest(db, scope, { ...session, operation: 'capture-gap', runId, revision: null,
            cursor, consentRevision: state.revision, gap: 'source-unavailable' });
          cursor++;
        }
      }
    }
    const saved = nativeRunId === undefined ? undefined : yield* findRun(db, scope, nativeRunId);
    const input = yield* decodeRequest(admit({ cursor, consentRevision: state.revision,
      gap: saved && replaceable(yield* savedCapture(scope, saved)) ? saved.revision as string : null,
      ...(marker && !nativeRunId && { delivery: marker.event }) }))
      .pipe(Effect.mapError(invalidInput));
    admitted = true;
    if ((input.operation !== 'record' && input.operation !== 'capture-gap') ||
        input.provider !== session.provider || input.sessionId !== session.sessionId ||
        (replayRunId !== undefined && input.runId !== replayRunId)) return yield* invalidInput();
    return yield* applyRequest(db, scope, input);
  }), { identity: expectedIdentity, retry, beforeWait });
  // Another delivery of the same event may have taken the lock and saved it.
  // Then this one answers `stale`, as it would have with the lock. The check
  // only reads: it neither waits on a busy file, nor takes the writer lock, nor
  // recovers an interrupted write. It makes the same checks as a replay: same
  // history file, capture still enabled and the same checkout, and it reads
  // consent and the event again after Git. Its Git check ends at `answerBy` too.
  const savedElsewhere = (runId: string) => Effect.scoped(Effect.gen(function* () {
    const { db, identity, verifyIdentity } = yield* openHistoryFile(file, {
      create: false, write: false, busyTimeoutMs: 0, expectedIdentity, recover: false,
    });
    // `withdrawn` if capture is off, else the saved revision of the event, if any.
    const read = Effect.gen(function* () {
      yield* database(() => db.exec('BEGIN'));
      const enabled = yield* enabledCapture(db, scope, session).pipe(Effect.as(true),
        Effect.catchIf(error => error instanceof ConversationError && error.reason === 'denied',
          () => Effect.succeed(false)));
      if (!enabled) return 'withdrawn' as const;
      const row = yield* findRun(db, scope, runId);
      if (!row || !settles(yield* savedCapture(scope, row), hasText)) return undefined;
      yield* database(() => db.exec('COMMIT'));
      return row.revision as string;
    });
    const revision = yield* read;
    if (revision === undefined || revision === 'withdrawn') return revision;
    if ((yield* checkout) !== project || (yield* verifyIdentity) !== identity) return undefined;
    const again = yield* read;
    return again === 'withdrawn' ? again : again === revision ? 'saved' as const : undefined;
  }));
  return yield* Effect.scoped(attempt).pipe(
    Effect.retry({ while: error => retry(error), schedule: backoff }),
    Effect.tap(() => marker ? removeHooks(file, marker, recovered).pipe(
      Effect.catch(() => Effect.logDebug('Hook cleanup deferred'))) : Effect.void),
    // Consent, schema and input were accepted, so only the write itself failed.
    Effect.mapError(error => admitted && error instanceof ConversationError && error.reason === 'unavailable'
      ? storageFailed() : error),
    Effect.catchIf(isConflict, error => Effect.gen(function* () {
      if (nativeRunId === undefined || answerBy === undefined) return yield* Effect.fail(error);
      const left = answerBy - performance.now();
      if (left <= 0) return yield* Effect.fail(error);
      const found = yield* savedElsewhere(nativeRunId).pipe(
        Effect.timeoutOption(left), Effect.map(Option.getOrUndefined), Effect.orElseSucceed(() => undefined));
      // Without consent a hook is denied, whether or not it has the lock.
      if (found === 'withdrawn') return yield* new ConversationError({ reason: 'denied' });
      return yield* found === 'saved' ? stale() : Effect.fail(error);
    })),
  );
});
