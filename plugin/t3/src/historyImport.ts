import type { DatabaseSync } from 'node:sqlite';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { jsonDigest } from './core/digest.ts';
import { decodeHistoryBody, historyArchive, pageReceipt, remainingReceipt } from './historyArchive.ts';
import { handleCaptureRequest } from './historyCapture.ts';
import { erasureTable, historySql as sql, importTable, scopeWasErased, signalInvalidation } from './historyFile.ts';
import { ConversationError, conversationDigest, conversationSession } from './lcm/standaloneConversation.ts';

export const importRequest = Schema.Union([
  Schema.Struct({ ...conversationSession, operation: Schema.Literal('import'), archive: historyArchive }),
  Schema.Struct({ ...conversationSession, operation: Schema.Literal('erase') }),
]);
export type ImportRequest = typeof importRequest.Type;

const fail = (reason: ConversationError['reason']) => new ConversationError({ reason });
// Erasing a revision is deterministic, so retries and replicas agree on the tombstone.
const erasure = (scope: string, runId: string, revision: string) => jsonDigest([scope, runId, { previous: revision }]);

const liveBody = Effect.fn('TraceDecay.liveHistoryBody')(function* (
  scope: string, runId: string, revision: string, record: string, reason: 'invalid-input' | 'invalid-record',
) {
  const body = yield* decodeHistoryBody(record).pipe(Effect.mapError(() => fail(reason)));
  if (jsonDigest([scope, runId, body]) !== revision) return yield* fail(reason);
  return body;
});

type HistoryBody = Effect.Success<ReturnType<typeof liveBody>>;
const mask = /\[TraceDecay redacted: (?:private key|bearer token|credential assignment|exact credential|high-entropy token)\]/u;
function matchesMasked(masked: string, text: string) {
  const [start = '', ...rest] = masked.split(mask);
  const end = rest.pop();
  if (end === undefined) return masked === text;
  if (!text.startsWith(start) || !text.endsWith(end) || text.length < start.length + end.length) return false;
  let at = start.length;
  for (const part of rest) {
    const found = text.slice(0, text.length - end.length).indexOf(part, at);
    if (found < 0) return false;
    at = found + part.length;
  }
  return true;
}

// Earlier releases replaced credentials before they stored a run. Such a copy starts a new chain, and
// a run whose markers outgrew the text limit became a gap. Anything written since makes it a different run.
function isMaskedCopy(copy: HistoryBody, full: HistoryBody) {
  if (copy.previous !== null || 'gap' in full) return false;
  if ('gap' in copy) return copy.gap === 'source-withheld';
  return copy.messages.length === full.messages.length && copy.messages.every((message, index) => {
    const { text, ...identity } = message, { text: original, ...source } = full.messages[index]!;
    return JSON.stringify(identity) === JSON.stringify(source) && matchesMasked(text, original);
  }) && (copy.summary === null || full.summary === null ? copy.summary === full.summary : matchesMasked(copy.summary, full.summary));
}

// A corrected delivery records its text over the gap saved for the same event.
const fillsGap = (body: HistoryBody, gap: HistoryBody, revision: string) =>
  'gap' in gap && !('gap' in body) && body.previous === revision;

interface Row { readonly revision: string; readonly record: string | null }
const readRow = (db: DatabaseSync, scope: string, runId: string) => sql(() => {
  const row = db.prepare('SELECT revision, record FROM tracedecay_exchanges WHERE scope=? AND runId=?')
    .get(scope, runId);
  if (!row) return null;
  if (typeof row.revision !== 'string' || (row.record !== null && typeof row.record !== 'string'))
    throw fail('invalid-record');
  return row as unknown as Row;
});

type Write =
  | { readonly kind: 'insert'; readonly runId: string; readonly revision: string; readonly record: string | null }
  | { readonly kind: 'fill'; readonly runId: string; readonly revision: string; readonly record: string | null; readonly from: string }
  | { readonly kind: 'tombstone'; readonly runId: string; readonly from: string };

