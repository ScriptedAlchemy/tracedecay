import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, cp, mkdir, mkdtemp, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test, rs, type TestContext } from '@rstest/core';
import { districtSurvey, type DistrictStreet, type DistrictSurvey } from '../../../../dashboard/scripts/bramblewick-index/districts.mjs';
import { createWorker } from '../../engine.mjs';
import * as mapApi from '../../src/core/lastingMap.mjs';
import type { Survey } from '../../src/core/survey.ts';
import type { FeatureProjectStorageCommit, FeatureProjectStorageError } from '@t3tools/plugin-api/feature-project-storage';
import { memberKey } from '../../src/core/repositoryMark.mjs';
import { mapNotice, readingMap } from '../../src/mapNotice.ts';
import { changesFile, writeJson } from '../../src/core/mapFiles.ts';
import { headsIn, mapHost, noRecords } from '../mapHost.mjs';

afterEach(() => { rs.restoreAllMocks(); });

type MapHead = mapApi.LastingMap['head'] & {
  stamp: string; salt: string; next: number; peak: number; turn: number;
  files: string[]; streets: string[]; ground: string[];
  checkout: { commits: string[]; clone?: number };
};
type Lot = number | [number, number, ...unknown[]];
type Lots = ReadonlyMap<string, number>;
type MapPart = {
  files: Record<string, Lot>;
  streets: Record<string, DistrictStreet & { lamps?: number }>;
  ground: Record<string, { puddles?: number }>;
  note?: string;
};
type MapSnapshot = mapApi.LastingMap & { head: MapHead; files: ReadonlyMap<string, Lot> };
type PackedMap = MapHead & { parts: Record<string, MapPart>; season?: unknown };
type Placement = { map: MapSnapshot; survey: DistrictSurvey };
const { changesTo, nameIn, namesOwner, openMap, packMap, partsOf, placeOn, resembles, stampOf, unpackMap } =
  mapApi as typeof mapApi & {
    changesTo(map: MapSnapshot, base?: MapSnapshot): { puts: [string, MapPart][]; drops: string[]; base: string | null };
    nameIn(salt: string): (path: string) => string;
    namesOwner(head: unknown): boolean;
    openMap(head: unknown, part: (stamp: string) => unknown): MapSnapshot;
    placeOn(map: mapApi.LastingMap | undefined, paths: Iterable<string>, options: {
      salt?: string; history?: readonly Iterable<string>[]; held?: (name: string) => boolean;
      owner?: { checkout: { id: string; commits: string[] } };
    }): Placement;
    resembles(map: MapSnapshot, paths: string[]): boolean;
    stampOf(value: unknown): string;
    unpackMap(text: string): MapSnapshot;
  };
type Records = { revision: number; rows: Map<string, unknown> };
type Page = typeof Survey.Type;
type Target = { member?: string | null; worktree?: string | null; root?: string };
type MapHostOptions = {
  directory?: string; projectId?: string; environmentId?: string;
  maps?: typeof import('../../src/savedMaps.ts');
  before?: (commit: FeatureProjectStorageCommit) => FeatureProjectStorageError['reason'] | undefined;
  replied?: (reply: { need?: string }) => void | Promise<void>;
  listed?: () => string[];
};

const require = createRequire(import.meta.url);
const digest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const doors = (survey: Pick<DistrictSurvey, 'parcels'>) => new Map(survey.parcels);
const assertKept = (before: Lots, after: Lots) => { for (const [path, lot] of before) if (after.has(path)) assert.equal(after.get(path), lot, path); };
const files = (folder: string, count: number, from = 0) => Array.from({ length: count }, (_, i) => `${folder}/f${i + from}.ts`);
const refusal = (reason: string) => (error: unknown) =>
  error !== null && typeof error === 'object' && 'reason' in error && error.reason === reason;
/** The only map in storage. */
const only = (records: Records) => {
  const heads = [...headsIn(records)];
  assert.equal(heads.length, 1);
  const [entry] = heads;
  assert.ok(entry);
  return { key: entry[0] as string, head: entry[1] as MapHead };
};
const recordLimit = 65_536;
const largest = (map: MapSnapshot) => Math.max(...[map.head, ...changesTo(map).puts.map(([, value]) => value)].map(value => Buffer.byteLength(JSON.stringify(value))));
/** The same head with other fields, stamped as the release that wrote them would. */
const restamped = ({ stamp, ...head }: { stamp: string; [key: string]: unknown }, change: object) => {
  const body = { ...head, ...change };
  return { ...body, stamp: stampOf(body) };
};

