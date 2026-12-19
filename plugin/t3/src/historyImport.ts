import type { DatabaseSync } from 'node:sqlite';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { decodeHistoryBody, historyArchive } from './historyArchive.ts';
import { historySql as sql } from './historyFile.ts';
import { ConversationError, conversationSession, hash } from './lcm/standaloneConversation.ts';

export const importRequest = Schema.Union([
  Schema.Struct({ ...conversationSession, operation: Schema.Literal('import'), archive: historyArchive }),
  Schema.Struct({ ...conversationSession, operation: Schema.Literal('erase') }),
]);
export type ImportRequest = typeof importRequest.Type;

const fail = (reason: ConversationError['reason']) => new ConversationError({ reason });
// Erasing a revision is deterministic, so retries and replicas agree on the tombstone.
const erasure = (scope: string, runId: string, revision: string) => hash([scope, runId, { previous: revision }]);

const liveBody = Effect.fn('TraceDecay.liveHistoryBody')(function* (
  scope: string, runId: string, revision: string, record: string, reason: 'invalid-input' | 'invalid-record',
) {
  const body = yield* decodeHistoryBody(record).pipe(Effect.mapError(() => fail(reason)));
  if (hash([scope, runId, body]) !== revision) return yield* fail(reason);
  return body;
});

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
  | { readonly kind: 'tombstone'; readonly runId: string; readonly from: string };

const importArchive = Effect.fn('TraceDecay.importHistoryArchive')(function* (
  db: DatabaseSync, scope: string, input: Extract<ImportRequest, { operation: 'import' }>,
) {
  if (input.archive.scope !== scope) return yield* fail('denied');
  const counts = { inserted: 0, tombstoned: 0, unchanged: 0, suppressed: 0 };
  const writes: Write[] = [];
  // Validate every entry against current rows before the first write.
  for (const { runId, revision, record } of input.archive.entries) {
    const incoming = record === null ? null
      : JSON.stringify(yield* liveBody(scope, runId, revision, record, 'invalid-input'));
    const local = yield* readRow(db, scope, runId);
    if (!local) {
      writes.push({ kind: 'insert', runId, revision, record: incoming });
      counts.inserted++;
    } else if (local.record === null) {
      counts[incoming === null ? 'unchanged' : 'suppressed']++;
    } else if (incoming === null) {
      writes.push({ kind: 'tombstone', runId, from: local.revision });
      counts.tombstoned++;
    } else {
      yield* liveBody(scope, runId, local.revision, local.record, 'invalid-record');
      if (local.revision !== revision) return yield* fail('conflict');
      counts.unchanged++;
    }
  }
  for (const write of writes) {
    const { changes } = yield* sql(() => write.kind === 'insert'
      ? db.prepare('INSERT INTO tracedecay_exchanges(scope, runId, revision, record) VALUES (?,?,?,?)')
        .run(scope, write.runId, write.revision, write.record)
      : db.prepare('UPDATE tracedecay_exchanges SET revision=?, record=NULL WHERE scope=? AND runId=? AND revision=?')
        .run(erasure(scope, write.runId, write.from), scope, write.runId, write.from));
    if (changes !== 1) return yield* fail('stale');
  }
  return counts;
});

const eraseScope = Effect.fn('TraceDecay.eraseHistoryScope')(function* (db: DatabaseSync, scope: string) {
  const exists = yield* sql(() => db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='tracedecay_exchanges'").get());
  if (!exists) return { erased: 0 };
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
