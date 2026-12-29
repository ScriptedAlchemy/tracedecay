import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, rs, type TestContext } from '@rstest/core';
import type { FileImpactResult } from '../../../../sdks/typescript/src/standalone.d.ts';
import { adoptHistory as adopt, standalone as inspect } from '../../standalone.mjs';
import { createReader } from '../../engine.mjs';
import { checkoutAddon } from '../engineResources.mjs';

assert.ok(adopt && inspect);
const adoptHistory = adopt;
type Inspection = { root: string; path: string; symbol?: string; history?: string; note?: string; signal?: AbortSignal };
const standalone: (input: Inspection) => Promise<FileImpactResult> = inspect;
type Ready = Extract<FileImpactResult['analysis'], { state: 'ready' }>;

const options = test.skipIf(!existsSync(checkoutAddon()));

async function repository(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'tracedecay-source-'));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', root], { env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null' } });
  await writeFile(join(root, 'lib.rs'), 'pub fn target() {}\npub fn caller() { target(); }\n#[test]\nfn reaching() { caller(); }');
  return root;
}

options('standalone reads and saves cited evidence across an edit and deletion', async t => {
  const root = await repository(t);
  const query = { root, path: 'lib.rs', symbol: 'target', history: join(root, 'decisions.sqlite') };
  assert.deepEqual((await standalone(query)).decisions, []);
  assert.equal(existsSync(query.history), false);
  const saved = await standalone({ ...query, note: 'Keep the public function' });
  if (process.platform !== 'win32') assert.equal((await stat(query.history)).mode & 0o777, 0o600);
  assert.equal(saved.analysis.state, 'ready');
  assert.deepEqual(saved.analysis.callers.map(item => item.name), ['caller']);
  assert.deepEqual(saved.analysis.tests.map(item => item.name), ['reaching']);
  assert.equal(saved.decisions[0]?.source, 'matching');
  assert.equal(saved.decisions[0]?.threadId, null);
  await writeFile(join(root, 'lib.rs'), 'pub fn target() {}');
  const changed = await standalone(query);
  assert.equal(changed.decisions[0]?.source, 'changed');
  assert.equal(changed.decisions[0]?.note, 'Keep the public function');
  assert.equal(changed.analysis.state, 'ready');
  assert.deepEqual(changed.analysis.callers, []);
  await rm(join(root, 'lib.rs'));
  const deleted = await standalone(query);
  assert.equal(deleted.analysis.state, 'missing');
  assert.equal(deleted.decisions[0]?.source, 'unavailable');
});

options('a competing history writer refuses decisions and adoption without advancing the revision', async t => {
  const root = await repository(t);
  const query = { root, path: 'lib.rs', history: join(root, 'decisions.sqlite') };
  const saved = await standalone({ ...query, note: 'Original decision' });
  const writer = new DatabaseSync(query.history);
  const conflict = { _tag: 'FeatureProjectStorageError', reason: 'conflict' };
  try {
    writer.exec('BEGIN IMMEDIATE');
    assert.deepEqual((await standalone(query)).decisions, saved.decisions);
    await assert.rejects(standalone({ ...query, note: 'Refused decision' }), conflict);
    await assert.rejects(adoptHistory(query), conflict);
  } finally {
    writer.close();
  }
  const next = await standalone({ ...query, note: 'Retry after release' });
  assert.equal(next.projectRevision, saved.projectRevision + 1);
  assert.deepEqual(next.decisions.map(item => item.note), ['Retry after release', 'Original decision']);
});

