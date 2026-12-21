import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import * as Effect from 'effect/Effect';
import { makeSummaryQueue } from '../src/automation/summaryQueue.ts';

const run = effect => Effect.runPromise(Effect.scoped(effect));

test('settled history does not grow the work of polling an idle summary queue', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'td-idle-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'automation.sqlite');
  const key = { provider: 'codex', sessionId: 'deferred' };
  const answer = { text: 'Already generated', billing: 'charged' };
  const saved = await run(Effect.gen(function* () {
    const queue = yield* makeSummaryQueue(file);
    yield* queue.observe(key, 4);
    const [claim] = yield* queue.claimDue(0, 8);
    const sent = yield* queue.dispatch(claim, 1, 'approved');
    yield* queue.saveAnswer(sent, answer);
    yield* queue.deferPublication(sent, 100);
    return sent;
  }));

  const db = new DatabaseSync(file);
  t.after(() => db.close());
  db.exec('DROP INDEX IF EXISTS summary_queue_consent; DROP INDEX IF EXISTS summary_queue_resume');
  const before = readFileSync(file);
  const readAnswer = queue => queue.readAnswer(saved);
  assert.deepEqual(await run(Effect.flatMap(makeSummaryQueue(file, true), readAnswer)), { binding: 'approved', answer });
  assert.deepEqual(readFileSync(file), before);

  const settle = db.prepare(`WITH RECURSIVE rows(i) AS (VALUES(?) UNION ALL SELECT i+1 FROM rows WHERE i<?)
    INSERT INTO summary_queue(provider,sessionId,state,newestSourceId,attemptedSourceId)
    SELECT 'codex','done-'||i,'current',1,1 FROM rows`);
  settle.run(1, 512);
  const prepare = t.mock.method(DatabaseSync.prototype, 'prepare');
  await run(Effect.gen(function* () {
    const queue = yield* makeSummaryQueue(file);
    const poll = Effect.gen(function* () {
      prepare.mock.resetCalls();
      assert.deepEqual(yield* queue.listQueued(0, 64), []);
      assert.deepEqual(yield* queue.claimDue(99, 8), []);
      assert.equal(yield* queue.nextRetryAtMs(), 100);
      assert.deepEqual((yield* queue.abandonedClaims()).map(row => row.claimId), [saved.claimId]);
      return prepare.mock.calls.reduce((sum, { result }) => sum + result.stat('vmStep'), 0);
    });
    const small = yield* poll;
    settle.run(513, 4096);
    const large = yield* poll;
    assert.ok(small > 0 && large < 2 * small, `SQLite VM steps grew from ${small} to ${large}`);
    const [due] = yield* queue.claimDue(100, 8);
    assert.equal(due.claimId, saved.claimId);
    assert.deepEqual(yield* queue.readAnswer(due), { binding: 'approved', answer });
    yield* queue.settle(due, { state: 'current', billing: 'charged' });
    assert.deepEqual(yield* queue.claimDue(101, 8), []);
    assert.equal(yield* queue.nextRetryAtMs(), null);
  }));
});
