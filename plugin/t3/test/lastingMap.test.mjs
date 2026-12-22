import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { districtSurvey, parcelLand } from '../../../dashboard/scripts/bramblewick-index/districts.mjs';
import { createWorker } from '../engine.mjs';
import { changesTo, nameIn, openMap, packMap, placeOn, stampOf, unpackMap } from '../src/core/lastingMap.mjs';
import { memberKey } from '../src/core/repositoryMark.mjs';
import { mapNotice, noteMap } from '../src/mapNotice.ts';
import { mapHost, noRecords } from './mapHost.mjs';

const require = createRequire(import.meta.url);
const digest = value => createHash('sha256').update(value).digest('hex');
const doors = survey => new Map(survey.parcels);
const assertKept = (before, after) => { for (const [path, lot] of before) if (after.has(path)) assert.equal(after.get(path), lot, path); };
const files = (folder, count, from = 0) => Array.from({ length: count }, (_, i) => `${folder}/f${i + from}.ts`);
const refusal = reason => error => error.reason === reason;
/** The same head with other fields, stamped as the release that wrote them would. */
const restamped = ({ stamp, ...head }, change) => {
  const body = { ...head, ...change };
  return { ...body, stamp: stampOf(body) };
};

test('fields of a later release survive every save, and its formats are never opened', () => {
  const first = placeOn(undefined, files('src', 700), { salt: 's', home: 'h', member: '' }).map;
  const packed = JSON.parse(packMap(first));
  const [part] = packed.files, [lane] = packed.streets;
  // A later release adds a field everywhere the format allows one.
  const later = structuredClone(packed.parts[part]), street = structuredClone(packed.parts[lane]);
  const [name, lot] = Object.entries(later.files)[0], [road] = Object.keys(street.streets);
  later.files[name] = [lot, 0, 'painted'];
  later.note = 'part';
  street.streets[road].lamps = 4;
  const { parts, ...head } = packed;
  const moved = new Map([[part, later], [lane, street]].map(([old, value]) => [old, [stampOf(value), value]]));
  const swap = stamps => stamps.map(stamp => moved.get(stamp)?.[0] ?? stamp);
  const saved = JSON.stringify({ ...restamped(head, { files: swap(head.files), streets: swap(head.streets), season: { kind: 'autumn' } }),
    parts: { ...parts, ...Object.fromEntries(moved.values()) } });
  const read = unpackMap(saved);
  // Grow far enough to split the parts and to touch that street.
  const { map, survey } = placeOn(read, files('src', 1500), {});
  assertKept(doors(placeOn(first, files('src', 700), {}).survey), doors(survey));
  const again = JSON.parse(packMap(map));
  assert.ok(again.files.length > packed.files.length);
  assert.deepEqual(again.season, { kind: 'autumn' });
  assert.deepEqual(unpackMap(packMap(map)).files.get(name), [lot, 0, 'painted']);
  assert.ok(Object.values(again.parts).some(value => value.note === 'part'));
  assert.ok(Object.values(again.parts).some(value => value.streets?.[road]?.lamps === 4));

  for (const change of [{ format: 2 }, { layout: 2 }])
    assert.throws(() => unpackMap(JSON.stringify({ ...restamped(head, change), parts })), refusal('newer'), JSON.stringify(change));
  for (const broken of [{ ...packed, next: packed.next + 1 }, { ...packed, parts: {} }, { ...packed, format: 'x' }])
    assert.throws(() => unpackMap(JSON.stringify(broken)), refusal('damaged'));
  // Two files on one lot cannot be told apart, so such a map is not extended.
  const doubled = structuredClone(packed.parts[part]), [a, b] = Object.keys(doubled.files);
  doubled.files[b] = doubled.files[a];
  const stamp = stampOf(doubled);
  assert.throws(() => openMap(restamped(head, { files: head.files.map(other => other === part ? stamp : other) }),
    other => other === stamp ? doubled : parts[other]), refusal('damaged'));
  assert.ok(!saved.includes('src') && !saved.includes('.ts'), 'the map holds no path');
});

