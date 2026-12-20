import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import * as Effect from 'effect/Effect';
import { makeRunLedger } from '../src/automation/runLedger.ts';

const reserve = (ledger, runId) => ledger.reserve({ runId, taskKey: 'user_job:' + runId, trigger: 'explicit', backend: 'codex', paid: true, nowMs: 1 });

// Another process reading the store holds a shared lock, which blocks COMMIT.
function reader(file) {
  const db = new DatabaseSync(file);
  db.exec('BEGIN');
  db.prepare('SELECT count(*) FROM automation_runs').get();
  return { release: () => { db.exec('COMMIT'); db.close(); } };
}

test('a write that meets a reader waits without blocking the process and then commits whole', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'td-automation-locks-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'automation.sqlite');
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const ledger = yield* makeRunLedger(file);
    const lock = reader(file);
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 5);
    setTimeout(() => lock.release(), 120);
    const reserved = yield* reserve(ledger, 'a');
    clearInterval(timer);
    assert.equal(reserved.kind, 'reserved');
    // The event loop kept running while the commit waited.
    assert.ok(ticks >= 5, `event loop stalled (${ticks} ticks)`);
    assert.equal((yield* ledger.read('a')).status, 'reserved');
  })));
});

test('a commit refused past the retry budget leaves nothing behind and the connection usable', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'td-automation-locks-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'automation.sqlite');
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const ledger = yield* makeRunLedger(file);
    const lock = reader(file);
    const refused = yield* Effect.flip(reserve(ledger, 'a'));
    lock.release();
    assert.equal(refused.reason, 'busy');
    assert.equal(yield* ledger.read('a'), null);
    // Not stranded inside the refused transaction: the next write commits.
    assert.equal((yield* reserve(ledger, 'b')).kind, 'reserved');
    assert.equal((yield* ledger.inFlight()).length, 1);
  })));
});
