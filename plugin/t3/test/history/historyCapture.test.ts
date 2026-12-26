import assert from 'node:assert/strict';
import { readFile, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, type DatabaseSyncOptions } from 'node:sqlite';
import { test, type TestContext } from '@rstest/core';
import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Schema from 'effect/Schema';
import {
  advanceCapture, captureRequest, checkCapture, ensureCaptureSchema, handleCaptureRequest,
} from '../../src/historyCapture.ts';
import type { ConversationError } from '../../src/lcm/standaloneConversation.ts';

const session = { provider: 'local', sessionId: 'design' };
const status = { ...session, operation: 'capture-status' } as const;
const grant = { ...session, operation: 'capture-grant' } as const;
const revoke = { ...session, operation: 'capture-revoke' } as const;
const scope = 'a'.repeat(64);
const other = 'b'.repeat(64);

async function fixture(t: TestContext) {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'td-capture-')));
  const file = join(scratch, 'history.sqlite');
  const open = (options: DatabaseSyncOptions = {}) => {
    const db = new DatabaseSync(file, options);
    t.onTestFinished(() => { if (db.isOpen) db.close(); });
    return db;
  };
  t.onTestFinished(() => rm(scratch, { recursive: true, force: true }));
  return { file, open };
}

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runSync(effect);
const reason = (effect: Effect.Effect<unknown, ConversationError>) => {
  const exit = Effect.runSyncExit(effect);
  assert.ok(Exit.isFailure(exit), 'expected a failure');
  const [failure] = exit.cause.reasons;
  assert.ok(failure && Cause.isFailReason(failure));
  assert.equal(failure.error._tag, 'ConversationError');
  return failure.error.reason;
};
const inTransaction = <A>(db: DatabaseSync, work: () => A) => {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
};
const grantFor = (db: DatabaseSync, target = scope) => {
  const granted = inTransaction(db, () => run(handleCaptureRequest(db, target, grant)));
  assert.ok(granted.state === 'enabled');
  return granted;
};
const tables = (db: DatabaseSync) => db.prepare('SELECT name FROM sqlite_schema').all().map(row => row.name);

test('status on a fresh file reports disabled without writing', async t => {
  const { file, open } = await fixture(t);
  const writable = open();
  writable.exec('CREATE TABLE unrelated (x TEXT) STRICT');
  writable.close();
  const before = await readFile(file);
  const db = open({ readOnly: true });
  assert.deepEqual(run(handleCaptureRequest(db, scope, status)), { state: 'disabled', cursor: 0 });
  assert.deepEqual(tables(db), ['unrelated']);
  db.close();
  assert.deepEqual(await readFile(file), before);
});

test('grant, revoke, advance and schema creation are refused outside a transaction', async t => {
  const db = (await fixture(t)).open();
  assert.equal(reason(handleCaptureRequest(db, scope, grant)), 'unavailable');
  assert.equal(reason(handleCaptureRequest(db, scope, revoke)), 'unavailable');
  assert.equal(reason(ensureCaptureSchema(db)), 'unavailable');
  assert.deepEqual(tables(db), []);
  const { revision } = grantFor(db);
  assert.equal(reason(advanceCapture(db, scope, revision, 0)), 'unavailable');
  assert.equal(run(handleCaptureRequest(db, scope, status)).cursor, 0);
});

test('revoke without a ledger reports disabled and creates nothing', async t => {
  const db = (await fixture(t)).open();
  assert.deepEqual(inTransaction(db, () => run(handleCaptureRequest(db, scope, revoke))),
    { state: 'disabled', cursor: 0 });
  assert.deepEqual(tables(db), []);
});

