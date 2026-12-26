import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs, { chmod, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import * as Effect from 'effect/Effect';
import { sharedRegions } from '../../../dashboard/src/workspaces/agents/squad/village/worldPlan.ts';
import { createReader } from '../engine.mjs';
import { dashboardLand } from '../src/core/dashboardLand.ts';
import { dashboardProjectMethods } from '../src/core/dashboardProjectData.mjs';
import { openDashboardProjects } from '../src/core/dashboardProjects.ts';
import { placeOn } from '../src/core/lastingMap.mjs';
import { decisionHistory } from '../src/standaloneDecisions.ts';

const invalid = () => Object.assign(new Error('invalid'), { reason: 'invalid-input' });
const run = operation => input => Effect.runPromise(operation(input));

/** Real checkouts and grants, and a history file outside them. Only the census is supplied. */
async function world(t, names) {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'td-standalone-land-')));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const roots = new Map();
  for (const name of names) {
    const root = join(temp, name);
    roots.set(name, root);
    await mkdir(root);
    const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', ...args],
      { cwd: root, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
    git('init', '-q', '-b', 'main');
    await writeFile(join(root, 'a.txt'), root);
    git('add', '.');
    git('commit', '-qm', 'start');
  }
  const files = new Map([...roots.values()].map((root, i) => [root, [4, 900, 60, 300][i]]));
  const history = join(temp, 'history.sqlite');
  let launches = 0;
  /** A new process: nothing in memory, the same grants and the same file. */
  async function launch(primary, others, { files: saved = { history } } = {}) {
    // A running dashboard rereads its grants, so each one keeps its own list.
    const registry = join(temp, `projects-${++launches}.json`);
    await writeFile(registry, JSON.stringify(others.map(name => ({ root: roots.get(name), state: 'active' }))));
    const projects = await Effect.runPromise(openDashboardProjects(roots.get(primary), registry));
    const unsaved = [];
    const store = saved ? dashboardLand(saved, projects.checkouts, reason => { unsaved.push(reason); }) : undefined;
    const methods = dashboardProjectMethods(projects, ({ root }, use) => use({ survey: () => files.has(root)
      ? Effect.succeed({ count: files.get(root) }) : Effect.fail(new Error('unreadable')) }), run, invalid, store);
    const rows = new Map((await methods.projects({})).map(({ label, projectId, checkoutId }) => [label, { projectId, checkoutId }]));
    const place = async (name, more) => {
      const { gate, land } = await methods.land({ ...rows.get(name), ...(more && { more }) });
      return { gate, land };
    };
    return { methods, rows, unsaved, place, async map() {
      const map = {};
      for (const name of rows.keys()) map[name] = await place(name);
      return map;
    } };
  }
  return { roots, files, history, launch };
}
const bandsOf = map => Object.values(map).flatMap(({ land }) => land.flatMap(({ band, bands }) =>
  Array.from({ length: bands }, (_, i) => band + i)));
function assertApart(map) {
  assert.equal(new Set(Object.values(map).map(({ gate }) => gate)).size, Object.keys(map).length);
  assert.equal(new Set(bandsOf(map)).size, bandsOf(map).length);
}

test('a restart keeps every door in place while a checkout is added, removed and returned', async t => {
  const { files, roots, history, launch } = await world(t, ['one', 'two', 'three', 'four']);
  const before = await (await launch('one', ['two', 'three'])).map();
  // The next process sees another checkout and every file count changed.
  for (const [root, count] of files) files.set(root, count * 7 + 40);
  const added = await (await launch('one', ['four', 'three', 'two'])).map();
  for (const name of ['one', 'two', 'three']) assert.deepEqual(added[name], before[name], name);
  assertApart(added);
  const without = await (await launch('three', ['four'])).map();
  assert.deepEqual(without, { three: added.three, four: added.four });
  assert.deepEqual(await (await launch('two', ['one', 'three', 'four'])).map(), added);

  // The saved map holds digests and numbers. A checkout that is not granted leaves a gap, not a name.
  const db = new DatabaseSync(history);
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name);
  const record = db.prepare('SELECT record FROM tracedecay_decisions').all();
  db.close();
  // Another table would make an earlier release refuse the whole history.
  assert.deepEqual(tables, ['tracedecay_decisions']);
  assert.equal(record.length, 1);
  for (const name of [...roots.keys(), ...roots.values()]) assert.ok(!record[0].record.includes(JSON.stringify(name).slice(1, -1)), name);
  const alone = await launch('three', []);
  await assert.rejects(alone.methods.land({ projectId: 'a'.repeat(64), checkoutId: 'b'.repeat(64) }), error => error.reason === 'denied');
  assert.deepEqual(await alone.map(), { three: added.three });
});

