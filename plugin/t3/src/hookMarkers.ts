import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import * as Effect from 'effect/Effect';
import { jsonDigest } from './core/digest.ts';
import { historyFileIdentity, historySql, openPrivateSqlite, privateFileIdentity } from './historyFile.ts';

// A reserved writer still allows consent reads, but no writes to the history.
// Keep this journal independent and never hold its lock while waiting for the
// history. Its only identifiers are random or salted by the random grant.
const schema = `CREATE TABLE pending (
  id TEXT PRIMARY KEY, grantKey TEXT NOT NULL, owner TEXT NOT NULL,
  event TEXT NOT NULL, afterSequence INTEGER NOT NULL, started INTEGER NOT NULL, pid INTEGER NOT NULL
) STRICT, WITHOUT ROWID`;
const lifetime = 24 * 60 * 60 * 1000;
const journal = <A>(file: string, create: boolean, work: (db: DatabaseSync) => A, owned: Effect.Effect<boolean, unknown> = Effect.succeed(true)) =>
  Effect.scoped(Effect.gen(function* () {
    // SQLite would recover from, or write old rows to, a journal that others can read.
    yield* privateFileIdentity(file + '.hooks-journal');
    const { db, verifyIdentity } = yield* openPrivateSqlite(file + '.hooks', { create, write: true, busyTimeoutMs: 50 });
    const result = yield* historySql(() => {
      if (db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'delete') throw new Error('journal mode');
      // Sync the directory after SQLite deletes its rollback journal, as the history does.
      db.exec('PRAGMA secure_delete=ON; PRAGMA synchronous=EXTRA; BEGIN IMMEDIATE');
      const entries = db.prepare('SELECT sql FROM sqlite_schema').all();
      // A process stopped while creating the journal leaves a file without a schema.
      if (!entries.length) db.exec(schema);
      else if (entries.length !== 1 || entries[0]?.sql !== schema) throw new Error('foreign marker file');
      db.prepare('DELETE FROM pending WHERE started < ? OR started > ?').run(Date.now() - lifetime, Date.now());
      return work(db);
    });
    yield* verifyIdentity;
    if (!(yield* owned)) return yield* Effect.fail(new Error('history replaced'));
    yield* historySql(() => db.exec('COMMIT'));
    return result;
  }));

// Sweep by live grant so a retry after a crash needs no withdrawn revision.
// The caller holds a history read transaction until the journal commits, and
// passes no history when it has no consent ledger, since no grant is then live.
const sweepWithdrawn = (db: DatabaseSync, history: DatabaseSync | undefined) => {
  if (!history) {
    db.exec('DELETE FROM pending');
    return;
  }
  const stale = new Set<string>();
  for (const { grantKey } of db.prepare('SELECT DISTINCT grantKey FROM pending').iterate()) {
    if (typeof grantKey !== 'string') throw new Error('invalid marker');
    stale.add(grantKey);
  }
  for (const row of history.prepare('SELECT revision FROM tracedecay_capture WHERE revision IS NOT NULL').iterate()) {
    stale.delete(jsonDigest(row.revision));
    if (!stale.size) break;
  }
  const remove = db.prepare('DELETE FROM pending WHERE grantKey=?');
  for (const key of stale) remove.run(key);
};
export const forgetWithdrawn = (file: string, history: DatabaseSync | undefined) =>
  journal(file, false, db => sweepWithdrawn(db, history));

// An event without a native ID carries its marker's event in its run ID. The
// history commit alone then proves the delivery, whatever happens to the journal.
export const anonymousRun = (cursor: number, event: string | undefined) =>
  'cursor:' + cursor + (event === undefined ? '' : ':hook:' + event);
const deliveryEvent = (revision: string, runId: string) =>
  /^[^:]+:cursor:\d+:hook:([a-f0-9]{64})$/u.exec(runId)?.[1] ?? jsonDigest([revision, runId]);
export const lostRunId = (revision: string, runId: string) => 'hook-lost:' + deliveryEvent(revision, runId);

// The marker is returned even if the journal fails. An error can follow the
// commit, and the run must still carry the event of a marker that was saved.
// `history` holds the read transaction in which the caller found its consent.
export const markHook = (file: string, identity: string, revision: string,
  runId: string | undefined, afterSequence: number, history: DatabaseSync) => {
  const id = randomUUID();
  const grantKey = jsonDigest(revision);
  const owner = jsonDigest([file, identity, revision]);
  const event = deliveryEvent(revision, runId ?? id);
  return journal(file, true, db => {
    sweepWithdrawn(db, history);
    db.prepare('DELETE FROM pending WHERE grantKey=? AND owner<>?').run(grantKey, owner);
    db.prepare('INSERT INTO pending VALUES (?,?,?,?,?,?,?)')
      .run(id, grantKey, owner, event, afterSequence, Date.now(), process.pid);
    db.exec('DELETE FROM pending WHERE id IN (SELECT id FROM pending ORDER BY started DESC, id LIMIT -1 OFFSET 256)');
  // A history deleted or moved meanwhile must not leave a marker behind.
  }, historyFileIdentity(file).pipe(Effect.map(current => current === identity))).pipe(
    Effect.catch(() => Effect.logDebug('Hook journal unavailable')), Effect.as({ owner, event }));
};

export type Marker = { owner: string; event: string };

function exited(pid: number) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

// Read only after taking the history lock. A successful delivery might have
// died between COMMIT and cleanup. Tombstones still prove that it committed.
export const abandonedHooks = (file: string, current: Marker) => journal(file, false, db => {
  const events = new Set<string>();
  const live = new Set([current.event]);
  let since = Number.MAX_SAFE_INTEGER;
  const rows = db.prepare('SELECT event, pid, afterSequence FROM pending WHERE owner=?').all(current.owner);
  for (const { event, pid, afterSequence } of rows) {
    if (typeof event !== 'string' || !/^[a-f0-9]{64}$/.test(event) ||
        typeof afterSequence !== 'number' || !Number.isSafeInteger(afterSequence) || afterSequence < 0 ||
        typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) throw new Error('invalid marker');
    if (exited(pid)) {
      events.add(event);
      since = Math.min(since, afterSequence);
    } else live.add(event);
  }
  for (const event of live) events.delete(event);
  return { events, since };
});

export const removeHooks = (file: string, current: Marker, recovered: Set<string>) => journal(file, false, db => {
  const remove = db.prepare('DELETE FROM pending WHERE owner=? AND event=?');
  remove.run(current.owner, current.event);
  for (const event of recovered) remove.run(current.owner, event);
});