test('an edit writes a few small parts, and a checkout that shows less writes nothing', () => {
  const paths = files('a', 3000).concat(files('b', 3000));
  const { map } = placeOn(undefined, paths, { salt: 's', home: 'h', member: '' });
  for (const [, value] of changesTo(map).puts) assert.ok(JSON.stringify(value).length < 65_000);
  assert.equal(placeOn(map, paths.slice(500), {}).map, map);
  const { map: next } = placeOn(map, [...paths, 'a/new.ts'], {});
  const { puts, drops, base } = changesTo(next, map);
  assert.equal(base, map.stamp);
  assert.ok(puts.length <= 2 && drops.length <= 2, `${puts.length} parts`);
});

test('worktrees of this repository keep one map through its real history', t => {
  const root = join(import.meta.dirname, '../../..');
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 2 ** 28, stdio: ['ignore', 'pipe', 'ignore'] });
  let commits = [];
  try { commits = git('rev-list', '--first-parent', '--max-count=400', 'HEAD').trim().split('\n').reverse(); } catch { /* An unpacked archive has no history. */ }
  if (commits.length < 50) return t.skip('This checkout was cloned without its history.');
  const list = commit => git('ls-tree', '-r', '--name-only', '-z', commit).split('\0').filter(Boolean);
  const at = [0, .5, .8, 1].map(part => list(commits[Math.round(part * (commits.length - 1))]));
  let { map, survey } = placeOn(undefined, at[0], { salt: 's', home: 'h', member: '' });
  const seen = doors(survey);
  const visit = paths => {
    ({ map, survey } = placeOn(unpackMap(packMap(map)), paths, {}));
    assertKept(seen, survey.parcels);
    for (const [path, lot] of survey.parcels) seen.set(path, lot);
  };
  // The main checkout moves on while a worktree stays behind with files of its own.
  const own = files('dashboard/src/branch', 30);
  for (const paths of [at[1], [...at[0], ...own], at[2], [...at[1], ...own, 'plugin/only-here.ts'], at[3], [...at[3], ...own]]) visit(paths);
  const slots = [...map.files].map(([, entry]) => parcelLand([entry].flat()[0]).slot);
  assert.equal(new Set(slots).size, slots.length, 'two files share a lot');
  // Planning each checkout alone is what moved them.
  const alone = districtSurvey(at[3], { key: nameIn('s') });
  assert.ok([...alone.parcels].some(([path, lot]) => seen.get(path) !== lot));
});

test('the panel says why places are not kept until they are', () => {
  const say = answer => { noteMap('scope', answer); return mapNotice.get('scope'); };
  assert.match(say({ ok: true, value: { unkept: 'storage' } }), /could not save new places/);
  // A read that failed for another reason says nothing about the map.
  assert.match(say({ ok: false, pluginError: { reason: 'unavailable' } }), /could not save/);
  assert.match(say({ ok: false, pluginError: { reason: 'incompatible' } }), /Update TraceDecay/);
  assert.equal(say({ ok: true, value: {} }), undefined);
});

/** Repositories on disk, and T3 with a project worker over storage that outlives it. */
async function world(t) {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'td-lasting-')));
  t.after(() => rm(temp, { recursive: true, force: true, maxRetries: 3 }));
  const adapter = join(temp, 'unused.cjs');
  await writeFile(adapter, 'exports.CodeEngine = class { selectProjectCodeV1(){throw Error()} indexRetained(){throw Error()} }');
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  const add = async (root, paths) => {
    for (const path of paths) {
      await mkdir(join(root, path, '..'), { recursive: true });
      await writeFile(join(root, path), path);
    }
  };
  const commit = (root, message = 'more') => { git(root, 'add', '.'); git(root, 'commit', '-qm', message); };
  const repository = async (name, paths) => {
    const root = join(temp, name);
    await mkdir(root);
    git(root, 'init', '-q', '-b', 'main');
    await add(root, paths);
    commit(root);
    return root;
  };
  let launches = 0;
  /** A new process. Without a directory it gets an empty cache, as after a worker update. */
  const launch = async (root, records, { directory, ...options } = {}) => {
    if (!directory) await mkdir(directory = join(temp, 'cache-' + ++launches));
    const reader = createWorker({ workspaceRoot: root, projectId: 'p' }, require(adapter), undefined, { retention: 'derived', directory });
    const host = mapHost(records, directory, options);
    let open = true;
    const close = async () => { if (open) { open = false; await host.close(); await reader.close(); } };
    t.after(close);
    const page = (survey = {}, target) => host.page(reader, survey, target);
    /** The lot of every file directly inside `folder`. */
    const lots = async (folder = 'src', target) => {
      const found = new Map();
      for (let offset = 0, total = 1; offset < total; offset += 12) {
        const answer = await page({ directory: folder, offset }, target);
        total = answer.total;
        for (const { path, parcel } of answer.entries) if (parcel !== undefined) found.set(path, parcel);
        if (answer.unkept) found.unkept = answer.unkept;
      }
      return found;
    };
    return { page, lots, close, directory, reader };
  };
  return { temp, git, add, commit, repository, launch };
}