test('each advance moves the cursor by exactly one and persists across reopening', async t => {
  const { open } = await fixture(t);
  const db = open();
  const granted = grantFor(db);
  assert.equal(granted.state, 'enabled');
  assert.match(granted.revision, /^[a-f0-9]{64}$/u);
  assert.equal(granted.cursor, 0);
  assert.equal(inTransaction(db, () => run(advanceCapture(db, scope, granted.revision, 0))), 1);
  assert.equal(inTransaction(db, () => run(advanceCapture(db, scope, granted.revision, 1))), 2);
  db.close();

  const reopened = open({ readOnly: true });
  assert.deepEqual(run(handleCaptureRequest(reopened, scope, status)),
    { state: 'enabled', revision: granted.revision, cursor: 2 });
  run(checkCapture(reopened, scope, granted.revision, 2));
});

test('a replayed or skipped cursor is stale and changes nothing', async t => {
  const db = (await fixture(t)).open();
  const { revision } = grantFor(db);
  inTransaction(db, () => run(advanceCapture(db, scope, revision, 0)));
  assert.equal(reason(checkCapture(db, scope, revision, 0)), 'stale');
  assert.equal(reason(checkCapture(db, scope, revision, 2)), 'stale');
  db.exec('BEGIN IMMEDIATE');
  assert.equal(reason(advanceCapture(db, scope, revision, 0)), 'stale');
  db.exec('COMMIT');
  assert.equal(run(handleCaptureRequest(db, scope, status)).cursor, 1);
});

test('regrant issues a fresh revision, denies the old one and keeps the cursor', async t => {
  const db = (await fixture(t)).open();
  const first = grantFor(db);
  inTransaction(db, () => run(advanceCapture(db, scope, first.revision, 0)));
  const second = grantFor(db);
  assert.notEqual(second.revision, first.revision);
  assert.equal(second.cursor, 1);
  assert.equal(reason(checkCapture(db, scope, first.revision, 1)), 'denied');
  assert.equal(inTransaction(db, () => run(advanceCapture(db, scope, second.revision, 1))), 2);
});

test('revoke denies the grant, keeps the cursor and a regrant continues from it', async t => {
  const db = (await fixture(t)).open();
  const first = grantFor(db);
  inTransaction(db, () => run(advanceCapture(db, scope, first.revision, 0)));
  assert.deepEqual(inTransaction(db, () => run(handleCaptureRequest(db, scope, revoke))),
    { state: 'disabled', cursor: 1 });
  assert.deepEqual(run(handleCaptureRequest(db, scope, status)), { state: 'disabled', cursor: 1 });
  assert.equal(reason(checkCapture(db, scope, first.revision, 1)), 'denied');
  db.exec('BEGIN IMMEDIATE');
  assert.equal(reason(advanceCapture(db, scope, first.revision, 1)), 'denied');
  db.exec('COMMIT');

  const second = grantFor(db);
  assert.equal(second.cursor, 1);
  assert.equal(reason(checkCapture(db, scope, first.revision, 1)), 'denied');
  assert.equal(inTransaction(db, () => run(advanceCapture(db, scope, second.revision, 1))), 2);
});

test('grants and cursors are isolated per scope', async t => {
  const db = (await fixture(t)).open();
  const mine = grantFor(db);
  assert.equal(reason(checkCapture(db, other, mine.revision, 0)), 'denied');
  assert.deepEqual(run(handleCaptureRequest(db, other, status)), { state: 'disabled', cursor: 0 });
  const theirs = grantFor(db, other);
  inTransaction(db, () => run(advanceCapture(db, other, theirs.revision, 0)));
  assert.equal(reason(checkCapture(db, scope, theirs.revision, 0)), 'denied');
  inTransaction(db, () => run(handleCaptureRequest(db, other, revoke)));
  assert.deepEqual(run(handleCaptureRequest(db, scope, status)),
    { state: 'enabled', revision: mine.revision, cursor: 0 });
  run(checkCapture(db, scope, mine.revision, 0));
});

