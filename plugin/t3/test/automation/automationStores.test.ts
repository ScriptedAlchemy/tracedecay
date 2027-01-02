import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import { rs, test, type TestContext } from '@rstest/core';
import * as Effect from 'effect/Effect';
import type * as Scope from 'effect/Scope';
import { AutomationError } from '../../src/automation/contracts.ts';
import { deliveryReceipt } from '../../src/automation/receipt.ts';
import { makeRunLedger } from '../../src/automation/runLedger.ts';
import { makeSummaryQueue } from '../../src/automation/summaryQueue.ts';

// Node 26 has this counter, but the installed Node types do not declare it.
declare module 'node:sqlite' {
  interface StatementSync {
    stat(counter: 'vmStep'): number;
  }
}

const spyPrepare = () => rs.spyOn(DatabaseSync.prototype, 'prepare');
const vmSteps = (prepare: ReturnType<typeof spyPrepare>) => prepare.mock.results.reduce((sum, result) => {
  assert.ok(result.type === 'return');
  return sum + result.value.stat('vmStep');
}, 0);

const scratch = (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'td-automation-'));
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'automation.sqlite');
};
const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(effect));
const reason = async (promise: Promise<unknown>) => {
  const error = await promise.then(() => assert.fail('expected failure'), (error: unknown) => error);
  assert.ok(error instanceof AutomationError);
  return error.reason;
};

test('a delivery receipt digests the length-framed run, task and outcome', () => {
  const base = { runId: 'run-7', taskKey: 'user_job:nightly', targetDigest: 'a'.repeat(64), contentDigest: 'b'.repeat(64) };
  // SHA-256 of 5:run-7, 16:user_job:nightly and 134:file:<target>:<content>, or 148:indeterminate:file:<target>:<content>.
  for (const [disposition, digest] of [
    ['file-delivered', 'dfd9d5f6d22faff6455e60b3213e0bd7883936dfea95660c375b2cda7e0e8cc2'],
    ['delivery-indeterminate', '1586ecf068b7144bdd0de8cc6eceebf617baa2564ce375c41adf61d71c28c6be'],
  ] as const) {
    const { targetDigest, contentDigest } = base;
    assert.deepEqual(deliveryReceipt({ ...base, disposition }), { disposition, targetDigest, contentDigest, manifestDigest: 'sha256:' + digest });
  }
});

test('file job usage survives interruption and cannot be rewritten after settlement', async t => {
  const file = scratch(t);
  const complete = { status: 'complete', inputTokens: 17, outputTokens: 6 } as const;
  await run(Effect.gen(function* () {
    const ledger = yield* makeRunLedger(file);
    yield* ledger.reserve({
      taskKey: 'user_job:nightly', trigger: 'scheduler', backend: 'local', paid: true, nowMs: 1, runId: 'attempt',
    });
    assert.equal((yield* Effect.flip(ledger.reportUsage('attempt', { status: 'complete', inputTokens: -1 }))).reason, 'invalid-input');
    yield* ledger.reportUsage('attempt', { status: 'partial', inputTokens: 17 });
    yield* ledger.reportUsage('attempt', complete);
    yield* ledger.reportUsage('attempt', { status: 'partial', inputTokens: 1 });
  }));
  await run(Effect.gen(function* () {
    const ledger = yield* makeRunLedger(file);
    const settled = yield* ledger.settle('attempt', {
      status: 'indeterminate', billing: 'uncertain', failure: { code: 'interrupted', retryable: false }, receipt: null,
    }, 2);
    assert.deepEqual(settled.usage, complete);
    assert.equal((yield* Effect.flip(ledger.reportUsage('attempt', complete))).reason, 'stale');
    assert.deepEqual((yield* ledger.records('user_job:nightly'))[0]?.usage, complete);
  }));
});