test('worker updates, more worktrees than the cache held, and a merge move nothing', async t => {
  const { temp, git, add, commit, repository, launch } = await world(t);
  const root = await repository('one', files('src', 9)), records = noRecords();
  let t3 = await launch(root, records);
  const before = await t3.lots();
  assert.equal(before.size, 9);
  await t3.close();

  // Every branch adds a file that sorts first, and one name that all of them use.
  const trees = [];
  for (let i = 0; i < 9; i++) {
    const path = join(temp, 'tree-' + i);
    git(root, 'worktree', 'add', '-q', '-b', 'b' + i, path);
    await add(path, [`src/a${i}.ts`, 'src/shared.ts']);
    trees.push(path);
  }
  // T3 clears the cache whenever the list of checkouts or the worker's version changes.
  t3 = await launch(root, records);
  const own = new Set();
  let shared;
  for (const [i, worktree] of trees.entries()) {
    const lots = await t3.lots('src', { worktree });
    assertKept(before, lots);
    own.add(lots.get(`src/a${i}.ts`));
    shared ??= lots.get('src/shared.ts');
    assert.equal(lots.get('src/shared.ts'), shared);
  }
  assert.equal(new Set([...own, shared, ...before.values()]).size, 9 + 1 + 9, 'a file of one worktree took a lot of another');
  const branch = await t3.lots('src', { worktree: trees[8] });
  commit(trees[8]);
  git(root, 'merge', '-q', '--no-edit', 'b8');
  assert.deepEqual(await t3.lots(), branch);
  await t3.close();
  t3 = await launch(root, records);
  assert.deepEqual(await t3.lots(), branch);
  // Nothing in storage names a file.
  const stored = JSON.stringify([...records.rows]);
  assert.ok(!stored.includes('src') && !stored.includes('shared') && !stored.includes(temp));
  // Reading again saves nothing.
  const { revision } = records;
  await t3.lots('src', { worktree: trees[0] });
  assert.equal(records.revision, revision);
});

test('two servers on one data folder and two readers at once never share or lose a lot', async t => {
  const { temp, git, add, repository, launch } = await world(t);
  const root = await repository('one', files('src', 5)), other = join(temp, 'two'), records = noRecords();
  git(root, 'worktree', 'add', '-q', '-b', 'topic', other);
  const directory = join(temp, 'cache');
  await mkdir(directory);
  // Both servers also share the cache folder.
  const [left, right] = await Promise.all([launch(root, records, { directory }), launch(root, records, { directory })]);
  const everything = new Map();
  for (let round = 0; round < 3; round++) {
    await add(root, files('src/x' + round, 3).concat(`src/left${round}.ts`));
    await add(other, files('src/y' + round, 3).concat(`src/right${round}.ts`));
    const [a, b] = await Promise.all([left.lots(), right.lots('src', { worktree: other })]);
    for (const found of [a, b]) {
      assertKept(everything, found);
      for (const [path, lot] of found) everything.set(path, lot);
    }
    assert.equal(new Set(everything.values()).size, everything.size, 'two files got one lot');
  }
  const later = await launch(root, records);
  assertKept(everything, await later.lots());
  assertKept(everything, await later.lots('src', { worktree: other }));
});

