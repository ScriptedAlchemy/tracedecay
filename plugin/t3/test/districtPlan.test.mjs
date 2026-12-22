import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createReader } from '../engine.mjs';

test('Git streets use one census across locate, paging, nested folders and edits', async t => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'td-geography-')));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = join(temp, 'checkout');
  await mkdir(root);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=fixture', '-c',
    'user.email=test@example.invalid', ...args], { cwd: root, env: {
    PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  } });
  git('init', '-q', '-b', 'main');
  for (const folder of ['a', 'b']) {
    await mkdir(join(root, folder));
    for (let i = 0; i < 16; i++) await writeFile(join(root, folder, i + '.txt'), 'tracked');
  }
  git('add', '.');
  git('commit', '-qm', 'two streets');
  // Surveys require no index and must not invoke either engine method.
  const adapter = join(temp, 'unused.cjs');
  await writeFile(adapter, 'exports.CodeEngine = class { selectProjectCodeV1(){throw Error()} indexRetained(){throw Error()} }');
  let reader = createReader({ workspaceRoot: root }, adapter);
  t.after(() => reader.close());
  const page = (directory, offset = 0, extra = {}) => reader.query(null,
    { survey: { environmentId: 'local', directory, offset, branches: false, ...extra } });
  const rootPage = await page('');
  const first = await page('a');
  const next = await page('a', 12);
  const other = await page('b');
  const lots = [rootPage, first, next, other].flatMap(r => r.entries.map(e => e.parcel));
  assert.ok(lots.every(Number.isSafeInteger));
  assert.equal(new Set(lots).size, 30);
  const target = next.entries[0];
  assert.deepEqual((await page('a', 0, { locate: target.path })).entries, [{ ...target, ordinal: 12 }, ...next.entries.slice(1)]);
  await writeFile(join(root, target.path), 'edited');
  const edited = (await page('a', 12)).entries[0];
  assert.equal(edited.changed, 1);
  assert.equal(edited.parcel, target.parcel);
  const retained = new Map([...rootPage.entries, ...first.entries, ...next.entries, ...other.entries]
    .map(({ path, parcel }) => [path, parcel]));
  const verify = async () => {
    const current = new Map();
    for (const directory of ['', 'a', 'b']) {
      for (let offset = 0; ; offset += 12) {
        const { entries, total } = await page(directory, offset);
        for (const { path, parcel } of entries) current.set(path, parcel);
        if (offset + entries.length >= total) break;
      }
    }
    for (const [path, parcel] of retained) assert.equal(current.get(path), parcel, path);
    assert.equal(new Set(current.values()).size, current.size);
    return current;
  };
  await writeFile(join(root, 'a', 'new.txt'), 'untracked');
  const addition = (await page('a', 12)).entries.find(e => e.path === 'a/new.txt');
  assert.ok(Number.isSafeInteger(addition.parcel));
  assert.ok(!(await page('', 0, { search: 'new.txt' })).entries.some(e => 'parcel' in e));
  retained.set(addition.path, addition.parcel);
  git('add', 'a/new.txt');
  git('commit', '-qm', 'add one file');
  await mkdir(join(root, '0-earlier'));
  await writeFile(join(root, '0-earlier/index.ts'), 'earlier owner');
  for (let i = 0; i < 96; i++) await writeFile(join(root, 'a', '00-' + i), 'growth');
  const grown = await verify();
  git('add', '.');
  git('commit', '-qm', 'new district and expanded estate');
  assert.deepEqual(await verify(), grown);
  git('mv', 'a/0.txt', 'a/renamed.txt');
  git('rm', '-q', 'b/0.txt');
  retained.delete('a/0.txt');
  retained.delete('b/0.txt');
  const moved = await verify();
  assert.ok(!moved.has('a/0.txt') && !moved.has('b/0.txt'));
  assert.notEqual(moved.get('a/renamed.txt'), grown.get('a/0.txt'));
  git('commit', '-qm', 'move and remove');
  reader.close();
  reader = createReader({ workspaceRoot: root }, adapter);
  assert.deepEqual(await verify(), moved);
  for (let i = 0; i < 17; i++) {
    await writeFile(join(root, '0-earlier/index.ts'), 'revision ' + i);
    git('commit', '-qam', 'content ' + i);
  }
  assert.deepEqual(await verify(), moved);
  reader.close();
  reader = createReader({ workspaceRoot: root }, adapter);
  assert.deepEqual(await verify(), moved);
  await writeFile(join(root, 'a', '00-latest'), 'another arrival');
  const later = await verify();
  for (const [path, parcel] of moved) assert.equal(later.get(path), parcel, path);
});