test('the run ledger admits one in-flight run per task across connections and settles once', async t => {
  const file = scratch(t);
  await run(Effect.gen(function* () {
    const first = yield* makeRunLedger(file);
    const second = yield* makeRunLedger(file);
    const input = { taskKey: 'user_job:nightly', trigger: 'scheduler', backend: 'codex', paid: true, nowMs: 1_000 } as const;
    const reserved = yield* first.reserve({ ...input, runId: 'run-1' });
    assert.equal(reserved.kind, 'reserved');
    // Same occurrence from another process is recognized, not re-run.
    assert.equal((yield* second.reserve({ ...input, runId: 'run-1' })).kind, 'existing');
    assert.equal((yield* Effect.flip(second.reserve({ ...input, runId: 'run-2' }))).reason, 'busy');
    assert.deepEqual((yield* second.inFlight()).map(record => record.runId), ['run-1']);
    const receipt = deliveryReceipt({ runId: 'run-1', taskKey: input.taskKey, disposition: 'file-delivered', targetDigest: 't', contentDigest: 'c' });
    const settled = yield* second.settle('run-1', { status: 'succeeded', billing: 'charged', receipt }, 2_000);
    assert.equal(settled.status, 'succeeded');
    assert.equal((yield* Effect.flip(first.settle('run-1', { status: 'succeeded', billing: 'charged', receipt }, 3_000))).reason, 'stale');
    assert.equal((yield* first.reserve({ ...input, runId: 'run-2' })).kind, 'reserved');
    assert.equal((yield* Effect.flip(first.reserve({ ...input, taskKey: 'user_job:other', runId: 'run-2' }))).reason, 'denied');
    const indeterminate = yield* first.settle('run-2', {
      status: 'indeterminate', billing: 'uncertain', failure: { code: 'interrupted', retryable: false }, receipt: null,
    }, 4_000);
    assert.equal(indeterminate.acknowledgedAtMs, null);
    assert.equal((yield* first.acknowledge('run-2', 5_000)).acknowledgedAtMs, 5_000);
    assert.equal((yield* Effect.flip(first.acknowledge('run-2', 6_000))).reason, 'stale');
    assert.deepEqual((yield* second.records(input.taskKey)).map(record => record.runId), ['run-2', 'run-1']);
  }));
});

test('a ledger without scheduling indexes opens read-only and retains the same evidence on first write', async t => {
  const file = scratch(t);
  const taskKey = 'user_job:nightly';
  const original = await run(Effect.gen(function* () {
    const ledger = yield* makeRunLedger(file);
    yield* ledger.reserve({ taskKey, runId: 'lost', trigger: 'scheduler', backend: 'codex', paid: true, nowMs: 1 });
    return yield* ledger.settle('lost', {
      status: 'indeterminate', billing: 'uncertain', failure: { code: 'interrupted', retryable: false }, receipt: null,
    }, 2);
  }));
  const db = new DatabaseSync(file);
  db.exec(`DROP INDEX automation_runs_status; DROP INDEX automation_runs_scheduled;
    DROP INDEX automation_runs_failed; DROP INDEX automation_runs_unacknowledged`);
  db.close();
  const before = readFileSync(file);
  const read = () => run(Effect.gen(function* () {
    const ledger = yield* makeRunLedger(file, true);
    return yield* ledger.admissionRecords(taskKey, 'codex');
  }));
  assert.deepEqual(await read(), [original]);
  assert.deepEqual(readFileSync(file), before);
  await run(Effect.gen(function* () {
    const ledger = yield* makeRunLedger(file);
    assert.deepEqual(yield* ledger.admissionRecords(taskKey, 'codex'), [original]);
    yield* ledger.acknowledge('lost', 3);
  }));
  assert.deepEqual(await read(), [{ ...original, acknowledgedAtMs: 3 }]);
});