test('a save that stops half way leaves the map that was there, and its remains are removed', async t => {
  const { add, repository, launch } = await world(t);
  const root = await repository('one', files('src', 4)), records = noRecords();
  let t3 = await launch(root, records);
  const before = await t3.lots();
  await t3.close();
  const saved = new Map(records.rows);
  // Enough folders for a map of several commits. The process dies after the first one.
  await add(root, Array.from({ length: 2500 }, (_, i) => `lib/d${i}/a.ts`));
  let commits = 0;
  t3 = await launch(root, records, { before: () => commits++ ? 'undeclared' : undefined });
  await assert.rejects(t3.lots());
  await t3.close();
  assert.equal(commits, 2);
  assert.ok(records.rows.size > saved.size, 'part of the new map was written');
  for (const [key, value] of saved) assert.deepEqual(records.rows.get(key), value, key);
  t3 = await launch(root, records);
  assertKept(before, await t3.lots());
  await t3.close();
  await (await launch(root, records)).lots();
  const head = records.rows.get('map:place');
  assert.deepEqual([...records.rows.keys()].filter(key => !key.startsWith('map:')).sort(),
    [...new Set([...head.files, ...head.streets])].map(stamp => 'part:place:' + stamp).sort());
});

test('full storage opens the world, says so and keeps the saved map', async t => {
  const { add, repository, launch } = await world(t);
  const root = await repository('one', files('src', 4)), records = noRecords();
  let full = false;
  const t3 = await launch(root, records, { before: () => full ? 'storage' : undefined });
  const before = await t3.lots();
  assert.equal(before.unkept, undefined);
  full = true;
  const { revision } = records;
  assert.equal((await t3.lots()).unkept, undefined, 'saved doors are kept, so there is nothing to report');
  await add(root, ['src/a.ts']);
  const shown = await t3.lots();
  assert.equal(shown.unkept, 'storage');
  assertKept(before, shown);
  assert.equal(records.revision, revision);
  // The doors shown meanwhile are saved as soon as there is room.
  full = false;
  t.mock.method(Date, 'now', (now => () => now() + 60_000)(Date.now));
  const after = await t3.lots();
  assert.equal(after.get('src/a.ts'), shown.get('src/a.ts'));
  await t3.close();
  t.mock.restoreAll();
  const again = await (await launch(root, records)).lots();
  assert.deepEqual([...again], [...after]);
  assert.equal(again.unkept, undefined);
});

test('a map of a later release is refused unchanged, and opens again after the upgrade', async t => {
  const { add, repository, launch } = await world(t);
  const root = await repository('one', files('src', 4)), records = noRecords();
  let t3 = await launch(root, records);
  const before = await t3.lots();
  await t3.close();
  await add(root, ['src/a.ts']);
  const head = records.rows.get('map:place');
  for (const change of [{ format: 2 }, { layout: 2 }]) {
    records.rows.set('map:place', restamped(head, change));
    const stored = JSON.stringify([...records.rows]);
    t3 = await launch(root, records);
    await assert.rejects(t3.page({ directory: 'src' }), error => error.reason === 'incompatible');
    // A search shows no doors, so it still answers.
    assert.equal((await t3.page({ search: 'a.ts' })).total, 1);
    await t3.close();
    assert.equal(JSON.stringify([...records.rows]), stored);
  }
  records.rows.set('map:place', head);
  assertKept(before, await (await launch(root, records)).lots());
  // A damaged map opens on temporary places and stays as it is.
  records.rows.set('map:place', { ...head, next: head.next + 1 });
  const stored = JSON.stringify([...records.rows]);
  assert.equal((await (await launch(root, records)).lots()).unkept, 'damaged');
  assert.equal(JSON.stringify([...records.rows]), stored);
});

