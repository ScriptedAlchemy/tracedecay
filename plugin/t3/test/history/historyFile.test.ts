import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import fs, {
  chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { rs, test, type TestContext } from '@rstest/core';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import type * as Scope from 'effect/Scope';
import type { ConversationError } from '../../src/lcm/standaloneConversation.ts';
import * as Fiber from 'effect/Fiber';
import { type HistoryProfileError, isHistoryBusy, openHistoryFile } from '../../src/historyFile.ts';

function scratch(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'tracedecay-history-file-'));
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(effect));
const reason = <A>(effect: Effect.Effect<A, ConversationError | HistoryProfileError, Scope.Scope>) => run(Effect.flip(effect)).then(error => {
  assert.equal(error._tag, 'ConversationError');
  return error.reason;
});
const identity = (file: string) => {
  const stat = lstatSync(file, { bigint: true });
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
};
const decisionFixture = `CREATE TABLE tracedecay_decisions (project TEXT, revision INTEGER, path TEXT, record TEXT);
  INSERT INTO tracedecay_decisions(revision) VALUES (1)`;
const seed = (file: string) => {
  const db = new DatabaseSync(file);
  db.exec(decisionFixture);
  db.close();
  chmodSync(file, 0o600);
};

test('explicit creation adds a private file and returns a writable connection', async t => {
  const file = join(scratch(t), 'history.sqlite');
  const opened = await run(Effect.gen(function* () {
    const { db, identity, verifyIdentity } = yield* openHistoryFile(file, { create: true, write: true });
    db.exec(decisionFixture);
    return { identity, verified: yield* verifyIdentity };
  }));
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(opened.identity, identity(file));
  assert.equal(opened.verified, opened.identity);
  const db = new DatabaseSync(file, { readOnly: true });
  assert.equal(db.prepare('SELECT revision FROM tracedecay_decisions').get()?.revision, 1);
  db.close();
});

test.skipIf(Boolean(process.platform === 'win32'))('insecure history is refused without modifying the file', async t => {
  const file = join(scratch(t), 'history.sqlite');
  seed(file);
  chmodSync(file, 0o644);
  const before = identity(file);
  assert.equal(await reason(openHistoryFile(file, { create: true, write: true })), 'denied');
  assert.equal(statSync(file).mode & 0o777, 0o644);
  assert.equal(identity(file), before);
  const db = new DatabaseSync(file, { readOnly: true });
  assert.equal(db.prepare('SELECT revision FROM tracedecay_decisions').get()?.revision, 1);
  db.close();
});

test('a missing file stays unavailable and is never created without explicit creation', async t => {
  const dir = scratch(t);
  const file = join(dir, 'history.sqlite');
  assert.equal(await reason(openHistoryFile(file, { create: false, write: false })), 'unavailable');
  assert.equal(await reason(openHistoryFile(file, { create: false, write: true })), 'unavailable');
  assert.deepEqual(readdirSync(dir), []);
  assert.equal(await reason(openHistoryFile(join(dir, 'absent', 'history.sqlite'), { create: true, write: true })),
    'unavailable');
  assert.deepEqual(readdirSync(dir), []);
});

test('creation requires a writable connection', async t => {
  const dir = scratch(t);
  assert.equal(await reason(openHistoryFile(join(dir, 'history.sqlite'), { create: true, write: false })),
    'invalid-input');
  assert.deepEqual(readdirSync(dir), []);
});

test('a symlink leaf is refused without touching its target', async t => {
  const dir = scratch(t);
  const target = join(dir, 'target.sqlite');
  const link = join(dir, 'history.sqlite');
  seed(target);
  chmodSync(target, 0o644);
  symlinkSync(target, link);
  for (const options of [{ create: false, write: false }, { create: false, write: true }, { create: true, write: true }]) {
    assert.equal(await reason(openHistoryFile(link, options)), 'denied');
  }
  assert.equal(statSync(target).mode & 0o777, 0o644);
  assert.deepEqual(readdirSync(dir).sort(), ['history.sqlite', 'target.sqlite']);

  const dangling = join(dir, 'dangling.sqlite');
  const missingTarget = join(dir, 'never.sqlite');
  symlinkSync(missingTarget, dangling);
  assert.equal(await reason(openHistoryFile(dangling, { create: true, write: true })), 'denied');
  assert.throws(() => lstatSync(missingTarget), { code: 'ENOENT' });
});

