import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { stampOf } from '../src/core/lastingMap.mjs';
import { memberKey } from '../src/core/repositoryMark.mjs';

// T3's own storage, worker cache and project events. Every session is a server process.
const options = { skip: !process.env.T3_ROOT, timeout: 600_000, concurrency: true };
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', ...args],
  { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
async function add(root, paths) {
  for (const path of paths) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), path);
  }
}
const files = (folder, count) => Array.from({ length: count }, (_, i) => `${folder}/f${i}.ts`);

async function world(t) {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'td-map-host-')));
  t.after(() => rm(temp, { recursive: true, force: true, maxRetries: 5 }));
  const data = join(temp, 'data'), database = join(data, 'host.sqlite');
  let sessions = 0;
  const session = async (steps, { crashAt } = {}) => {
    const output = join(temp, 'answers-' + ++sessions);
    const preload = crashAt ? ['--require', join(import.meta.dirname, 'mapCrash.cjs')] : [];
    const child = spawn(process.execPath, [...preload, join(import.meta.dirname, 'mapSession.mjs')], { stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, NODE_TEST_CONTEXT: undefined, TD_MAP_SESSION: JSON.stringify({ data, output, steps }), TD_MAP_CRASH_AT: String(crashAt) } });
    let errors = '';
    child.stderr.on('data', chunk => { errors += chunk; });
    const [code, signal] = await once(child, 'close');
    if (crashAt) return assert.equal(signal, 'SIGKILL', errors);
    assert.equal(code, 0, errors);
    return JSON.parse(await readFile(output, 'utf8'));
  };
  const repository = async (name, paths) => {
    const root = join(temp, name);
    await add(root, paths);
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'add', '.');
    git(root, 'commit', '-qm', 'start');
    return root;
  };
  /** Work on the stored rows while no server runs. */
  const stored = (use = db => db.prepare("SELECT * FROM plugin_project_records WHERE collection_id='map' ORDER BY project_id, record_key").all()) => {
    const db = new DatabaseSync(database);
    try { return use(db); } finally { db.close(); }
  };
  const caches = () => {
    const root = join(data, 'test-home/userdata/plugin-project-cache');
    return existsSync(root) ? readdirSync(root, { recursive: true }).filter(name => /(^|\/)[a-f0-9]{64}$/.test(name)) : [];
  };
  return { temp, session, repository, stored, caches };
}
const create = (project, root) => ({ act: 'create', project, root });
const doors = (project, more) => ({ act: 'doors', project, ...more });
const assertKept = (before, after) => { for (const [path, lot] of Object.entries(before)) if (path in after) assert.equal(after[path], lot, path); };

