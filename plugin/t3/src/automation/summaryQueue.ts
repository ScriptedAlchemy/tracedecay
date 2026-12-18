import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import { historyBusy } from '../standaloneHistory.ts';
import {
  AutomationError, type Billing, type SummaryClaim, type SummaryEntry, type SummaryKey, type SummaryOutcome, type SummaryState,
} from './contracts.ts';

export interface SummaryQueueShape {
  /**
   * Records new source for a session. New coverage reopens settled work except
   * an uncertain attempt or a session parked for withdrawn consent. A newest id
   * below the recorded one is `stale`: erased or rewritten source goes through
   * `invalidate`, never a silent skip.
   */
  readonly observe: (key: SummaryKey, newestSourceId: number) => Effect.Effect<SummaryEntry, AutomationError>;
  readonly read: (key: SummaryKey) => Effect.Effect<SummaryEntry | null, AutomationError>;
  /** Claims due `pending` and `retryable` sessions. `uncertain` work is never claimed automatically. */
  readonly claimDue: (nowMs: number, limit: number) => Effect.Effect<readonly SummaryClaim[], AutomationError>;
  /** Marks the claim as possibly reaching a paid provider. Only a dispatched claim can become `uncertain` on recovery. */
  readonly dispatch: (claim: SummaryClaim, nowMs: number) => Effect.Effect<SummaryClaim, AutomationError>;
  /** Settles the exact claim. Coverage that advanced during the attempt returns to `pending` unless the outcome is uncertain. */
  readonly settle: (claim: SummaryClaim, outcome: SummaryOutcome) => Effect.Effect<SummaryEntry, AutomationError>;
  /**
   * Records that source from `erasedFromSourceId` on was erased or rewritten and
   * that the newest remaining source is `newestSourceId` (0 when none remain).
   * Coverage never again counts erased source. A summary that covered it must
   * converge again; a running attempt settles as `pending`. An uncertain or
   * consent-parked session keeps its state.
   */
  readonly invalidate: (key: SummaryKey, change: { readonly newestSourceId: number; readonly erasedFromSourceId: number }) =>
    Effect.Effect<SummaryEntry, AutomationError>;
  /**
   * Durably records an operator's acceptance of an uncertain charge and returns
   * the session to `pending`. This is the only way out of `uncertain`.
   */
  readonly acknowledgeUncertain: (key: SummaryKey, expectedGeneration: number, nowMs: number) =>
    Effect.Effect<SummaryEntry, AutomationError>;
  /**
   * Returns a settled entry to `pending` when its generation still matches.
   * Policy lives in the caller. An uncertain entry is `denied`: use `acknowledgeUncertain`.
   */
  readonly reopen: (key: SummaryKey, expectedGeneration: number) => Effect.Effect<SummaryEntry, AutomationError>;
  /** Claims abandoned by a stopped process, oldest first. */
  readonly abandonedClaims: () => Effect.Effect<readonly SummaryEntry[], AutomationError>;
  /** Releases an abandoned claim: undispatched work returns to `pending`, dispatched work becomes `uncertain`. */
  readonly releaseAbandoned: (key: SummaryKey, claimId: string) => Effect.Effect<SummaryEntry, AutomationError>;
  readonly nextRetryAtMs: () => Effect.Effect<number | null, AutomationError>;
  /** `pending` and `retryable` entries after `afterQueueId`, in queue order, with their keyset cursor. */
  readonly listQueued: (afterQueueId: number, limit: number) => Effect.Effect<
    readonly { readonly queueId: number; readonly entry: SummaryEntry }[], AutomationError>;
  /** Parks queued or claimed but undispatched work as `unavailable` with `code` when its generation still matches. */
  readonly park: (key: SummaryKey, expectedGeneration: number, code: string) => Effect.Effect<SummaryEntry, AutomationError>;
}

export class SummaryQueue extends Context.Service<SummaryQueue, SummaryQueueShape>()('tracedecay/automation/SummaryQueue') {}

const fail = (reason: AutomationError['reason']) => Effect.fail(new AutomationError({ reason }));
const sql = <A>(work: () => A) => Effect.try({
  try: work,
  catch: error => new AutomationError({ reason: historyBusy(error) ? 'busy' : 'unavailable' }),
});

const states: readonly SummaryState[] = ['pending', 'claimed', 'retryable', 'current', 'unavailable', 'permanent', 'uncertain'];
const billings: readonly Billing[] = ['none', 'charged', 'uncertain'];