test('directories and FIFOs are refused without blocking', async t => {
  const dir = scratch(t);
  const folder = join(dir, 'folder');
  mkdirSync(folder);
  assert.equal(await reason(openHistoryFile(folder, { create: true, write: true })), 'denied');
  const fifo = join(dir, 'pipe');
  execFileSync('mkfifo', [fifo]);
  for (const options of [{ create: false, write: false }, { create: true, write: true }]) {
    assert.equal(await reason(openHistoryFile(fifo, options)), 'denied');
  }
  assert.ok(lstatSync(fifo).isFIFO());
});

test('a read opens read-only and leaves no side files', async t => {
  const dir = scratch(t);
  const file = join(dir, 'history.sqlite');
  seed(file);
  chmodSync(file, 0o600);
  const before = statSync(file, { bigint: true });
  const error = await run(openHistoryFile(file, { create: false, write: false }).pipe(
    Effect.map(({ db }) => {
      assert.equal(db.prepare('SELECT revision FROM tracedecay_decisions').get()?.revision, 1);
      try {
        db.exec('INSERT INTO tracedecay_decisions(revision) VALUES (2)');
      } catch (cause) {
        return cause;
      }
    })));
  assert.ok(error instanceof Error);
  assert.match(error.message, /readonly/u);
  const after = statSync(file, { bigint: true });
  assert.equal(after.mtimeNs, before.mtimeNs);
  assert.equal(after.mode & 0o777n, 0o600n);
  assert.deepEqual(readdirSync(dir), ['history.sqlite']);
});

test('identity verification fails as stale after replacement, removal or a symlink swap', async t => {
  const dir = scratch(t);
  const file = join(dir, 'history.sqlite');
  const other = join(dir, 'other.sqlite');
  const replace = {
    replacement: () => {
      seed(other);
      renameSync(other, file);
    },
    removal: () => rmSync(file),
    symlink: () => {
      seed(other);
      rmSync(file);
      symlinkSync(other, file);
    },
  };
  for (const [name, change] of Object.entries(replace)) {
    rmSync(file, { force: true });
    rmSync(other, { force: true });
    seed(file);
    const result = await run(Effect.gen(function* () {
      const { identity, verifyIdentity } = yield* openHistoryFile(file, { create: false, write: true });
      assert.equal(yield* verifyIdentity, identity);
      change();
      return yield* Effect.flip(verifyIdentity);
    }));
    assert.equal(result.reason, 'stale', name);
  }
});

test('the connection closes with its scope and on interruption', async t => {
  const dir = scratch(t);
  const file = join(dir, 'history.sqlite');
  seed(file);
  const scoped = await run(openHistoryFile(file, { create: false, write: false }).pipe(Effect.map(({ db }) => db)));
  assert.equal(scoped.isOpen, false);

  const failed = await Effect.runPromise(Effect.gen(function* () {
    const opened = yield* Deferred.make<DatabaseSync>();
    const exit = yield* Effect.exit(Effect.scoped(Effect.gen(function* () {
      const { db } = yield* openHistoryFile(file, { create: false, write: true });
      yield* Deferred.succeed(opened, db);
      return yield* Effect.fail('boom');
    })));
    return { exit, db: yield* Deferred.await(opened) };
  }));
  assert.equal(failed.exit._tag, 'Failure');
  assert.equal(failed.db.isOpen, false);

  const interrupted = await Effect.runPromise(Effect.gen(function* () {
    const opened = yield* Deferred.make<DatabaseSync>();
    const fiber = yield* Effect.forkChild(Effect.scoped(Effect.gen(function* () {
      const { db } = yield* openHistoryFile(file, { create: false, write: true });
      db.exec('BEGIN IMMEDIATE; INSERT INTO tracedecay_decisions(revision) VALUES (2)');
      yield* Deferred.succeed(opened, db);
      return yield* Effect.never;
    })));
    const db = yield* Deferred.await(opened);
    yield* Fiber.interrupt(fiber);
    return db;
  }));
  assert.equal(interrupted.isOpen, false);
  // Closing rolled back the pending write and released the writer lock.
  const db = new DatabaseSync(file, { timeout: 0 });
  db.exec('BEGIN IMMEDIATE; ROLLBACK');
  assert.equal(db.prepare('SELECT count(*) AS n FROM tracedecay_decisions').get()?.n, 1);
  db.close();
});

