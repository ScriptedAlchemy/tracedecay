import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createReader } from '../engine.mjs';
import { landName } from '../src/core/districtCache.mjs';

/** Where an entry stands: a file on its lot, a folder at the row of its entrance. */
const place = ({ parcel, entrance }) => parcel ?? 'row ' + entrance.row;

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
  await writeFile(adapter, 'exports.CodeEngine = class { declarationNames(){throw Error()} selectProjectCodeV1(){throw Error()} indexRetained(){throw Error()} }');
  let reader = createReader({ workspaceRoot: root }, adapter);
  t.after(() => reader.close());
  const page = (directory, offset = 0, extra = {}) => reader.query(null,
    { survey: { environmentId: 'local', directory, offset, branches: false, ...extra } });
  const rootPage = await page('');
  const first = await page('a');
  const next = await page('a', 12);
  const other = await page('b');
  const lots = [first, next, other].flatMap(r => r.entries.map(e => e.parcel));
  assert.ok(lots.every(Number.isSafeInteger));
  assert.equal(new Set(lots).size, 28);
  // A folder has an entrance instead of a lot, and says so on its own page too.
  assert.deepEqual(rootPage.entries.map(({ path, folder, entrance }) => [path, folder, entrance.path]), [['a', true, 'a'], ['b', true, 'b']]);
  assert.ok(rootPage.entries.every(entry => !('parcel' in entry)));
  assert.deepEqual(first.entrance, rootPage.entries[0].entrance);
  assert.deepEqual([first.neighbourhood.begins, first.neighbourhood.files, first.neighbourhood.next], [['a'], 16, rootPage.entries[1].entrance]);
  const target = next.entries[0];
  assert.deepEqual((await page('a', 0, { locate: target.path })).entries, [{ ...target, ordinal: 12 }, ...next.entries.slice(1)]);
  await writeFile(join(root, target.path), 'edited');
  const edited = (await page('a', 12)).entries[0];
  assert.equal(edited.changed, 1);
  assert.equal(edited.parcel, target.parcel);
  const retained = new Map([...rootPage.entries, ...first.entries, ...next.entries, ...other.entries]
    .map(entry => [entry.path, place(entry)]));
  const verify = async () => {
    const current = new Map();
    for (const directory of ['', 'a', 'b']) {
      for (let offset = 0; ; offset += 12) {
        const { entries, total } = await page(directory, offset);
        for (const entry of entries) current.set(entry.path, place(entry));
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
  await writeFile(adapter, 'exports.CodeEngine = class { declarationNames(){throw Error()} selectProjectCodeV1(){throw Error()} indexRetained(){throw Error()} }');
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
      for (const entry of page.entries) {
        found.set(entry.path, place(entry));
        if (entry.folder) pending.push(entry.path);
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

test('a saved street keeps its order and pages every entry once as the folder changes', async t => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'td-saved-street-')));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = join(temp, 'checkout'), directory = join(temp, 'cache'), adapter = join(temp, 'unused.cjs');
  await mkdir(root);
  await mkdir(directory);
  await writeFile(adapter, 'exports.CodeEngine = class { declarationNames(){throw Error()} selectProjectCodeV1(){throw Error()} indexRetained(){throw Error()} }');
  const git = (...args) => execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', ...args],
    { cwd: root, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  const add = async path => {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), path);
  };
  git('init', '-q', '-b', 'main');
  // More than a page of files and more than a page of folders, so pages end among both.
  for (let i = 0; i < 15; i++) {
    await add('m' + i + '.ts');
    await add('n' + i + '/index.ts');
  }
  git('add', '.');
  git('commit', '-qm', 'start');
  let reader;
  t.after(() => reader?.close());
  /** The whole street after a restart, following its continuations and again by offset. */
  const read = async () => {
    await reader?.close();
    reader = createReader({ workspaceRoot: root }, adapter, undefined, undefined, { retention: 'derived', directory });
    const survey = extra => reader.query(null, { survey: { environmentId: 'local', directory: '', offset: 0, branches: false, ...extra } });
    const followed = [], stepped = [], revisions = new Set();
    let total;
    for (let next = { offset: 0, continuation: null }; next;) {
      const { offset, continuation } = next;
      const page = await survey({ offset, standalone: { continuation } });
      assert.ok(page.entries, JSON.stringify(page));
      followed.push(...page.entries);
      ({ next, total } = page);
    }
    for (let offset = 0; offset < total; offset += 12) {
      const page = await survey({ offset });
      stepped.push(...page.entries);
      revisions.add(page.directoryRevision);
    }
    const paths = followed.map(entry => entry.path);
    assert.deepEqual(stepped.map(entry => entry.path), paths);
    assert.equal(revisions.size, 1);
    assert.equal(paths.length, total);
    assert.equal(new Set(paths).size, total);
    const folders = followed.map(entry => entry.folder);
    assert.ok(!folders.slice(folders.indexOf(true)).includes(false), 'own files come before folders');
    // A page is a stretch of street, so doors and gates are listed as they stand. The square's door numbers carry its size above the lot.
    for (const row of [followed.filter(entry => !entry.folder).map(entry => entry.parcel % 2 ** 40),
      followed.filter(entry => entry.folder).map(entry => entry.entrance.row)])
      assert.deepEqual(row, row.toSorted((a, b) => a - b));
    return paths;
  };
  const saved = await read();
  assert.equal(saved.length, 30);
  assert.equal(saved.filter(path => path.endsWith('.ts')).length, 15);
  // Names that sort first, and enough of them to outgrow the street, never move what was saved.
  for (let i = 0; i < 20; i++) await add('a' + i + '.ts');
  for (const folder of ['a-first', 'z-last']) await add(folder + '/index.ts');
  // One amended commit leaves no history to plan the old doors from. Only the saved map knows them.
  git('add', '.');
  git('commit', '-q', '--amend', '-m', 'start again');
  const grown = await read();
  assert.equal(grown.length, 52);
  assert.deepEqual(grown.filter(path => saved.includes(path)), saved);
  // What leaves and comes back stands where it stood.
  const gone = [saved[1], saved[13], saved[16]];
  for (const path of gone) await rm(join(root, path), { recursive: true });
  assert.deepEqual(await read(), grown.filter(path => !gone.includes(path)));
  git('checkout', '-q', '.');
  assert.deepEqual(await read(), grown);
});