test('maps of development builds come over once: the project checkout first, then worktrees in Git order', async t => {
  const { temp, git, repository, launch } = await world(t);
  const root = await repository('one', files('src', 6)), linked = join(temp, 'linked');
  git(root, 'worktree', 'add', '-q', '-b', 'topic', linked);
  const { queryCheckout } = await import('../src/core/standaloneIdentity.ts');
  const { runPromise } = await import('effect/Effect');
  /** The row a development build saved for one checkout, planned in the order that its files arrived. */
  const row = async (path, batches) => {
    const { checkoutId } = await runPromise(queryCheckout(path));
    const checkout = digest(JSON.stringify(['local', 'p', checkoutId])), id = name => digest(checkout + name);
    let survey;
    for (const paths of batches) survey = districtSurvey(paths, { previous: survey, key: id });
    const { parcels, streets, gone, closed, freed, peak, hills, next } = survey;
    // They named the gate that a folder of folders shares `via`.
    const lane = ({ gate, ...street }) => street.row === undefined ? { ...street, via: gate } : { ...street, gate };
    const text = JSON.stringify(['folders-are-neighbourhoods', next, [...parcels].map(([a, b]) => [id(a), b]),
      [...streets].map(([a, b]) => [id(a), lane(b)]), { gone: [...gone], closed: [...closed].map(([a, b]) => [a, lane(b)]), freed, peak, hills }]);
    return { row: [checkout, digest(checkout + text), text], parcels };
  };
  const names = files('src', 6);
  const main = await row(root, [names.toReversed().slice(0, 2).concat('src/gone.ts'), names]);
  const tree = await row(linked, [names.slice(3), names]);
  assert.notDeepEqual([...main.parcels], [...tree.parcels]);
  const bring = async rows => {
    const directory = await mkdtemp(join(temp, 'old-')), records = noRecords();
    await writeFile(join(directory, 'bramblewick-land-v4.json'), JSON.stringify(rows));
    const t3 = await launch(root, records, { directory });
    // The worktree asks first. Which checkout is opened never decides.
    const found = await t3.lots('src', { worktree: linked });
    assert.deepEqual(await t3.lots(), found);
    await t3.close();
    assert.deepEqual(await (await launch(root, records)).lots(), found);
    return { found, records };
  };
  const sorted = map => [...map].sort();
  const both = await bring([tree.row, main.row]);
  assert.deepEqual(sorted(both.found), sorted(main.parcels));
  assert.equal(both.records.rows.get('map:place').brought.others, 1);
  assert.equal(both.records.rows.get('map:place').turn, 1, 'the lot of a departed file came along');
  const lanes = [...both.records.rows].flatMap(([key, { streets }]) => key.startsWith('part:') ? Object.values(streets ?? {}) : []);
  assert.equal(lanes.length, 2);
  for (const lane of lanes) assert.ok(lane.gate === 0 && !('via' in lane), 'a folder kept its gate');
  assert.deepEqual(sorted((await bring([tree.row])).found), sorted(tree.parcels));
  // The layout before that one gave folders houses. Its files are planned once more.
  const text = JSON.stringify([9, [], [], {}]), checkout = main.row[0];
  assert.equal((await bring([[checkout, digest(checkout + text), text]])).found.size, 6);
});

