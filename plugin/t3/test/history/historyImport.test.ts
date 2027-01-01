import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from '@rstest/core';
import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Schema from 'effect/Schema';
import { jsonDigest } from '../../src/core/digest.ts';
import { handleHistoryImport, importRequest } from '../../src/historyImport.ts';

const session = { provider: 'local', sessionId: 'design' };
const scope = jsonDigest(['/checkout', session.provider, session.sessionId]);
const other = jsonDigest(['/checkout', session.provider, 'other']);
const decode = Schema.decodeUnknownSync(importRequest, { onExcessProperty: 'error' });
const decodeImport = (input: unknown) => {
  const request = decode(input);
  assert.ok(request.operation === 'import');
  return request;
};
type Row = { runId: string; revision: string; record: string | null };
const erasure = (runId: string, revision: string) => jsonDigest([scope, runId, { previous: revision }]);
const secret = 'secret-text';

function live(runId: string, text: string, previous: string | null = null, at = scope): Row {
  const body = { previous, messages: [{ id: 'q', role: 'user', text: `${secret} ${text}` }], summary: null };
  return { runId, revision: jsonDigest([at, runId, body]), record: JSON.stringify(body) };
}

async function history(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'td-history-import-')));
  const db = new DatabaseSync(join(dir, 'history.sqlite'));
  t.onTestFinished(async () => { db.close(); await rm(dir, { recursive: true, force: true }); });
  db.exec(`CREATE TABLE tracedecay_exchanges (
    sequence INTEGER PRIMARY KEY, scope TEXT NOT NULL, runId TEXT NOT NULL,
    revision TEXT NOT NULL, record TEXT, UNIQUE(scope, runId)) STRICT;
    CREATE TABLE tracedecay_capture(scope TEXT PRIMARY KEY, cursor INTEGER) STRICT`);
  const put = (row: Row, at = scope) => db.prepare('INSERT INTO tracedecay_exchanges(scope, runId, revision, record) VALUES (?,?,?,?)')
    .run(at, row.runId, row.revision, row.record);
  const rows = (at = scope) => db.prepare(`SELECT runId, revision, record FROM tracedecay_exchanges
    WHERE scope=? ORDER BY sequence`).all(at).map(row => ({ ...row }));
  // Behave like the caller: one BEGIN IMMEDIATE per request, rolled back on failure.
  const call = async (input: unknown, at = scope) => {
    db.exec('BEGIN IMMEDIATE');
    const exit = await Effect.runPromiseExit(handleHistoryImport(db, at, decode(input)));
    db.exec(Exit.isSuccess(exit) ? 'COMMIT' : 'ROLLBACK');
    if (Exit.isSuccess(exit)) {
      assert.doesNotMatch(JSON.stringify(exit.value), new RegExp(secret));
      return exit.value;
    }
    const [failure] = exit.cause.reasons;
    assert.ok(failure && Cause.isFailReason(failure), String(exit.cause));
    assert.equal(failure.error._tag, 'ConversationError', String(exit.cause));
    return { failed: failure.error.reason };
  };
  return { db, put, rows, call };
}

const importing = (entries: readonly object[]) => ({ ...session, operation: 'import', archive: { version: 1, scope, entries } });
const erase = { ...session, operation: 'erase' };

test('the request schema accepts bounded scoped archives and rejects ambiguous ones', () => {
  const entry = live('a', 'one');
  assert.equal(decodeImport(importing([entry])).archive.entries.length, 1);
  assert.equal(decode(erase).operation, 'erase');
  const rejects = [
    { ...importing([]), archive: { version: 1, scope: 'A'.repeat(64), entries: [] } },
    { ...importing([]), archive: { version: 2, scope, entries: [] } },
    { ...importing([]), archive: { version: 1, scope, entries: [], extra: true } },
    importing([{ ...entry, extra: 1 }]),
    importing([{ ...entry, revision: 'f'.repeat(63) }]),
    { ...importing([]), extra: true },
    { ...erase, archive: { version: 1, scope, entries: [] } },
    importing([entry, entry]),
    importing(Array.from({ length: 1025 }, (_, i) => ({ runId: `r${i}`, revision: 'a'.repeat(64), record: null }))),
    { ...importing([]), provider: ' local' },
  ];
  for (const input of rejects) assert.throws(() => decode(input), Schema.isSchemaError, JSON.stringify(input).slice(0, 80));
  assert.equal(decodeImport(importing(Array.from({ length: 1024 }, (_, i) => ({
    runId: `r${i}`, revision: 'a'.repeat(64), record: null })))).archive.entries.length, 1024);
});

test('an exported history replays into an empty one and retries are idempotent', async t => {
  const a = await history(t);
  const b = await history(t);
  const first = live('first', 'one');
  a.put(first);
  a.put(live('second', 'two', first.revision));
  a.put({ runId: 'gone', revision: 'c'.repeat(64), record: null });
  const archive = a.rows();
  assert.deepEqual(await b.call(importing(archive)), { inserted: 3, tombstoned: 0, unchanged: 0, suppressed: 0 });
  assert.deepEqual(b.rows(), archive);
  assert.deepEqual(await b.call(importing(archive)), { inserted: 0, tombstoned: 0, unchanged: 3, suppressed: 0 });
  assert.deepEqual(b.rows(), archive);
});