test('fields of a later release survive every save, and its formats are never opened', () => {
  const first = placeOn(undefined, files('src', 700), { salt: 's' }).map;
  const packed: PackedMap = JSON.parse(packMap(first));
  const [part] = packed.files, [lane] = packed.streets, [land] = packed.ground;
  assert.ok(part && lane && land);
  // A later release adds a field everywhere the format allows one.
  const later = structuredClone(packed.parts[part]), street = structuredClone(packed.parts[lane]);
  assert.ok(later && street);
  const [entry] = Object.entries(later.files), [road] = Object.keys(street.streets);
  assert.ok(entry && road);
  const [name, lot] = entry;
  assert.ok(typeof lot === 'number');
  later.files[name] = [lot, 0, 'painted'];
  later.note = 'part';
  const roadRow = street.streets[road];
  assert.ok(roadRow);
  roadRow.lamps = 4;
  const ground = structuredClone(packed.parts[land]);
  assert.ok(ground);
  const [block] = Object.keys(ground.ground);
  assert.ok(block && ground.ground[block]);
  ground.ground[block].puddles = 2;
  const { parts, ...head } = packed;
  const moved = new Map(([[part, later], [lane, street], [land, ground]] as const).map(([old, value]) => [old, [stampOf(value), value]] as const));
  const swap = (stamps: string[]) => stamps.map(stamp => moved.get(stamp)?.[0] ?? stamp);
  const saved = JSON.stringify({ ...restamped(head, { files: swap(head.files), streets: swap(head.streets), ground: swap(head.ground), season: { kind: 'autumn' },
    checkout: { id: 'x', commits: [], clone: 7 } }),
    parts: { ...parts, ...Object.fromEntries(moved.values()) } });
  const read = unpackMap(saved);
  // Grow far enough to split the parts and to touch that street.
  const { map, survey } = placeOn(read, files('src', 4000), {});
  assertKept(doors(placeOn(first, files('src', 700), {}).survey), doors(survey));
  const again: PackedMap = JSON.parse(packMap(map));
  assert.ok(again.files.length > packed.files.length);
  assert.deepEqual(again.season, { kind: 'autumn' });
  assert.deepEqual((unpackMap(packMap(map)) as MapSnapshot).files.get(name), [lot, 0, 'painted']);
  assert.ok(Object.values(again.parts).some(value => value.note === 'part'));
  assert.ok(Object.values(again.parts).some(value => value.streets?.[road]?.lamps === 4));
  assert.ok(Object.values(again.parts).some(value => value.ground?.[block]?.puddles === 2));
  assert.equal(again.checkout.clone, 7);
  // A store may return the fields of an object in another order.
  const backwards = (value: unknown): unknown => Array.isArray(value) ? value.map(backwards) : value && typeof value === 'object'
    ? Object.fromEntries(Object.entries(value).reverse().map(([key, item]) => [key, backwards(item)])) : value;
  assert.equal(unpackMap(JSON.stringify(backwards(again))).stamp, again.stamp);
  assert.equal(placeOn(unpackMap(JSON.stringify(backwards(again))), files('src', 4000), {}).map.stamp, again.stamp);

  for (const change of [{ format: 2 }, { layout: 2 }])
    assert.throws(() => unpackMap(JSON.stringify({ ...restamped(head, change), parts })), refusal('newer'), JSON.stringify(change));
  for (const broken of [{ ...packed, next: packed.next + 1 }, { ...packed, parts: {} }, { ...packed, format: 'x' }])
    assert.throws(() => unpackMap(JSON.stringify(broken)), refusal('damaged'));
  // Two files on one lot cannot be told apart, so such a map is not extended.
  const doubled = structuredClone(packed.parts[part]);
  assert.ok(doubled);
  const [a, b] = Object.keys(doubled.files);
  assert.ok(a && b && doubled.files[a] !== undefined);
  doubled.files[b] = doubled.files[a];
  const stamp = stampOf(doubled);
  assert.throws(() => openMap(restamped(head, { files: head.files.map(other => other === part ? stamp : other) }),
    other => other === stamp ? doubled : parts[other]), refusal('damaged'));
  assert.ok(!saved.includes('src') && !saved.includes('.ts'), 'the map holds no path');
});

test('an edit writes a few small parts, and a checkout that shows less writes nothing', () => {
  const paths = files('a', 3000).concat(files('b', 3000));
  const { map } = placeOn(undefined, paths, { salt: 's' });
  for (const [, value] of changesTo(map).puts) assert.ok(JSON.stringify(value).length < 65_000);
  assert.equal(placeOn(map, paths.slice(500), {}).map, map);
  const { map: next } = placeOn(map, [...paths, 'a/new.ts'], {});
  const { puts, drops, base } = changesTo(next, map);
  assert.equal(base, map.stamp);
  assert.ok(puts.length <= 2 && drops.length <= 2, `${puts.length} parts`);
});

const checkoutRoot = join(import.meta.dirname, '../../../..');
const checkoutGit = (...args: string[]) => execFileSync('git', ['-C', checkoutRoot, ...args],
  { encoding: 'utf8', maxBuffer: 2 ** 28, stdio: ['ignore', 'pipe', 'ignore'] });
let commits: string[] = [];
try { commits = checkoutGit('rev-list', '--first-parent', '--max-count=400', 'HEAD').trim().split('\n').reverse(); }
catch { /* An unpacked archive has no history. */ }

test.skipIf(commits.length < 50)('worktrees of this repository keep one map through its real history', () => {
  const list = (commit: string) => checkoutGit('ls-tree', '-r', '--name-only', '-z', commit).split('\0').filter(Boolean);
  const at = [0, .5, .8, 1].map(part => list(commits[Math.round(part * (commits.length - 1))]!)) as [string[], string[], string[], string[]];
  let { map, survey } = placeOn(undefined, at[0], { salt: 's' });
  const seen = doors(survey);
  const visit = (paths: string[]) => {
    ({ map, survey } = placeOn(unpackMap(packMap(map)), paths, {}));
    assertKept(seen, survey.parcels);
    for (const [path, lot] of survey.parcels) seen.set(path, lot);
  };
  // The main checkout moves on while a worktree stays behind with files of its own.
  const own = files('dashboard/src/branch', 30);
  for (const paths of [at[1], [...at[0], ...own], at[2], [...at[1], ...own, 'plugin/only-here.ts'], at[3], [...at[3], ...own]]) visit(paths);
  const slots = [...map.files].map(([, entry]) => [entry].flat()[0]);
  assert.equal(new Set(slots).size, slots.length, 'two files share a lot');
  // Planning each checkout alone is what moved them.
  const alone = districtSurvey(at[3], { key: nameIn('s') });
  assert.ok([...alone.parcels].some(([path, lot]) => seen.get(path) !== lot));
});

test('the panel says why places are not kept until they are', () => {
  const say = (answer: { ok: true; value: Pick<Page, 'unkept'> } | { ok: false; pluginError: { reason: string } }) => {
    readingMap('scope')(answer as Parameters<ReturnType<typeof readingMap>>[0]);
    return mapNotice.get('scope');
  };
  assert.match(say({ ok: true, value: { unkept: 'storage' } }) ?? '', /could not save new places/);
  // A read that failed for another reason says nothing about the map.
  assert.match(say({ ok: false, pluginError: { reason: 'unavailable' } }) ?? '', /could not save/);
  assert.match(say({ ok: false, pluginError: { reason: 'incompatible' } }) ?? '', /Update TraceDecay/);
  assert.equal(say({ ok: true, value: {} }), undefined);
});