const markScopeErased = (db: DatabaseSync, scope: string) => sql(() => {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='tracedecay_erasures'").get())
    db.exec(erasureTable);
  db.prepare('INSERT INTO tracedecay_erasures(scope) VALUES (?) ON CONFLICT DO NOTHING').run(scope);
});

const checkpoint = Schema.Struct({ receipt: conversationDigest, remaining: Schema.NullOr(conversationDigest) });
const importTableExists = (db: DatabaseSync) =>
  db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='tracedecay_history_imports'").get();

const readCheckpoint = (db: DatabaseSync, scope: string) => sql(() => {
  if (!importTableExists(db)) return null;
  const row = db.prepare('SELECT receipt, remaining FROM tracedecay_history_imports WHERE scope=?').get(scope);
  if (!row) return null;
  if (!Schema.is(checkpoint)(row)) throw fail('invalid-record');
  return row;
});

export const requireCompleteHistoryImport = Effect.fn('TraceDecay.requireCompleteHistoryImport')(function* (
  db: DatabaseSync, scope: string,
) {
  if ((yield* readCheckpoint(db, scope))?.remaining) return yield* fail('stale');
});

const saveCheckpoint = (db: DatabaseSync, scope: string, receipt: string, remaining?: string) => sql(() => {
  if (!importTableExists(db)) db.exec(importTable);
  db.prepare(`INSERT INTO tracedecay_history_imports(scope, receipt, remaining) VALUES (?, ?, ?)
    ON CONFLICT(scope) DO UPDATE SET receipt=excluded.receipt, remaining=excluded.remaining`)
    .run(scope, receipt, remaining ?? null);
});

const importArchive = Effect.fn('TraceDecay.importHistoryArchive')(function* (
  db: DatabaseSync, scope: string, input: Extract<ImportRequest, { operation: 'import' }>,
) {
  if (input.archive.scope !== scope) return yield* fail('denied');
  const counts: { inserted: number; tombstoned: number; unchanged: number; suppressed: number; masked?: number; filled?: number } =
    { inserted: 0, tombstoned: 0, unchanged: 0, suppressed: 0 };
  const writes: Write[] = [];
  const { archive } = input;
  const erased = yield* scopeWasErased(db, scope);
  const prior = yield* readCheckpoint(db, scope);
  // A fresh grant never reopens archive replay. Only the exact remaining
  // revisions committed by the first page can finish an erased-scope rebuild.
  if (!erased && prior?.remaining) return yield* fail('invalid-record');
  const follows = archive.previousPage !== undefined && archive.previousPage === prior?.receipt;
  const resume = follows && archive.scopeErased && prior?.remaining && remainingReceipt(archive) === prior.remaining;
  const suppress = erased && !resume;
  // Validate every entry against current rows before the first write.
  for (const { runId, revision, record } of input.archive.entries) {
    const incoming = record === null ? null : yield* liveBody(scope, runId, revision, record, 'invalid-input');
    const local = yield* readRow(db, scope, runId);
    if (!local && suppress && record !== null) {
      counts.suppressed++;
    } else if (!local) {
      writes.push({ kind: 'insert', runId, revision, record });
      counts.inserted++;
    } else if (local.record === null) {
      counts[record === null ? 'unchanged' : 'suppressed']++;
    } else if (incoming === null) {
      writes.push({ kind: 'tombstone', runId, from: local.revision });
      counts.tombstoned++;
    } else {
      const body = yield* liveBody(scope, runId, local.revision, local.record, 'invalid-record');
      if (local.revision === revision || isMaskedCopy(incoming, body) || fillsGap(body, incoming, revision)) counts.unchanged++;
      else if (fillsGap(incoming, body, local.revision)) {
        writes.push({ kind: 'fill', runId, revision, record, from: local.revision });
        counts.filled = (counts.filled ?? 0) + 1;
      }
      // The stored copy stays as it is. The archive still holds the original.
      else if (isMaskedCopy(body, incoming)) counts.masked = (counts.masked ?? 0) + 1;
      else return yield* fail('conflict');
    }
  }
  // A replayed continuation may be accepted without rewinding the checkpoint.
  if (archive.previousPage) {
    const missingPage = !erased && (!follows || archive.scopeErased);
    const wrongTail = prior?.remaining && (archive.scopeErased || follows) && !resume;
    if (missingPage || wrongTail) {
      if (writes.length || (wrongTail && counts.suppressed)) return yield* fail('stale');
      return counts;
    }
  }
  for (const write of writes) {
    const { changes } = yield* sql(() => write.kind === 'insert'
      ? db.prepare('INSERT INTO tracedecay_exchanges(scope, runId, revision, record) VALUES (?,?,?,?)')
        .run(scope, write.runId, write.revision, write.record)
      : write.kind === 'fill'
      ? db.prepare('UPDATE tracedecay_exchanges SET revision=?, record=? WHERE scope=? AND runId=? AND revision=?')
        .run(write.revision, write.record, scope, write.runId, write.from)
      : db.prepare('UPDATE tracedecay_exchanges SET revision=?, record=NULL WHERE scope=? AND runId=? AND revision=?')
        .run(erasure(scope, write.runId, write.from), scope, write.runId, write.from));
    if (changes !== 1) return yield* fail('stale');
  }
  if (counts.tombstoned) yield* signalInvalidation(db, scope, 'redact');
  if (archive.scopeErased && !erased) {
    // Applying an erasure withdraws capture consent exactly as a local erase
    // does, before later pages tombstone the rows this page leaves live.
    yield* handleCaptureRequest(db, scope, { provider: input.provider, sessionId: input.sessionId, operation: 'capture-revoke' });
    yield* markScopeErased(db, scope);
    yield* signalInvalidation(db, scope, 'erase');
  }
  // A fresh transfer can start with a byte-identical page after the source grows.
  const advance = !erased && (archive.previousPage === undefined || follows);
  if (resume || advance) yield* saveCheckpoint(db, scope, pageReceipt(archive), archive.remaining);
  return counts;
});

