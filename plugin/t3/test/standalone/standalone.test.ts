import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, rs, type TestContext } from '@rstest/core';
import type { FileImpactResult } from '../../../../sdks/typescript/src/standalone.d.ts';
import { standalone as inspect } from '../../standalone.ts';
import { createReader } from '../../engine.ts';
import { analysis, readyAnalysis } from '../code/replies.ts';
import { checkoutAddon } from '../engineResources.mjs';

assert.ok(inspect);
type Inspection = { root: string; path: string; symbol?: string; history?: string; note?: string; signal?: AbortSignal };
const standalone = inspect as unknown as (input: Inspection) => Promise<FileImpactResult>;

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

options('a competing history writer refuses decisions without advancing the revision', async t => {
  const root = await repository(t);
  const query = { root, path: 'lib.rs', history: join(root, 'decisions.sqlite') };
  const saved = await standalone({ ...query, note: 'Original decision' });
  const writer = new DatabaseSync(query.history);
  const conflict = { _tag: 'FeatureProjectStorageError', reason: 'conflict' };
  try {
    writer.exec('BEGIN IMMEDIATE');
    assert.deepEqual((await standalone(query)).decisions, saved.decisions);
    await assert.rejects(standalone({ ...query, note: 'Refused decision' }), conflict);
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

options('a path-only history is refused and left unchanged', async t => {
  const root = await repository(t);
  const query = { root, path: 'lib.rs', history: join(root, 'decisions.sqlite') };
  const saved = await standalone({ ...query, note: 'Keep this decision' });
  const db = new DatabaseSync(query.history);
  try {
    assert.equal(saved.analysis.state, 'ready');
    db.prepare('UPDATE tracedecay_decisions SET project=?').run(saved.analysis.worktree);
    const rows = db.prepare('SELECT * FROM tracedecay_decisions');
    const before = rows.all();
    for (const note of [undefined, 'Do not overwrite'])
      await assert.rejects(standalone({ ...query, ...(note && { note }) }),
        { _tag: 'FeatureProjectStorageError', reason: 'incompatible' });
    assert.deepEqual(rows.all(), before);
  } finally {
    db.close();
  }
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
  assert.equal(analysis(await reader.query(other, input)).state, 'unavailable');
  assert.equal(analysis(await reader.query(null, { path: '../lib.rs' })).state, 'invalid-path');
  await symlink(join(other, 'lib.rs'), join(root, 'alias.rs'));
  assert.equal(analysis(await reader.query(null, { path: 'alias.rs' })).state, 'missing');
  await writeFile(join(root, 'notes.txt'), 'Saved notes');
  await writeFile(join(root, '.gitignore'), 'ignored.txt');
  await writeFile(join(root, 'ignored.txt'), 'Private');
  for (const [path, state] of [['notes.txt', 'unindexed'], ['ignored.txt', 'missing'], ['absent.txt', 'missing']] as const) {
    assert.equal(analysis(await reader.query(null, { path })).state, state, path);
  }
  const initial = readyAnalysis(await reader.query(null, input));
  const warm = readyAnalysis(await reader.query(null, input));
  assert.equal(initial.reused, false);
  assert.equal(warm.reused, true);
  assert.equal(warm.generation, initial.generation);
  await writeFile(join(root, 'lib.rs'), 'pub fn target() {}');
  assert.equal(readyAnalysis(await reader.query(null, input)).reused, false);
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

test('standalone impact refuses an unavailable checkout before opening history', async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'tracedecay-unavailable-'));
  t.onTestFinished(() => rm(scratch, { recursive: true, force: true }));
  const history = join(scratch, 'decisions.sqlite');
  const unavailable = { _tag: 'FeatureProjectStorageError', reason: 'unavailable' };
  for (const root of [join(scratch, 'removed-checkout'), scratch]) {
    await assert.rejects(standalone({ root, path: 'lib.rs', history, note: 'Do not write' }), unavailable);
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

test('decisions refuse corrupt or insecure storage without changing it', async t => {
  const root = await repository(t);
  const history = join(root, 'decisions.sqlite');
  const query = { root, path: 'lib.rs', history };
  const content = Buffer.from('not a SQLite database');
  await writeFile(history, content, { mode: 0o600 });
  await assert.rejects(standalone(query), { reason: 'unavailable' });
  if (process.platform !== 'win32') {
    await chmod(history, 0o644);
    await assert.rejects(standalone(query), { reason: 'denied' });
    await assert.rejects(standalone({ ...query, note: 'Refused' }), { reason: 'denied' });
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
  const main = readyAnalysis(await reader.query(null, input));
  await writeFile(join(checkout, input.path), 'pub fn target() {}');
  const other = readyAnalysis(await reader.query(checkout, input));
  assert.equal(other.state, 'ready');
  assert.equal(main.head, other.head);
  assert.notEqual(main.worktree, other.worktree);
  assert.notEqual(main.digest, other.digest);
  assert.deepEqual(other.callers, []);
  const returned = readyAnalysis(await reader.query(null, input));
  assert.equal(returned.reused, true);
  assert.equal(returned.generation, main.generation);
  assert.equal(returned.digest, main.digest);
  assert.deepEqual(returned.callers.map(row => row.name), ['caller']);
  await writeFile(join(root, input.path), 'pub fn target() {}\npub fn new_caller() { target(); }');
  const edited = readyAnalysis(await reader.query(null, input));
  assert.equal(edited.reused, false);
  assert.notEqual(edited.generation, main.generation);
  assert.deepEqual(edited.callers.map(row => row.name), ['new_caller']);
  const warmOther = readyAnalysis(await reader.query(checkout, input));
  assert.equal(warmOther.reused, true);
  assert.equal(warmOther.generation, other.generation);
  assert.equal(warmOther.digest, other.digest);
  assert.deepEqual(warmOther.callers, []);
  assert.equal(readyAnalysis(await reader.query(null, input)).reused, true);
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
    // Development builds used each checkout as a separate project starting at 1.
    const { source, ...old } = second.decisions[0]!;
    const prior = JSON.stringify({ ...old, revision: 1, note: 'Previously independent' });
    db.prepare('INSERT INTO tracedecay_decisions VALUES (?,1,?,?)').run(old.worktree, query.path, prior);
    await assert.rejects(standalone({ ...query, root: linked, note: 'Do not overwrite' }),
      { _tag: 'FeatureProjectStorageError', reason: 'incompatible' });
    db.prepare('DELETE FROM tracedecay_decisions WHERE project=?').run(old.worktree);
    const fromTopic = await standalone({ ...query, root: linked });
    assert.equal(fromTopic.decisions[0]?.source, 'matching');
    assert.deepEqual(fromTopic.decisions, second.decisions);
  } finally {
    db.close();
  }
  git('worktree', 'remove', linked);
  git('branch', '-d', 'topic');
  const reopened = await standalone(query);
  assert.deepEqual(reopened.decisions, [
    { ...second.decisions[0], source: 'other-worktree' }, first.decisions[0],
  ]);
  assert.equal(reopened.projectRevision, 2);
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
      async index() { require('node:fs').writeFileSync(__dirname + '/use.rs', 'pub fn caller() {}'); return { coverage: {} }; }
      async impact() { return { sourceDigest: 'initial', symbols: [], callers: [], tests: [] }; }
      cancel() {}
      close() {}
    };
  `);
  const reader = createReader({ workspaceRoot: root, projectId: 'fixture' }, adapter);
  t.onTestFinished(() => reader.close());
  const report = analysis(await reader.query(null, { path: 'lib.rs' }));
  assert.equal(report.state, 'changed');
});
