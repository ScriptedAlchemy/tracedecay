import type { DatabaseSync } from 'node:sqlite';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { jsonDigest } from './core/digest.ts';
import {
  archiveEntry, conversationFrameBytes, decodeHistoryBody, pageReceipt, prependRevision, type HistoryArchive,
} from './historyArchive.ts';
import { historySql, scopeWasErased } from './historyFile.ts';
import {
  captureCursor, ConversationError, conversationDigest, conversationSession,
} from './lcm/standaloneConversation.ts';

const sequence = captureCursor.check(Schema.isGreaterThan(0));
const cursor = Schema.Struct({ sequence, revision: conversationDigest, previousPage: conversationDigest });
export const exportRequest = Schema.Struct({ ...conversationSession, operation: Schema.Literal('export'),
  after: Schema.optionalKey(cursor) });
const isRow = Schema.is(Schema.Struct({ ...archiveEntry.fields, sequence }));
const invalidRecord = () => new ConversationError({ reason: 'invalid-record' });

// SQLite's data_version detects writes while a connection is open only.
// Across processes bind the continuation to the scope's ordered revisions,
// including changes to already exported runs. The boundary run must still
// occupy the cursor's sequence even when a replica contains the same runs.
const revisions = (db: DatabaseSync, scope: string, erased: boolean, last: number, after?: number) => historySql(() => {
  let revision = jsonDigest([scope, erased]);
  let remaining: string | undefined;
  let boundary: string | undefined;
  const rows = db.prepare(`SELECT sequence, runId, revision, record IS NULL AS deleted
    FROM tracedecay_exchanges WHERE scope=? ORDER BY sequence DESC`).iterate(scope);
  for (const row of rows) {
    if (typeof row.runId !== 'string' || typeof row.revision !== 'string') throw invalidRecord();
    if (row.sequence === last) remaining = revision;
    if (row.sequence === after) boundary = row.runId;
    revision = prependRevision(row.runId, row.revision, row.deleted === 1, revision);
  }
  return { revision, remaining, boundary };
});

const readPage = (db: DatabaseSync, scope: string, erased: boolean, input: typeof exportRequest.Type) => historySql(() => {
  const entries: HistoryArchive['entries'][number][] = [];
  const { after } = input;
  const archive: HistoryArchive = { version: 1, scope, entries,
    ...(erased && { scopeErased: true }), ...(after && { previousPage: after.previousPage }) };
  // Reserve room for the erasure continuation in the next import frame.
  let bytes = Buffer.byteLength(JSON.stringify({ provider: input.provider, sessionId: input.sessionId,
    operation: 'import', archive: erased ? { ...archive, remaining: scope } : archive }));
  const rows = db.prepare(`SELECT sequence, runId, revision, record FROM tracedecay_exchanges
    WHERE scope=? ${after ? 'AND sequence>?' : ''} ORDER BY sequence LIMIT 257`);
  let last = 0;
  for (const row of after ? rows.iterate(scope, after.sequence) : rows.iterate(scope)) {
    if (!isRow(row)) throw invalidRecord();
    const entry = { runId: row.runId, revision: row.revision, record: row.record };
    const size = Buffer.byteLength(JSON.stringify(entry)) + (entries.length ? 1 : 0);
    if (entries.length === 256 || bytes + size > conversationFrameBytes) {
      if (!last) throw new ConversationError({ reason: 'unavailable' });
      return { archive, last, more: true };
    }
    entries.push(entry);
    bytes += size;
    last = row.sequence;
  }
  return { archive, last, more: false };
});

export const exportHistory = Effect.fn('TraceDecay.exportHistory')(function* (
  db: DatabaseSync, scope: string, input: typeof exportRequest.Type,
) {
  const erased = yield* scopeWasErased(db, scope);
  const { after } = input;
  const { archive, last, more } = yield* readPage(db, scope, erased, input);
  for (const { runId, revision, record } of archive.entries) {
    if (record === null) continue;
    const body = yield* decodeHistoryBody(record).pipe(Effect.mapError(invalidRecord));
    if (jsonDigest([scope, runId, body]) !== revision) return yield* invalidRecord();
  }
  if (!after && !more) return { archive, nextAfter: null };
  const { revision, remaining, boundary } = yield* revisions(db, scope, erased, last, after?.sequence);
  const stamp = (position: number, runId: string, receipt: string) => jsonDigest([revision, position, runId, receipt]);
  if (after && (!last || !boundary || after.revision !== stamp(after.sequence, boundary, after.previousPage)))
    return yield* new ConversationError({ reason: 'stale' });
  if (!more) return { archive, nextAfter: null };
  const end = archive.entries.at(-1);
  if (!remaining || !end) return yield* invalidRecord();
  const page = erased ? { ...archive, remaining } : archive;
  const previousPage = pageReceipt(page);
  return { archive: page, nextAfter: { sequence: last, previousPage, revision: stamp(last, end.runId, previousPage) } };
});