const eraseScope = Effect.fn('TraceDecay.eraseHistoryScope')(function* (db: DatabaseSync, scope: string) {
  const exists = yield* sql(() => db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='tracedecay_exchanges'").get());
  if (!exists) return { erased: 0 };
  yield* markScopeErased(db, scope);
  yield* signalInvalidation(db, scope, 'erase');
  yield* sql(() => {
    if (importTableExists(db)) db.prepare('DELETE FROM tracedecay_history_imports WHERE scope=?').run(scope);
  });
  const rows = yield* sql(() => db.prepare(
    'SELECT runId, revision FROM tracedecay_exchanges WHERE scope=? AND record IS NOT NULL ORDER BY sequence',
  ).all(scope));
  const update = yield* sql(() => db.prepare(
    'UPDATE tracedecay_exchanges SET revision=?, record=NULL WHERE scope=? AND runId=? AND revision=? AND record IS NOT NULL',
  ));
  for (const { runId, revision } of rows) {
    if (typeof runId !== 'string' || typeof revision !== 'string') return yield* fail('invalid-record');
    const { changes } = yield* sql(() => update.run(erasure(scope, runId, revision), scope, runId, revision));
    if (changes !== 1) return yield* fail('stale');
  }
  return { erased: rows.length };
});

// Applies an archive or erases one scope inside the caller's BEGIN IMMEDIATE.
// Tombstones are permanent: nothing here restores a record once it is NULL.
export const handleHistoryImport = Effect.fn('TraceDecay.handleHistoryImport')(function* (
  db: DatabaseSync, scope: string, input: ImportRequest,
) {
  if (!db.isTransaction) return yield* fail('unavailable');
  return yield* (input.operation === 'import' ? importArchive(db, scope, input) : eraseScope(db, scope));
});