test('the summary queue claims due work, honors coverage and never reclaims uncertain attempts', async t => {
  const file = scratch(t);
  await run(Effect.gen(function* () {
    const queue = yield* makeSummaryQueue(file);
    const key = { provider: 'codex', sessionId: 's1' };
    yield* queue.observe(key, 10);
    const [claim] = yield* queue.claimDue(0, 8);
    assert.ok(claim);
    assert.equal(claim.newestSourceId, 10);
    assert.deepEqual(yield* queue.claimDue(0, 8), []);
    // Coverage advances during the attempt: the result cannot make the session current.
    yield* queue.observe(key, 12);
    const reopened = yield* queue.settle(claim, { state: 'current', billing: 'charged' });
    assert.equal(reopened.state, 'pending');
    assert.equal(reopened.attemptedSourceId, 10);

    const [second] = yield* queue.claimDue(0, 8);
    assert.ok(second);
    assert.equal((yield* Effect.flip(queue.settle(second, { state: 'uncertain', code: 'timeout' }))).reason, 'invalid-input');
    const dispatched = yield* queue.dispatch(second, 1, 'approved');
    const uncertain = yield* queue.settle(dispatched, { state: 'uncertain', code: 'timeout' });
    assert.equal(uncertain.state, 'uncertain');
    assert.equal(uncertain.billing, 'uncertain');
    yield* queue.observe(key, 20);
    assert.equal((yield* queue.read(key))?.state, 'uncertain');
    assert.deepEqual(yield* queue.claimDue(Number.MAX_SAFE_INTEGER, 8), []);
    assert.equal((yield* Effect.flip(queue.settle(second, { state: 'current', billing: 'none' }))).reason, 'stale');

    // Only an explicit acknowledgement leaves `uncertain`, and it is durable.
    const latest = yield* queue.read(key);
    assert.ok(latest);
    assert.equal((yield* Effect.flip(queue.reopen(key, latest.generation))).reason, 'denied');
    assert.equal((yield* Effect.flip(queue.acknowledgeUncertain(key, latest.generation - 1, 50))).reason, 'stale');
    const accepted = yield* queue.acknowledgeUncertain(key, latest.generation, 50);
    assert.deepEqual([accepted.state, accepted.acknowledgedAtMs, accepted.billing], ['pending', 50, 'uncertain']);
  }));
  await run(Effect.gen(function* () {
    const reopened = yield* makeSummaryQueue(file);
    const key = { provider: 'codex', sessionId: 's1' };
    assert.deepEqual([(yield* reopened.read(key))?.state, (yield* reopened.read(key))?.acknowledgedAtMs], ['pending', 50]);
    const [claim] = yield* reopened.claimDue(0, 8);
    assert.ok(claim);
    const settled = yield* reopened.settle(yield* reopened.dispatch(claim, 60, 'approved'), { state: 'current', billing: 'charged' });
    // The acceptance stays on record after the session converges; a new uncertain outcome clears it.
    assert.deepEqual([settled.state, settled.acknowledgedAtMs, settled.billing], ['current', 50, 'charged']);
  }));
});

test('abandoned claims return to pending unless they were dispatched', async t => {
  const file = scratch(t);
  await run(Effect.gen(function* () {
    const queue = yield* makeSummaryQueue(file);
    yield* queue.observe({ provider: 'codex', sessionId: 'quiet' }, 1);
    yield* queue.observe({ provider: 'codex', sessionId: 'paid' }, 1);
    const claims = yield* queue.claimDue(0, 8);
    const paid = claims.find(claim => claim.sessionId === 'paid');
    assert.ok(paid);
    yield* queue.dispatch(paid, 5, 'approved');
    const abandoned = yield* queue.abandonedClaims();
    assert.equal(abandoned.length, 2);
    const released = yield* Effect.forEach(abandoned, entry => {
      assert.ok(entry.claimId !== null);
      return queue.releaseAbandoned(entry, entry.claimId);
    });
    assert.deepEqual(Object.fromEntries(released.map(entry => [entry.sessionId, entry.state])), { quiet: 'pending', paid: 'uncertain' });
    assert.equal(released.find(entry => entry.sessionId === 'paid')?.billing, 'uncertain');
    yield* queue.settle({ ...paid }, { state: 'current', billing: 'none' }).pipe(Effect.flip);
  }));
  assert.equal(await reason(run(Effect.gen(function* () {
    const queue = yield* makeSummaryQueue(file);
    return yield* queue.observe({ provider: 'codex', sessionId: 'x' }, 0);
  }))), 'invalid-input');
});