test('a restart keeps the lots inside a project after its history has moved on', async t => {
  const { roots, history } = await world(t, ['one', 'two']);
  const root = roots.get('one');
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', ...args], { cwd: root });
  const commit = async names => {
    for (const name of names) await writeFile(join(root, name), name);
    git('add', '.');
    git('commit', '-qm', 'more');
  };
  await commit(['m.ts', 'n.ts', 'o.ts']);
  const adapter = join(root, '..', 'addon.cjs');
  await writeFile(adapter, "exports.CodeEngine = class { declarationNames() { throw Error(); } selectProjectCodeV1() { throw Error(); } indexRetained() { throw Error(); } };");
  /** A new reader, as after a restart. The lots it knows can only come from the store it is given. */
  const doors = async (file, roots = [root]) => {
    const unsaved = [];
    const lots = file && dashboardLand({ history: file }, roots.map(root => ({ root, placeId: '', mapId: 'a'.repeat(64) })), reason => { unsaved.push(reason); }).lots;
    const reader = createReader({ workspaceRoot: root, projectId: 'fixture' }, adapter, undefined, undefined, { map: 'a'.repeat(64), lots: lots ?? { previous: async () => undefined, save: async () => {} } });
    try {
      const found = new Map();
      for (let offset = 0, total = 1; offset < total; offset += 12) {
        const page = await reader.query(null, { survey: { directory: '', offset, branches: false, environmentId: 'standalone' } });
        total = page.total;
        for (const { path, parcel, entrance } of page.entries) found.set(path, parcel ?? 'row ' + entrance.row);
      }
      return { found, unsaved };
    } finally { await reader.close(); }
  };
  const before = (await doors(history)).found;
  // The retained history of a replan is 16 commits. These sort before the existing files.
  for (let i = 0; i < 18; i++) await commit([`a-${i}.ts`]);
  const after = (await doors(history)).found;
  assert.equal(after.size, before.size + 18);
  for (const [path, lot] of before) assert.equal(after.get(path), lot, path);
  const forgotten = (await doors()).found;
  assert.ok([...before].some(([path, lot]) => forgotten.get(path) !== lot), 'the file is what kept them');

  const db = new DatabaseSync(history);
  const records = db.prepare('SELECT record FROM tracedecay_decisions').all().map(row => row.record).join();
  db.close();
  for (const [path] of after) assert.ok(!records.includes(path), path);
  // A file inside the checkout is refused and the reader still answers.
  const refused = await doors(join(root, 'history.sqlite'));
  assert.equal(refused.found.size, after.size);
  assert.deepEqual(refused.unsaved, ['denied']);
});

test('two dashboards open at once share one map, and growth never moves a door', async t => {
  const { launch } = await world(t, ['one', 'two', 'three', 'four']);
  const [left, right] = [await launch('one', ['two']), await launch('three', ['four'])];
  const [a, b] = await Promise.all([left.map(), right.map()]);
  assertApart({ ...a, ...b });
  const [grown, other] = await Promise.all([left.place('two', true), right.place('four', true)]);
  assert.deepEqual(grown.land.slice(0, a.two.land.length), a.two.land);
  assert.ok(grown.land.length > a.two.land.length);
  assertApart({ ...a, ...b, two: grown, four: other });
  // A third dashboard asks for the same annex without having seen it.
  const late = await launch('one', ['two', 'three', 'four']);
  assert.deepEqual(await late.map(), { ...a, ...b, two: grown, four: other });
});