test('repositories inside a checkout or a plain folder get a gate of their own, never a building', async t => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'td-nested-')));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid',
    '-c', 'protocol.file.allow=always', ...args], { cwd, env, stdio: ['ignore', 'pipe', 'ignore'] });
  const repository = async (path, name) => {
    await mkdir(path, { recursive: true });
    git(path, 'init', '-q', '-b', 'main');
    await writeFile(join(path, name), 'x');
    git(path, 'add', '.');
    git(path, 'commit', '-qm', 'start');
  };
  const adapter = join(temp, 'unused.cjs');
  await writeFile(adapter, 'exports.CodeEngine = class { declarationNames(){throw Error()} selectProjectCodeV1(){throw Error()} indexRetained(){throw Error()} }');
  await repository(join(temp, 'library'), 'lib.ts');
  const root = join(temp, 'several');
  await repository(join(root, 'one'), 'one.ts');
  await repository(join(root, 'two'), 'two.ts');
  await mkdir(join(root, 'notes'));
  await writeFile(join(root, 'plan.md'), 'x');
  const page = async (workspaceRoot, directory = '', extra = {}) => {
    const reader = createReader({ workspaceRoot }, adapter);
    try {
      return await reader.query(null, { survey: { environmentId: 'local', directory, offset: 0, branches: false, ...extra } });
    } finally { await reader.close(); }
  };
  // Three repositories side by side without one of their own. Files come first.
  const several = await page(root);
  assert.equal(several.source, 'workspace');
  assert.deepEqual(several.entries.map(({ path, folder, repository }) => [path, folder, !!repository]),
    [['plan.md', false, false], ['notes', true, false], ['one', true, true], ['two', true, true]]);

  const one = join(root, 'one');
  git(one, 'submodule', '--quiet', 'add', join(temp, 'library'), 'vendor/library');
  git(one, 'commit', '-qam', 'submodule');
  const vendor = await page(one, 'vendor');
  const [entry] = vendor.entries;
  assert.deepEqual([entry.path, entry.folder, entry.repository, entry.files], ['vendor/library', true, true, 0]);
  // It keeps a lot on its parent's street, where its gate stands, and can be found there.
  assert.ok(Number.isSafeInteger(entry.parcel));
  assert.equal((await page(one, 'vendor', { locate: 'vendor/library' })).entries[0].path, 'vendor/library');
});

test('a map from an earlier build is planned once more, without an error', async t => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'td-old-map-')));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = join(temp, 'checkout'), directory = join(temp, 'cache'), adapter = join(temp, 'unused.cjs');
  await mkdir(join(root, 'src'), { recursive: true });
  await mkdir(directory);
  await writeFile(adapter, 'exports.CodeEngine = class { declarationNames(){throw Error()} selectProjectCodeV1(){throw Error()} indexRetained(){throw Error()} }');
  await writeFile(join(root, 'src', 'a.ts'), 'x');
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  const read = async () => {
    const reader = createReader({ workspaceRoot: root }, adapter, undefined, undefined, { retention: 'derived', directory });
    try {
      return await reader.query(null, { survey: { environmentId: 'local', directory: 'src', offset: 0, branches: false } });
    } finally { await reader.close(); }
  };
  const digest = value => createHash('sha256').update(value).digest('hex');
  const fresh = await read();
  const file = join(directory, 'bramblewick-land-v4.json');
  const [[checkout]] = JSON.parse(await readFile(file, 'utf8'));
  const id = landName(checkout);
  // The layout development builds saved: folders on lots, and no hills.
  const text = JSON.stringify([9, [[id('src'), 40], [id('src/a.ts'), 77]], [[id(''), { row: 3, limit: 4, end: [1, 0], land: [3, 9] }]],
    { gone: [], closed: [], freed: [], peak: 2 }]);
  const old = JSON.stringify([[checkout, digest(checkout + text), text]]);
  await writeFile(join(directory, 'bramblewick-land-v3.json'), old);
  await writeFile(file, old);
  const planned = await read();
  assert.equal(planned.partial, false);
  assert.deepEqual(planned.entries.map(place), fresh.entries.map(place));
  await assert.rejects(readFile(join(directory, 'bramblewick-land-v3.json')), { code: 'ENOENT' });
  assert.deepEqual((await read()).entries.map(place), fresh.entries.map(place));
});
