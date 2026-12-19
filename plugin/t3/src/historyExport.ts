import type { DatabaseSync } from 'node:sqlite';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { archiveEntry, conversationFrameBytes, decodeHistoryBody, type HistoryArchive } from './historyArchive.ts';
import { historySql } from './historyFile.ts';
import { captureCursor, ConversationError, conversationSession, hash } from './lcm/standaloneConversation.ts';

export const exportRequest = Schema.Struct({ ...conversationSession, operation: Schema.Literal('export'),
  after: Schema.optionalKey(captureCursor) });
const decodeRow = Schema.decodeUnknownEffect(Schema.Struct({ ...archiveEntry.fields, sequence: captureCursor }),
  { onExcessProperty: 'error' });
const invalidRecord = () => new ConversationError({ reason: 'invalid-record' });

export const exportHistory = Effect.fn('TraceDecay.exportHistory')(function* (
  db: DatabaseSync, scope: string, input: typeof exportRequest.Type,
) {
  const entries: HistoryArchive['entries'][number][] = [];
  const archive: HistoryArchive = { version: 1, scope, entries };
  // The next import must fit the same transport envelope as this export page.
  let bytes = Buffer.byteLength(JSON.stringify({ provider: input.provider, sessionId: input.sessionId,
    operation: 'import', archive }));
  const rows = yield* historySql(() => db.prepare(
    'SELECT sequence, runId, revision, record FROM tracedecay_exchanges WHERE scope=? AND sequence>? ORDER BY sequence LIMIT 257',
  ).all(scope, input.after ?? 0));
  let last: number | null = null;
  for (const raw of rows) {
    if (entries.length === 256) return { archive, nextAfter: last };
    const { sequence, runId, revision, record } = yield* decodeRow({ ...raw }).pipe(Effect.mapError(invalidRecord));
    if (record !== null) {
      const body = yield* decodeHistoryBody(record).pipe(Effect.mapError(invalidRecord));
      if (hash([scope, runId, body]) !== revision) return yield* invalidRecord();
    }
    const entry = { runId, revision, record };
    const size = Buffer.byteLength(JSON.stringify(entry)) + (entries.length ? 1 : 0);
    if (bytes + size > conversationFrameBytes) {
      if (last === null) return yield* new ConversationError({ reason: 'unavailable' });
      return { archive, nextAfter: last };
    }
    entries.push(entry);
    bytes += size;
    last = sequence;
  }
  return { archive, nextAfter: null };
});