test('files that leave a checkout return to their own lots, with and without a restart', async t => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'td-returning-')));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = join(temp, 'checkout'), linked = join(temp, 'linked'), directory = join(temp, 'cache');
  await mkdir(root);
  await mkdir(directory);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', ...args],
    { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  const write = async (folder, letter, count = 5) => {
    await mkdir(join(root, folder), { recursive: true });
    for (let i = 0; i < count; i++) await writeFile(join(root, folder, letter + i + '.txt'), folder + letter);
  };
  const commit = message => { git('add', '.'); git('commit', '-qm', message); };
  const adapter = join(temp, 'unused.cjs');
  await writeFile(adapter, 'exports.CodeEngine = class { selectProjectCodeV1(){throw Error()} indexRetained(){throw Error()} }');
  // The cache that T3 gives a project worker.
  const open = workspaceRoot => createReader({ workspaceRoot }, adapter, undefined, undefined, { retention: 'derived', directory });
  let reader = open(root);
  t.after(() => reader.close());
  const seen = new Map();
  /** Every door, which must stand where this checkout ever showed it. */
  const look = async (from = reader, known = seen) => {
    const pending = [''], found = new Map();
    for (const folder of pending) for (let offset = 0, total = 1; offset < total; offset += 12) {
      const page = await from.query(null, { survey: { environmentId: 'local', directory: folder, offset, branches: false } });
      assert.ok(page.entries, JSON.stringify(page));
      total = page.total;
      for (const { path, parcel, folder } of page.entries) {
        found.set(path, parcel);
        if (folder) pending.push(path);
      }
    }
    for (const [path, parcel] of found) {
      if (known.has(path)) assert.equal(parcel, known.get(path), path);
      known.set(path, parcel);
    }
    assert.equal(new Set(known.values()).size, known.size, 'a new file took a reserved lot');
    return found;
  };
  const restart = async () => {
    await reader.close();
    reader = open(root);
  };

  git('init', '-q', '-b', 'main');
  await write('src', 'm');
  commit('start');
  const start = git('rev-parse', 'HEAD').trim();
  await write('src', 'n');
  await write('docs', 'a');
  commit('main');
  const main = await look();
  git('switch', '-qc', 'topic', start);
  await write('src', 'b', 9);
  await write('topic', 'a', 14);
  commit('topic');
  for (const restarted of [false, true]) {
    if (restarted) await restart();
    await look();
    git('switch', '-q', 'main');
    if (restarted) await restart();
    assert.deepEqual(await look(), main);
    await write('src', 'stashed');
    await look();
    git('stash', '-qu');
    await look();
    await write('src', 'c' + Number(restarted));
    await look();
    git('stash', 'pop', '-q');
    await look();
    git('clean', '-qfd');
    git('checkout', '-q', start);
    await look();
    git('switch', '-q', 'topic');
  }
  git('rebase', '-q', 'main');
  const rebased = await look();
  assert.ok(rebased.has('src/n0.txt') && rebased.has('topic/a0.txt'));

  // A survey that fails, then one that lists part of the files.
  const index = join(root, '.git/index'), saved = await readFile(index);
  await writeFile(index, 'damaged');
  await assert.rejects(reader.query(null, { survey: { environmentId: 'local', directory: '', offset: 0, branches: false } }));
  await rm(index);
  git('read-tree', start);
  await rm(join(root, 'topic'), { recursive: true });
  await restart();
  await look();
  await writeFile(index, saved);
  git('checkout', '-q', '.');
  assert.deepEqual(await look(), rebased);

  // A linked worktree is a checkout of its own. What it shows never touches this one.
  git('worktree', 'add', '-q', linked, 'main');
  const other = open(linked);
  t.after(() => other.close());
  const own = new Map(), elsewhere = await look(other, own);
  assert.ok(!elsewhere.has('topic'));
  await writeFile(join(linked, 'src', 'aa.txt'), '');
  await look(other, own);
  await restart();
  assert.deepEqual(await look(), rebased);
});