test('rolling back the recording transaction undoes the advance and the grant', async t => {
  const db = (await fixture(t)).open();
  const { revision } = grantFor(db);
  db.exec('BEGIN IMMEDIATE');
  assert.equal(run(advanceCapture(db, scope, revision, 0)), 1);
  db.exec('ROLLBACK');
  run(checkCapture(db, scope, revision, 0));

  db.exec('BEGIN IMMEDIATE');
  run(handleCaptureRequest(db, scope, grant));
  db.exec('ROLLBACK');
  assert.deepEqual(run(handleCaptureRequest(db, scope, status)), { state: 'enabled', revision, cursor: 0 });

  db.exec('BEGIN IMMEDIATE');
  run(handleCaptureRequest(db, other, grant));
  db.exec('ROLLBACK');
  assert.deepEqual(run(handleCaptureRequest(db, other, status)), { state: 'disabled', cursor: 0 });
});

test('ensureCaptureSchema is idempotent inside a transaction', async t => {
  const db = (await fixture(t)).open();
  inTransaction(db, () => run(ensureCaptureSchema(db)));
  const { revision } = grantFor(db);
  inTransaction(db, () => run(ensureCaptureSchema(db)));
  run(checkCapture(db, scope, revision, 0));
});

test('a differently defined ledger fails closed for every operation', async t => {
  const db = (await fixture(t)).open();
  db.exec('CREATE TABLE tracedecay_capture (scope TEXT PRIMARY KEY, revision TEXT, cursor INTEGER)');
  db.prepare('INSERT INTO tracedecay_capture VALUES (?, NULL, 0)').run(scope);
  assert.equal(reason(handleCaptureRequest(db, scope, status)), 'invalid-record');
  assert.equal(reason(checkCapture(db, scope, 'c'.repeat(64), 0)), 'invalid-record');
  db.exec('BEGIN IMMEDIATE');
  assert.equal(reason(advanceCapture(db, scope, 'c'.repeat(64), 0)), 'invalid-record');
  assert.equal(reason(ensureCaptureSchema(db)), 'invalid-record');
  assert.equal(reason(handleCaptureRequest(db, scope, grant)), 'invalid-record');
  assert.equal(reason(handleCaptureRequest(db, scope, revoke)), 'invalid-record');
  db.exec('ROLLBACK');
});

test('a ledger index under the same name is refused', async t => {
  const db = (await fixture(t)).open();
  db.exec('CREATE TABLE decoy (x); CREATE INDEX tracedecay_capture ON decoy(x)');
  assert.equal(reason(handleCaptureRequest(db, scope, status)), 'invalid-record');
});

test('read failures are unavailable rather than disabled', async t => {
  const db = (await fixture(t)).open();
  grantFor(db);
  db.close();
  assert.equal(reason(handleCaptureRequest(db, scope, status)), 'unavailable');
  assert.equal(reason(checkCapture(db, scope, 'c'.repeat(64), 0)), 'unavailable');
});

test('invalid revisions and cursors are rejected before reading', async t => {
  const db = (await fixture(t)).open();
  const { revision } = grantFor(db);
  const check = (consent: unknown, cursor: unknown): ReturnType<typeof checkCapture> =>
    Reflect.apply(checkCapture, undefined, [db, scope, consent, cursor]);
  for (const bad of ['', 'A'.repeat(64), 'a'.repeat(63), `${'a'.repeat(63)}g`, 42]) {
    assert.equal(reason(check(bad, 0)), 'invalid-input');
  }
  for (const bad of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN, '0']) {
    assert.equal(reason(check(revision, bad)), 'invalid-input');
  }
  db.exec('BEGIN IMMEDIATE');
  assert.equal(reason(advanceCapture(db, scope, revision, -1)), 'invalid-input');
  db.exec('COMMIT');
});

test('captureRequest accepts the three operations and rejects anything else', () => {
  const decode = Schema.decodeUnknownSync(captureRequest, { onExcessProperty: 'error' });
  for (const input of [status, grant, revoke]) assert.deepEqual(decode(input), input);
  assert.throws(() => decode({ ...grant, revision: 'a'.repeat(64) }));
  assert.throws(() => decode({ ...session, operation: 'capture-erase' }));
  assert.throws(() => decode({ ...grant, sessionId: '' }));
  assert.throws(() => decode({ operation: 'capture-status' }));
});
