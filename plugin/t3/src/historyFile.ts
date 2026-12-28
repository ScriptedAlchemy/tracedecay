import { closeSync, constants, lstatSync, openSync, type BigIntStats } from 'node:fs';
import { basename, dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import * as Data from 'effect/Data';
import * as Effect from 'effect/Effect';
import { ConversationError } from './lcm/standaloneConversation.ts';

export class HistoryProfileError extends Data.TaggedError('HistoryProfileError')<{
  readonly reason: 'incompatible' | 'unavailable';
  readonly diagnostic: {
    readonly format: 'native-profile' | 'foreign-schema' | 'unsupported-journal' | 'unreadable-store';
    readonly recovery: string;
  };
}> {}

const profileRefusal = (format: HistoryProfileError['diagnostic']['format']) => new HistoryProfileError({
  reason: format === 'unreadable-store' ? 'unavailable' : 'incompatible',
  diagnostic: { format, recovery: 'This profile cannot be adopted as standalone history. Keep it intact and choose a separate private SQLite file.' },
});
const nativeStores = new Set([
  'global.db', 'memory.db', 'profile.db', 'sessions.db', 'user-sessions.db', 'user-memory.db',
  'tracedecay.db', 'facts.db', 'configuration.db', 'remote.db',
]);
export const exchangeTable = `CREATE TABLE tracedecay_exchanges (
  sequence INTEGER PRIMARY KEY, scope TEXT NOT NULL, runId TEXT NOT NULL,
  revision TEXT NOT NULL, record TEXT, UNIQUE(scope, runId)
) STRICT`;
export const recentIndex = 'CREATE INDEX tracedecay_recent ON tracedecay_exchanges(scope, sequence)';
export const erasureTable = `CREATE TABLE tracedecay_erasures (
  scope TEXT PRIMARY KEY NOT NULL
) STRICT, WITHOUT ROWID`;
export const importTable = `CREATE TABLE tracedecay_history_imports (
  scope TEXT PRIMARY KEY NOT NULL, receipt TEXT NOT NULL, remaining TEXT
) STRICT, WITHOUT ROWID`;
export const invalidationTable = `CREATE TABLE tracedecay_invalidations (
  sequence INTEGER PRIMARY KEY, scope TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('erase', 'redact', 'revoke'))
) STRICT`;
export type HistoryInvalidation = { readonly sequence: number; readonly scope: string; readonly kind: 'erase' | 'redact' | 'revoke' };
export const decisionTable = `CREATE TABLE IF NOT EXISTS tracedecay_decisions (
  project TEXT NOT NULL, revision INTEGER NOT NULL, path TEXT NOT NULL, record TEXT NOT NULL,
  PRIMARY KEY (project, revision)
) STRICT`;
// No project digest can equal this name. Its rows hold the dashboard map.
export const landProject = 'dashboard-land';
// One verdict per saved decision. Its revision fences each replacement.
export const feedbackTable = `CREATE TABLE tracedecay_decision_feedback (
  project TEXT NOT NULL, revision INTEGER NOT NULL, verdict TEXT, feedbackRevision INTEGER NOT NULL,
  PRIMARY KEY (project, revision)
) STRICT, WITHOUT ROWID`;
// An earlier release left this table behind when its credential removal was
// interrupted. Such a history still opens.
const removalTable = `CREATE TABLE tracedecay_credential_removal (
  scan TEXT NOT NULL
) STRICT`;
const normalizeSql = (sql: string) => sql.replace(/\s+/gu, ' ');
const isNativePath = (file: string) => nativeStores.has(basename(file).toLowerCase());

export const requireStandaloneHistory = Effect.fn('TraceDecay.requireStandaloneHistory')(function* (
  db: DatabaseSync,
) {
  // Rollback journals are removed by SQLite at commit. WAL can retain old
  // content after a successful secure_delete and belongs to a different writer.
  const foreign = () => profileRefusal('foreign-schema');
  const entries = yield* Effect.try({
    try: () => {
      if (db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'delete')
        throw profileRefusal('unsupported-journal');
      if (db.prepare('PRAGMA application_id').get()?.application_id !== 0 ||
          db.prepare('PRAGMA user_version').get()?.user_version !== 0) throw foreign();
      return db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_schema').all();
    },
    catch: error => {
      if (error instanceof HistoryProfileError) return error;
      const code = (error as { errcode?: number })?.errcode;
      // SQLite reports malformed profiles as SQLITE_CORRUPT or SQLITE_NOTADB.
      if (typeof code === 'number' && [11, 26].includes(code & 0xff))
        return profileRefusal('unreadable-store');
      return failure(error);
    },
  });
  const hasExchanges = entries.some(row => row.name === 'tracedecay_exchanges');
  const hasDecisions = entries.some(row => row.name === 'tracedecay_decisions');
  for (const { type, name, tbl_name, sql } of entries) {
    if (type === 'table' && typeof sql === 'string') {
      if (name === 'tracedecay_exchanges' && normalizeSql(sql) === normalizeSql(exchangeTable)) continue;
      if (name === 'tracedecay_history_imports' && hasExchanges && sql === importTable) continue;
      if (name === 'tracedecay_erasures' && hasExchanges && sql === erasureTable) continue;
      if (name === 'tracedecay_invalidations' && hasExchanges && sql === invalidationTable) continue;
      if (name === 'tracedecay_credential_removal' && sql === removalTable) continue;
      if (name === 'tracedecay_decision_feedback' && hasDecisions && sql === feedbackTable) continue;
      // The capture service validates its own schema. A missing or damaged
      // ledger must not prevent an operator from exporting retained exchanges.
      if (name === 'tracedecay_capture' && hasExchanges) continue;
      if (name === 'tracedecay_decisions') {
        const columns = yield* historySql(() => db.prepare('PRAGMA table_xinfo(tracedecay_decisions)').all());
        const expected = ['project TEXT', 'revision INTEGER', 'path TEXT', 'record TEXT'];
        if (columns.length === expected.length && columns.every((row, i) =>
          row.hidden === 0 && `${row.name} ${row.type}` === expected[i])) continue;
      }
    }
    if (type === 'index' && (sql === recentIndex || (sql === null &&
        (tbl_name === 'tracedecay_exchanges' || tbl_name === 'tracedecay_decisions' || tbl_name === 'tracedecay_capture')))) continue;
    return yield* foreign();
  }
});

export interface HistoryFile {
  readonly db: DatabaseSync;
  readonly identity: string;
  // Fails with `stale` once the path no longer names the opened regular file.
  readonly verifyIdentity: Effect.Effect<string, ConversationError>;
}

export function isHistoryBusy(error: unknown) {
  // SQLite extended result codes retain the primary code in the low byte.
  const code = (error as { errcode?: number } | null)?.errcode;
  const primary = typeof code === 'number' ? code & 0xff : undefined;
  return primary === 5 || primary === 6; // SQLITE_BUSY or SQLITE_LOCKED
}

const failure = (error: unknown) => error instanceof ConversationError ? error :
  new ConversationError({ reason: isHistoryBusy(error) ? 'conflict' : 'unavailable' });

export const historySql = <A, E = never>(work: () => A, preserve?: (error: unknown) => error is E) =>
  Effect.try({ try: work, catch: error => preserve?.(error) ? error : failure(error) });

const invalidationsExist = (db: DatabaseSync) =>
  db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='tracedecay_invalidations'").get() !== undefined;

export const signalInvalidation = (db: DatabaseSync, scope: string, kind: HistoryInvalidation['kind']) => historySql(() => {
  if (!db.isTransaction) throw new ConversationError({ reason: 'unavailable' });
  if (!invalidationsExist(db)) db.exec(invalidationTable);
  db.prepare('INSERT INTO tracedecay_invalidations(scope, kind) VALUES (?, ?)').run(scope, kind);
});

const kinds: ReadonlySet<unknown> = new Set(['erase', 'redact', 'revoke']);
export const invalidationHead = (db: DatabaseSync) => historySql(() => {
  if (!invalidationsExist(db)) return 0;
  const head = db.prepare('SELECT coalesce(max(sequence), 0) AS head FROM tracedecay_invalidations').get()?.head;
  if (typeof head !== 'number' || !Number.isSafeInteger(head)) throw new ConversationError({ reason: 'invalid-record' });
  return head;
});

export const readInvalidations = (db: DatabaseSync, after: number, through: number, limit: number) => historySql(() => {
  const rows = db.prepare(`SELECT sequence, scope, kind FROM tracedecay_invalidations
    WHERE sequence > ? AND sequence <= ? ORDER BY sequence LIMIT ?`).all(after, through, limit);
  if (!rows.every(row => Number.isSafeInteger(row.sequence) && typeof row.scope === 'string' && kinds.has(row.kind)))
    throw new ConversationError({ reason: 'invalid-record' });
  return rows as unknown as readonly HistoryInvalidation[];
});

export const scopeWasErased = (db: DatabaseSync, scope: string) => historySql(() =>
  Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='tracedecay_erasures'").get() &&
    db.prepare('SELECT 1 FROM tracedecay_erasures WHERE scope=?').get(scope)));