test('tombstones dominate live rows and are never restored', async t => {
  const { put, rows, call } = await history(t);
  const kept = live('kept', 'kept');
  const erased = live('erased', 'erased');
  const redacted = live('redacted', 'redacted');
  put(kept);
  put(erased);
  put({ runId: 'redacted', revision: erasure('redacted', redacted.revision), record: null });
  const unknown = live('unknown', 'unknown');
  const result = await call(importing([
    kept, { runId: 'erased', revision: 'e'.repeat(64), record: null }, redacted,
    { runId: 'unknown', revision: 'd'.repeat(64), record: null },
  ]));
  assert.deepEqual(result, { inserted: 1, tombstoned: 1, unchanged: 1, suppressed: 1 });
  assert.deepEqual(rows(), [
    kept,
    { runId: 'erased', revision: erasure('erased', erased.revision), record: null },
    { runId: 'redacted', revision: erasure('redacted', redacted.revision), record: null },
    { runId: 'unknown', revision: 'd'.repeat(64), record: null },
  ]);
  const before = rows();
  assert.deepEqual(await call(importing([erased, redacted, unknown])),
    { inserted: 0, tombstoned: 0, unchanged: 0, suppressed: 3 });
  assert.deepEqual(rows(), before);
});

test('a conflicting live revision fails the whole archive without partial writes', async t => {
  const { db, put, rows, call } = await history(t);
  const local = live('shared', 'local');
  put(local);
  const incoming = live('shared', 'remote');
  const fresh = live('fresh', 'new');
  db.exec('BEGIN IMMEDIATE');
  const exit = await Effect.runPromiseExit(handleHistoryImport(db, scope, decode(importing([fresh, incoming]))));
  assert.equal(Exit.isFailure(exit), true);
  // Validation precedes writes, so nothing was written even before rollback.
  assert.deepEqual(rows(), [local]);
  db.exec('ROLLBACK');
  const tombstone = { runId: 'fresh', revision: 'b'.repeat(64), record: null };
  assert.deepEqual(await call(importing([tombstone, incoming])), { failed: 'conflict' });
  assert.deepEqual(rows(), [local]);
});

test('invalid incoming bodies, corrupt local rows and foreign scopes are refused', async t => {
  const { db, put, rows, call } = await history(t);
  const valid = live('a', 'one');
  assert.deepEqual(await call(importing([{ ...valid, revision: 'f'.repeat(64) }])), { failed: 'invalid-input' });
  assert.deepEqual(await call(importing([{ ...valid, record: '{"previous":null}' }])), { failed: 'invalid-input' });
  const foreign = live('a', 'one', null, other);
  assert.deepEqual(await call(importing([foreign])), { failed: 'invalid-input' });
  assert.deepEqual(await call({ ...importing([valid]), archive: { version: 1, scope: other, entries: [valid] } }),
    { failed: 'denied' });
  assert.deepEqual(rows(), []);
  put(valid);
  db.prepare("UPDATE tracedecay_exchanges SET record=json_set(record, '$.messages[0].text', 'tampered')").run();
  const tampered = rows();
  assert.deepEqual(await call(importing([valid])), { failed: 'invalid-record' });
  assert.deepEqual(rows(), tampered);
});

test('scoped erasure tombstones every local run and leaves other state alone', async t => {
  const { db, put, rows, call } = await history(t);
  const first = live('first', 'one');
  const second = live('second', 'two', first.revision);
  const old = { runId: 'old', revision: '9'.repeat(64), record: null };
  put(first);
  put(second);
  put(old);
  put({ runId: 'corrupt', revision: '8'.repeat(64), record: 'not json' });
  const neighbour = live('first', 'neighbour', null, other);
  put(neighbour, other);
  db.prepare('INSERT INTO tracedecay_capture VALUES (?, 7)').run(scope);
  assert.deepEqual(await call(erase), { erased: 3 });
  assert.deepEqual(rows(), [
    { runId: 'first', revision: erasure('first', first.revision), record: null },
    { runId: 'second', revision: erasure('second', second.revision), record: null },
    old,
    { runId: 'corrupt', revision: erasure('corrupt', '8'.repeat(64)), record: null },
  ]);
  assert.deepEqual(rows(other), [neighbour]);
  assert.deepEqual({ ...db.prepare('SELECT scope, cursor FROM tracedecay_capture').get() }, { scope, cursor: 7 });
  const erased = rows();
  assert.deepEqual(await call(erase), { erased: 0 });
  assert.deepEqual(rows(), erased);
  assert.deepEqual(await call(importing([first, second, old])),
    { inserted: 0, tombstoned: 0, unchanged: 1, suppressed: 2 });
  assert.deepEqual(rows(), erased);
});

test('erasure without a history table is a no-op', async t => {
  const { db, call } = await history(t);
  db.exec('DROP TABLE tracedecay_exchanges');
  assert.deepEqual(await call(erase), { erased: 0 });
});
