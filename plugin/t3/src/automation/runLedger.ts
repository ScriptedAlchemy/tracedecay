import { DatabaseSync } from 'node:sqlite';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Schema from 'effect/Schema';
import { historyBusy } from '../standaloneHistory.ts';
import { AutomationError, RunRecord, type RunOutcome, type RunTrigger } from './contracts.ts';

const maxRecords = 64;

export type Reservation =
  | { readonly kind: 'reserved'; readonly record: RunRecord }
  /** The run id already exists: the occurrence was admitted before and must not run again. */
  | { readonly kind: 'existing'; readonly record: RunRecord };

export interface RunLedgerShape {
  /**
   * Admits one run. A task has at most one reservation in flight across every
   * process sharing the ledger file, so the reservation is also the job lock.
   */
  readonly reserve: (input: {
    readonly runId: string; readonly taskKey: string; readonly trigger: RunTrigger;
    readonly backend: string | null; readonly nowMs: number;
  }) => Effect.Effect<Reservation, AutomationError>;
  /** Writes the terminal outcome once; a second settlement is `stale`. */
  readonly settle: (runId: string, outcome: RunOutcome, nowMs: number) => Effect.Effect<RunRecord, AutomationError>;
  /** Newest first, at most 64. */
  readonly records: (taskKey: string, limit?: number) => Effect.Effect<readonly RunRecord[], AutomationError>;
  readonly read: (runId: string) => Effect.Effect<RunRecord | null, AutomationError>;
  /** Reservations without a terminal outcome, oldest first. */
  readonly inFlight: () => Effect.Effect<readonly RunRecord[], AutomationError>;
  /** Records the operator's acceptance of one indeterminate outcome. */
  readonly acknowledge: (runId: string, nowMs: number) => Effect.Effect<RunRecord, AutomationError>;
  /**
   * Takes the automation lease. Only its holder may run effects or recover
   * reservations, so a live run in another process is never declared lost.
   * `busy` while another owner's lease is unexpired; `takeover` reports
   * whether a previous owner's lease lapsed or was released.
   */
  readonly acquireLease: (owner: string, nowMs: number, ttlMs: number) => Effect.Effect<{ readonly takeover: boolean }, AutomationError>;
  /** Extends the lease; `stale` once another owner holds it. */
  readonly renewLease: (owner: string, nowMs: number, ttlMs: number) => Effect.Effect<void, AutomationError>;
  readonly releaseLease: (owner: string) => Effect.Effect<void, AutomationError>;
}

export class RunLedger extends Context.Service<RunLedger, RunLedgerShape>()('tracedecay/automation/RunLedger') {}

const decodeRecord = Schema.decodeUnknownEffect(RunRecord);

const fail = (reason: AutomationError['reason']) => Effect.fail(new AutomationError({ reason }));

const sql = <A>(work: () => A) => Effect.try({
  try: work,
  catch: error => new AutomationError({ reason: historyBusy(error) ? 'busy' : 'unavailable' }),
});