test('repositories of one project keep maps of their own, also after one leaves and returns', async t => {
  const { temp, git, add, repository, launch } = await world(t);
  const paths = files('src', 5), records = noRecords();
  const root = await repository('main', paths), inner = await repository('inner', paths);
  const maps = () => [...records.rows.keys()].filter(key => key.startsWith('map:'));
  await add(inner, ['src/0.ts']);
  let t3 = await launch(root, records);
  const main = await t3.lots();
  const first = await t3.lots('src', { member: 'repository', root: inner });
  // The same paths in another repository. Neither adds to the other's map.
  await add(root, ['src/00.ts']);
  const grown = await t3.lots();
  assertKept(main, grown);
  assert.deepEqual(await t3.lots('src', { member: 'repository', root: inner }), first);
  assert.deepEqual(maps(), ['map:place', 'map:place/' + memberKey(root, inner)]);
  // A thread selects the repository without naming the member, and gets the same map in its own worktree.
  const tree = join(temp, 'inner-tree');
  git(inner, 'worktree', 'add', '-q', '-b', 'topic', tree);
  await add(tree, ['src/topic.ts']);
  assertKept(first, await t3.lots('src', { member: null, root: tree }));
  assert.equal(maps().length, 2);
  await t3.close();

  // It leaves the project. Another one joins with the same paths.
  await rename(inner, join(temp, 'away'));
  t3 = await launch(root, records);
  assert.deepEqual(await t3.lots(), grown);
  const joined = await repository('joined', paths);
  await t3.lots('src', { member: 'repository', root: joined });
  await t3.close();
  // It comes back, first by the same move and then as a fresh clone at its path.
  await rename(join(temp, 'away'), inner);
  t3 = await launch(root, records);
  assert.deepEqual(await t3.lots('src', { member: 'repository', root: inner }), first);
  await t3.close();
  const copy = join(temp, 'copy');
  git(temp, 'clone', '-q', inner, copy);
  await rm(inner, { recursive: true });
  await rename(copy, inner);
  t3 = await launch(root, records);
  assertKept(first, await t3.lots('src', { member: 'repository', root: inner }));
  assert.deepEqual(await t3.lots(), grown);
  // A thread can meet a repository before the project lists it. The member then adopts that map.
  const early = await repository('early', paths);
  const seen = await t3.lots('src', { member: null, root: early });
  assert.deepEqual(await t3.lots('src', { member: 'repository', root: early }), seen);
  assert.equal(maps().length, 4);
  assert.deepEqual((await readdir(t3.directory)).filter(name => name.startsWith('map-changes')), []);
});

test('a repository keeps its map when the project moves, and another one at its place gets its own', async t => {
  const { temp, git, add, commit, repository, launch } = await world(t);
  const paths = files('src', 5), records = noRecords(), member = 'repository';
  const maps = () => [...records.rows.keys()].filter(key => key.startsWith('map:')).length;
  let root = await repository('main', paths), inner = join(root, 'inner');
  await rename(await repository('inner', paths), inner);
  await add(inner, ['src/0.ts']);
  let t3 = await launch(root, records);
  const main = await t3.lots(), first = await t3.lots('src', { member, root: inner });
  await t3.close();

  await rename(root, join(temp, 'moved'));
  [root, inner] = [join(temp, 'moved'), join(temp, 'moved/inner')];
  t3 = await launch(root, records);
  assert.deepEqual(await t3.lots(), main);
  assert.deepEqual(await t3.lots('src', { member, root: inner }), first);
  await t3.close();
  // A copy on another disk is another folder with the same history.
  await cp(root, join(temp, 'copied'), { recursive: true });
  t3 = await launch(join(temp, 'copied'), records);
  assert.deepEqual(await t3.lots(), main);
  assert.deepEqual(await t3.lots('src', { member, root: join(temp, 'copied/inner') }), first);
  await t3.close();
  assert.equal(maps(), 2);

  // Another repository stands there for a while. Its files of the same names say nothing about the first ones.
  await rename(inner, join(temp, 'away'));
  await rename(await repository('stranger', ['src/z.ts', ...paths]), inner);
  git(inner, 'commit', '-q', '--amend', '-m', 'a history of its own');
  t3 = await launch(root, records);
  const saved = new Map(records.rows);
  const other = await t3.lots('src', { member, root: inner });
  assert.equal(maps(), 3);
  for (const [key, value] of saved) assert.deepEqual(records.rows.get(key), value, key);
  assert.deepEqual(await t3.lots('src', { member, root: inner }), other);
  await t3.close();
  await rename(inner, join(temp, 'stranger'));
  await rename(join(temp, 'away'), inner);
  t3 = await launch(root, records);
  assert.deepEqual(await t3.lots('src', { member, root: inner }), first);
  assert.equal(maps(), 3);
  await t3.close();

  // The project's own folder never loses its map, also when its history starts over.
  // A running worker stays with the repository it started on, so this is a new one.
  await rm(join(root, '.git'), { recursive: true });
  git(root, 'init', '-q', '-b', 'main');
  commit(root, 'again');
  t3 = await launch(root, records);
  assertKept(main, await t3.lots());
  assert.equal(maps(), 3);
});