/** Repositories on disk, and T3 with a project worker over storage that outlives it. */
async function world(t: TestContext) {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'td-lasting-')));
  t.onTestFinished(() => rm(temp, { recursive: true, force: true, maxRetries: 3 }));
  const adapter = join(temp, 'unused.cjs');
  await writeFile(adapter, 'exports.CodeEngine = class { declarationNames(){throw Error()} selectProjectCodeV1(){throw Error()} indexRetained(){throw Error()} }');
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  const add = async (root: string, paths: string[]) => {
    for (const path of paths) {
      await mkdir(join(root, path, '..'), { recursive: true });
      await writeFile(join(root, path), path);
    }
  };
  const commit = (root: string, message = 'more') => { git(root, 'add', '.'); git(root, 'commit', '-qm', message); };
  const repository = async (name: string, paths: string[]) => {
    const root = join(temp, name);
    await mkdir(root);
    git(root, 'init', '-q', '-b', 'main');
    await add(root, paths);
    commit(root);
    return root;
  };
  let launches = 0;
  /** A new process. Without a directory it gets an empty cache, as after a worker update. */
  const launch = async (root: string, records: Records, { directory, ...options }: MapHostOptions = {}) => {
    if (!directory) await mkdir(directory = join(temp, 'cache-' + ++launches));
    const reader = createWorker({ workspaceRoot: root, projectId: 'p' }, require(adapter), { retention: 'derived', directory });
    const host = mapHost(records, directory, options as Parameters<typeof mapHost>[2]);
    let open = true;
    const close = async () => { if (open) { open = false; await host.close(); await reader.close(); } };
    t.onTestFinished(close);
    const page = (survey = {}, target?: Target): Promise<Page> => host.page(reader, survey, target as Parameters<typeof host.page>[2]);
    /** The lot of every file directly inside `folder`. */
    const lots = async (folder = 'src', target?: Target) => {
      const found: Map<string, number> & { unkept?: Page['unkept'] } = new Map();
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
  const branch = await t3.lots('src', { worktree: trees[8]! });
  commit(trees[8]!);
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
  await t3.lots('src', { worktree: trees[0]! });
  assert.equal(records.revision, revision);
});

/** The host side of another process. */
const anotherProcess = () => import(new URL('../../src/savedMaps.ts?another', import.meta.url).href) as Promise<typeof import('../../src/savedMaps.ts')>;

test('two servers on one data folder and two readers at once never share or lose a lot', async t => {
  const { temp, git, add, repository, launch } = await world(t);
  const root = await repository('one', files('src', 5)), other = join(temp, 'two'), records = noRecords();
  git(root, 'worktree', 'add', '-q', '-b', 'topic', other);
  const directory = join(temp, 'cache');
  await mkdir(directory);
  // Both servers also share the cache folder.
  const left = await launch(root, records, { directory }), right = await launch(root, records, { directory, maps: await anotherProcess() });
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
  only(records);
});

test('a save that grew from an older map, or from none, never replaces the one another server saved', async t => {
  const { temp, git, add, repository, launch } = await world(t);
  const root = await repository('one', files('src', 5)), other = join(temp, 'two'), records = noRecords();
  git(root, 'worktree', 'add', '-q', '-b', 'topic', other);
  let meanwhile: (() => Promise<void>) | undefined;
  const replied: NonNullable<MapHostOptions['replied']> = async reply => {
    if (reply.need !== 'save' || !meanwhile) return;
    const work = meanwhile;
    meanwhile = undefined;
    await work();
  };
  const left = await launch(root, records, { replied }), right = await launch(root, records, { maps: await anotherProcess() });
  const seen = new Map();
  for (const round of [0, 1]) {
    // Several files, because a name picks its side of the street.
    await add(root, files('src', 6, 100 + 10 * round));
    await add(other, files('src', 6, 200 + 10 * round));
    // The left reader has its longer map ready when the right server saves another one.
    let during: Lots | undefined;
    meanwhile = async () => { during = await right.lots('src', { worktree: other }); };
    const found = await left.lots();
    assert.ok(during);
    only(records);
    for (const lots of [during, found, await right.lots('src', { worktree: other })]) {
      assertKept(seen, lots);
      for (const [path, lot] of lots) seen.set(path, lot);
    }
    assert.equal(new Set(seen.values()).size, seen.size, 'two files got one lot');
  }
});

test('a save that stops at any commit leaves the map that was there, and its remains are removed', async t => {
  const { add, repository, launch } = await world(t);
  const root = await repository('one', files('src', 4)), start = noRecords(), lib = Array.from({ length: 4000 }, (_, i) => `lib/d${i}/a.ts`);
  let t3 = await launch(root, start);
  const before = await t3.lots();
  await t3.close();
  const saved = only(start);
  await add(root, lib);
  let finished = false, stop = 1;
  for (; !finished; stop++) {
    const records = { revision: start.revision, rows: new Map(start.rows) };
    let commits = 0;
    t3 = await launch(root, records, { before: () => ++commits >= stop ? 'undeclared' : undefined });
    finished = await t3.page().then(() => true, () => false);
    await t3.close();
    // Whichever map the head names is whole.
    const { key, head } = only(records), parts = new Map([...records.rows].flatMap(([key, value]) => key.startsWith('part:') ? [[key.split(':')[2], value]] : []));
    openMap(head, stamp => parts.get(stamp));
    if (finished) continue;
    assert.deepEqual([key, head], [saved.key, saved.head]);
    if (stop > 1) assert.ok(records.rows.size > start.rows.size, 'part of the new map was written');
    // The folders are gone when T3 starts again, so nothing completes that save.
    await rename(join(root, 'lib'), join(root, '../lib'));
    t3 = await launch(root, records);
    assertKept(before, await t3.lots());
    await t3.close();
    await rename(join(root, '../lib'), join(root, 'lib'));
    assert.deepEqual([...records.rows].sort(), [...start.rows].sort());
  }
  assert.ok(stop > 4, `a map of several commits, ${stop - 2}`);
});

