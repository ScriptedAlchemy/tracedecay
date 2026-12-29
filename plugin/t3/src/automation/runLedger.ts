import type { DatabaseSync } from 'node:sqlite';
import * as Clock from 'effect/Clock';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Schema from 'effect/Schema';
import { AutomationError, decodeUsage, RunRecord, type RunOutcome, type RunTrigger, type SummaryUsage } from './contracts.ts';
import { openAutomationStore, sql, transactions } from './sqlite.ts';

const maxRecords = 64;

// Admission needs the ledger head and the oldest unresolved charge in the same
// snapshot as the cadence evidence. The operator's history page may omit either.
const admissionRecordsSql = `WITH changes(sequence) AS (
  SELECT max(sequence) FROM automation_runs WHERE taskKey=$task
    AND json_extract(record,'$.status')='succeeded' AND json_extract(record,'$.trigger')='scheduler'
  UNION ALL
  SELECT max(sequence) FROM automation_runs WHERE taskKey=$task
    AND json_extract(record,'$.status')='failed' AND json_extract(record,'$.backend') IS $backend
  UNION ALL
  SELECT max(sequence) FROM automation_runs WHERE taskKey=$task AND json_extract(record,'$.status')='indeterminate'
)
SELECT record FROM automation_runs WHERE sequence IN (
  SELECT sequence FROM changes
  UNION ALL
  SELECT max(sequence) FROM automation_runs WHERE taskKey=$task
  UNION ALL
  SELECT min(sequence) FROM automation_runs WHERE taskKey=$task
    AND json_extract(record,'$.status')='indeterminate' AND json_extract(record,'$.acknowledgedAtMs') IS NULL
  UNION ALL
  SELECT min(sequence) FROM automation_runs WHERE taskKey=$task AND json_extract(record,'$.status')='succeeded'
    AND sequence > (SELECT max(sequence) FROM changes)
  UNION ALL
  SELECT max(sequence) FROM automation_runs WHERE taskKey=$task AND json_extract(record,'$.status')='succeeded'
) ORDER BY sequence DESC`;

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
    readonly backend: string | null; readonly paid: boolean; readonly nowMs: number;
  }) => Effect.Effect<Reservation, AutomationError>;
  readonly reportUsage: (runId: string, usage: SummaryUsage) => Effect.Effect<void, AutomationError>;
  /** Writes the terminal outcome once; a second settlement is `stale`. */
  readonly settle: (runId: string, outcome: RunOutcome, nowMs: number) => Effect.Effect<RunRecord, AutomationError>;
  /** Newest first, at most 64. */
  readonly records: (taskKey: string, limit?: number) => Effect.Effect<readonly RunRecord[], AutomationError>;
  readonly admissionRecords: (taskKey: string, backend: string | null) => Effect.Effect<readonly RunRecord[], AutomationError>;
  readonly read: (runId: string) => Effect.Effect<RunRecord | null, AutomationError>;
  /** Reservations without a terminal outcome, oldest first. */
  readonly inFlight: () => Effect.Effect<readonly RunRecord[], AutomationError>;
  /**
   * Settles every open reservation as `indeterminate` and returns how many. The lease is checked in the
   * same transaction, so a holder that lost it cannot close a run of its successor.
   */
  readonly recover: (nowMs: number) => Effect.Effect<number, AutomationError>;
  /** Records the operator's acceptance of one indeterminate outcome. */
  readonly acknowledge: (runId: string, nowMs: number) => Effect.Effect<RunRecord, AutomationError>;
  /**
   * Takes the automation lease. Only its holder may run effects or recover
   * reservations, so a live run in another process is never declared lost.
   * `busy` while another owner's lease is unexpired; `takeover` reports
   * whether a previous owner's lease lapsed or was released.
   */
  readonly acquireLease: (owner: string, nowMs: number, ttlMs: number) => Effect.Effect<{ readonly takeover: boolean }, AutomationError>;
  readonly checkLease: (owner: string) => Effect.Effect<void, AutomationError>;
  readonly fenceFilePublication: FilePublicationFence;
  /** Extends the lease; `stale` once another owner holds it. */
  readonly renewLease: (owner: string, nowMs: number, ttlMs: number) => Effect.Effect<void, AutomationError>;
  readonly releaseLease: (owner: string) => Effect.Effect<void, AutomationError>;
}

export class RunLedger extends Context.Service<RunLedger, RunLedgerShape>()('tracedecay/automation/RunLedger') {}

export const AutomationLeaseOwner = Context.Reference<string | null>('tracedecay/automation/LeaseOwner', {
  defaultValue: () => null,
});

type FilePublicationFence = <A>(replace: Effect.Effect<A>) => Effect.Effect<A, AutomationError>;

export const FenceFilePublication = Context.Reference<FilePublicationFence>('tracedecay/automation/FenceFilePublication', {
  defaultValue: () => replace => replace,
});

export const checkAutomationWriter = Effect.gen(function* () {
  const owner = yield* AutomationLeaseOwner;
  if (owner !== null) yield* RunLedger.use(ledger => ledger.checkLease(owner));
});