export const historyFileKey = (stat: BigIntStats) => `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;

// The identity of a regular leaf, `null` when it is missing, or `false` for a
// symlink or another file type. Nothing is opened, so no lock is disturbed.
const leaf = (file: string, rollbackJournal = false) => Effect.try({
  try: () => {
    const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (stat === undefined) return null;
    // Linux can complete lstat after SQLite unlinks its rollback journal at
    // commit. Retry admission from scratch instead of rejecting the profile.
    if (rollbackJournal && stat.isFile() && stat.nlink === 0n)
      throw new ConversationError({ reason: 'conflict' });
    if (!stat.isFile() || stat.nlink !== 1n || (process.platform !== 'win32' && ((stat.mode & 0o077n) !== 0n || stat.uid !== BigInt(process.getuid!()))))
      return false;
    return historyFileKey(stat);
  },
  catch: failure,
});

export const historyFileIdentity = (file: string) => leaf(file).pipe(Effect.flatMap(identity => typeof identity === 'string'
  ? Effect.succeed(identity) : Effect.fail(new ConversationError({ reason: identity === null ? 'unavailable' : 'denied' }))));

// Only explicit creation adds a file, privately and never through a symlink.
// The exclusive descriptor belongs to a file no connection has opened yet, so
// closing it cannot release another connection's POSIX locks.
const createPrivate = (file: string) => Effect.try({
  try: () => {
    try {
      closeSync(openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600));
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code !== 'EEXIST') throw error;
    }
  },
  catch: failure,
});

const historyPath = (file: unknown): file is string =>
  typeof file === 'string' && file.length > 0 && file !== ':memory:' && !file.includes('\0');

export const privateFileIdentity = Effect.fn('TraceDecay.privateFileIdentity')(function* (file: string) {
  if (!historyPath(file)) return yield* new ConversationError({ reason: 'invalid-input' });
  if (isNativePath(file)) return yield* profileRefusal('native-profile');
  // Detect active WAL before SQLite has a chance to create or recover sidecars.
  const wal = yield* historySql(() => ['-wal', '-shm'].some(suffix =>
    lstatSync(file + suffix, { throwIfNoEntry: false }) !== undefined));
  if (wal) return yield* profileRefusal('unsupported-journal');
  const identity = yield* leaf(file);
  if (identity === null && (yield* historySql(() => lstatSync(file + '-journal', { throwIfNoEntry: false }))))
    return yield* profileRefusal('unsupported-journal');
  if (identity === false) return yield* new ConversationError({ reason: 'denied' });
  if (identity === null) {
    const parent = yield* historySql(() => lstatSync(dirname(file), { throwIfNoEntry: false }));
    if (!parent?.isDirectory()) return yield* new ConversationError({ reason: 'unavailable' });
  }
  return identity;
});

type OpenOptions = {
  readonly create: boolean;
  readonly write: boolean;
  readonly busyTimeoutMs?: number;
  readonly expectedIdentity?: string | null;
  // false: a history that needs recovery is refused as `conflict` instead.
  readonly recover?: boolean;
};

export const openPrivateSqlite = Effect.fn('TraceDecay.openPrivateSqlite')(function* (
  file: string, options: OpenOptions,
) {
  const { create, write } = options;
  if (create && !write) return yield* new ConversationError({ reason: 'invalid-input' });
  let identity = yield* privateFileIdentity(file);
  if (options.expectedIdentity !== undefined && identity !== options.expectedIdentity)
    return yield* new ConversationError({ reason: 'stale' });
  if (identity === null && create) {
    yield* createPrivate(file);
    identity = yield* privateFileIdentity(file);
  }
  if (identity === null) return yield* new ConversationError({ reason: 'unavailable' });
  const opened = identity;
  const verifyIdentity = leaf(file).pipe(
    Effect.filterOrFail((current): current is string => current === opened,
      () => new ConversationError({ reason: 'stale' })),
  );
  // URI modes keep SQLite from creating a file that disappeared after the check.
  const location = pathToFileURL(file);
  location.searchParams.set('mode', write ? 'rw' : 'ro');
  const db = yield* Effect.acquireRelease(
    Effect.try({
      try: () => new DatabaseSync(location, { readOnly: !write, timeout: options.busyTimeoutMs ?? 0 }),
      catch: failure,
    }),
    db => Effect.sync(() => {
      if (db.isOpen) db.close();
    }),
  );
  // SQLite follows symlinks. Opening runs no statement, so a swapped leaf is
  // refused here before anything reads or writes through the connection.
  yield* verifyIdentity;
  return { db, identity: opened, verifyIdentity } satisfies HistoryFile;
});

// The first statement on a writable connection can roll back a hot journal
// before admission. Probe read-only first, then inspect the main file without
// recovery only if SQLite says recovery is required. Never serve that snapshot.
const checkJournal = Effect.fn('TraceDecay.checkHistoryJournal')(function* (file: string, options: OpenOptions) {
  const reader = yield* openPrivateSqlite(file, { ...options, create: false, write: false });
  const hot = yield* historySql(() => {
    try {
      reader.db.prepare('PRAGMA journal_mode').get();
      return false;
    } catch (error) {
      if ((error as { errcode?: number })?.errcode === 776) return true; // SQLITE_READONLY_ROLLBACK
      throw error;
    }
  });
  if (!hot) return;
  if (options.recover === false) return yield* new ConversationError({ reason: 'conflict' });
  const location = pathToFileURL(file);
  location.searchParams.set('immutable', '1');
  const snapshot = yield* Effect.acquireRelease(
    historySql(() => new DatabaseSync(location, { readOnly: true })),
    db => Effect.sync(() => db.close()),
  );
  yield* reader.verifyIdentity;
  yield* requireStandaloneHistory(snapshot);
  if (!(yield* historySql(() => snapshot.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get())))
    return yield* profileRefusal('unsupported-journal');
  // Recover only an admitted history, even if the interrupted caller restarts
  // with a read. The actual operation still opens with its requested mode.
  const recovery = yield* openPrivateSqlite(file, {
    ...options, create: false, write: true, expectedIdentity: reader.identity,
  });
  yield* requireStandaloneHistory(recovery.db);
});

export const openHistoryFile = Effect.fn('TraceDecay.openHistoryFile')(function* (
  file: string, options: OpenOptions,
) {
  if (historyPath(file)) {
    const journal = yield* leaf(file + '-journal', true);
    if (journal === false) return yield* profileRefusal('unsupported-journal');
    if (journal !== null) yield* Effect.scoped(checkJournal(file, options));
  }
  const store = yield* openPrivateSqlite(file, options);
  const { db } = store;
  yield* requireStandaloneHistory(db);
  if (options.write) yield* historySql(() => db.exec('PRAGMA secure_delete = ON; PRAGMA synchronous = EXTRA'));
  return store;
});

export const readDecisionHistoryFile = Effect.fn('TraceDecay.readDecisionHistoryFile')(function* (file: string) {
  if ((yield* privateFileIdentity(file)) === null) return null;
  return yield* openHistoryFile(file, { create: false, write: false });
});