test('a save that storage cut short leaves nothing behind once a later one is finished', async t => {
  const { add, repository, launch } = await world(t);
  const root = await repository('one', files('src', 4)), records = noRecords();
  const partKeys = () => [...records.rows.keys()].filter(key => key.startsWith('part:')).map(key => key.split(':')[2]).sort();
  let left = Infinity;
  const t3 = await launch(root, records, { before: () => left-- <= 0 ? 'storage' : undefined });
  const before = await t3.lots();
  await add(root, Array.from({ length: 4000 }, (_, i) => `lib/d${i}/a.ts`));
  left = 2;
  assert.equal((await t3.page()).unkept, 'storage');
  assert.ok([...records.rows.keys()].some(key => key.startsWith('writing:')) && partKeys().length > 0);
  // Other files give the next save other parts.
  await rename(join(root, 'lib'), join(root, '../lib'));
  await add(root, Array.from({ length: 4000 }, (_, i) => `other/e${i}/a.ts`));
  left = Infinity;
  const now = Date.now;
  rs.spyOn(Date, 'now').mockImplementation(() => now() + 60_000);
  assert.equal((await t3.page()).unkept, undefined);
  assertKept(before, await t3.lots());
  rs.restoreAllMocks();
  assert.deepEqual(partKeys(), [...partsOf(only(records).head)].sort());
  assert.ok(![...records.rows.keys()].some(key => key.startsWith('writing:')));
});

test('a retried map save removes obsolete parts before returning success', async t => {
  const options = { salt: 'fixture', owner: { checkout: { id: 'checkout', commits: [] } } };
  const paths = files('src', 112_000);
  const base = placeOn(undefined, paths, options).map;
  const next = placeOn(base, paths.filter((_, i) => i % 2 === 0).concat('src/added.ts'), options).map;
  const change = changesTo(next, base);
  const id = 'm'.repeat(24), head = `map:${id}`, mark = `writing:${id}`, prefix = `part:${id}:`;
  const records: Records = { revision: 1, rows: new Map<string, unknown>([
    [head, base.head],
    ...changesTo(base).puts.map(([stamp, value]) => [prefix + stamp, value] as const),
  ]) };
  const directory = await mkdtemp(join(tmpdir(), 'td-map-cleanup-'));
  let published = false, rejected = false;
  const before: NonNullable<MapHostOptions['before']> = commit => {
    if (!rejected && published && commit.changes.some(change => change.type === 'delete' && change.key.startsWith(prefix))) {
      rejected = true;
      return 'storage';
    }
    if (commit.changes.some(change => change.type === 'put' && change.key === head)) published = true;
  };
  const host = mapHost(records, directory, { before } as Parameters<typeof mapHost>[2]);
  t.onTestFinished(async () => { await host.close(); await rm(directory, { recursive: true, force: true }); });
  let askedToSave = false;
  const result = await host.page({
    async query({ input }: { input: { map: { revision: number; unkept?: Page['unkept'] } } }) {
      if (!askedToSave) {
        askedToSave = true;
        await writeJson(directory, changesFile(next.stamp), { id, revision: input.map.revision, ...change });
        return { state: 'map', need: 'save', id, stamp: next.stamp };
      }
      return { unkept: input.map.unkept };
    },
  }, {});

  assert.equal(rejected, true, 'storage rejected a delete after the new head was published');
  assert.equal(result.unkept, undefined);
  const kept = only(records).head;
  assert.deepEqual(kept, next.head);
  openMap(kept, stamp => records.rows.get(prefix + stamp));
  assert.equal(records.rows.has(mark), false);
  assert.deepEqual([...records.rows.keys()].filter(key => key.startsWith(prefix)).sort(),
    partsOf(kept).map(stamp => prefix + stamp).sort());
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
  const now = Date.now;
  rs.spyOn(Date, 'now').mockImplementation(() => now() + 60_000);
  const after = await t3.lots();
  assert.equal(after.get('src/a.ts'), shown.get('src/a.ts'));
  await t3.close();
  rs.restoreAllMocks();
  const again = await (await launch(root, records)).lots();
  assert.deepEqual([...again], [...after]);
  assert.equal(again.unkept, undefined);
});

test('a map that outgrows a record of T3 is shown, not saved, and says so', async t => {
  const { add, repository, launch } = await world(t);
  const root = await repository('one', files('src', 4)), records = noRecords();
  let t3 = await launch(root, records);
  const before = await t3.lots();
  await t3.close();
  const { key, head } = only(records);
  records.rows.set(key, restamped(head, { later: 'x'.repeat(65_000) }));
  const stored = JSON.stringify([...records.rows]);
  await add(root, ['src/a.ts']);
  t3 = await launch(root, records);
  const after = await t3.lots();
  assert.equal(after.unkept, 'limit');
  assertKept(before, after);
  assert.equal(JSON.stringify([...records.rows]), stored);
});

test('a map of a later release is refused unchanged, and opens again after the upgrade', async t => {
  const { add, repository, launch } = await world(t);
  const root = await repository('one', files('src', 4)), records = noRecords();
  let t3 = await launch(root, records);
  const before = await t3.lots();
  await t3.close();
  await add(root, ['src/a.ts']);
  const { key: place, head } = only(records);
  for (const change of [{ format: 2 }, { layout: 2 }]) {
    records.rows.set(place, restamped(head, change));
    const stored = JSON.stringify([...records.rows]);
    t3 = await launch(root, records);
    await assert.rejects(t3.page({ directory: 'src' }), refusal('incompatible'));
    // A search shows no doors, so it still answers.
    assert.equal((await t3.page({ search: 'a.ts' })).total, 1);
    await t3.close();
    assert.equal(JSON.stringify([...records.rows]), stored);
  }
  records.rows.set(place, head);
  assertKept(before, await (await launch(root, records)).lots());
  // A damaged map opens on temporary places and stays as it is.
  records.rows.set(place, { ...head, next: head.next + 1 });
  const stored = JSON.stringify([...records.rows]);
  assert.equal((await (await launch(root, records)).lots()).unkept, 'damaged');
  assert.equal(JSON.stringify([...records.rows]), stored);
});

