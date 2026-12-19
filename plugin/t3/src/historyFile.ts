import { closeSync, constants, lstatSync, openSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import * as Data from 'effect/Data';
import * as Effect from 'effect/Effect';
import { ConversationError } from './lcm/standaloneConversation.ts';

export class HistoryProfileError extends Data.TaggedError('HistoryProfileError')<{
  readonly reason: 'incompatible';
  readonly diagnostic: {
    readonly format: 'native-profile' | 'foreign-schema' | 'unsupported-journal';
    readonly recovery: string;
  };
}> {}

const incompatible = (format: HistoryProfileError['diagnostic']['format']) => new HistoryProfileError({
  reason: 'incompatible',
  diagnostic: { format, recovery: 'Choose a separate private SQLite file for standalone history.' },
});
const nativeStores = new Set(['global.db', 'memory.db', 'profile.db', 'sessions.db', 'user-sessions.db']);
const standaloneTables = new Set(['tracedecay_capture', 'tracedecay_decisions', 'tracedecay_exchanges']);
const isNativePath = (file: string) => nativeStores.has(basename(file).toLowerCase());

export const requireStandaloneHistory = Effect.fn('TraceDecay.requireStandaloneHistory')(function* (
  db: DatabaseSync, file: string,
) {
  // Rollback journals are removed by SQLite at commit. WAL can retain old
  // content after a successful secure_delete and belongs to a different writer.
  const mode = yield* historySql(() => db.prepare('PRAGMA journal_mode').get()?.journal_mode);
  if (mode !== 'delete') return yield* incompatible('unsupported-journal');
  const entries = yield* historySql(() => db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_schema').all());
  const foreign = () => incompatible(isNativePath(file) ? 'native-profile' : 'foreign-schema');
  if (!entries.length && isNativePath(file)) return yield* foreign();
  for (const { type, name, tbl_name, sql } of entries) {
    if (type === 'table' && typeof name === 'string' && standaloneTables.has(name)) continue;
    if (type === 'index' && typeof tbl_name === 'string' && standaloneTables.has(tbl_name) &&
        (sql === null || (name === 'tracedecay_recent' && tbl_name === 'tracedecay_exchanges'))) continue;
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

// The identity of a regular leaf, `null` when it is missing, or `false` for a
// symlink or another file type. Nothing is opened, so no lock is disturbed.
const leaf = (file: string) => Effect.try({
  try: () => {
    const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (stat === undefined) return null;
    if (!stat.isFile() || stat.nlink !== 1n || (process.platform !== 'win32' && ((stat.mode & 0o077n) !== 0n || stat.uid !== BigInt(process.getuid!()))))
      return false;
    return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
  },
  catch: failure,
});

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

export const openPrivateSqlite = Effect.fn('TraceDecay.openPrivateSqlite')(function* (
  file: string, options: { readonly create: boolean; readonly write: boolean },
) {
  const { create, write } = options;
  if (!historyPath(file) || (create && !write))
    return yield* new ConversationError({ reason: 'invalid-input' });
  // Detect active WAL before SQLite has a chance to create or recover sidecars.
  const wal = yield* historySql(() => ['-wal', '-shm'].some(suffix =>
    lstatSync(file + suffix, { throwIfNoEntry: false }) !== undefined));
  if (wal) return yield* incompatible('unsupported-journal');
  let identity = yield* leaf(file);
  if (identity === null && isNativePath(file)) return yield* incompatible('native-profile');
  if (identity === null && create) {
    yield* createPrivate(file);
    identity = yield* leaf(file);
  }
  if (identity === false) return yield* new ConversationError({ reason: 'denied' });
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
    Effect.try({ try: () => new DatabaseSync(location, { readOnly: !write }), catch: failure }),
    db => Effect.sync(() => {
      if (db.isOpen) db.close();
    }),
  );
  // SQLite follows symlinks. Opening runs no statement, so a swapped leaf is
  // refused here before anything reads or writes through the connection.
  yield* verifyIdentity;
  return { db, identity: opened, verifyIdentity } satisfies HistoryFile;
});

export const openHistoryFile = Effect.fn('TraceDecay.openHistoryFile')(function* (
  file: string, options: { readonly create: boolean; readonly write: boolean },
) {
  const store = yield* openPrivateSqlite(file, options);
  const { db } = store;
  yield* requireStandaloneHistory(db, file);
  if (options.write) yield* historySql(() => db.exec('PRAGMA secure_delete = ON; PRAGMA synchronous = EXTRA'));
  return store;
});

export const readDecisionHistoryFile = Effect.fn('TraceDecay.readDecisionHistoryFile')(function* (file: string) {
  if (!historyPath(file)) return yield* new ConversationError({ reason: 'invalid-input' });
  if ((yield* leaf(file)) === null) {
    if (isNativePath(file)) return yield* incompatible('native-profile');
    const parent = yield* historySql(() => lstatSync(dirname(file), { throwIfNoEntry: false }));
    if (!parent?.isDirectory()) return yield* new ConversationError({ reason: 'unavailable' });
    return null;
  }
  return yield* openHistoryFile(file, { create: false, write: false });
});
