import { randomUUID } from 'node:crypto';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Schema from 'effect/Schema';
import { jsonDigest } from '../core/digest.ts';
import type { HistoryInvalidation } from '../historyFile.ts';
import {
  AutomationError, Billing, decodeUsage, SummaryAnswer, SummaryUsage,
  type SummaryClaim, type SummaryEntry, type SummaryKey, type SummaryOutcome, type SummaryState,
} from './contracts.ts';
import { requireLease } from './runLedger.ts';
import { abandonedState, ownerAdmits } from './summaryDispatch.ts';
import { openAutomationStore, sql, transactions } from './sqlite.ts';

type SourceChange = { readonly newestSourceId: number; readonly erasedFromSourceId: number };

export interface SummaryQueueShape {
  /**
   * Records new source for a session. New coverage reopens settled work except
   * an uncertain attempt or a session parked for withdrawn consent. A newest id
   * below the recorded one is `stale`: erased or rewritten source goes through
   * `invalidate`, never a silent skip.
   */
  readonly observe: (key: SummaryKey, newestSourceId: number) => Effect.Effect<SummaryEntry, AutomationError>;
  readonly read: (key: SummaryKey) => Effect.Effect<SummaryEntry | null, AutomationError>;
  /** Claims due work, including saved publications. Unknown dispatches are never claimed automatically. */
  readonly claimDue: (nowMs: number, limit: number) => Effect.Effect<readonly SummaryClaim[], AutomationError>;
  /** Marks the claim as possibly reaching a paid provider. Only a dispatched claim can become `uncertain` on recovery. */
  readonly dispatch: (claim: SummaryClaim, nowMs: number, binding?: string) => Effect.Effect<SummaryClaim, AutomationError>;
  readonly saveAnswer: (claim: SummaryClaim, answer: SummaryAnswer) => Effect.Effect<void, AutomationError>;
  readonly reportUsage: (claim: SummaryClaim, usage: SummaryUsage) => Effect.Effect<void, AutomationError>;
  readonly readAnswer: (claim: SummaryClaim) => Effect.Effect<{ readonly binding: string; readonly answer: SummaryAnswer } | null, AutomationError>;
  readonly deferPublication: (claim: SummaryClaim, nextAttemptAtMs: number) => Effect.Effect<void, AutomationError>;
  /** Evidence of each paid attempt. Outputs and prompts are excluded. */
  readonly receipts: (key: SummaryKey, after: number) => Effect.Effect<readonly SummaryReceipt[], AutomationError>;
  /** Settles the exact claim. Coverage that advanced during the attempt returns to `pending` unless the outcome is uncertain. */
  readonly settle: (claim: SummaryClaim, outcome: SummaryOutcome) => Effect.Effect<SummaryEntry, AutomationError>;
  /**
   * Records that source from `erasedFromSourceId` on was erased or rewritten and
   * that the newest remaining source is `newestSourceId` (0 when none remain).
   * Coverage never again counts erased source. A summary that covered it must
   * converge again; a running attempt settles as `pending`. An uncertain or
   * consent-parked session keeps its state.
   */
  readonly invalidate: (key: SummaryKey, change: SourceChange) => Effect.Effect<SummaryEntry, AutomationError>;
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
  /**
   * Releases every abandoned claim and returns how many. The lease is checked in the same transaction,
   * so a holder that lost it cannot release a claim of its successor.
   */
  readonly recover: () => Effect.Effect<number, AutomationError>;
  readonly nextRetryAtMs: () => Effect.Effect<number | null, AutomationError>;
  /** `pending` and `retryable` entries after `afterQueueId`, in queue order, with their keyset cursor. */
  readonly listQueued: (afterQueueId: number, limit: number) => Effect.Effect<
    readonly { readonly queueId: number; readonly entry: SummaryEntry }[], AutomationError>;
  /** Parks queued or claimed but undispatched work as `unavailable` with `code` when its generation still matches. */
  readonly park: (key: SummaryKey, expectedGeneration: number, code: string) => Effect.Effect<SummaryEntry, AutomationError>;
  readonly verifyOwner: (owner: string | null) => Effect.Effect<number | null, AutomationError>;
  readonly bindOwner: (owner: string, checkoutId?: string) => Effect.Effect<number, AutomationError>;
  readonly drain: (owner: SummaryOwner, after: number, signals: readonly HistoryInvalidation[]) =>
    Effect.Effect<number, AutomationError>;
}

