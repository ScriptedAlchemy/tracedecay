import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { conversationFrameBytes } from './historyArchive.ts';
import { advanceCapture, captureRequest, checkCapture, ensureCaptureSchema, handleCaptureRequest, requireCaptureLedger } from './historyCapture.ts';
import { exportHistory, exportRequest } from './historyExport.ts';
import { historySql as database, openHistoryFile } from './historyFile.ts';
import { handleHistoryImport, importRequest } from './historyImport.ts';
import {
  citations, ConversationError, decodeBody, exchangeRequest, hash, readExchange, readConversationWindow,
  type ConversationBody, type CurrentRun,
} from './lcm/standaloneConversation.ts';

const stale = () => new ConversationError({ reason: 'stale' });
const invalidRecord = () => new ConversationError({ reason: 'invalid-record' });
export { conversationFrameBytes };
const decodeRequest = Schema.decodeUnknownEffect(
  Schema.Union([exchangeRequest, captureRequest, importRequest, exportRequest]),
  { onExcessProperty: 'error' },
);

const loadRun = Effect.fn('TraceDecay.loadConversationRun')(function* (
  scope: string, row: Record<string, unknown>,
) {
  const { runId, revision, record } = row;
  if (typeof runId !== 'string' || typeof revision !== 'string') return yield* invalidRecord();
  if (record === null) return yield* stale();
  const body = yield* decodeBody(record).pipe(Effect.mapError(invalidRecord));
  if (hash([scope, runId, body]) !== revision) return yield* invalidRecord();
  return { runId, revision, body };
});

export const conversationHistory = Effect.fn('TraceDecay.conversationHistory')(function* <E>(
  file: string, request: unknown, checkout: Effect.Effect<string, E>,
) {
  const input = yield* decodeRequest(request).pipe(Effect.mapError(() => new ConversationError({ reason: 'invalid-input' })));
  const project = yield* checkout;
  const scope = hash([project, input.provider, input.sessionId]);
  if (input.operation === 'import') {
    if (Buffer.byteLength(JSON.stringify(input)) > conversationFrameBytes)
      return yield* new ConversationError({ reason: 'invalid-input' });
    if (input.archive.scope !== scope) return yield* new ConversationError({ reason: 'denied' });
  }
  const create = input.operation === 'capture-grant' || input.operation === 'import';
  const write = create || input.operation === 'capture-revoke' || input.operation === 'record' ||
    input.operation === 'publish' || input.operation === 'redact' || input.operation === 'erase';
  const { db, identity, verifyIdentity } = yield* openHistoryFile(file, { create, write });
  // Closing the connection rolls back any pending write, including interruption
  // during the final Git check. Reads don't hold a writer lock across that check.
  const dataVersion = () => {
    const version = db.prepare('PRAGMA data_version').get()?.data_version;
    if (typeof version !== 'number') throw invalidRecord();
    return version;
  };
  if (write) yield* database(() => db.exec('BEGIN IMMEDIATE'));
  const initial = yield* database(dataVersion);
  if (create && !(yield* database(() =>
    db.prepare("SELECT 1 FROM sqlite_schema WHERE name='tracedecay_exchanges'").get()))) {
    yield* ensureCaptureSchema(db);
    yield* database(() => db.exec(`CREATE TABLE tracedecay_exchanges (
        sequence INTEGER PRIMARY KEY, scope TEXT NOT NULL, runId TEXT NOT NULL,
        revision TEXT NOT NULL, record TEXT, UNIQUE(scope, runId)
      ) STRICT;
      CREATE INDEX tracedecay_recent ON tracedecay_exchanges(scope, sequence)`));
  }

  const result = yield* Effect.gen(function* () {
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
        yield* requireCaptureLedger(db);
        yield* handleCaptureRequest(db, scope, { ...input, operation: 'capture-revoke' });
        return yield* handleHistoryImport(db, scope, input);
      case 'record':
        yield* requireCaptureLedger(db);
        yield* checkCapture(db, scope, input.consentRevision, input.cursor);
    }
    if (input.operation === 'recall' || input.operation === 'handoff') {
      const rows = yield* database(() => db.prepare(`SELECT runId, revision, record FROM tracedecay_exchanges
        WHERE scope=? AND record IS NOT NULL ORDER BY sequence DESC LIMIT 25`).all(scope));
      if (!rows.length) return yield* new ConversationError({ reason: 'unavailable' });
      const recent = yield* Effect.forEach(rows.slice(0, 24), row => loadRun(scope, row));
      return yield* readConversationWindow(input, recent, rows.length > 24);
    }

    const { runId } = input;
    const insert = input.operation === 'record' && input.revision === null;
    const row = yield* database(() => db.prepare(`SELECT runId, revision, record FROM tracedecay_exchanges
      WHERE scope=? AND runId=?`).get(scope, runId));
    if (!row && !insert) return yield* new ConversationError({ reason: 'denied' });
    const current = row ? yield* loadRun(scope, row) : null;
    if (input.operation !== 'plan' && input.revision !== (current?.revision ?? null)) return yield* stale();
    if (input.operation === 'plan' || input.operation === 'expand') {
      if (!current) return yield* new ConversationError({ reason: 'denied' });
      return yield* readExchange(input, current);
    }

    const previous = input.revision;
    const body: ConversationBody | null = input.operation === 'record'
      ? { previous, messages: input.messages, summary: null }
      : input.operation === 'publish' ? { previous, messages: current!.body.messages, summary: input.summary } : null;
    const revision = hash([scope, runId, body ?? { previous }]);
    const record = body && JSON.stringify(body);
    const result = yield* database(() => insert
      ? db.prepare('INSERT INTO tracedecay_exchanges(scope, runId, revision, record) VALUES (?,?,?,?)')
        .run(scope, runId, revision, record)
      : db.prepare('UPDATE tracedecay_exchanges SET revision=?, record=? WHERE scope=? AND runId=? AND revision=?')
        .run(revision, record, scope, runId, previous));
    if (result.changes !== 1) return yield* stale();
    if (!body) return { runId, revision, redacted: true };
    const saved: CurrentRun = { runId, revision, body };
    if (input.operation === 'record') {
      const cursor = yield* advanceCapture(db, scope, input.consentRevision, input.cursor);
      return { runId, revision, sources: citations(saved), published: false, cursor };
    }
    return { runId, revision, sources: citations(saved), published: body.summary !== null };
  });
  if ((yield* checkout) !== project || (yield* verifyIdentity) !== identity ||
      (yield* database(dataVersion)) !== initial) return yield* stale();
  if (write) yield* database(() => db.exec('COMMIT'));
  return result;
});