test('maps of development builds come over once: the project checkout first, then worktrees in Git order', async t => {
  const { temp, git, repository, launch } = await world(t);
  const root = await repository('one', files('src', 6)), linked = join(temp, 'linked');
  git(root, 'worktree', 'add', '-q', '-b', 'topic', linked);
  const { queryCheckout } = await import('../../src/core/standaloneIdentity.ts');
  const { runPromise } = await import('effect/Effect');
  /** The row a development build saved for one checkout, planned in the order that its files arrived. */
  const row = async (path: string, batches: string[][]) => {
    const { checkoutId } = await runPromise(queryCheckout(path));
    const checkout = digest(JSON.stringify(['local', 'p', checkoutId])), id = (name: string) => digest(checkout + name);
    let survey: DistrictSurvey | undefined;
    for (const paths of batches) survey = districtSurvey(paths, { ...(survey && { previous: survey }), key: id });
    assert.ok(survey);
    const { parcels, streets, gone, closed, freed, peak, hills, next } = survey;
    // They named the gate that a folder of folders shares `via`.
    const lane = ({ gate, ...street }: DistrictStreet) => street.row === undefined ? { ...street, via: gate } : { ...street, gate };
    const text = JSON.stringify(['folders-are-neighbourhoods', next, [...parcels].map(([a, b]) => [id(a), b]),
      [...streets].map(([a, b]) => [id(a), lane(b)]), { gone: [...gone], closed: [...closed].map(([a, b]) => [a, lane(b)]), freed, peak, hills }]);
    return { row: [checkout, digest(checkout + text), text] as [string, string, string], parcels };
  };
  const names = files('src', 6);
  const main = await row(root, [names.toReversed().slice(0, 2).concat('src/gone.ts'), names]);
  const tree = await row(linked, [names.slice(3), names]);
  assert.notDeepEqual([...main.parcels], [...tree.parcels]);
  const bring = async (rows: string[][]) => {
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
  const sorted = (map: Lots) => [...map].sort();
  const both = await bring([tree.row, main.row]);
  assert.deepEqual(sorted(both.found), sorted(main.parcels));
  assert.equal(only(both.records).head.turn, 1, 'the lot of a departed file came along');
  const lanes = [...(both.records as Records).rows].flatMap(([key, value]) => key.startsWith('part:')
    ? Object.values((value as MapPart).streets ?? {}) : []);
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
  assert.equal(maps().length, 2);
  const stored = JSON.stringify([...records.rows]);
  for (const path of [root, inner]) for (const secret of [path, memberKey(root, path), digest(path), digest(join(path, '.git'))])
    assert.ok(!secret || !stored.includes(secret), 'no path and no digest of one without a salt');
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

  // Another repository stands there for a while. Two of its files have the names of the first one's.
  await rename(inner, join(temp, 'away'));
  await rename(await repository('stranger', files('src', 9, 3)), inner);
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

test('a head that cannot be read is never replaced, and the player hears why', async t => {
  const { add, repository, launch } = await world(t);
  const root = await repository('one', files('src', 5)), inner = await repository('inner', files('src', 3)), base = noRecords();
  let t3 = await launch(root, base);
  const before = await t3.lots();
  await t3.close();
  await add(root, ['src/a-new.ts']);
  const { key, head } = only(base), { stamp, ...unstamped } = head, { members, checkout, ...anonymous } = unstamped;
  const cases = {
    'newer, without a stamp': [{ ...unstamped, format: 2, seal: 'x' }, 'newer'], 'newer, in another shape': [{ format: 3 }, 'newer'],
    'no stamp': [unstamped, 'damaged'], 'a bad stamp': [{ ...head, stamp: 'short' }, 'damaged'], 'no owner': [restamped({ stamp, ...anonymous }, {}), 'damaged'],
    text: ['garbage', 'damaged'], null: [null, 'damaged'], list: [[], 'damaged'], empty: [{}, 'damaged'],
  };
  const reply = (value: Parameters<ReturnType<typeof readingMap>>[0]) => { readingMap('head')(value); return mapNotice.get('head'); };
  for (const [name, [value, reason]] of Object.entries(cases)) {
    const records = { revision: base.revision, rows: new Map(base.rows).set(key, value).set('writing:' + key.slice(4), { stamp: 'x' }) };
    t3 = await launch(root, records);
    // The repository itself, and one that could be the owner of a map that names none.
    for (const target of [undefined, ...namesOwner(value) ? [] : [{ member: 'repository', root: inner }]]) {
      if (reason === 'newer') {
        await assert.rejects(t3.lots('src', target), refusal('incompatible'), name);
        assert.match(reply({ ok: false, pluginError: { reason: 'incompatible' } }) ?? '', /Update TraceDecay/);
      } else {
        const shown = await t3.page({ directory: 'src' }, target);
        assert.equal(shown.unkept, 'damaged', name);
        assert.match(reply({ ok: true, value: shown }) ?? '', /can’t be read/);
      }
    }
    await t3.close();
    assert.deepEqual([...headsIn(records)], [[key, value]], name);
    for (const [part, saved] of base.rows) if (part !== key) assert.deepEqual(records.rows.get(part), saved, name);
  }
  // It changes after the reader looked, and keeps its stamp. The host does not write over it either.
  const upgraded = { ...head, format: 2 };
  const records = { revision: base.revision, rows: new Map(base.rows) };
  t3 = await launch(root, records, { replied: reply => {
    if (reply.need !== 'save') return;
    records.rows.set(key, upgraded);
    records.revision++;
  } });
  await assert.rejects(t3.lots());
  assert.deepEqual([...headsIn(records)], [[key, upgraded]]);
  await t3.close();
  t3 = await launch(root, { revision: base.revision, rows: new Map(base.rows) });
  assertKept(before, await t3.lots());
});

test('every record stays within the limit of T3, whatever the shape of the repository', () => {
  const grow = (map: MapSnapshot | undefined, paths: string[]) => {
    const next = placeOn(map && unpackMap(packMap(map)), paths, { salt: 's' }).map;
    assert.ok(largest(next) <= recordLimit, `${largest(next)} bytes`);
    return next;
  };
  for (const count of [505, 1020, 4000]) grow(undefined, Array.from({ length: count }, (_, i) => [`packages/p${i}/package.json`, `packages/p${i}/index.ts`]).flat());
  // A flat folder is regenerated under other names, and its street gains runs and spare lots.
  let map: MapSnapshot | undefined;
  for (const folder of ['gen', 'gen2', 'gen3', 'gen4', 'gen']) map = grow(map, ['src/a.ts', ...files(folder, 8000)]);
  // A third of the files is replaced again and again, in one of three folders for a while.
  map = undefined;
  let live = files('busy/d0', 6000);
  for (let round = 0; round < 16; round++) {
    map = grow(map, live);
    live = live.filter((_, i) => i % 3 !== round % 3);
    live.push(...files('busy/d' + (round + 1 >> 2) % 3, 6000 - live.length, 6000 * (round + 1)));
  }
  // One folder that grows a little at a time holds many short runs, between streets that grow too.
  map = undefined;
  for (let count = 40; count <= 4000; count += 40) map = placeOn(map, [...files('flat', count), ...files('other', count)], { salt: 's' }).map;
  grow(map, [...files('flat', 4001), ...files('other', 4000)]);
});

/** Rounds of files that leave, are renamed and arrive, the same on every run. */
function* churn(count: number, rounds: number) {
  let seed = 7;
  const random = (limit: number) => (seed = seed * 48271 % 2147483647) % limit;
  const live = Array.from({ length: count }, (_, i) => `d${i % 40}/s${i % 7}/f${i}.ts`);
  yield [...live];
  for (let round = 0; round < rounds; round++) {
    for (let i = 0; i < count / 8; i++) live.splice(random(live.length), 1);
    for (let i = 0; i < count / 20; i++) live[random(live.length)] += '.r' + round + '-' + i;
    for (let i = 0; i < count / 8; i++) live.push(`${i % 3 ? 'd' + random(40) : 'new' + round}/n${round}-${i}.ts`);
    yield [...live];
  }
}

test('a place does not depend on restarts, on the salt or on the order of a listing', () => {
  let running: MapSnapshot | undefined, restarted: MapSnapshot | undefined, salted: MapSnapshot | undefined;
  let seen: Lots = new Map();
  for (const paths of churn(1500, 40)) {
    const one = placeOn(running, paths, { salt: 's' });
    const two = placeOn(restarted && unpackMap(packMap(restarted)), paths.toReversed(), { salt: 's' });
    const three = placeOn(salted, paths, { salt: 'another machine' });
    assert.equal(two.map.stamp, one.map.stamp);
    for (const [path, lot] of one.survey.parcels) {
      assert.equal(two.survey.parcels.get(path), lot);
      assert.equal(three.survey.parcels.get(path), lot);
    }
    assertKept(seen, one.survey.parcels);
    seen = one.survey.parcels;
    [running, restarted, salted] = [one.map, two.map, three.map];
  }
  // A repository without a map is placed as its history arrived. Names that left it are given up in one order too.
  const history = Array.from({ length: 6 }, (_, i) => files('old' + i, 30).concat(files('src', 5 * (i + 1))));
  const [a, b] = ['s', 'another machine'].map(salt => placeOn(undefined, files('src', 40), { salt, history }));
  assert.ok(a && b);
  assert.deepEqual([...a.survey.parcels], [...b.survey.parcels]);
  const lots = ({ map }: Placement) => Array.from(map.files, ([, entry]) => typeof entry === 'number' ? [entry] as [number] : entry)
    .sort((a, b) => a[0] - b[0]);
  assert.deepEqual(lots(a), lots(b));
  const [c, d] = [a, b].map(({ map }) => placeOn(map, files('src', 90), {}));
  assert.ok(c && d);
  assert.deepEqual([...c.survey.parcels], [...d.survey.parcels]);
});

test('the lots of the files gone longest are given up first, and none that another worktree holds', () => {
  const name = nameIn('s'), keep = files('src', 10);
  // Those that leave first stand on the higher lots, so the order of lots alone would give up the others.
  const first = files('src', 4, 200), second = files('src', 4, 100);
  const start = () => {
    let { map } = placeOn(undefined, [...keep, ...first, ...second], { salt: 's' });
    ({ map } = placeOn(map, [...keep, ...second, 'src/x0.ts'], {}));
    return placeOn(map, [...keep, 'src/x0.ts', 'src/x1.ts'], {}).map;
  };
  const holds = (map: MapSnapshot, paths: string[]) => paths.filter(path => map.files.get(name(path)) !== undefined).length;
  let turned = start();
  for (let i = 0; i < 20 && holds(turned, first) === 4 && holds(turned, second) === 4; i++) turned = placeOn(turned, [...keep, ...files('src', 4, 1000 + 10 * i)], {}).map;
  assert.ok(holds(turned, first) < 4);
  assert.equal(holds(turned, second), 4, 'those that left later stay');
  let held = start();
  const other = new Set(first.map(name));
  for (let i = 0; i < 12; i++) held = placeOn(held, [...keep, ...files('src', 4, 1000 + 10 * i)], { held: id => other.has(id) }).map;
  assert.deepEqual([holds(held, first), holds(held, second)], [4, 0]);
});

test('files that only a worktree still holds keep their lots, however much the main checkout changes', async t => {
  const { temp, git, add, commit, repository, launch } = await world(t);
  const root = await repository('one', files('src', 6)), tree = join(temp, 'tree'), records = noRecords();
  git(root, 'worktree', 'add', '-q', '-b', 'topic', tree);
  // They stand on the street where the main checkout builds.
  await add(tree, files('src', 6, 100));
  commit(tree);
  const t3 = await launch(root, records), before = await t3.lots('src', { worktree: tree });
  for (let round = 0; round < 8; round++) {
    await rm(join(root, 'src'), { recursive: true });
    await add(root, files('src', 6, 1000 + 10 * round));
    commit(root);
    await t3.lots();
  }
  const { peak, turn } = only(records).head;
  assert.ok(peak === 12 && turn > 24, 'lots were given up meanwhile');
  assert.deepEqual([...await t3.lots('src', { worktree: tree })], [...before]);
});

/** A repository with a grown map: planning it again would put its files elsewhere. */
async function grown({ add, commit, launch }: Awaited<ReturnType<typeof world>>, root: string, records: Records, target?: Target, project = root) {
  let t3 = await launch(project, records);
  await t3.lots('src', target);
  await add(root, ['src/0.ts', 'src/00.ts', 'src/b.ts']);
  const lots = await t3.lots('src', target);
  await t3.close();
  commit(root, 'grown');
  return lots;
}

test('a repository in the project’s own folder is known by its history, or else by most of its files', async t => {
  const w = await world(t), { temp, git, repository, commit, launch } = w, root = join(temp, 'project');
  /** Another history. Commits made in one second with the same files would be the same commit. */
  const make = async (name: string, paths: string[]) => {
    const path = await repository(name, paths);
    git(path, 'commit', '-q', '--amend', '-m', name);
    return path;
  };
  const records = noRecords();
  await rename(await make('first', files('src', 40)), root);
  const before = await grown(w, root, records);
  const visit = async () => {
    const t3 = await launch(root, records), lots = await t3.lots();
    await t3.close();
    return lots;
  };
  let place = 'first';
  const swap = async (next: string) => {
    await rename(root, join(temp, place));
    await rename(join(temp, next), root);
    place = next;
  };
  for (const [i, name] of ['second', 'third'].entries()) {
    await make(name, files('src', 60, 100 * (i + 1)));
    await swap(name);
    await visit();
  }
  await swap('first');
  assert.deepEqual([...await visit()], [...before]);
  assert.equal(headsIn(records).size, 3);
  // The same three, as fresh clones that no longer have their Git folders.
  for (const name of ['second', 'first']) {
    await swap(name);
    const copy = join(temp, 'copy');
    git(temp, 'clone', '-q', root, copy);
    await rm(root, { recursive: true });
    await rename(copy, root);
    if (name === 'first') assert.deepEqual([...await visit()], [...before]);
    else await visit();
  }
  assert.equal(headsIn(records).size, 3);

  // Its history starts over. Thirty-three of forty-three files is enough, and one less is another repository.
  const restart = async (common: number, message: string) => {
    await rm(join(root, '.git'), { recursive: true });
    await rm(join(root, 'src'), { recursive: true });
    await w.add(root, [...before.keys()].slice(0, common).concat(files('src', before.size - common, 1000)));
    git(root, 'init', '-q', '-b', 'main');
    commit(root, message);
    return visit();
  };
  const saved = { revision: records.revision, rows: new Map(records.rows) };
  assertKept(before, await restart(33, 'again'));
  assert.equal(headsIn(records).size, 3);
  Object.assign(records, { revision: saved.revision, rows: new Map(saved.rows) });
  const heads = new Map(headsIn(records));
  await restart(32, 'once more');
  assert.equal(headsIn(records).size, 4);
  for (const [key, head] of heads) assert.deepEqual(records.rows.get(key), head);
});

test('the share of files that makes a repository the same one is three in four', () => {
  const { map } = placeOn(undefined, files('src', 40), { salt: 's' });
  assert.equal(resembles(map, files('src', 30)), true);
  assert.equal(resembles(map, files('src', 29)), false);
  assert.equal(resembles(map, files('src', 53)), true);
  assert.equal(resembles(map, files('src', 54)), false);
});

test('a new clone keeps the map, and a shallow one is never taken for another repository', async t => {
  const w = await world(t), { temp, git, add, commit, repository, launch } = w;
  const project = await repository('project', files('src', 4));
  const clone = async (inner: string, ...args: string[]) => {
    const copy = join(temp, 'copy');
    git(temp, 'clone', '-q', ...args, 'file://' + inner, copy);
    await rm(inner, { recursive: true });
    await rename(copy, inner);
  };
  const cases: Record<string, (inner: string) => Promise<void>> = {
    'full': inner => clone(inner),
    'shallow, after another commit': async inner => { await add(inner, ['docs/x.md']); commit(inner); await clone(inner, '--depth', '1'); },
    'full, after its first branch was squashed': async inner => {
      git(inner, 'checkout', '-q', 'main');
      git(inner, 'merge', '-q', '--squash', 'topic');
      commit(inner, 'squashed');
      git(inner, 'branch', '-D', 'topic');
      // Most of its files are new by then, so only a commit of the default branch can tell.
      await add(inner, files('src', 60, 500));
      commit(inner);
      await clone(inner);
    },
    'still being cloned': async inner => {
      await rename(inner, join(temp, 'whole'));
      git(temp, 'init', '-q', '-b', 'main', inner);
      await add(inner, ['src/first.ts']);
      const t3 = await launch(project, records);
      await t3.lots('src', { member: 'repository', root: inner });
      await t3.close();
      await rm(inner, { recursive: true });
      await clone(join(temp, 'whole'));
      await rename(join(temp, 'whole'), inner);
    },
  };
  let records: Records;
  for (const [name, change] of Object.entries(cases)) {
    records = noRecords();
    const inner = await repository('inner', files('src', 5)), target = { member: 'repository', root: inner };
    git(inner, 'checkout', '-q', '-b', 'topic');
    await add(inner, ['src/topic.ts']);
    commit(inner, 'topic');
    const before = await grown(w, inner, records, target, project);
    await change(inner);
    const t3 = await launch(project, records), after = await t3.lots('src', target);
    assertKept(before, after);
    assert.equal([...before.keys()].filter(path => after.has(path)).length, before.size, name);
    only(records);
    const { revision } = records;
    await t3.lots('src', target);
    assert.equal(records.revision, revision, name + ': reading again saves nothing');
    await t3.close();
    await rm(inner, { recursive: true });
  }

  // Shallow strangers may use the map. They neither take a lot from the repository it was made for nor its name.
  records = noRecords();
  const inner = await repository('inner', files('src', 40)), target = { member: 'repository', root: inner };
  const before = await grown(w, inner, records, target, project), { checkout } = only(records).head;
  await rename(inner, join(temp, 'away'));
  for (const round of [1, 2, 3]) {
    await repository('inner', files('src', 60, 100 * round));
    await clone(inner, '--depth', '1');
    const t3 = await launch(project, records);
    await t3.lots('src', target);
    await t3.close();
    await rm(inner, { recursive: true });
  }
  assert.deepEqual(only(records).head.checkout, checkout);
  await rename(join(temp, 'away'), inner);
  const t3 = await launch(project, records);
  assert.deepEqual([...await t3.lots('src', target)], [...before]);
});

test('a map remembers a few commits, with one of the default branch', async t => {
  const { git, add, commit, repository, launch } = await world(t);
  const root = await repository('one', files('src', 3)), records = noRecords(), main = git(root, 'rev-parse', 'HEAD').trim();
  git(root, 'checkout', '-q', '-b', 'topic');
  const t3 = await launch(root, records);
  let head;
  for (let i = 0; i < 12; i++) {
    await add(root, [`src/x${i}.ts`]);
    commit(root);
    head = git(root, 'rev-parse', 'HEAD').trim();
    await t3.lots();
    const { checkout: { commits } } = only(records).head;
    assert.deepEqual(commits.slice(0, 2), [main, head]);
    assert.ok(commits.length <= 8);
  }
  const { revision } = records;
  git(root, 'commit', '-q', '--allow-empty', '-m', 'nothing new');
  await t3.lots();
  assert.equal(records.revision, revision, 'a commit alone is not worth a write');
});

test('a place that a repository left says nothing about the next one there', async t => {
  const { temp, git, add, commit, repository, launch } = await world(t), records = noRecords(), member = 'repository';
  const root = await repository('one', files('src', 5)), linked = join(temp, 'linked');
  git(root, 'worktree', 'add', '-q', '-b', 'topic', linked);
  let t3 = await launch(root, records);
  const main = await t3.lots();
  assertKept(main, await t3.lots('src', { member, root: linked }));
  only(records);
  await t3.close();
  // An unrelated repository stands where a worktree of the project was.
  git(root, 'worktree', 'remove', '--force', linked);
  await repository('linked', files('src', 4, 50));
  git(linked, 'commit', '-q', '--amend', '-m', 'not related');
  t3 = await launch(root, records);
  await t3.lots('src', { member, root: linked });
  assert.equal(headsIn(records).size, 2);
  const settled = async (...reads: (() => Promise<unknown>)[]) => {
    for (const read of reads) await read();
    const { revision } = records;
    for (const read of [...reads, ...reads]) await read();
    assert.equal(records.revision, revision, 'reading again saves nothing');
  };
  await settled(() => t3.lots(), () => t3.lots('src', { member, root: linked }));
  // A linked worktree that is listed too adds no place, so the two reads never rewrite each other's.
  const tree = join(temp, 'tree');
  git(root, 'worktree', 'add', '-q', '-b', 'other', tree);
  await settled(() => t3.lots(), () => t3.lots('src', { member, root: tree }));
  await t3.close();

  // A repository moves within the project. Its Git folder alone says so: it has no commit yet.
  const old = join(temp, 'old'), moved = join(temp, 'moved');
  await mkdir(old);
  git(old, 'init', '-q', '-b', 'main');
  await add(old, files('src', 5, 70));
  t3 = await launch(root, records);
  await t3.lots('src', { member, root: old });
  await add(old, ['src/0.ts']);
  const before = await t3.lots('src', { member, root: old });
  await rename(old, moved);
  assert.deepEqual([...await t3.lots('src', { member, root: moved })], [...before]);
  assert.equal(headsIn(records).size, 3);
  commit(moved, 'first');
  await t3.lots('src', { member, root: moved });
  // A clone of it at the old place is a repository of its own.
  git(temp, 'clone', '-q', moved, old);
  await settled(() => t3.lots('src', { member, root: moved }), () => t3.lots('src', { member, root: old }));
  assert.equal(headsIn(records).size, 4);
  assert.deepEqual([...await t3.lots('src', { member, root: moved })], [...before]);
});

test('a repository that is cloned again keeps its map, also when a linked worktree of it is read first', async t => {
  const w = await world(t), { temp, git, launch } = w, records = noRecords(), member = 'repository';
  const project = await w.repository('project', files('src', 3)), inner = await w.repository('inner', files('src', 5)), linked = join(temp, 'linked');
  const before = await grown(w, inner, records, { member, root: inner }, project), copy = join(temp, 'copy');
  git(temp, 'clone', '-q', inner, copy);
  await rm(inner, { recursive: true });
  await rename(copy, inner);
  git(inner, 'worktree', 'add', '-q', '-b', 'topic', linked);
  const t3 = await launch(project, records);
  for (const root of [linked, inner]) assert.deepEqual([...await t3.lots('src', { member, root })], [...before]);
  only(records);
});

test('a copy never takes the map of an original that is still in the project, whichever is read first', async t => {
  const w = await world(t), { temp, git, launch } = w, member = 'repository';
  const project = await w.repository('project', files('src', 3)), outside = join(temp, 'outside');
  const inside = (name: string) => join(project, name), read = (t3: Awaited<ReturnType<Awaited<ReturnType<typeof world>>['launch']>>, root: string) => t3.lots('src', { member, root });
  for (const [name, { to, listed = [], closed, inherits, fails }] of Object.entries({
    'moved within the project': { to: inside('deep/er/b') },
    'moved to a folder outside that the project lists': { to: outside, listed: [outside] },
    'listed outside, but it does not answer': { to: outside, listed: [join(temp, 'nowhere')] },
    'part of the project cannot be read': { to: outside, closed: true },
    'gone from the project': { to: outside, inherits: true },
    'the list cannot be read': { to: outside, fails: true },
  })) {
    const records = noRecords(), place = inside('a'), first = await w.repository('first', files('src', 5));
    await rename(first, place);
    const before = await grown(w, place, records, { member, root: place }, project), { key, head } = only(records);
    await mkdir(join(to, '..'), { recursive: true });
    await rename(place, to);
    git(temp, 'clone', '-q', to, place);
    if (closed) { await mkdir(inside('shut')); await chmod(inside('shut'), 0); }
    const stored = JSON.stringify([...records.rows]);
    let broken = fails;
    const t3 = await launch(project, records, { listed: () => { if (broken) throw Error('no answer'); return listed; } });
    if (fails) {
      await assert.rejects(read(t3, place), refusal('unavailable'), name);
      assert.equal(JSON.stringify([...records.rows]), stored, name);
      broken = false;
    }
    const copy = await read(t3, place);
    if (inherits || fails) {
      assert.deepEqual([...copy], [...before], name);
      only(records);
    } else {
      assert.equal(headsIn(records).size, 2, name);
      assert.deepEqual(records.rows.get(key), head, name);
      assert.deepEqual([...await read(t3, to)], [...before], name);
      assert.deepEqual([...await read(t3, place)], [...copy], name);
    }
    await t3.close();
    if (closed) { await chmod(inside('shut'), 0o700); await rm(inside('shut'), { recursive: true }); }
    for (const path of [place, to]) await rm(path, { recursive: true });
  }
});