const decodeRecord = Schema.decodeUnknownEffect(RunRecord);

const fail = (reason: AutomationError['reason']) => Effect.fail(new AutomationError({ reason }));

const checkLeaseIn = (db: DatabaseSync, owner: string) => Effect.gen(function* () {
  const nowMs = yield* Clock.currentTimeMillis;
  const live = yield* sql(() => db.prepare("SELECT 1 FROM automation_lease WHERE name='scheduler' AND owner=? AND expiresAtMs>?")
    .get(owner, nowMs));
  if (!live) return yield* fail('stale');
});

/** Fences the caller's transaction to the current lease holder. */
export const requireLease = (db: DatabaseSync) => Effect.flatMap(AutomationLeaseOwner,
  owner => owner === null ? Effect.void : checkLeaseIn(db, owner));

/** Opens the durable run ledger. The file is created on first use with owner-only access. */
export const makeRunLedger = Effect.fn('TraceDecay.automationRunLedger')(function* (file: string, readOnly = false) {
  const db = yield* openAutomationStore(file, readOnly);

  const row = (value: unknown) => {
    const text = (value as { record?: unknown } | undefined)?.record;
    if (typeof text !== 'string') return fail('invalid-record');
    return Effect.try({ try: () => JSON.parse(text) as unknown, catch: () => new AutomationError({ reason: 'invalid-record' }) })
      .pipe(Effect.flatMap(decodeRecord), Effect.mapError(() => new AutomationError({ reason: 'invalid-record' })));
  };
  const readOne = (runId: string) => sql(() => db.prepare('SELECT record FROM automation_runs WHERE runId=?').get(runId))
    .pipe(Effect.flatMap(value => value === undefined ? Effect.succeed(null) : row(value)));
  // Every write runs in its own immediate transaction so concurrent processes serialize on the file.
  const transaction = transactions(db);
  const write = (record: RunRecord, inFlight: boolean, expectInFlight: boolean) => sql(() =>
    db.prepare('UPDATE automation_runs SET record=?, inFlight=? WHERE runId=? AND inFlight=?')
      .run(JSON.stringify(record), inFlight ? 1 : 0, record.runId, expectInFlight ? 1 : 0).changes);
  const inFlight = () => sql(() => db.prepare('SELECT record FROM automation_runs WHERE inFlight=1 ORDER BY sequence').all())
    .pipe(Effect.flatMap(rows => Effect.forEach(rows, row)));

  const ledger: RunLedgerShape = {
    reserve: input => transaction(Effect.gen(function* () {
      yield* requireLease(db);
      const existing = yield* readOne(input.runId);
      if (existing) {
        if (existing.taskKey !== input.taskKey) return yield* fail('denied');
        return { kind: 'existing', record: existing } as const;
      }
      const busy = yield* sql(() => db.prepare('SELECT 1 FROM automation_runs WHERE taskKey=? AND inFlight=1').get(input.taskKey));
      if (busy) return yield* fail('busy');
      const record: RunRecord = {
        runId: input.runId, taskKey: input.taskKey, trigger: input.trigger, status: 'reserved', backend: input.backend,
        startedAtMs: input.nowMs, completedAtMs: null, billing: input.paid ? 'uncertain' : 'none', failure: null, receipt: null, acknowledgedAtMs: null,
      };
      yield* sql(() => db.prepare('INSERT INTO automation_runs(runId, taskKey, record, inFlight) VALUES (?,?,?,1)')
        .run(record.runId, record.taskKey, JSON.stringify(record)));
      return { kind: 'reserved', record } as const;
    })),
    reportUsage: (runId, usage) => transaction(Effect.gen(function* () {
      const current = yield* readOne(runId);
      if (current?.status !== 'reserved') return yield* fail('stale');
      const reported = yield* decodeUsage(usage).pipe(Effect.mapError(() => new AutomationError({ reason: 'invalid-input' })));
      if (current.usage?.status === 'complete' && reported.status === 'partial') return;
      if ((yield* write({ ...current, usage: reported }, true, true)) !== 1) return yield* fail('stale');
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
    admissionRecords: (taskKey, backend) => sql(() => db.prepare(admissionRecordsSql).all({ $task: taskKey, $backend: backend }))
      .pipe(Effect.flatMap(rows => Effect.forEach(rows, row))),
    read: readOne,
    inFlight,
    recover: nowMs => transaction(Effect.gen(function* () {
      yield* requireLease(db);
      const open = yield* inFlight();
      for (const record of open) if ((yield* write({ ...record, status: 'indeterminate', completedAtMs: nowMs,
        failure: { code: 'interrupted', retryable: false }, receipt: null }, false, true)) !== 1) return yield* fail('stale');
      return open.length;
    })),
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
    checkLease: owner => checkLeaseIn(db, owner),
    fenceFilePublication: replace => transaction(requireLease(db).pipe(Effect.andThen(replace))),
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

export const runLedgerLayer = (file: string, readOnly = false) => Layer.effect(RunLedger, makeRunLedger(file, readOnly));