test('queued summaries list by keyset and park only at the expected generation', async t => {
  const file = scratch(t);
  await run(Effect.gen(function* () {
    const queue = yield* makeSummaryQueue(file);
    for (const sessionId of ['a', 'b', 'c']) yield* queue.observe({ provider: 'codex', sessionId }, 1);
    const first = yield* queue.listQueued(0, 2);
    assert.deepEqual(first.map(item => item.entry.sessionId), ['a', 'b']);
    const last = first.at(-1);
    assert.ok(last);
    const rest = yield* queue.listQueued(last.queueId, 2);
    assert.deepEqual(rest.map(item => item.entry.sessionId), ['c']);
    const b = last.entry;
    assert.equal((yield* Effect.flip(queue.park(b, b.generation + 1, 'opted-out'))).reason, 'stale');
    const parked = yield* queue.park(b, b.generation, 'opted-out');
    assert.deepEqual([parked.state, parked.failureCode], ['unavailable', 'opted-out']);
    assert.deepEqual((yield* queue.claimDue(0, 8)).map(claim => claim.sessionId), ['a', 'c']);
  }));
});

test('short passes rotate providers and sessions across restart even when a claim never dispatches', async t => {
  const file = scratch(t);
  const sessions = [
    { provider: 'codex', sessionId: 'a' }, { provider: 'codex', sessionId: 'b' },
    { provider: 'claude', sessionId: 'c' },
  ];
  const turns: string[] = [];
  for (let pass = 1; pass <= 4; pass++) {
    await run(Effect.gen(function* () {
      const queue = yield* makeSummaryQueue(file);
      for (const key of sessions) yield* queue.observe(key, pass);
      const claims = yield* queue.claimDue(pass, 1);
      assert.equal(claims.length, 1);
      const [claim] = claims;
      assert.ok(claim);
      turns.push(claim.sessionId);
      if (pass === 1) yield* queue.releaseAbandoned(claim, claim.claimId);
      else yield* queue.settle(yield* queue.dispatch(claim, pass, 'approved'), { state: 'current', billing: 'none' });
    }));
  }
  assert.deepEqual(turns, ['a', 'c', 'b', 'c']);
});

test('a due retry gets its turn beside fresh work and retains separate usage on both attempts', async t => {
  const file = scratch(t);
  await run(Effect.gen(function* () {
    const queue = yield* makeSummaryQueue(file);
    const retry = { provider: 'claude', sessionId: 'retry' };
    yield* queue.observe(retry, 3);
    const [first] = yield* queue.claimDue(1, 1);
    assert.ok(first);
    yield* queue.dispatch(first, 1, 'approved');
    yield* queue.reportUsage(first, { status: 'partial', inputTokens: 3 });
    yield* queue.settle(first, { state: 'retryable', source: 'read', code: 'busy', billing: 'charged', nextAttemptAtMs: 20 });
    for (const sessionId of ['a', 'b', 'c']) yield* queue.observe({ provider: 'codex', sessionId }, 1);
    const early = yield* queue.claimDue(19, 1);
    assert.equal(early[0]?.sessionId, 'a');
    const due = yield* queue.claimDue(20, 2);
    assert.deepEqual(due.map(claim => claim.sessionId), ['retry', 'b']);
    const [second] = due;
    assert.ok(second);
    yield* queue.dispatch(second, 20, 'approved');
    yield* queue.reportUsage(second, { status: 'complete', inputTokens: 4, outputTokens: 2 });
    yield* queue.settle(second, { state: 'current', billing: 'charged' });
    const receipts = yield* queue.receipts(retry, 0);
    assert.deepEqual(receipts.map(r => [r.disposition, r.usage?.inputTokens]), [['failed', 3], ['published', 4]]);
  }));
});

