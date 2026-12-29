import { DatabaseSync } from 'node:sqlite';
import * as Data from 'effect/Data';
import * as Effect from 'effect/Effect';
import * as Schedule from 'effect/Schedule';
import * as Semaphore from 'effect/Semaphore';
import { isHistoryBusy, openPrivateSqlite, privateFileIdentity } from '../historyFile.ts';
import { AutomationError } from './contracts.ts';

export const sql = <A>(work: () => A) => Effect.try({
  try: work,
  catch: error => new AutomationError({ reason: isHistoryBusy(error) ? 'busy' : 'unavailable' }),
});

/** Another connection held the file lock when the transaction began or committed. */
class FileLocked extends Data.TaggedError('FileLocked')<{}> {}

const boundary = (db: DatabaseSync, statement: string) => Effect.try({
  try: () => db.exec(statement),
  catch: error => isHistoryBusy(error) ? new FileLocked() : new AutomationError({ reason: 'unavailable' }),
});

/** About half a second, for a file lock that another connection holds while it commits. */
const lockWait = { times: 20, schedule: Schedule.spaced(25) };

/**
 * Runs `work` in one immediate transaction on `db`. Fibers sharing the
 * connection take turns, so one never begins inside another's transaction.
 * Connections open with no busy timeout, because a synchronous wait would stall
 * every fiber in the process. A file lock held by another connection at BEGIN
 * or COMMIT is retried with an asynchronous backoff of about half a second
 * before it fails `busy`. A refused COMMIT is rolled back, so the work either
 * committed whole or left nothing. A failure of `work` itself is never retried.
 */
export function transactions(db: DatabaseSync) {
  const lock = Semaphore.makeUnsafe(1);
  return <A>(work: Effect.Effect<A, AutomationError>) => {
    const attempt = Effect.gen(function* () {
      yield* boundary(db, 'BEGIN IMMEDIATE');
      const exit = yield* Effect.exit(work);
      if (exit._tag === 'Failure') {
        yield* sql(() => db.exec('ROLLBACK'));
        return yield* Effect.failCause(exit.cause);
      }
      const committed = yield* Effect.exit(boundary(db, 'COMMIT'));
      if (committed._tag === 'Failure') {
        if (db.isTransaction) yield* sql(() => db.exec('ROLLBACK'));
        return yield* Effect.failCause(committed.cause);
      }
      return exit.value;
    });
    return Effect.uninterruptible(lock.withPermit(attempt.pipe(
      Effect.retry({ while: error => error._tag === 'FileLocked', ...lockWait }),
      Effect.catchTag('FileLocked', () => Effect.fail(new AutomationError({ reason: 'busy' }))),
    )));
  };
}

const runLedgerSchema = `CREATE TABLE IF NOT EXISTS automation_runs (
  sequence INTEGER PRIMARY KEY,
  runId TEXT NOT NULL UNIQUE,
  taskKey TEXT NOT NULL,
  record TEXT NOT NULL,
  inFlight INTEGER NOT NULL CHECK(inFlight IN (0, 1))
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS automation_runs_one_in_flight ON automation_runs(taskKey) WHERE inFlight = 1;
CREATE INDEX IF NOT EXISTS automation_runs_task ON automation_runs(taskKey, sequence);
CREATE TABLE IF NOT EXISTS automation_lease (
  name TEXT PRIMARY KEY CHECK(name = 'scheduler'),
  owner TEXT NOT NULL,
  expiresAtMs INTEGER NOT NULL
) STRICT`;

const summaryQueueSchema = `CREATE TABLE IF NOT EXISTS summary_queue (
  queueId INTEGER PRIMARY KEY,
  provider TEXT NOT NULL,
  sessionId TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending','claimed','retryable','current','unavailable','permanent','uncertain')),
  newestSourceId INTEGER NOT NULL,
  attemptedSourceId INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 1,
  generation INTEGER NOT NULL DEFAULT 1,
  claimId TEXT,
  dispatchedAtMs INTEGER,
  failureCode TEXT,
  failureCount INTEGER NOT NULL DEFAULT 0,
  nextAttemptAtMs INTEGER NOT NULL DEFAULT 0,
  billing TEXT NOT NULL DEFAULT 'none' CHECK(billing IN ('none','charged','uncertain')),
  acknowledgedAtMs INTEGER,
  invalidatedFromSourceId INTEGER,
  UNIQUE(provider, sessionId),
  CHECK((state = 'claimed') = (claimId IS NOT NULL))
) STRICT;
CREATE INDEX IF NOT EXISTS summary_queue_due ON summary_queue(nextAttemptAtMs, queueId) WHERE state IN ('pending','retryable')`;

const summaryReceiptsSchema = `CREATE TABLE IF NOT EXISTS summary_receipts (
  sequence INTEGER PRIMARY KEY,
  claimId TEXT NOT NULL UNIQUE,
  provider TEXT NOT NULL,
  sessionId TEXT NOT NULL,
  sourceRevision INTEGER NOT NULL,
  newestSourceId INTEGER NOT NULL,
  dispatchedAtMs INTEGER NOT NULL,
  binding TEXT,
  disposition TEXT NOT NULL CHECK(disposition IN ('reserved','completed','published','discarded','failed','unavailable','uncertain')),
  billing TEXT NOT NULL CHECK(billing IN ('none','charged','uncertain')),
  answer TEXT,
  usage TEXT,
  acknowledgedAtMs INTEGER,
  CHECK(answer IS NULL OR (binding IS NOT NULL AND disposition = 'completed'))
) STRICT;
CREATE INDEX IF NOT EXISTS summary_receipts_session ON summary_receipts(provider, sessionId, sequence)`;