test('a map outlives restarts, a changed list of checkouts, nine worktrees and a merge', options, async t => {
  const { temp, session, repository, stored, caches } = await world(t);
  const root = await repository('one', files('src', 9)), extra = await repository('extra', files('src', 3));
  const [, { lots: before }] = await session([create('alpha', root), doors('alpha')]);
  assert.equal(Object.keys(before).length, 9);
  const first = caches();
  const trees = [];
  for (let i = 0; i < 9; i++) {
    const path = join(temp, 'tree-' + i);
    git(root, 'worktree', 'add', '-q', '-b', 'b' + i, path);
    await add(path, [`src/a${i}.ts`]);
    trees.push(path);
  }
  const threads = trees.flatMap((worktreePath, i) => [{ act: 'thread', project: 'alpha', thread: 't' + i, worktreePath }, doors('alpha', { thread: 't' + i })]);
  await session([{ act: 'track', project: 'alpha', folders: [{ name: 'extra', path: extra }] }]);
  const answers = (await session([...threads, doors('alpha')])).filter(answer => answer.lots);
  assert.ok(!caches().includes(first[0]), 'T3 replaced the cache');
  for (const { lots, unkept } of answers) {
    assertKept(before, lots);
    assert.equal(unkept, undefined);
  }
  const own = answers.slice(0, 9).map(({ lots }, i) => lots[`src/a${i}.ts`]);
  assert.equal(new Set([...own, ...Object.values(before)]).size, 18, 'a worktree’s file took a lot of another');
  git(trees[8], 'add', '.');
  git(trees[8], 'commit', '-qm', 'topic');
  git(root, 'merge', '-q', 'b8');
  // The project's repositories keep apart, although their files have the same names.
  const [repositories, merged] = await session([{ act: 'repositories', project: 'alpha' }, doors('alpha')]);
  assert.deepEqual(merged.lots, answers[8].lots);
  const other = Object.values(repositories).find(row => row.name === 'extra');
  const [inner, again] = await session([doors('alpha', { repository: other.id }), doors('alpha')]);
  assert.equal(Object.keys(inner.lots).length, 3);
  assert.deepEqual(again.lots, merged.lots);
  assert.deepEqual(stored().map(row => row.record_key).filter(key => key.startsWith('map:')), ['map:place', 'map:place/' + memberKey(root, extra)]);
  assert.ok(!JSON.stringify(stored()).includes('src'));

  // It leaves the project, and comes back where it was.
  await session([{ act: 'track', project: 'alpha', folders: [] }, doors('alpha')]);
  await add(extra, ['src/a.ts']);
  const [, back] = await session([{ act: 'track', project: 'alpha', folders: [{ name: 'extra', path: extra }] }, { act: 'repositories', project: 'alpha' }]);
  const returned = Object.values(back).find(row => row.name === 'extra');
  const [grown] = await session([doors('alpha', { repository: returned.id })]);
  assertKept(inner.lots, grown.lots);
});

test('a new worker version empties the cache and moves nothing', options, async t => {
  const { temp, session, repository, caches } = await world(t);
  const root = await repository('one', files('src', 5));
  const [, { lots }] = await session([create('alpha', root), doors('alpha')]);
  const old = join(temp, 'data/test-home/userdata/plugin-project-cache', caches()[0]);
  // What T3's prepareWorkerCache does when the version rises: remove the other revisions of this worker.
  await rm(old, { recursive: true });
  await add(root, ['src/a.ts']);
  const [after] = await session([doors('alpha')]);
  assertKept(lots, after.lots);
  assert.equal(Object.keys(after.lots).length, 6);
});

test('two servers on one data folder never give two files one lot', options, async t => {
  const { temp, session, repository } = await world(t);
  const root = await repository('one', files('src', 5)), tree = join(temp, 'tree');
  git(root, 'worktree', 'add', '-q', '-b', 'topic', tree);
  const [, , { lots: before }] = await session([create('alpha', root), { act: 'thread', project: 'alpha', thread: 'topic', worktreePath: tree }, doors('alpha')]);
  await add(root, files('src/x', 3).concat('src/left.ts'));
  await add(tree, files('src/y', 3).concat('src/right.ts'));
  const [[left], [right]] = await Promise.all([session([doors('alpha')]), session([doors('alpha', { thread: 'topic' })])]);
  for (const { lots } of [left, right]) assertKept(before, lots);
  const everything = { ...left.lots, ...right.lots };
  assert.equal(new Set(Object.values(everything)).size, 7);
  const [one, two] = await session([doors('alpha'), doors('alpha', { thread: 'topic' })]);
  assert.deepEqual([one.lots, two.lots], [left.lots, right.lots]);
});

test('a server killed between and inside the commits of a map keeps the map it had', options, async t => {
  const { session, repository, stored } = await world(t);
  const root = await repository('one', files('src', 5));
  const [, { lots }] = await session([create('alpha', root), doors('alpha')]);
  const saved = stored();
  await add(root, Array.from({ length: 2500 }, (_, i) => `lib/d${i}/a.ts`));
  // The first commit writes parts. The second one dies before T3 finishes it.
  await session([doors('alpha')], { crashAt: 2 });
  const torn = stored(), rows = new Map(torn.map(row => [row.record_key, row.value_json]));
  assert.ok(torn.length > saved.length);
  for (const { record_key, value_json } of saved) assert.equal(rows.get(record_key), value_json, record_key);
  const [after] = await session([doors('alpha')]);
  assert.deepEqual(after, { lots, ms: after.ms });
  await session([doors('alpha')]);
  const head = JSON.parse(stored().find(row => row.record_key === 'map:place').value_json);
  assert.equal(stored().length, 1 + new Set([...head.files, ...head.streets]).size, 'the remains are gone');
});