options('shared SQLite history isolates projects and rejects misfiled citations', async t => {
  const root = await repository(t);
  const other = await repository(t);
  const query = { root, path: 'lib.rs', history: join(root, 'decisions.sqlite') };
  const first = await standalone({ ...query, note: 'Original decision' });
  const second = await standalone({ ...query, root: other, note: 'Independent decision' });
  assert.equal(second.projectRevision, 1);
  assert.equal(first.analysis.state, 'ready');
  assert.equal(second.analysis.state, 'ready');
  assert.equal(second.analysis.digest, first.analysis.digest);
  assert.deepEqual(second.decisions.map(item => item.note), ['Independent decision']);
  assert.deepEqual((await standalone(query)).decisions, first.decisions);

  const db = new DatabaseSync(query.history);
  try {
    const update = db.prepare('UPDATE tracedecay_decisions SET record=? WHERE project=?');
    const row = db.prepare("SELECT project FROM tracedecay_decisions WHERE json_extract(record, '$.note')=?")
      .get('Original decision');
    assert.equal(typeof row?.project, 'string');
    const project = row!.project as string;
    const { source, ...record } = first.decisions[0]!;
    for (const invalid of [
      JSON.stringify({ ...record, path: 'other.rs' }), JSON.stringify({ ...record, revision: 2 }), '{',
    ]) {
      assert.equal(update.run(invalid, project).changes, 1);
      await assert.rejects(standalone(query), { _tag: 'FeatureProjectStorageError', reason: 'invalid-record' });
    }
    assert.deepEqual((await standalone({ ...query, root: other })).decisions, second.decisions);
  } finally {
    db.close();
  }
});

options('path-only main history requires explicit adoption and keeps the original revision', async t => {
  const root = await repository(t);
  const query = { root, path: 'lib.rs', history: join(root, 'decisions.sqlite') };
  const saved = await standalone({ ...query, note: 'Keep this decision' });
  const db = new DatabaseSync(query.history);
  try {
    assert.equal(saved.analysis.state, 'ready');
    db.prepare('UPDATE tracedecay_decisions SET project=?').run(saved.analysis.worktree);
  } finally {
    db.close();
  }
  await assert.rejects(standalone(query), { _tag: 'FeatureProjectStorageError', reason: 'incompatible' });
  assert.deepEqual(await adoptHistory(query), { moved: 1, projectRevision: 1 });
  assert.deepEqual(await adoptHistory(query), { moved: 0, projectRevision: 1 });
  assert.deepEqual((await standalone(query)).decisions, saved.decisions);
});

options('a path retains its four newest notes and the current project revision across reopen', async t => {
  const root = await repository(t);
  const query = { root, path: 'lib.rs', history: join(root, 'decisions.sqlite') };
  for (let i = 1; i <= 5; i++) await standalone({ ...query, note: 'Note ' + i });
  const other = { ...query, path: 'other.rs' };
  await writeFile(join(root, other.path), 'pub fn other() {}');
  const empty = await standalone(other);
  assert.equal(empty.projectRevision, 5);
  assert.deepEqual(empty.decisions, []);
  const saved = await standalone({ ...other, note: 'Different path' });
  assert.equal(saved.more, false);
  assert.equal(saved.decisions[0]?.revision, 6);
  const reopened = await standalone(query);
  assert.equal(reopened.projectRevision, 6);
  assert.equal(reopened.more, true);
  assert.deepEqual(reopened.decisions.map(item => item.note), ['Note 5', 'Note 4', 'Note 3', 'Note 2']);
});

options('retained reads reject other repositories, traversal and symlinks, and release on close', async t => {
  const root = await repository(t);
  const other = await repository(t);
  const reader = createReader({ projectId: 'fixture', workspaceRoot: root }, checkoutAddon());
  t.onTestFinished(() => reader.close());
  const input = { path: 'lib.rs' };
  assert.equal((await reader.query(other, input)).state, 'unavailable');
  assert.equal((await reader.query(null, { path: '../lib.rs' })).state, 'invalid-path');
  await symlink(join(other, 'lib.rs'), join(root, 'alias.rs'));
  assert.equal((await reader.query(null, { path: 'alias.rs' })).state, 'missing');
  await writeFile(join(root, 'notes.txt'), 'Saved notes');
  await writeFile(join(root, '.gitignore'), 'ignored.txt');
  await writeFile(join(root, 'ignored.txt'), 'Private');
  for (const [path, state] of [['notes.txt', 'unindexed'], ['ignored.txt', 'missing'], ['absent.txt', 'missing']] as const) {
    assert.equal((await reader.query(null, { path })).state, state, path);
  }
  const initial = await reader.query(null, input);
  const warm = await reader.query(null, input);
  assert.equal(initial.reused, false);
  assert.equal(warm.reused, true);
  assert.equal(warm.generation, initial.generation);
  await writeFile(join(root, 'lib.rs'), 'pub fn target() {}');
  assert.equal((await reader.query(null, input)).reused, false);
  reader.close();
  await assert.rejects(reader.query(null, input), { name: 'AbortError' });
});