const summaryOwnerSchema = `CREATE TABLE IF NOT EXISTS summary_owner (
  name TEXT PRIMARY KEY CHECK(name = 'history'),
  owner TEXT NOT NULL,
  drained INTEGER NOT NULL DEFAULT 0
) STRICT`;

const scheduleSchema = `CREATE TABLE IF NOT EXISTS summary_turns (
  turn INTEGER PRIMARY KEY,
  provider TEXT NOT NULL UNIQUE,
  lastQueueId INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS summary_scopes (
  queueId INTEGER PRIMARY KEY REFERENCES summary_queue(queueId),
  scope TEXT NOT NULL UNIQUE
) STRICT;
CREATE INDEX IF NOT EXISTS summary_queue_provider_cursor
  ON summary_queue(provider, queueId) WHERE state IN ('pending','retryable','claimed');
CREATE INDEX IF NOT EXISTS summary_queue_provider_deadline
  ON summary_queue(provider, nextAttemptAtMs) WHERE state IN ('pending','retryable','claimed');
CREATE INDEX IF NOT EXISTS automation_runs_status
  ON automation_runs(taskKey, json_extract(record,'$.status'), sequence);
CREATE INDEX IF NOT EXISTS automation_runs_scheduled
  ON automation_runs(taskKey, json_extract(record,'$.trigger'), sequence)
  WHERE json_extract(record,'$.status')='succeeded' AND json_extract(record,'$.trigger')='scheduler';
CREATE INDEX IF NOT EXISTS automation_runs_failed
  ON automation_runs(taskKey, json_extract(record,'$.backend'), sequence) WHERE json_extract(record,'$.status')='failed';
CREATE INDEX IF NOT EXISTS automation_runs_unacknowledged
  ON automation_runs(taskKey, json_extract(record,'$.status'), json_extract(record,'$.acknowledgedAtMs'), sequence)
  WHERE json_extract(record,'$.status')='indeterminate' AND json_extract(record,'$.acknowledgedAtMs') IS NULL;
CREATE INDEX IF NOT EXISTS summary_queue_consent
  ON summary_queue(queueId) WHERE state IN ('pending','retryable');
CREATE INDEX IF NOT EXISTS summary_queue_resume
  ON summary_queue(state, nextAttemptAtMs) WHERE state='claimed' OR state='retryable'`;

const required = [runLedgerSchema, summaryQueueSchema, summaryReceiptsSchema, summaryOwnerSchema].join(';\n');
const schema = [required, scheduleSchema].join(';\n');
// SQLite removes IF NOT EXISTS and statement separators from sqlite_schema.sql.
// Only this store's exact declarations are eligible for initialization or repair.
const declarations = (ddl: string) => ddl.split(';').map(statement => statement.trim().replace('IF NOT EXISTS ', ''));
const owned = new Set(declarations(schema));

export const openAutomationStore = Effect.fn('TraceDecay.openAutomationStore')(function* (file: string, readOnly = false) {
  const failure = (error: { readonly reason: string }) => new AutomationError({
    reason: error.reason === 'conflict' ? 'busy' : error.reason === 'unavailable' ? 'unavailable' : 'denied',
  });
  if (readOnly && (yield* privateFileIdentity(file).pipe(Effect.mapError(failure))) === null) {
    const empty = yield* Effect.acquireRelease(sql(() => new DatabaseSync(':memory:')), db => Effect.sync(() => db.close()));
    yield* sql(() => empty.exec(schema + '; PRAGMA query_only = ON'));
    return empty;
  }
  const { db } = yield* openPrivateSqlite(file, { create: !readOnly, write: !readOnly }).pipe(Effect.mapError(failure));
  const inspect = sql(() => {
    if (db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'delete') return undefined;
    const entries = db.prepare('SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL').all().map(row => row.sql);
    if (!entries.every(entry => typeof entry === 'string' && owned.has(entry))) return undefined;
    if (readOnly && !declarations(required).every(statement => entries.includes(statement))) return undefined;
    return entries.length;
  }).pipe(Effect.filterOrFail((n): n is number => n !== undefined, () => new AutomationError({ reason: 'invalid-record' })));
  // A read of an initialized store never takes a writer lock. Recheck under
  // the write lock before adding tables to a new or interrupted installation.
  const count = yield* inspect.pipe(Effect.retry({ while: error => error.reason === 'busy', ...lockWait }));
  if (readOnly) return db;
  if (count !== owned.size) {
    yield* transactions(db)(inspect.pipe(Effect.andThen(sql(() => db.exec(schema)))));
  }
  // A discarded answer must not survive in freed pages after erasure.
  yield* sql(() => db.exec('PRAGMA secure_delete = ON'));
  return db;
});