/** `owner` digests the checkout and history file identity; `checkoutId` maps history scopes to sessions. */
export type SummaryOwner = { readonly owner: string; readonly checkoutId: string };

export class SummaryQueue extends Context.Service<SummaryQueue, SummaryQueueShape>()('tracedecay/automation/SummaryQueue') {}

const SummaryReceipt = Schema.Struct({
  sequence: Schema.Int,
  claimId: Schema.String,
  sourceRevision: Schema.Int,
  newestSourceId: Schema.Int,
  dispatchedAtMs: Schema.Int,
  disposition: Schema.Literals(['reserved', 'completed', 'published', 'discarded', 'failed', 'unavailable', 'uncertain']),
  billing: Billing,
  usage: Schema.NullOr(Schema.fromJsonString(SummaryUsage)),
  acknowledgedAtMs: Schema.NullOr(Schema.Int),
});
type SummaryReceipt = typeof SummaryReceipt.Type;
const decodeReceipts = Schema.decodeUnknownEffect(Schema.Array(SummaryReceipt));
const decodeAnswer = Schema.decodeUnknownEffect(Schema.Struct({
  binding: Schema.String,
  answer: Schema.fromJsonString(SummaryAnswer),
}));

const fail = (reason: AutomationError['reason']) => Effect.fail(new AutomationError({ reason }));
const states: readonly SummaryState[] = ['pending', 'claimed', 'retryable', 'current', 'unavailable', 'permanent', 'uncertain'];
const billings: readonly Billing[] = ['none', 'charged', 'uncertain'];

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
export const makeSummaryQueue = Effect.fn('TraceDecay.summaryQueue')(function* (file: string, readOnly = false) {
  const db = yield* openAutomationStore(file, readOnly);

  const readKey = (key: SummaryKey) => sql(() => db.prepare(`SELECT ${columns} FROM summary_queue WHERE provider=? AND sessionId=?`)
    .get(key.provider, key.sessionId)).pipe(Effect.flatMap(row => row === undefined ? Effect.succeed(null) : entry(row)));
  const required = (key: SummaryKey) => readKey(key).pipe(Effect.flatMap(row => row ? Effect.succeed(row) : fail('denied')));
  const transaction = transactions(db);
  // The claim id alone identifies the attempt; observing new source during the attempt must not orphan it.
  const claimed = (claim: SummaryClaim) => Effect.gen(function* () {
    const current = yield* required(claim);
    if (current.state !== 'claimed' || current.claimId !== claim.claimId) return yield* fail('stale');
    return current;
  });
  const readAnswer = (claim: SummaryClaim) => sql(() => db.prepare(
    "SELECT binding, answer FROM summary_receipts WHERE claimId=? AND disposition='completed' AND answer IS NOT NULL",
  ).get(claim.claimId)).pipe(Effect.flatMap(row => row === undefined ? Effect.succeed(null)
    : decodeAnswer(row).pipe(Effect.mapError(() => new AutomationError({ reason: 'invalid-record' })))));

  // Shared by the public commands and the history drain; each runs inside the caller's transaction.
  const invalidateIn = (key: SummaryKey, change: SourceChange) => Effect.gen(function* () {
    const { newestSourceId, erasedFromSourceId } = change;
    if (!Number.isSafeInteger(newestSourceId) || newestSourceId < 0 ||
        !Number.isSafeInteger(erasedFromSourceId) || erasedFromSourceId < 1) return yield* fail('invalid-input');
    const current = yield* required(key);
    const attempted = Math.min(current.attemptedSourceId, newestSourceId, erasedFromSourceId - 1);
    const touched = erasedFromSourceId <= current.attemptedSourceId;
    // Revoke an unsent claim in the same transaction as the source change.
    // A dispatched claim retains its identity so recovery can account for the charge.
    const saved = current.claimId === null ? null : yield* readAnswer(claimOf(current));
    const revoke = current.state === 'claimed' && (current.dispatchedAtMs === null || saved !== null);
    const reopen = revoke || ((touched || newestSourceId !== current.newestSourceId) && reopensOnNewSource(current));
    if (saved !== null) yield* sql(() => db.prepare(
      "UPDATE summary_receipts SET disposition='discarded', answer=NULL WHERE claimId=?",
    ).run(current.claimId));
    yield* sql(() => db.prepare(`UPDATE summary_queue SET newestSourceId=?, attemptedSourceId=?,
      claimId=CASE WHEN ? THEN NULL ELSE claimId END,
      dispatchedAtMs=CASE WHEN ? THEN NULL ELSE dispatchedAtMs END,
      invalidatedFromSourceId=CASE WHEN NOT ? AND dispatchedAtMs IS NOT NULL THEN MIN(COALESCE(invalidatedFromSourceId, ?), ?) ELSE NULL END,
      revision=revision+1, generation=generation+1,
      state=CASE WHEN ? THEN 'pending' ELSE state END,
      failureCode=CASE WHEN ? THEN NULL ELSE failureCode END,
      failureCount=CASE WHEN ? THEN 0 ELSE failureCount END,
      nextAttemptAtMs=CASE WHEN ? THEN 0 ELSE nextAttemptAtMs END
      WHERE provider=? AND sessionId=?`).run(newestSourceId, attempted, +revoke, +revoke, +revoke, erasedFromSourceId, erasedFromSourceId,
      +reopen, +reopen, +reopen, +reopen, key.provider, key.sessionId));
    return yield* required(key);
  });
  const parkIn = (key: SummaryKey, expectedGeneration: number, code: string) => Effect.gen(function* () {
    const current = yield* required(key);
    if (current.generation !== expectedGeneration) return yield* fail('stale');
    const unsent = current.state === 'claimed' && current.dispatchedAtMs === null;
    const saved = current.claimId === null ? null : yield* readAnswer(claimOf(current));
    if (current.state === 'claimed' && !unsent && saved === null) return current;
    if (!unsent && saved === null && current.state !== 'pending' && current.state !== 'retryable')
      return yield* fail('stale');
    if (saved !== null) yield* sql(() => db.prepare(
      "UPDATE summary_receipts SET disposition='discarded', answer=NULL WHERE claimId=?",
    ).run(current.claimId));
    yield* sql(() => db.prepare(`UPDATE summary_queue SET state='unavailable', claimId=NULL, dispatchedAtMs=NULL,
      failureCode=?, nextAttemptAtMs=0, billing=?, generation=generation+1 WHERE provider=? AND sessionId=?`)
      .run(code, saved?.answer.billing ?? current.billing, key.provider, key.sessionId));
    return yield* required(key);
  });
  const abandonedClaims = () => sql(() => db.prepare(`SELECT ${columns} FROM summary_queue WHERE state='claimed' ORDER BY queueId`).all())
    .pipe(Effect.flatMap(rows => Effect.forEach(rows, entry)));
  const releaseIn = (key: SummaryKey, claimId: string) => Effect.gen(function* () {
    const current = yield* required(key);
    if (current.state !== 'claimed' || current.claimId !== claimId) return yield* fail('stale');
    const dispatched = current.dispatchedAtMs !== null;
    const state = abandonedState(dispatched, dispatched && (yield* readAnswer(claimOf(current))) !== null);
    if (state === 'claimed') return current;
    if (dispatched) yield* sql(() => db.prepare(
      "UPDATE summary_receipts SET disposition='uncertain', billing='uncertain' WHERE claimId=?",
    ).run(claimId));
    yield* sql(() => db.prepare(`UPDATE summary_queue SET state=?, claimId=NULL, dispatchedAtMs=NULL,
      failureCode=CASE WHEN ? THEN 'interrupted' ELSE failureCode END,
      billing=CASE WHEN ? THEN 'uncertain' ELSE billing END,
      acknowledgedAtMs=CASE WHEN ? THEN NULL ELSE acknowledgedAtMs END, invalidatedFromSourceId=NULL,
      generation=generation+1 WHERE provider=? AND sessionId=?`)
      .run(state, +dispatched, +dispatched, +dispatched, key.provider, key.sessionId));
    return yield* required(key);
  });

  const verifyOwner = (owner: string | null) => sql(() =>
    db.prepare("SELECT owner, drained FROM summary_owner WHERE name='history'").get(),
  ).pipe(Effect.flatMap(row => !ownerAdmits(row && { owner: row.owner }, owner) ? fail('denied') : row === undefined ? Effect.succeed(null)
    : Number.isSafeInteger(row.drained) ? Effect.succeed(row.drained as number) : fail('invalid-record')));

  const indexScopePage = (checkoutId: string) => Effect.gen(function* () {
    const last = yield* sql(() => db.prepare(`SELECT s.queueId, scope, provider, sessionId FROM summary_scopes s
      LEFT JOIN summary_queue USING(queueId) ORDER BY s.queueId DESC LIMIT 1`).get());
    if (last && last.scope !== jsonDigest([checkoutId, last.provider, last.sessionId])) return yield* fail('denied');
    return yield* sql(() => {
      const rows = db.prepare(`SELECT queueId, provider, sessionId FROM summary_queue
        WHERE queueId > ? ORDER BY queueId LIMIT 64`).all(last?.queueId ?? 0);
      if (rows.length === 0) return true;
      const insert = db.prepare('INSERT INTO summary_scopes(queueId, scope) VALUES (?, ?)');
      for (const row of rows) insert.run(row.queueId!, jsonDigest([checkoutId, row.provider, row.sessionId]));
      return rows.length < 64;
    });
  });

  const drainPage = ({ owner, checkoutId }: SummaryOwner, after: number, signals: readonly HistoryInvalidation[]) =>
    Effect.gen(function* () {
      yield* requireLease(db);
      const drained = yield* verifyOwner(owner);
      if (drained === null) return yield* fail('denied');
      if (drained !== after) return yield* fail('stale');
      if (signals.length === 0) return after;
      if (!(yield* indexScopePage(checkoutId))) return null;
      const sessions = yield* sql(() => {
        const lookup = db.prepare(`SELECT provider, sessionId FROM summary_scopes
          JOIN summary_queue USING(queueId) WHERE scope=?`);
        const matches = new Map<string, SummaryKey>();
        for (const scope of new Set(signals.map(signal => signal.scope))) {
          const key = lookup.get(scope) as SummaryKey | undefined;
          if (key === undefined) continue;
          if (jsonDigest([checkoutId, key.provider, key.sessionId]) !== scope) return null;
          matches.set(scope, key);
        }
        return matches;
      });
      if (sessions === null) return yield* fail('invalid-record');
      let cursor = after;
      for (const signal of signals) {
        if (!Number.isSafeInteger(signal.sequence) || signal.sequence <= cursor) return yield* fail('invalid-input');
        cursor = signal.sequence;
        const key = sessions.get(signal.scope);
        if (key === undefined) continue;
        const current = yield* required(key);
        if (signal.kind !== 'revoke') yield* invalidateIn(key, {
          newestSourceId: signal.kind === 'erase' ? 0 : current.newestSourceId, erasedFromSourceId: 1,
        });
        else if (current.state === 'pending' || current.state === 'retryable' || current.state === 'claimed')
          yield* parkIn(key, current.generation, consentWithdrawn);
      }
      yield* sql(() => db.prepare("UPDATE summary_owner SET drained=? WHERE name='history'").run(cursor));
      return cursor;
    });

  const dueSessions = (nowMs: number, limit: number) => {
    const active = "state IN ('pending','retryable','claimed')";
    const nextProvider = db.prepare(`SELECT provider, turn, lastQueueId FROM summary_queue INDEXED BY summary_queue_provider_cursor
      LEFT JOIN summary_turns USING(provider) WHERE ${active} AND provider > ? ORDER BY provider LIMIT 1`);
    const cursorEnd = db.prepare(`SELECT queueId FROM summary_queue INDEXED BY summary_queue_provider_cursor
      WHERE provider=? AND ${active} AND queueId > ? AND queueId <= ? ORDER BY queueId LIMIT 1 OFFSET ?`);
    const deadlineAt = db.prepare(`SELECT nextAttemptAtMs FROM summary_queue INDEXED BY summary_queue_provider_deadline
      WHERE provider=? AND ${active} AND nextAttemptAtMs BETWEEN ? AND ? ORDER BY nextAttemptAtMs LIMIT 1 OFFSET ?`);
    const select = (index: 'cursor' | 'deadline', comparison: '=' | '<=') => db.prepare(`SELECT queueId FROM summary_queue
      INDEXED BY summary_queue_provider_${index} WHERE provider=? AND ${active}
      AND nextAttemptAtMs ${comparison} ? AND queueId > ? AND queueId <= ?
      AND (state != 'claimed' OR EXISTS (SELECT 1 FROM summary_receipts
        WHERE claimId=summary_queue.claimId AND answer IS NOT NULL))
      ORDER BY queueId LIMIT ?`);
    const byCursor = select('cursor', '<=');
    const byDeadline = select('deadline', '<=');
    const atDeadline = select('deadline', '=');

    // Seek past duplicate timestamps. Merge per-deadline pages only if every
    // due date fits the budget, since an unseen date could own the first ID.
    const allDeadlines = (provider: string, deadlines: number[], budget: number) => {
      while (deadlines.length <= budget) {
        const next = deadlineAt.get(provider, deadlines.at(-1)! + 1, nowMs, 0);
        if (!next) return true;
        deadlines.push(next.nextAttemptAtMs as number);
      }
      return false;
    };
    const page = (provider: string, from: number, to: number, count: number, deadlines: number[]) => {
      const rows: ReturnType<typeof byCursor.all> = [];
      let after = from;
      for (let size = 64, budget = 2; ; size *= 4, budget *= 4) {
        if (allDeadlines(provider, deadlines, Math.min(64, budget))) {
          const remaining = count - rows.length;
          for (const deadline of deadlines) {
            rows.push(...atDeadline.all(provider, deadline, after, to, remaining));
            rows.sort((a, b) => Number(a.queueId) - Number(b.queueId));
            if (rows.length > count) rows.length = count;
          }
          return rows;
        }
        const edge = cursorEnd.get(provider, after, to, size - 1);
        const fewerDue = edge && !deadlineAt.get(provider, Number.MIN_SAFE_INTEGER, nowMs, size);
        const through = edge && !fewerDue ? edge.queueId as number : to;
        const query = fewerDue ? byDeadline : byCursor;
        rows.push(...query.all(provider, nowMs, after, through, count - rows.length));
        if (through === to || rows.length === count) return rows;
        after = through;
      }
    };
    const slots: { queueId: number; lap: number; turn: number }[] = [];
    let provider = '';
    while (true) {
      const next = nextProvider.get(provider);
      if (!next) break;
      provider = next.provider as string;
      const cursor = (next.lastQueueId ?? 0) as number;
      const turn = (next.turn ?? 0) as number;
      const earliest = deadlineAt.get(provider, Number.MIN_SAFE_INTEGER, nowMs, 0);
      if (!earliest) continue;
      const deadlines = [earliest.nextAttemptAtMs as number];
      const rows = page(provider, cursor, Number.MAX_SAFE_INTEGER, limit, deadlines);
      if (cursor && rows.length < limit) rows.push(...page(provider, 0, cursor, limit - rows.length, deadlines));
      rows.forEach((row, lap) => slots.push({ queueId: row.queueId as number, lap, turn }));
      slots.sort((a, b) => a.lap - b.lap || a.turn - b.turn || a.queueId - b.queueId);
      if (slots.length > limit) slots.length = limit;
    }
    const load = db.prepare(`SELECT queueId, ${columns},
      (SELECT sourceRevision FROM summary_receipts WHERE claimId=summary_queue.claimId AND answer IS NOT NULL) AS savedRevision,
      (SELECT newestSourceId FROM summary_receipts WHERE claimId=summary_queue.claimId AND answer IS NOT NULL) AS savedSourceId
      FROM summary_queue WHERE queueId=?`);
    return slots.map(({ queueId }) => load.get(queueId)!);
  };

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
      const rows = yield* sql(() => dueSessions(nowMs, Math.max(1, Math.min(limit, 64))));
      const claims: SummaryClaim[] = [];
      for (const { queueId, savedRevision, savedSourceId, ...value } of rows) {
        const due = yield* entry(value);
        if (typeof queueId !== 'number' || !Number.isSafeInteger(queueId)) return yield* fail('invalid-record');
        yield* sql(() => db.prepare('INSERT OR REPLACE INTO summary_turns(provider, lastQueueId) VALUES (?, ?)')
          .run(due.provider, queueId));
        if (due.state === 'claimed') {
          if (typeof savedRevision !== 'number' || typeof savedSourceId !== 'number') return yield* fail('invalid-record');
          claims.push({ ...claimOf(due), revision: savedRevision, newestSourceId: savedSourceId });
          continue;
        }
        const claimId = randomUUID();
        yield* sql(() => db.prepare(`UPDATE summary_queue SET state='claimed', claimId=?, dispatchedAtMs=NULL,
          generation=generation+1 WHERE provider=? AND sessionId=?`).run(claimId, due.provider, due.sessionId));
        claims.push({ ...claimOf({ ...due, claimId }), generation: due.generation + 1 });
      }
      return claims;
    })),
    dispatch: (claim, nowMs, binding) => transaction(Effect.gen(function* () {
      const current = yield* claimed(claim);
      if (current.dispatchedAtMs !== null || current.revision !== claim.revision || current.newestSourceId === 0)
        return yield* fail('stale');
      yield* sql(() => db.prepare('UPDATE summary_queue SET dispatchedAtMs=?, generation=generation+1 WHERE provider=? AND sessionId=?')
        .run(nowMs, claim.provider, claim.sessionId));
      yield* sql(() => db.prepare(`INSERT INTO summary_receipts
        (claimId, provider, sessionId, sourceRevision, newestSourceId, dispatchedAtMs, binding, disposition, billing)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'reserved', 'uncertain')`)
        .run(claim.claimId, claim.provider, claim.sessionId, claim.revision, claim.newestSourceId, nowMs, binding ?? null));
      return { ...claim, generation: claim.generation + 1 };
    })),
    saveAnswer: (claim, answer) => transaction(Effect.gen(function* () {
      yield* claimed(claim);
      const result = yield* sql(() => db.prepare(`UPDATE summary_receipts SET disposition='completed', billing=?, answer=?
        WHERE claimId=? AND binding IS NOT NULL AND disposition='reserved'`)
        .run(answer.billing, JSON.stringify(answer), claim.claimId));
      if (result.changes !== 1) return yield* fail('stale');
      yield* sql(() => db.prepare('UPDATE summary_queue SET billing=? WHERE provider=? AND sessionId=? AND claimId=?')
        .run(answer.billing, claim.provider, claim.sessionId, claim.claimId));
    })),
    reportUsage: (claim, usage) => transaction(Effect.gen(function* () {
      const reported = yield* decodeUsage(usage).pipe(Effect.mapError(() => new AutomationError({ reason: 'invalid-input' })));
      yield* claimed(claim);
      yield* sql(() => db.prepare(`UPDATE summary_receipts SET usage=? WHERE claimId=? AND disposition='reserved'
        AND (usage IS NULL OR json_extract(usage, '$.status')='partial' OR ?='complete')`)
        .run(JSON.stringify(reported), claim.claimId, reported.status));
    })),
    readAnswer,
    deferPublication: (claim, nextAttemptAtMs) => transaction(Effect.gen(function* () {
      yield* claimed(claim);
      if ((yield* readAnswer(claim)) === null) return yield* fail('stale');
      yield* sql(() => db.prepare('UPDATE summary_queue SET nextAttemptAtMs=? WHERE provider=? AND sessionId=? AND claimId=?')
        .run(nextAttemptAtMs, claim.provider, claim.sessionId, claim.claimId));
    })),
    receipts: (key, after) => sql(() => db.prepare(`SELECT sequence, claimId, sourceRevision, newestSourceId, dispatchedAtMs,
      disposition, billing, usage, acknowledgedAtMs
      FROM summary_receipts WHERE provider=? AND sessionId=? AND sequence>? ORDER BY sequence LIMIT 64`)
      .all(key.provider, key.sessionId, after)).pipe(
        Effect.flatMap(rows => decodeReceipts(rows).pipe(Effect.mapError(() => new AutomationError({ reason: 'invalid-record' })))),
      ),
    settle: (claim, outcome) => transaction(Effect.gen(function* () {
      const current = yield* claimed(claim);
      if (outcome.state === 'uncertain' && current.dispatchedAtMs === null) return yield* fail('invalid-input');
      // Source changed while the attempt ran (new, erased or rewritten): its result cannot make the session current.
      const advanced = current.revision !== claim.revision && outcome.state !== 'uncertain';
      const floor = yield* sql(() => db.prepare('SELECT invalidatedFromSourceId AS floor FROM summary_queue WHERE provider=? AND sessionId=?')
        .get(claim.provider, claim.sessionId)!.floor as number | null);
      const coverage = 'source' in outcome && outcome.source === 'unread' ? current.attemptedSourceId : claim.newestSourceId;
      const attempted = floor === null ? coverage : Math.min(coverage, floor - 1);
      const state = advanced ? 'pending' : outcome.state;
      const billing = outcome.state === 'uncertain' ? 'uncertain' : outcome.billing;
      const code = advanced || outcome.state === 'current' ? null : outcome.code;
      const failureCount = advanced || outcome.state === 'current' ? 0 : current.failureCount + 1;
      const nextAttemptAtMs = !advanced && outcome.state === 'retryable' ? outcome.nextAttemptAtMs : 0;
      const disposition = outcome.state === 'uncertain' ? 'uncertain' :
        advanced ? 'discarded' : outcome.state === 'current' ? 'published' :
        outcome.state === 'unavailable' ? 'unavailable' : 'failed';
      yield* sql(() => db.prepare('UPDATE summary_receipts SET disposition=?, billing=?, answer=NULL WHERE claimId=?')
        .run(disposition, billing, claim.claimId));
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
      yield* sql(() => db.prepare(`UPDATE summary_receipts SET acknowledgedAtMs=? WHERE sequence=(
        SELECT MAX(sequence) FROM summary_receipts WHERE provider=? AND sessionId=?
        AND disposition='uncertain' AND acknowledgedAtMs IS NULL)`).run(nowMs, key.provider, key.sessionId));
      yield* sql(() => db.prepare(`UPDATE summary_queue SET state='pending', failureCode=NULL, failureCount=0,
        nextAttemptAtMs=0, acknowledgedAtMs=?, generation=generation+1 WHERE provider=? AND sessionId=?`)
        .run(nowMs, key.provider, key.sessionId));
      return yield* required(key);
    })),
    invalidate: (key, change) => transaction(invalidateIn(key, change)),
    abandonedClaims,
    releaseAbandoned: (key, claimId) => transaction(releaseIn(key, claimId)),
    recover: () => transaction(Effect.gen(function* () {
      yield* requireLease(db);
      let released = 0;
      for (const claimed of yield* abandonedClaims())
        if ((yield* releaseIn(claimed, claimed.claimId!)).state !== 'claimed') released++;
      return released;
    })),
    nextRetryAtMs: () => sql(() => db.prepare(`SELECT MIN(nextAttemptAtMs) AS next FROM summary_queue WHERE state='retryable'
      OR (state='claimed' AND EXISTS(SELECT 1 FROM summary_receipts WHERE claimId=summary_queue.claimId AND answer IS NOT NULL))`).get())
      .pipe(Effect.map(row => (row?.next as number | null | undefined) ?? null)),
    listQueued: (afterQueueId, limit) => sql(() => db.prepare(`SELECT queueId, ${columns} FROM summary_queue
      WHERE state IN ('pending','retryable') AND queueId > ? ORDER BY queueId LIMIT ?`)
      .all(afterQueueId, Math.max(1, Math.min(limit, 64))))
      .pipe(Effect.flatMap(rows => Effect.forEach(rows, ({ queueId, ...row }) =>
        entry(row).pipe(Effect.map(value => ({ queueId: queueId as number, entry: value })))))),
    park: (key, expectedGeneration, code) => transaction(parkIn(key, expectedGeneration, code)),
    verifyOwner,
    bindOwner: (owner, checkoutId) => transaction(Effect.gen(function* () {
      const cursor = yield* verifyOwner(owner);
      if (cursor === null) yield* sql(() => db.prepare("INSERT INTO summary_owner(name, owner) VALUES ('history', ?)").run(owner));
      if (checkoutId !== undefined) yield* indexScopePage(checkoutId);
      return cursor ?? 0;
    })),
    drain: (owner, after, signals) => Effect.gen(function* () {
      const page = transaction(drainPage(owner, after, signals));
      while (true) {
        const cursor = yield* page;
        if (cursor !== null) return cursor;
        yield* Effect.yieldNow;
      }
    }),
  };
  return queue;
});

export const summaryQueueLayer = (file: string, readOnly = false) => Layer.effect(SummaryQueue, makeSummaryQueue(file, readOnly));