const schema = `CREATE TABLE IF NOT EXISTS automation_runs (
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

/** Opens the durable run ledger. The file is created on first use with owner-only access. */
export const makeRunLedger = Effect.fn('TraceDecay.automationRunLedger')(function* (file: string) {
  const db = yield* Effect.acquireRelease(
    sql(() => new DatabaseSync(file, { timeout: 0 })), db => Effect.sync(() => db.close()),
  );
  yield* sql(() => db.exec(schema));

  const row = (value: unknown) => {
    const text = (value as { record?: unknown } | undefined)?.record;
    if (typeof text !== 'string') return fail('invalid-record');
    return Effect.try({ try: () => JSON.parse(text) as unknown, catch: () => new AutomationError({ reason: 'invalid-record' }) })
      .pipe(Effect.flatMap(decodeRecord), Effect.mapError(() => new AutomationError({ reason: 'invalid-record' })));
  };
  const readOne = (runId: string) => sql(() => db.prepare('SELECT record FROM automation_runs WHERE runId=?').get(runId))
    .pipe(Effect.flatMap(value => value === undefined ? Effect.succeed(null) : row(value)));
  // Every write runs in its own immediate transaction so concurrent processes serialize on the file.
  const transaction = <A>(work: Effect.Effect<A, AutomationError>) => Effect.uninterruptible(Effect.gen(function* () {
    yield* sql(() => db.exec('BEGIN IMMEDIATE'));
    const exit = yield* Effect.exit(work);
    yield* sql(() => db.exec(exit._tag === 'Success' ? 'COMMIT' : 'ROLLBACK'));
    return yield* exit;
  }));
  const write = (record: RunRecord, inFlight: boolean, expectInFlight: boolean) => sql(() =>
    db.prepare('UPDATE automation_runs SET record=?, inFlight=? WHERE runId=? AND inFlight=?')
      .run(JSON.stringify(record), inFlight ? 1 : 0, record.runId, expectInFlight ? 1 : 0).changes);

  const ledger: RunLedgerShape = {
    reserve: input => transaction(Effect.gen(function* () {
      const existing = yield* readOne(input.runId);
      if (existing) {
        if (existing.taskKey !== input.taskKey) return yield* fail('denied');
        return { kind: 'existing', record: existing } as const;
      }
      const busy = yield* sql(() => db.prepare('SELECT 1 FROM automation_runs WHERE taskKey=? AND inFlight=1').get(input.taskKey));
      if (busy) return yield* fail('busy');
      const record: RunRecord = {
        runId: input.runId, taskKey: input.taskKey, trigger: input.trigger, status: 'reserved', backend: input.backend,
        startedAtMs: input.nowMs, completedAtMs: null, billing: 'none', failure: null, receipt: null, acknowledgedAtMs: null,
      };
      yield* sql(() => db.prepare('INSERT INTO automation_runs(runId, taskKey, record, inFlight) VALUES (?,?,?,1)')
        .run(record.runId, record.taskKey, JSON.stringify(record)));
      return { kind: 'reserved', record } as const;
    })),
    settle: (runId, outcome, nowMs) => transaction(Effect.gen(function* () {
      const current = yield* readOne(runId);
      if (!current) return yield* fail('denied');
      if (current.status !== 'reserved') return yield* fail('stale');
      const record: RunRecord = {
        ...current, status: outcome.status, billing: outcome.billing, completedAtMs: nowMs,
        failure: outcome.status === 'succeeded' ? null : outcome.failure,
        receipt: outcome.status === 'succeeded' || outcome.status === 'indeterminate' ? outcome.receipt : null,
      };
      if ((yield* write(record, false, true)) !== 1) return yield* fail('stale');
      return record;
    })),
    records: (taskKey, limit = maxRecords) => sql(() => db.prepare(
      'SELECT record FROM automation_runs WHERE taskKey=? ORDER BY sequence DESC LIMIT ?',
    ).all(taskKey, Math.max(1, Math.min(limit, maxRecords)))).pipe(Effect.flatMap(rows => Effect.forEach(rows, row))),
    read: readOne,
    inFlight: () => sql(() => db.prepare('SELECT record FROM automation_runs WHERE inFlight=1 ORDER BY sequence').all())
      .pipe(Effect.flatMap(rows => Effect.forEach(rows, row))),
    acknowledge: (runId, nowMs) => transaction(Effect.gen(function* () {
      const current = yield* readOne(runId);
      if (!current) return yield* fail('denied');
      if (current.status !== 'indeterminate' || current.acknowledgedAtMs !== null) return yield* fail('stale');
      const record: RunRecord = { ...current, acknowledgedAtMs: nowMs };
      if ((yield* write(record, false, false)) !== 1) return yield* fail('stale');
      return record;
    })),
    acquireLease: (owner, nowMs, ttlMs) => transaction(Effect.gen(function* () {
      const held = yield* sql(() => db.prepare("SELECT owner, expiresAtMs FROM automation_lease WHERE name='scheduler'").get());
      if (held && held.owner !== owner && (held.expiresAtMs as number) > nowMs) return yield* fail('busy');
      yield* sql(() => db.prepare(`INSERT INTO automation_lease(name, owner, expiresAtMs) VALUES ('scheduler', ?, ?)
        ON CONFLICT(name) DO UPDATE SET owner=excluded.owner, expiresAtMs=excluded.expiresAtMs`).run(owner, nowMs + ttlMs));
      return { takeover: held !== undefined && held.owner !== owner };
    })),
    renewLease: (owner, nowMs, ttlMs) => transaction(Effect.gen(function* () {
      const changed = yield* sql(() => db.prepare("UPDATE automation_lease SET expiresAtMs=? WHERE name='scheduler' AND owner=?")
        .run(nowMs + ttlMs, owner).changes);
      if (changed !== 1) return yield* fail('stale');
    })),
    releaseLease: owner => transaction(sql(() => {
      // Expire rather than delete so the next owner knows a previous owner existed.
      db.prepare("UPDATE automation_lease SET expiresAtMs=0 WHERE name='scheduler' AND owner=?").run(owner);
    })),
  };
  return ledger;
});

export const runLedgerLayer = (file: string) => Layer.effect(RunLedger, makeRunLedger(file));