test('an unavailable queue writer rolls back both the claim and provider rotation', async t => {
  const file = scratch(t);
  await run(Effect.gen(function* () {
    const queue = yield* makeSummaryQueue(file);
    for (const provider of ['codex', 'claude']) yield* queue.observe({ provider, sessionId: 'a' }, 1);
    const db = new DatabaseSync(file);
    try {
      db.exec(`CREATE TRIGGER refuse_claim BEFORE UPDATE OF claimId ON summary_queue
        BEGIN SELECT RAISE(ABORT, 'cannot reserve'); END`);
      assert.equal((yield* Effect.flip(queue.claimDue(1, 1))).reason, 'unavailable');
      assert.deepEqual(yield* queue.abandonedClaims(), []);
      db.exec('DROP TRIGGER refuse_claim');
      assert.equal((yield* queue.claimDue(1, 1))[0]?.provider, 'codex');
    } finally {
      db.close();
    }
  }));
});

test('saving and deferring a paid answer touch only the reservation as settled history grows', async t => {
  const file = scratch(t);
  const prepare = spyPrepare();
  const measure = (n: number) => run(Effect.gen(function* () {
    const queue = yield* makeSummaryQueue(file);
    const db = new DatabaseSync(file);
    db.prepare(`WITH RECURSIVE rows(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM rows WHERE i<?)
      INSERT INTO summary_queue(provider,sessionId,state,newestSourceId,attemptedSourceId)
      SELECT 'codex',?||'-done-'||i,'current',1,1 FROM rows`).run(n, n);
    db.close();
    const key = { provider: 'codex', sessionId: 'active-' + n };
    yield* queue.observe(key, 1);
    const [claim] = yield* queue.claimDue(0, 1);
    assert.ok(claim);
    const sent = yield* queue.dispatch(claim, 1, 'approved');
    const wrong = { ...sent, claimId: 'different' };
    const answer = { text: 'Saved once', billing: 'charged' } as const;
    assert.equal((yield* Effect.flip(queue.saveAnswer(wrong, answer))).reason, 'stale');
    prepare.mockClear();
    yield* queue.saveAnswer(sent, answer);
    yield* queue.deferPublication(sent, 50);
    const steps = vmSteps(prepare);
    assert.equal((yield* Effect.flip(queue.deferPublication(wrong, 1))).reason, 'stale');
    assert.deepEqual(yield* queue.claimDue(49, 8), []);
    const [resumed] = yield* queue.claimDue(50, 8);
    assert.ok(resumed);
    assert.equal(resumed.claimId, sent.claimId);
    assert.deepEqual((yield* queue.readAnswer(resumed))?.answer, answer);
    yield* queue.settle(resumed, { state: 'current', billing: 'charged' });
    return steps;
  }));
  const small = await measure(512);
  const large = await measure(4096);
  assert.ok(small > 0 && large < 2 * small, `SQLite VM steps grew from ${small} to ${large}`);
});

test('short claims seek past future deadlines and rotate a saturated provider across reopen', async t => {
  const prepare = spyPrepare();
  const exercise = async (n: number) => {
    const file = scratch(t);
    const first = await run(Effect.gen(function* () {
      const queue = yield* makeSummaryQueue(file);
      const db = new DatabaseSync(file);
      db.prepare(`WITH RECURSIVE rows(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM rows WHERE i<?)
        INSERT INTO summary_queue(provider, sessionId, state, newestSourceId, nextAttemptAtMs)
        SELECT 'claude','later-'||i,'retryable',1,50 FROM rows`).run(n);
      db.exec(`WITH RECURSIVE rows(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM rows WHERE i<12)
        INSERT INTO summary_queue(provider, sessionId, state, newestSourceId, nextAttemptAtMs)
        SELECT 'claude','ready-'||i,'retryable',1,49-i%12 FROM rows`);
      db.close();
      yield* queue.observe({ provider: 'claude', sessionId: 'now' }, 1);
      prepare.mockClear();
      const claims = yield* queue.claimDue(37, 4);
      const steps = vmSteps(prepare);
      assert.deepEqual(claims.map(c => c.sessionId), ['now']);
      const [claim] = claims;
      assert.ok(claim);
      yield* queue.releaseAbandoned(claim, claim.claimId);
      prepare.mockClear();
      const full = yield* queue.claimDue(49, 4);
      const prefix = vmSteps(prepare);
      assert.deepEqual(full.map(c => c.sessionId), ['ready-1', 'ready-2', 'ready-3', 'ready-4']);
      return [steps, prefix];
    }));
    const next = await run(Effect.gen(function* () {
      const queue = yield* makeSummaryQueue(file);
      yield* queue.observe({ provider: 'codex', sessionId: 'only' }, 1);
      prepare.mockClear();
      const claims = yield* queue.claimDue(50, 4);
      const steps = vmSteps(prepare);
      assert.deepEqual(claims.map(c => c.sessionId), ['only', 'ready-5', 'ready-6', 'ready-7']);
      return steps;
    }));
    return [...first, next];
  };
  const small = await exercise(512);
  const large = await exercise(4096);
  assert.equal(large.length, small.length);
  for (const [i, steps] of small.entries())
    assert.ok(steps > 0 && (large[i] ?? Infinity) < 2 * steps, `SQLite VM steps grew from ${small} to ${large}`);
});