test('standalone cancellation before inspection leaves no history file', async t => {
  const root = await repository(t);
  const history = join(root, 'decisions.sqlite');
  const query = { root, path: 'lib.rs', history };
  await assert.rejects(standalone({ ...query, note: 'Cancelled', signal: AbortSignal.abort() }),
    { name: 'AbortError' });
  assert.equal(existsSync(history), false);
});

test('interrupting an inspection closes its open history before retry', async t => {
  const root = await repository(t);
  const query = { root, path: 'lib.rs', history: join(root, 'decisions.sqlite') };
  const controller = new AbortController();
  const exec = DatabaseSync.prototype.exec;
  let connection: DatabaseSync | undefined;
  const initialize = rs.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql) {
    exec.call(this, sql);
    connection = this;
    queueMicrotask(() => controller.abort());
  });
  await assert.rejects(standalone({ ...query, note: 'Cancelled', signal: controller.signal }), /interrupt/i);
  assert.equal(connection?.isOpen, false);
  initialize.mockRestore();
  const report = await standalone(query);
  assert.deepEqual(report.decisions, []);
  assert.equal(report.projectRevision, 0);
});

test('cancelling adoption closes its transaction before retry', async t => {
  const root = await repository(t);
  const query = { root, path: 'lib.rs', history: join(root, 'decisions.sqlite') };
  await writeFile(query.history, '', { mode: 0o600 });
  const fixture = new DatabaseSync(query.history);
  fixture.exec('CREATE TABLE tracedecay_decisions (project TEXT, revision INTEGER, path TEXT, record TEXT)');
  fixture.close();
  const controller = new AbortController();
  const exec = DatabaseSync.prototype.exec;
  let connection: DatabaseSync | undefined;
  const begin = rs.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql) {
    exec.call(this, sql);
    if (sql !== 'BEGIN IMMEDIATE') return;
    assert.equal(this.isTransaction, true);
    connection = this;
    controller.abort();
  });
  await assert.rejects(adoptHistory({ ...query, signal: controller.signal }), { name: 'AbortError' });
  assert.equal(connection?.isOpen, false);
  begin.mockRestore();
  assert.deepEqual(await adoptHistory(query), { moved: 0, projectRevision: 0 });
});

test('standalone impact and history adoption refuse an unavailable checkout before opening history', async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'tracedecay-unavailable-'));
  t.onTestFinished(() => rm(scratch, { recursive: true, force: true }));
  const history = join(scratch, 'decisions.sqlite');
  const unavailable = { _tag: 'FeatureProjectStorageError', reason: 'unavailable' };
  for (const root of [join(scratch, 'removed-checkout'), scratch]) {
    await assert.rejects(standalone({ root, path: 'lib.rs', history, note: 'Do not write' }), unavailable);
    await assert.rejects(adoptHistory({ root, history }), unavailable);
    assert.equal(existsSync(history), false);
  }
});

test('standalone impact reports unavailable when it cannot open history', async t => {
  const root = await repository(t);
  const history = join(root, 'missing-directory', 'decisions.sqlite');
  await assert.rejects(standalone({ root, path: 'lib.rs', history }),
    { _tag: 'FeatureProjectStorageError', reason: 'unavailable' });
  assert.equal(existsSync(history), false);
});

test('decisions and adoption refuse corrupt or insecure storage without changing it', async t => {
  const root = await repository(t);
  const history = join(root, 'decisions.sqlite');
  const query = { root, path: 'lib.rs', history };
  const content = Buffer.from('not a SQLite database');
  await writeFile(history, content, { mode: 0o600 });
  await assert.rejects(standalone(query), { reason: 'unavailable' });
  await assert.rejects(adoptHistory(query), { reason: 'unavailable' });
  if (process.platform !== 'win32') {
    await chmod(history, 0o644);
    await assert.rejects(standalone(query), { reason: 'denied' });
    await assert.rejects(standalone({ ...query, note: 'Refused' }), { reason: 'denied' });
    await assert.rejects(adoptHistory(query), { reason: 'denied' });
    assert.equal((await stat(history)).mode & 0o777, 0o644);
  }
  assert.deepEqual(await readFile(history), content);
});