test('a drive that returns under another device number keeps its places', async t => {
  const { launch } = await world(t, ['one', 'two']);
  const before = await launch('one', ['two']);
  const map = await before.map();
  const lstat = fs.lstat;
  t.mock.method(fs, 'lstat', async (...args) => {
    const stat = await lstat(...args);
    if (typeof stat.dev === 'bigint') stat.dev += 7n;
    return stat;
  });
  syncBuiltinESMExports();
  try {
    const after = await launch('one', ['two']);
    assert.notEqual(after.rows.get('one').checkoutId, before.rows.get('one').checkoutId);
    assert.deepEqual(await after.map(), map);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('decisions saved in the same file survive the map', async t => {
  const { history, roots, launch } = await world(t, ['one']);
  const first = await launch('one', []);
  const map = await first.map();
  const { projectId, checkoutId } = first.rows.get('one');
  const recall = () => Effect.runPromise(Effect.scoped(decisionHistory(history, { operation: 'recall', query: 'door' },
    Effect.succeed({ projectId, checkoutId, worktree: checkoutId, root: roots.get('one') }))));
  assert.deepEqual(await recall(), { projectRevision: 0, coverage: 'complete', decisions: [] });
  assert.deepEqual(await (await launch('one', [])).map(), map);
});

test('without a usable store the map still opens, says so and never touches a checkout', async t => {
  const { roots, history, launch } = await world(t, ['one', 'two', 'three']);
  const memory = await launch('one', ['two'], { files: null });
  assertApart(await memory.map());
  assert.deepEqual(memory.unsaved, []);

  const inside = join(roots.get('two'), 'history.sqlite');
  const refused = await launch('one', ['two'], { files: { history: inside } });
  assertApart(await refused.map());
  assert.deepEqual(refused.unsaved, ['denied']);
  assert.deepEqual((await readdir(roots.get('two'))).sort(), ['.git', 'a.txt']);

  // A read-only file still places what it already holds.
  const saved = await (await launch('one', ['two'])).map();
  await chmod(history, 0o400);
  const readOnly = await launch('one', ['two', 'three']);
  const map = await readOnly.map();
  assert.deepEqual({ one: map.one, two: map.two }, saved);
  assertApart(map);
  // Root ignores file modes, so nothing is refused there.
  assert.deepEqual(readOnly.unsaved, process.getuid?.() === 0 ? [] : ['unavailable']);
  await chmod(history, 0o600);

  // Losing the file while a dashboard runs keeps its doors and saves them again.
  const running = await launch('one', ['two']);
  assert.deepEqual(await running.map(), saved);
  await rm(history);
  const { land } = await running.place('one', true);
  assert.deepEqual(land.slice(0, 1), saved.one.land);
  const next = await (await launch('one', ['two'])).map();
  assert.deepEqual(next, { one: { gate: saved.one.gate, land }, two: saved.two });

  // A record from a later release is left alone.
  const change = record => {
    const db = new DatabaseSync(history);
    try {
      if (record) db.prepare('UPDATE tracedecay_decisions SET record=?').run(record);
      return db.prepare('SELECT record FROM tracedecay_decisions').get().record;
    } finally { db.close(); }
  };
  const later = change('{"format":2,"places":[]}');
  const older = await launch('one', ['two']);
  await assert.rejects(older.map());
  assert.deepEqual(older.unsaved, ['newer']);
  assert.equal(change(), later);
});

// Root ignores file modes.
const modes = process.platform !== 'win32' && process.getuid() !== 0;
test('a map file that refused a save still wins over the copy once another dashboard has saved to it', { skip: !modes }, async t => {
  const { roots, history, launch } = await world(t, ['one', 'two']);
  const map = join(history, '..', 'map.sqlite'), mapId = 'a'.repeat(64);
  const refusing = async work => {
    await chmod(map, 0o400);
    try { return await work(); } finally { await chmod(map, 0o600); }
  };
  const lots = files => dashboardLand(files, [{ root: roots.get('one'), placeId: 'b'.repeat(64), mapId }], () => {}).lots;
  /** Every saved door after these files were placed, as a reader does it. */
  const grow = async (store, paths) => {
    while (true) {
      const saved = await store.previous(mapId), { map } = placeOn(saved, paths, { salt: 'salt', history: [] });
      if (map === saved || await store.save(mapId, map, saved?.stamp, new AbortController().signal)) return doorsOf(map);
    }
  };
  const doorsOf = ({ files }) => Object.fromEntries([...files].map(([name, entry]) => [name, typeof entry === 'number' ? entry : entry[0]]));
  const assertKept = (before, now) => { for (const [name, lot] of Object.entries(before)) assert.equal(now[name], lot); };

  const left = lots({ map, history }), right = lots({ map }), base = ['src/a.ts', 'src/b.ts'];
  await grow(left, base);
  const ahead = await refusing(() => grow(left, [...base, 'src/left.ts']));
  // Nobody else saved, so the copy holds the newest doors and the map file takes them now.
  // Planned together, these files would push src/left.ts to another door.
  assertKept(ahead, await grow(left, [...base, 'src/left.ts', ...[0, 1, 2, 3, 4].map(i => `src/c${i}.ts`)]));
  assertKept(ahead, doorsOf(await right.previous(mapId)));

  await refusing(() => grow(left, [...base, 'src/later.ts']));
  const saved = await grow(right, [...base, 'src/right1.ts', 'src/right2.ts']);
  assertKept(saved, await grow(left, [...base, 'src/later.ts', 'src/last.ts']));
  assertKept(saved, doorsOf(await right.previous(mapId)));

  // The same holds for the land of whole checkouts.
  const one = await launch('one', [], { files: { map, history } });
  await one.map();
  const grown = await refusing(() => one.place('one', true));
  assert.deepEqual((await one.place('one', true)).land.slice(0, grown.land.length), grown.land);
  await refusing(() => one.place('one', true));
  const two = await launch('two', [], { files: { map } });
  const { two: standing } = await two.map();
  const moved = await one.place('one', true);
  assert.deepEqual(await two.place('two'), standing);
  assert.deepEqual(await (await launch('one', ['two'], { files: { map } })).map(), { one: moved, two: standing });
  assertApart({ one: moved, two: standing });
});

test('one checkout that cannot be counted does not hold up the others', async t => {
  const { files, roots, launch } = await world(t, ['one', 'two']);
  files.delete(roots.get('two'));
  const dashboard = await launch('one', ['two']);
  const one = await dashboard.place('one');
  assert.ok(one.land.length);
  await assert.rejects(dashboard.place('two'));
  files.set(roots.get('two'), 12);
  assertApart(await dashboard.map());
  assert.deepEqual(await dashboard.place('one'), one);
});

test('a standalone listener gives every tab one map, whichever checkout it opens first', async t => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'td-standalone-land-')));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const roots = ['one', 'two', 'three'].map(name => join(temp, name));
  for (const root of roots) {
    await mkdir(root);
    const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', ...args],
      { cwd: root, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
    git('init', '-q', '-b', 'main');
    await writeFile(join(root, 'a.txt'), root);
    git('add', '.');
    git('commit', '-qm', 'start');
  }
  const registry = join(temp, 'projects.json');
  await writeFile(registry, JSON.stringify(roots.slice(1).map(root => ({ root, state: 'active' }))));
  const projects = await Effect.runPromise(openDashboardProjects(roots[0], registry));
  // Only the census is supplied here. Checkout identity and grants are the real ones.
  const files = new Map(roots.map((root, i) => [root, [4, 900, 60][i]]));
  const listener = () => dashboardProjectMethods(projects, ({ root }, use) => use({ survey: () => Effect.succeed({ count: files.get(root) }) }),
    run, invalid);
  const rows = (await listener().projects({})).map(({ projectId, checkoutId }) => ({ projectId, checkoutId }));
  assert.equal(rows.length, 3);
  const read = async order => {
    const { land } = listener();
    const claims = new Map();
    for (const row of order) {
      const { gate, land: estate, settled, ...address } = await land(row);
      assert.deepEqual(address, row);
      claims.set(row.checkoutId, { gate, land: estate, settled });
    }
    return claims;
  };
  const first = await read(rows), second = await read([...rows].reverse());
  for (const [id, claim] of first) assert.deepEqual(second.get(id), claim);
  assert.equal(sharedRegions(first).land.size, 3);
  const { land } = listener();
  await assert.rejects(land({ ...rows[0], checkoutId: 'f'.repeat(64) }), error => error.reason === 'denied');
  await assert.rejects(land({ ...rows[0], more: 'yes' }), error => error.reason === 'invalid-input');
});