test('busy and locked SQLite results are typed as conflicts', async t => {
  for (const errcode of [5, 6, 261, 262, 517]) assert.equal(isHistoryBusy({ errcode }), true, String(errcode));
  for (const error of [{ errcode: 14 }, { errcode: 1 }, null, new Error('x'), { errcode: '5' }]) {
    assert.equal(isHistoryBusy(error), false);
  }
  const file = join(scratch(t), 'history.sqlite');
  seed(file);
  const holder = new DatabaseSync(file);
  holder.exec('BEGIN IMMEDIATE');
  t.onTestFinished(() => holder.close());
  const contender = new DatabaseSync(file, { timeout: 0 });
  t.onTestFinished(() => contender.close());
  assert.throws(() => contender.exec('BEGIN IMMEDIATE'), error => isHistoryBusy(error));
});

test('a rollback journal unlinked during lookup is a retryable conflict', async t => {
  const file = join(scratch(t), 'history.sqlite');
  seed(file);
  const journal = file + '-journal';
  const stat = lstatSync(file, { bigint: true });
  stat.nlink = 0n;
  const original = fs.lstatSync;
  const lookup = rs.spyOn(fs, 'lstatSync').mockImplementation(((path, options) =>
    path === journal ? stat : original(path, options)) as typeof lstatSync);
  syncBuiltinESMExports();
  t.onTestFinished(() => { lookup.mockRestore(); syncBuiltinESMExports(); });
  assert.equal(await reason(openHistoryFile(file, { create: false, write: true })), 'conflict');
});

test('a file swapped for a link after its check is never read or written', async t => {
  const dir = scratch(t);
  const file = join(dir, 'history.sqlite');
  const other = join(dir, 'other.sqlite');
  for (const write of [false, true]) {
    rmSync(file, { force: true });
    rmSync(other, { force: true });
    seed(file);
    seed(other);
    const untouched = statSync(other, { bigint: true });
    const original = fs.lstatSync;
    let swapped = false;
    const lookup = rs.spyOn(fs, 'lstatSync').mockImplementation(((path, options) => {
      const stat = original(path, options);
      if (path === file && !swapped) {
        swapped = true;
        rmSync(file);
        symlinkSync(other, file);
      }
      return stat;
    }) as typeof lstatSync);
    syncBuiltinESMExports();
    try {
      assert.equal(await reason(openHistoryFile(file, { create: false, write })), 'stale', write ? 'write' : 'read');
    } finally {
      lookup.mockRestore();
      syncBuiltinESMExports();
    }
    assert.ok(swapped);
    assert.equal(statSync(other, { bigint: true }).mtimeNs, untouched.mtimeNs);
  }
});

test('a linked rollback journal is refused before probing or changing either file', async t => {
  const dir = scratch(t);
  const file = join(dir, 'history.sqlite');
  const target = join(dir, 'other.sqlite');
  seed(file);
  seed(target);
  symlinkSync(target, file + '-journal');
  const before = [identity(file), identity(target), identity(file + '-journal')];
  for (const write of [false, true]) {
    const error = await run(Effect.flip(openHistoryFile(file, { create: false, write })));
    assert.equal(error.reason, 'incompatible');
    assert.equal(error.diagnostic.format, 'unsupported-journal');
    assert.deepEqual([identity(file), identity(target), identity(file + '-journal')], before);
  }
});