options('the native reader switches only between worktrees of the same repository', async t => {
  const root = await repository(t);
  const git = (...args: string[]) => execFileSync('git', args, {
    cwd: root, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
  git('add', 'lib.rs');
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
  const checkout = await mkdtemp(join(tmpdir(), 'tracedecay-worktree-'));
  t.onTestFinished(() => rm(checkout, { recursive: true, force: true }));
  git('worktree', 'add', '--quiet', '--detach', checkout);
  const reader = createReader({ workspaceRoot: root, projectId: 'fixture' }, checkoutAddon());
  t.onTestFinished(() => reader.close());
  const input = { path: 'lib.rs', symbol: 'target' };
  const main = await reader.query(null, input);
  await writeFile(join(checkout, input.path), 'pub fn target() {}');
  const other = await reader.query(checkout, input);
  assert.equal(other.state, 'ready');
  assert.equal(main.head, other.head);
  assert.notEqual(main.worktree, other.worktree);
  assert.notEqual(main.digest, other.digest);
  assert.deepEqual(other.callers, []);
  const returned: Ready = await reader.query(null, input);
  assert.equal(returned.reused, true);
  assert.equal(returned.generation, main.generation);
  assert.equal(returned.digest, main.digest);
  assert.deepEqual(returned.callers.map(row => row.name), ['caller']);
  await writeFile(join(root, input.path), 'pub fn target() {}\npub fn new_caller() { target(); }');
  const edited: Ready = await reader.query(null, input);
  assert.equal(edited.reused, false);
  assert.notEqual(edited.generation, main.generation);
  assert.deepEqual(edited.callers.map(row => row.name), ['new_caller']);
  const warmOther = await reader.query(checkout, input);
  assert.equal(warmOther.reused, true);
  assert.equal(warmOther.generation, other.generation);
  assert.equal(warmOther.digest, other.digest);
  assert.deepEqual(warmOther.callers, []);
  assert.equal((await reader.query(null, input)).reused, true);
});


options('linked worktrees share decisions without claiming each other’s files, even after removal', async t => {
  const root = await repository(t);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root,
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  git('add', 'lib.rs');
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
  const directory = await mkdtemp(join(tmpdir(), 'tracedecay-shared-'));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const linked = join(directory, 'linked checkout');
  git('worktree', 'add', '-q', '-b', 'topic', linked);
  const query = { root, path: 'lib.rs', history: join(directory, 'decisions.sqlite') };
  await assert.rejects(adoptHistory({ root: linked, history: query.history }),
    { _tag: 'FeatureProjectStorageError', reason: 'unavailable' });
  assert.equal(existsSync(query.history), false);
  const first = await standalone({ ...query, note: 'Main decision' });
  const second = await standalone({ ...query, root: linked, note: 'Topic decision' });
  assert.equal(second.projectRevision, 2);
  assert.equal(first.analysis.state, 'ready');
  assert.equal(second.analysis.state, 'ready');
  assert.equal(second.analysis.digest, first.analysis.digest);
  assert.notEqual(second.analysis.worktree, first.analysis.worktree);
  assert.deepEqual(second.decisions[1], { ...first.decisions[0], source: 'other-worktree' });
  const db = new DatabaseSync(query.history);
  try {
    // The earlier standalone writer used each checkout as a separate project starting at 1.
    const { source, ...old } = second.decisions[0]!;
    const prior = JSON.stringify({ ...old, revision: 1, note: 'Previously independent' });
    db.prepare('INSERT INTO tracedecay_decisions VALUES (?,1,?,?)').run(old.worktree, query.path, prior);
    await assert.rejects(standalone({ ...query, root: linked, note: 'Do not overwrite' }),
      { _tag: 'FeatureProjectStorageError', reason: 'incompatible' });
    const adopt = () => adoptHistory({ root: linked, history: query.history });
    const existing = db.prepare('SELECT * FROM tracedecay_decisions ORDER BY project, revision');
    db.prepare('INSERT INTO tracedecay_decisions VALUES (?,2,?,?)').run(old.worktree, 'mismatch.rs', prior);
    const malformed = existing.all();
    await assert.rejects(adopt(), { _tag: 'FeatureProjectStorageError', reason: 'invalid-record' });
    assert.deepEqual(existing.all(), malformed);
    db.prepare('UPDATE tracedecay_decisions SET path=?, record=? WHERE project=? AND revision=2')
      .run(query.path, JSON.stringify({ ...old, revision: 2, note: 'Second note' }), old.worktree);
    const valid = existing.all();
    const trigger = `TRIGGER interrupt_move BEFORE UPDATE ON tracedecay_decisions WHEN old.revision=2
      BEGIN SELECT RAISE(ABORT, 'interrupted'); END`;
    db.exec('CREATE ' + trigger);
    await assert.rejects(adopt(), error =>
      error instanceof Error && 'reason' in error && error.reason === 'incompatible' &&
      'diagnostic' in error && (error.diagnostic as { format?: string } | undefined)?.format === 'foreign-schema');
    db.exec('DROP TRIGGER interrupt_move');
    assert.deepEqual(existing.all(), valid);
    // A persistent trigger makes this a foreign store. Inject the SQLite
    // failure on the adopting connection after the schema check instead.
    const exec = DatabaseSync.prototype.exec;
    let armed = false;
    const fault = rs.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql) {
      exec.call(this, sql);
      if (sql === 'BEGIN IMMEDIATE') {
        exec.call(this, 'CREATE TEMP ' + trigger);
        armed = true;
      }
    });
    try {
      await assert.rejects(adopt(), { reason: 'unavailable' });
      assert.equal(armed, true);
      assert.deepEqual(existing.all(), valid);
    } finally {
      fault.mockRestore();
    }
    assert.deepEqual(await adopt(), { moved: 2, projectRevision: 4 });
    assert.deepEqual(await adopt(), { moved: 0, projectRevision: 4 });
    const fromTopic = await standalone({ ...query, root: linked });
    assert.equal(fromTopic.decisions[0]?.source, 'matching');
    assert.equal(fromTopic.decisions[1]?.authoredAt, old.authoredAt);
  } finally {
    db.close();
  }
  git('worktree', 'remove', linked);
  git('branch', '-d', 'topic');
  const reopened = await standalone(query);
  assert.deepEqual(reopened.decisions, [
    { ...second.decisions[0], revision: 4, checkoutRevision: 2, note: 'Second note', source: 'other-worktree' },
    { ...second.decisions[0], revision: 3, checkoutRevision: 1, note: 'Previously independent', source: 'other-worktree' },
    { ...second.decisions[0], source: 'other-worktree' }, first.decisions[0],
  ]);
  assert.equal(reopened.projectRevision, 4);
  const unrelated = await standalone({ ...query, root: await repository(t) });
  assert.deepEqual(unrelated.decisions, []);
});

test('an edit to a caller during indexing invalidates the impact snapshot', async t => {
  const root = await repository(t);
  await writeFile(join(root, 'use.rs'), 'pub fn caller() { target(); }');
  const adapter = join(root, 'test-engine.cjs');
  await writeFile(adapter, `
    exports.CodeEngine = class {
      declarationNames() { throw new Error('The impact path must use its own reader'); }
      selectProjectCodeV1() { throw new Error('The impact path must use its own reader'); }
      indexRetained() { throw new Error('A cold query cannot reuse indexed files'); }
      async index() {
        require('node:fs').writeFileSync(__dirname + '/use.rs', 'pub fn caller() {}');
        return { coverage: { notRead: [] } };
      }
      async impact() { return { sourceDigest: 'initial', symbols: [], callers: [], tests: [] }; }
      cancel() {}
      close() {}
    };
  `);
  const reader = createReader({ workspaceRoot: root, projectId: 'fixture' }, adapter);
  t.onTestFinished(() => reader.close());
  const report = await reader.query(null, { path: 'lib.rs' });
  assert.equal(report.state, 'changed');
});
