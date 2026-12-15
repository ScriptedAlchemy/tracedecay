import { closeSync, openSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import * as Effect from 'effect/Effect';
import {
  citations, ConversationError, decodeBody, decodeRequest, hash, readExchange, readConversationWindow,
  type ConversationBody, type CurrentRun,
} from './lcm/standaloneConversation.ts';

const stale = () => new ConversationError({ reason: 'stale' });
const invalidRecord = () => new ConversationError({ reason: 'invalid-record' });

export function historyBusy(error: unknown) {
  // SQLite extended result codes retain the primary code in the low byte.
  const code = (error as { errcode?: number } | null)?.errcode;
  const primary = typeof code === 'number' ? code & 0xff : undefined;
  return primary === 5 || primary === 6; // SQLITE_BUSY or SQLITE_LOCKED
}

const database = <A>(work: () => A) => Effect.try({
  try: work,
  catch: error => new ConversationError({ reason: historyBusy(error) ? 'conflict' : 'unavailable' }),
});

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
  const create = input.operation === 'record' && input.revision === null;
  const write = input.operation === 'record' || input.operation === 'publish' || input.operation === 'redact';
  // Only explicit creation may initialize a file. Existing decisions and other
  // sessions in a shared history keep their permissions.
  const fileIdentity = () => {
    const stat = statSync(file, { bigint: true });
    return [stat.dev, stat.ino].join(':');
  };
  const opened = yield* database(() => {
    if (create) closeSync(openSync(file, 'a', 0o600));
    return fileIdentity();
  });
  const db = yield* Effect.acquireRelease(
    database(() => new DatabaseSync(file, { readOnly: !write })), db => Effect.sync(() => db.close()),
  );
  // Closing the connection rolls back any pending write, including interruption
  // during the final Git check. Reads don't hold a writer lock across that check.
  const dataVersion = () => db.prepare('PRAGMA data_version').get()!.data_version;
  const initial = yield* database(() => {
    if (write) db.exec('BEGIN IMMEDIATE');
    if (create) db.exec(`CREATE TABLE IF NOT EXISTS tracedecay_exchanges (
      sequence INTEGER PRIMARY KEY, scope TEXT NOT NULL, runId TEXT NOT NULL,
      revision TEXT NOT NULL, record TEXT, UNIQUE(scope, runId)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS tracedecay_recent ON tracedecay_exchanges(scope, sequence)`);
    return dataVersion();
  });

  const result = yield* Effect.gen(function* () {
    if (input.operation === 'recall' || input.operation === 'handoff') {
      const rows = yield* database(() => db.prepare(`SELECT runId, revision, record FROM tracedecay_exchanges
        WHERE scope=? AND record IS NOT NULL ORDER BY sequence DESC LIMIT 25`).all(scope));
      if (!rows.length) return yield* new ConversationError({ reason: 'unavailable' });
      const recent = yield* Effect.forEach(rows.slice(0, 24), row => loadRun(scope, row));
      return yield* readConversationWindow(input, recent, rows.length > 24);
    }

    const { runId } = input;
    const row = yield* database(() => db.prepare(`SELECT runId, revision, record FROM tracedecay_exchanges
      WHERE scope=? AND runId=?`).get(scope, runId));
    if (!row && !create) return yield* new ConversationError({ reason: 'denied' });
    const current = row ? yield* loadRun(scope, row) : null;
    if (input.operation !== 'plan' && input.revision !== (current?.revision ?? null)) return yield* stale();
    if (input.operation === 'plan' || input.operation === 'expand') return yield* readExchange(input, current!);

    const previous = input.revision;
    const body: ConversationBody | null = input.operation === 'record'
      ? { previous, messages: input.messages, summary: null }
      : input.operation === 'publish' ? { previous, messages: current!.body.messages, summary: input.summary } : null;
    const revision = hash([scope, runId, body ?? { previous }]);
    const record = body && JSON.stringify(body);
    const result = yield* database(() => create
      ? db.prepare('INSERT INTO tracedecay_exchanges(scope, runId, revision, record) VALUES (?,?,?,?)')
        .run(scope, runId, revision, record)
      : db.prepare('UPDATE tracedecay_exchanges SET revision=?, record=? WHERE scope=? AND runId=? AND revision=?')
        .run(revision, record, scope, runId, previous));
    if (result.changes !== 1) return yield* stale();
    if (!body) return { runId, revision, redacted: true };
    const saved: CurrentRun = { runId, revision, body };
    return { runId, revision, sources: citations(saved), published: body.summary !== null };
  });
  if ((yield* checkout) !== project || (yield* database(fileIdentity)) !== opened ||
      (yield* database(dataVersion)) !== initial) return yield* stale();
  if (write) yield* database(() => db.exec('COMMIT'));
  return result;
});