test('grouped and distinct retry deadlines preserve bounded page searches across the cursor', async t => {
  const prepare = spyPrepare();
  const queries = rs.spyOn(StatementSync.prototype, 'all');
  const exercise = async (future: number, due: number, tail: number | null, groups = due, partial = false) => {
    const file = scratch(t);
    await run(Effect.gen(function* () {
      yield* makeSummaryQueue(file);
      const db = new DatabaseSync(file);
      try {
        if (partial) db.exec(`INSERT INTO summary_queue(provider, sessionId, state, newestSourceId, claimId)
          VALUES ('claude','unsent','claimed',1,'held'), ('claude','first','pending',1,NULL)`);
        db.prepare(`WITH RECURSIVE rows(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM rows WHERE i<?)
          INSERT INTO summary_queue(provider, sessionId, state, newestSourceId, nextAttemptAtMs)
          SELECT 'claude','future-'||i,'retryable',1,1000000000000 FROM rows`).run(future);
        db.prepare(`WITH RECURSIVE rows(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM rows WHERE i<?)
          INSERT INTO summary_queue(provider, sessionId, state, newestSourceId, nextAttemptAtMs)
          SELECT 'claude','d'||i,'retryable',1,900000-(
            CASE WHEN ? THEN (i*31)%? WHEN i<=4 THEN i ELSE 0 END) FROM rows`).run(due, groups, groups);
        if (tail !== null) db.prepare("INSERT INTO summary_turns(provider, lastQueueId) VALUES ('claude',?)")
          .run(future + due - tail);
      } finally {
        db.close();
      }
    }));
    return run(Effect.gen(function* () {
      const queue = yield* makeSummaryQueue(file);
      prepare.mockClear();
      queries.mockClear();
      const claims = yield* queue.claimDue(1000000, 4);
      assert.ok(queries.mock.calls.length < 32, 'expected bounded page queries');
      const work = vmSteps(prepare);
      const expected = tail === 2 ? ['d' + (due - 1), 'd' + due, 'd1', 'd2'] : ['d1', 'd2', 'd3', 'd4'];
      assert.deepEqual(claims.map(c => c.sessionId), partial ? ['first', 'd1', 'd2', 'd3'] : expected);
      for (const claim of claims) assert.equal((yield* queue.read(claim))?.claimId, claim.claimId);
      return work;
    }));
  };
  for (const tail of [null, 0, 2]) {
    const small = await exercise(16384, 4096, tail);
    const large = await exercise(65536, 4096, tail);
    assert.ok(small > 0 && large < 2 * small, `SQLite VM steps grew from ${small} to ${large}`);
  }
  for (const groups of [2, 8, 12]) {
    for (const tail of [null, 0, 2]) {
      const small = await exercise(4096, 4096, tail, groups);
      const large = await exercise(65536, 65536, tail, groups);
      assert.ok(small > 0 && large < 2 * small, `${groups} retry times grew from ${small} to ${large} VM steps`);
    }
  }
  await exercise(65536, 4096, null, 8, true);
  for (const groups of [0, 65536]) {
    const small = await exercise(12, 65536, null, groups);
    const large = await exercise(20, 65536, null, groups);
    assert.ok(small > 0 && large < 2 * small, `SQLite VM steps grew from ${small} to ${large}`);
  }
});