test('storage that refuses a write, and maps of a later release, stay as they are and say so', options, async t => {
  const { session, repository, stored } = await world(t);
  const root = await repository('one', files('src', 5));
  const [, { lots }, land] = await session([create('alpha', root), doors('alpha'), { act: 'land', project: 'alpha' }]);
  await add(root, ['src/a.ts']);
  const good = stored();
  // SQLite itself refuses the row, as on a full disk.
  stored(db => db.exec("CREATE TRIGGER full BEFORE INSERT ON plugin_project_records WHEN NEW.collection_id='map' BEGIN SELECT RAISE(FAIL, 'database or disk is full'); END"));
  const [shown] = await session([doors('alpha')]);
  assert.equal(shown.unkept, 'storage');
  assertKept(lots, shown.lots);
  assert.deepEqual(stored(), good);
  stored(db => db.exec('DROP TRIGGER full'));
  const [kept] = await session([doors('alpha')]);
  assert.equal(kept.unkept, undefined);
  assertKept(lots, kept.lots);

  const all = db => JSON.stringify(db.prepare('SELECT * FROM plugin_project_records ORDER BY 1, 2, 3, 4').all());
  const change = (collection, key, edit) => stored(db => {
    const where = 'collection_id=? AND record_key=?';
    const { value_json } = db.prepare('SELECT value_json FROM plugin_project_records WHERE ' + where).get(collection, key);
    db.prepare('UPDATE plugin_project_records SET value_json=? WHERE ' + where).run(JSON.stringify(edit(JSON.parse(value_json))), collection, key);
    return value_json;
  });
  const newer = change('map', 'map:place', ({ stamp, ...head }) => ({ ...head, format: 2, stamp: stampOf({ ...head, format: 2 }) }));
  const claim = change('land', 'place', ({ claim, coast }) => ({ coast, claim: { ...claim, land: claim.land.map(run => ({ ...run, layout: 2 })) } }));
  const before = stored(all);
  const [refused, place] = await session([doors('alpha'), { act: 'land', project: 'alpha' }]);
  assert.deepEqual([refused.error, place.error], ['incompatible', 'incompatible']);
  assert.equal(stored(all), before);
  // The upgrade: the release that knows them reads its own records again.
  change('map', 'map:place', () => JSON.parse(newer));
  change('land', 'place', () => ({ ...JSON.parse(claim), painted: true }));
  const [again, claimed] = await session([doors('alpha'), { act: 'land', project: 'alpha' }]);
  assert.deepEqual([again.lots, claimed.value], [kept.lots, land.value]);
});

test('a removed project gives no map to the next one at the same folder', options, async t => {
  const { session, repository, caches, stored } = await world(t);
  const root = await repository('one', files('src', 5));
  await session([create('alpha', root), doors('alpha')]);
  await session([{ act: 'remove', project: 'alpha' }]);
  const [gone, , next] = await session([{ act: 'land', project: 'alpha' }, create('beta', root), doors('beta')]);
  assert.ok(gone.error);
  assert.equal(Object.keys(next.lots).length, 5);
  assert.equal(caches().length, 1, 'T3 removed the cache of the first project');
  const salts = stored().filter(row => row.record_key === 'map:place').map(row => JSON.parse(row.value_json).salt);
  assert.equal(new Set(salts).size, salts.length, 'the two maps share no name');
  // T3 marks a project deleted and keeps every plugin's records of it. The plugin can no longer reach them.
  await t.test('its rows are deleted', { todo: 'T3 has to delete plugin_project_records when a project is deleted' }, () => {
    assert.deepEqual([...new Set(stored().map(row => row.project_id))], ['beta']);
  });
});
