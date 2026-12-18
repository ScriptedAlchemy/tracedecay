import { closeSync, constants, lstatSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import * as Effect from 'effect/Effect';
import { ConversationError } from './lcm/standaloneConversation.ts';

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
    if (!stat.isFile() || stat.nlink !== 1n || (process.platform !== 'win32' && (stat.mode & 0o077n) !== 0n))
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

export const openHistoryFile = Effect.fn('TraceDecay.openHistoryFile')(function* (
  file: string, options: { readonly create: boolean; readonly write: boolean },
) {
  const { create, write } = options;
  if (!historyPath(file) || (create && !write))
    return yield* new ConversationError({ reason: 'invalid-input' });
  let identity = yield* leaf(file);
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
  if (write) yield* historySql(() => db.exec('PRAGMA secure_delete = ON'));
  return { db, identity: opened, verifyIdentity } satisfies HistoryFile;
});

export const readDecisionHistoryFile = Effect.fn('TraceDecay.readDecisionHistoryFile')(function* (file: string) {
  if (!historyPath(file)) return yield* new ConversationError({ reason: 'invalid-input' });
  if ((yield* leaf(file)) === null) {
    const parent = yield* historySql(() => lstatSync(dirname(file), { throwIfNoEntry: false }));
    if (!parent?.isDirectory()) return yield* new ConversationError({ reason: 'unavailable' });
    return null;
  }
  return yield* openHistoryFile(file, { create: false, write: false });
});