const schema = `CREATE TABLE IF NOT EXISTS summary_queue (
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

const columns = `provider, sessionId, state, newestSourceId, attemptedSourceId, revision, generation, claimId,
  dispatchedAtMs, failureCode, failureCount, nextAttemptAtMs, billing, acknowledgedAtMs`;

/** Parked by consent withdrawal; only a consent restore reopens it. */
export const consentWithdrawn = 'consent-withdrawn';

function entry(value: unknown): Effect.Effect<SummaryEntry, AutomationError> {
  const row = value as Record<string, unknown>;
  const ints = ['newestSourceId', 'attemptedSourceId', 'revision', 'generation', 'failureCount', 'nextAttemptAtMs'];
  if (typeof row.provider !== 'string' || typeof row.sessionId !== 'string' ||
      !states.includes(row.state as SummaryState) || !billings.includes(row.billing as Billing) ||
      ints.some(name => !Number.isSafeInteger(row[name])) ||
      (row.claimId !== null && typeof row.claimId !== 'string') ||
      (row.dispatchedAtMs !== null && !Number.isSafeInteger(row.dispatchedAtMs)) ||
      (row.acknowledgedAtMs !== null && !Number.isSafeInteger(row.acknowledgedAtMs)) ||
      (row.failureCode !== null && typeof row.failureCode !== 'string'))
    return fail('invalid-record');
  return Effect.succeed({ ...row } as SummaryEntry);
}

/** A claimed or uncertain attempt settles against what it read; a consent-parked session stays parked. */
const reopensOnNewSource = (current: SummaryEntry) => current.state !== 'claimed' && current.state !== 'uncertain' &&
  !(current.state === 'unavailable' && current.failureCode === consentWithdrawn);

const claimOf = (value: SummaryEntry): SummaryClaim => ({
  provider: value.provider, sessionId: value.sessionId, revision: value.revision,
  newestSourceId: value.newestSourceId, generation: value.generation, claimId: value.claimId!,
});

/** Opens the durable summary convergence queue. */
export const makeSummaryQueue = Effect.fn('TraceDecay.summaryQueue')(function* (file: string) {
  const db = yield* Effect.acquireRelease(
    sql(() => new DatabaseSync(file, { timeout: 0 })), db => Effect.sync(() => db.close()),
  );
  yield* sql(() => db.exec(schema));

  const readKey = (key: SummaryKey) => sql(() => db.prepare(`SELECT ${columns} FROM summary_queue WHERE provider=? AND sessionId=?`)
    .get(key.provider, key.sessionId)).pipe(Effect.flatMap(row => row === undefined ? Effect.succeed(null) : entry(row)));
  const required = (key: SummaryKey) => readKey(key).pipe(Effect.flatMap(row => row ? Effect.succeed(row) : fail('denied')));
  const transaction = <A>(work: Effect.Effect<A, AutomationError>) => Effect.uninterruptible(Effect.gen(function* () {
    yield* sql(() => db.exec('BEGIN IMMEDIATE'));
    const exit = yield* Effect.exit(work);
    yield* sql(() => db.exec(exit._tag === 'Success' ? 'COMMIT' : 'ROLLBACK'));
    return yield* exit;
  }));
  // The claim id alone identifies the attempt; observing new source during the attempt must not orphan it.
  const claimed = (claim: SummaryClaim) => Effect.gen(function* () {
    const current = yield* required(claim);
    if (current.state !== 'claimed' || current.claimId !== claim.claimId) return yield* fail('stale');
    return current;
  });

  const queue: SummaryQueueShape = {
    observe: (key, newestSourceId) => transaction(Effect.gen(function* () {
      if (!Number.isSafeInteger(newestSourceId) || newestSourceId < 1) return yield* fail('invalid-input');
      const current = yield* readKey(key);
      if (!current) {
        yield* sql(() => db.prepare('INSERT INTO summary_queue(provider, sessionId, state, newestSourceId) VALUES (?,?,?,?)')
          .run(key.provider, key.sessionId, 'pending', newestSourceId));
        return yield* required(key);
      }
      if (newestSourceId < current.newestSourceId) return yield* fail('stale');
      if (newestSourceId === current.newestSourceId) return current;
      const reopen = reopensOnNewSource(current);
      yield* sql(() => db.prepare(`UPDATE summary_queue SET newestSourceId=?, revision=revision+1, generation=generation+1,
        state=CASE WHEN ? THEN 'pending' ELSE state END,
        failureCode=CASE WHEN ? THEN NULL ELSE failureCode END,
        failureCount=CASE WHEN ? THEN 0 ELSE failureCount END,
        nextAttemptAtMs=CASE WHEN ? THEN 0 ELSE nextAttemptAtMs END
        WHERE provider=? AND sessionId=?`).run(newestSourceId, +reopen, +reopen, +reopen, +reopen, key.provider, key.sessionId));
      return yield* required(key);
    })),
    read: readKey,
    claimDue: (nowMs, limit) => transaction(Effect.gen(function* () {
      const rows = yield* sql(() => db.prepare(`SELECT ${columns} FROM summary_queue
        WHERE state IN ('pending','retryable') AND nextAttemptAtMs <= ? ORDER BY nextAttemptAtMs, queueId LIMIT ?`)
        .all(nowMs, Math.max(1, Math.min(limit, 64))));
      const claims: SummaryClaim[] = [];
      for (const value of rows) {
        const due = yield* entry(value);
        const claimId = randomUUID();
        yield* sql(() => db.prepare(`UPDATE summary_queue SET state='claimed', claimId=?, dispatchedAtMs=NULL,
          generation=generation+1 WHERE provider=? AND sessionId=?`).run(claimId, due.provider, due.sessionId));
        claims.push({ ...claimOf({ ...due, claimId }), generation: due.generation + 1 });
      }
      return claims;
    })),
    dispatch: (claim, nowMs) => transaction(Effect.gen(function* () {
      const current = yield* claimed(claim);
      if (current.dispatchedAtMs !== null || current.newestSourceId === 0) return yield* fail('stale');
      yield* sql(() => db.prepare('UPDATE summary_queue SET dispatchedAtMs=?, generation=generation+1 WHERE provider=? AND sessionId=?')
        .run(nowMs, claim.provider, claim.sessionId));
      return { ...claim, generation: claim.generation + 1 };
    })),
    settle: (claim, outcome) => transaction(Effect.gen(function* () {
      const current = yield* claimed(claim);
      if (outcome.state === 'uncertain' && current.dispatchedAtMs === null) return yield* fail('invalid-input');
      // Source changed while the attempt ran (new, erased or rewritten): its result cannot make the session current.
      const advanced = current.revision !== claim.revision && outcome.state !== 'uncertain';
      const floor = yield* sql(() => db.prepare('SELECT invalidatedFromSourceId AS floor FROM summary_queue WHERE provider=? AND sessionId=?')
        .get(claim.provider, claim.sessionId)!.floor as number | null);
      // The attempt read source erased during it; that part never counts as covered.
      const attempted = floor === null ? claim.newestSourceId : Math.min(claim.newestSourceId, floor - 1);
      const state = advanced ? 'pending' : outcome.state;
      const billing = outcome.state === 'uncertain' ? 'uncertain' : outcome.billing;
      const code = advanced || outcome.state === 'current' ? null : outcome.code;
      const failureCount = advanced || outcome.state === 'current' ? 0 : current.failureCount + 1;
      const nextAttemptAtMs = !advanced && outcome.state === 'retryable' ? outcome.nextAttemptAtMs : 0;
      yield* sql(() => db.prepare(`UPDATE summary_queue SET state=?, attemptedSourceId=?, claimId=NULL, dispatchedAtMs=NULL,
        failureCode=?, failureCount=?, nextAttemptAtMs=?, billing=?, invalidatedFromSourceId=NULL,
        acknowledgedAtMs=CASE WHEN ? = 'uncertain' THEN NULL ELSE acknowledgedAtMs END, generation=generation+1
        WHERE provider=? AND sessionId=?`)
        .run(state, attempted, code, failureCount, nextAttemptAtMs, billing, state, claim.provider, claim.sessionId));
      return yield* required(claim);
    })),
    reopen: (key, expectedGeneration) => transaction(Effect.gen(function* () {
      const current = yield* required(key);
      if (current.generation !== expectedGeneration || current.state === 'claimed') return yield* fail('stale');
      if (current.state === 'uncertain') return yield* fail('denied');
      yield* sql(() => db.prepare(`UPDATE summary_queue SET state='pending', failureCode=NULL, failureCount=0,
        nextAttemptAtMs=0, generation=generation+1 WHERE provider=? AND sessionId=?`).run(key.provider, key.sessionId));
      return yield* required(key);
    })),
    acknowledgeUncertain: (key, expectedGeneration, nowMs) => transaction(Effect.gen(function* () {
      const current = yield* required(key);
      if (current.generation !== expectedGeneration || current.state !== 'uncertain') return yield* fail('stale');
      yield* sql(() => db.prepare(`UPDATE summary_queue SET state='pending', failureCode=NULL, failureCount=0,
        nextAttemptAtMs=0, acknowledgedAtMs=?, generation=generation+1 WHERE provider=? AND sessionId=?`)
        .run(nowMs, key.provider, key.sessionId));
      return yield* required(key);
    })),
    invalidate: (key, change) => transaction(Effect.gen(function* () {
      const { newestSourceId, erasedFromSourceId } = change;
      if (!Number.isSafeInteger(newestSourceId) || newestSourceId < 0 ||
          !Number.isSafeInteger(erasedFromSourceId) || erasedFromSourceId < 1) return yield* fail('invalid-input');
      const current = yield* required(key);
      const attempted = Math.min(current.attemptedSourceId, newestSourceId, erasedFromSourceId - 1);
      const touched = erasedFromSourceId <= current.attemptedSourceId;
      // Revoke an unsent claim in the same transaction as the source change.
      // A dispatched claim retains its identity so recovery can account for the charge.
      const revoke = current.state === 'claimed' && current.dispatchedAtMs === null;
      const reopen = revoke || ((touched || newestSourceId !== current.newestSourceId) && reopensOnNewSource(current));
      yield* sql(() => db.prepare(`UPDATE summary_queue SET newestSourceId=?, attemptedSourceId=?,
        claimId=CASE WHEN ? THEN NULL ELSE claimId END,
        invalidatedFromSourceId=CASE WHEN dispatchedAtMs IS NOT NULL THEN MIN(COALESCE(invalidatedFromSourceId, ?), ?) ELSE NULL END,
        revision=revision+1, generation=generation+1,
        state=CASE WHEN ? THEN 'pending' ELSE state END,
        failureCode=CASE WHEN ? THEN NULL ELSE failureCode END,
        failureCount=CASE WHEN ? THEN 0 ELSE failureCount END,
        nextAttemptAtMs=CASE WHEN ? THEN 0 ELSE nextAttemptAtMs END
        WHERE provider=? AND sessionId=?`).run(newestSourceId, attempted, +revoke, erasedFromSourceId, erasedFromSourceId,
        +reopen, +reopen, +reopen, +reopen, key.provider, key.sessionId));
      return yield* required(key);
    })),
    abandonedClaims: () => sql(() => db.prepare(`SELECT ${columns} FROM summary_queue WHERE state='claimed' ORDER BY queueId`).all())
      .pipe(Effect.flatMap(rows => Effect.forEach(rows, entry))),
    releaseAbandoned: (key, claimId) => transaction(Effect.gen(function* () {
      const current = yield* required(key);
      if (current.state !== 'claimed' || current.claimId !== claimId) return yield* fail('stale');
      const dispatched = current.dispatchedAtMs !== null;
      yield* sql(() => db.prepare(`UPDATE summary_queue SET state=?, claimId=NULL, dispatchedAtMs=NULL,
        failureCode=CASE WHEN ? THEN 'interrupted' ELSE failureCode END,
        billing=CASE WHEN ? THEN 'uncertain' ELSE billing END,
        acknowledgedAtMs=CASE WHEN ? THEN NULL ELSE acknowledgedAtMs END, invalidatedFromSourceId=NULL,
        generation=generation+1 WHERE provider=? AND sessionId=?`)
        .run(dispatched ? 'uncertain' : 'pending', +dispatched, +dispatched, +dispatched, key.provider, key.sessionId));
      return yield* required(key);
    })),
    nextRetryAtMs: () => sql(() => db.prepare(`SELECT MIN(nextAttemptAtMs) AS next FROM summary_queue WHERE state='retryable'`).get())
      .pipe(Effect.map(row => (row?.next as number | null | undefined) ?? null)),
    listQueued: (afterQueueId, limit) => sql(() => db.prepare(`SELECT queueId, ${columns} FROM summary_queue
      WHERE state IN ('pending','retryable') AND queueId > ? ORDER BY queueId LIMIT ?`)
      .all(afterQueueId, Math.max(1, Math.min(limit, 64))))
      .pipe(Effect.flatMap(rows => Effect.forEach(rows, ({ queueId, ...row }) =>
        entry(row).pipe(Effect.map(value => ({ queueId: queueId as number, entry: value })))))),
    park: (key, expectedGeneration, code) => transaction(Effect.gen(function* () {
      const current = yield* required(key);
      const unsent = current.state === 'claimed' && current.dispatchedAtMs === null;
      if (current.generation !== expectedGeneration || (!unsent && current.state !== 'pending' && current.state !== 'retryable'))
        return yield* fail('stale');
      yield* sql(() => db.prepare(`UPDATE summary_queue SET state='unavailable', claimId=NULL, failureCode=?, nextAttemptAtMs=0,
        generation=generation+1 WHERE provider=? AND sessionId=?`).run(code, key.provider, key.sessionId));
      return yield* required(key);
    })),
  };
  return queue;
});

export const summaryQueueLayer = (file: string) => Layer.effect(SummaryQueue, makeSummaryQueue(file));
