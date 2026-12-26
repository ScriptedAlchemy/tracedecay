import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from '@rstest/core';
import { openMap, partsOf, stampOf } from '../../src/core/lastingMap.mjs';
import { memberKey } from '../../src/core/repositoryMark.mjs';

type Lots = Record<string, string>;
type Answer = { lots: Lots; ms: number; unkept?: string; error?: string; value?: unknown };
type Repository = { id: string; name: string };
type Row = { project_id: string; record_key: string; value_json: string };
type Head = { salt: string };
type Saved = { stamp: string; format?: number; coast?: unknown; claim: { land: object[] }; painted?: boolean };

// T3's own storage, worker cache and project events. Every session is a server process.
declare module '../../src/core/lastingMap.mjs' {
  export function openMap(head: object, part: (stamp: string) => unknown): unknown;
  export function stampOf(value: unknown): string;
}

const options = { timeout: 600_000 };
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', ...args],
  { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
async function add(root: string, paths: string[]) {
  for (const path of paths) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), path);
  }
}
const files = (folder: string, count: number, from = 0) => Array.from({ length: count }, (_, i) => `${folder}/f${i + from}.ts`);

async function world(t: TestContext) {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'td-map-host-')));
  t.onTestFinished(() => rm(temp, { recursive: true, force: true, maxRetries: 5 }));
  const data = join(temp, 'data'), database = join(data, 'host.sqlite');
  let sessions = 0;
  function session<const Steps extends readonly object[]>(steps: Steps): Promise<{ [K in keyof Steps]: Answer }>;
  function session(steps: object[], options: { crashAt: number }): Promise<void>;
  async function session(steps: readonly object[], { crashAt }: { crashAt?: number } = {}): Promise<readonly Answer[] | void> {
    const output = join(temp, 'answers-' + ++sessions);
    const preload = crashAt ? ['--require', join(import.meta.dirname, '../mapCrash.cjs')] : [];
    const child = spawn(process.execPath, [...preload, join(import.meta.dirname, '../mapSession.mjs')], { stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, NODE_TEST_CONTEXT: undefined, TD_MAP_SESSION: JSON.stringify({ data, output, steps }), TD_MAP_CRASH_AT: String(crashAt) } });
    let errors = '';
    child.stderr.on('data', chunk => { errors += chunk; });
    const [code, signal] = await once(child, 'close');
    if (crashAt) {
      assert.equal(signal, 'SIGKILL', errors);
      return;
    }
    assert.equal(code, 0, errors);
    const answers: Answer[] = JSON.parse(await readFile(output, 'utf8'));
    assert.equal(answers.length, steps.length);
    return answers;
  }
  const repository = async (name: string, paths: string[]) => {
    const root = join(temp, name);
    await add(root, paths);
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'add', '.');
    git(root, 'commit', '-qm', 'start');
    return root;
  };
  /** Work on the stored rows while no server runs. */
  function stored(): Row[];
  function stored<A>(use: (db: DatabaseSync) => A): A;
  function stored(use: (db: DatabaseSync) => unknown = db => db.prepare("SELECT * FROM plugin_project_records WHERE collection_id='map' ORDER BY project_id, record_key").all()) {
    const db = new DatabaseSync(database);
    try { return use(db); } finally { db.close(); }
  }
  const caches = () => {
    const root = join(data, 'test-home/userdata/plugin-project-cache');
    return existsSync(root) ? readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(name => /(^|\/)[a-f0-9]{64}$/.test(name)) : [];
  };
  /** The heads in storage. Each names parts that are all there. */
  const heads = () => {
    const rows = new Map(stored().map((row): [string, Head] => [row.record_key, JSON.parse(row.value_json)]));
    return [...rows].filter(([key]) => key.startsWith('map:')).map(([key, head]) => {
      openMap(head, (stamp: string) => rows.get('part:' + key.slice(4) + ':' + stamp));
      return head;
    });
  };
  return { temp, session, repository, stored, heads, caches };
}
const create = (project: string, root: string) => ({ act: 'create', project, root });
const doors = (project: string, more?: object) => ({ act: 'doors', project, ...more });
const assertKept = (before: Lots, after: Lots) => { for (const [path, lot] of Object.entries(before)) if (path in after) assert.equal(after[path], lot, path); };

test.skipIf(!process.env.T3_ROOT)('a map outlives restarts, a changed list of checkouts, nine worktrees and a merge', options, async t => {
  const { temp, session, repository, stored, heads, caches } = await world(t);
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
  assert.ok(!caches().includes(first[0] ?? ''), 'T3 replaced the cache');
  for (const { lots, unkept } of answers) {
    assertKept(before, lots);
    assert.equal(unkept, undefined);
  }
  const own = answers.slice(0, 9).map(({ lots }, i) => lots[`src/a${i}.ts`]);
  assert.equal(new Set([...own, ...Object.values(before)]).size, 18, 'a worktree’s file took a lot of another');
  const last = trees[8];
  assert.ok(last);
  git(last, 'add', '.');
  git(last, 'commit', '-qm', 'topic');
  git(root, 'merge', '-q', 'b8');
  // The project's repositories keep apart, although their files have the same names.
  const [repositories, merged] = await session([{ act: 'repositories', project: 'alpha' }, doors('alpha')]);
  assert.deepEqual(merged.lots, answers[8]?.lots);
  const other = (Object.values(repositories) as Repository[]).find((row: Repository) => row.name === 'extra');
  const [inner, again] = await session([doors('alpha', { repository: other!.id }), doors('alpha')]);
  assert.equal(Object.keys(inner.lots).length, 3);
  assert.deepEqual(again.lots, merged.lots);
  assert.equal(heads().length, 2);
  for (const secret of ['src', temp, memberKey(root, extra)]) assert.ok(!JSON.stringify(stored()).includes(secret));

  // It leaves the project, and comes back where it was.
  await session([{ act: 'track', project: 'alpha', folders: [] }, doors('alpha')]);
  await add(extra, ['src/a.ts']);
  const [, back] = await session([{ act: 'track', project: 'alpha', folders: [{ name: 'extra', path: extra }] }, { act: 'repositories', project: 'alpha' }]);
  const returned = (Object.values(back) as Repository[]).find((row: Repository) => row.name === 'extra');
  const [grown] = await session([doors('alpha', { repository: returned!.id })]);
  assertKept(inner.lots, grown.lots);
});

test.skipIf(!process.env.T3_ROOT)('a new worker version empties the cache and moves nothing', options, async t => {
  const { temp, session, repository, caches } = await world(t);
  const root = await repository('one', files('src', 5));
  const [, { lots }] = await session([create('alpha', root), doors('alpha')]);
  const [cache] = caches();
  assert.ok(cache);
  const old = join(temp, 'data/test-home/userdata/plugin-project-cache', cache);
  // What T3's prepareWorkerCache does when the version rises: remove the other revisions of this worker.
  await rm(old, { recursive: true });
  await add(root, ['src/a.ts']);
  const [after] = await session([doors('alpha')]);
  assertKept(lots, after.lots);
  assert.equal(Object.keys(after.lots).length, 6);
});

test.skipIf(!process.env.T3_ROOT)('two servers on one data folder never give two files one lot', options, async t => {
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

test.skipIf(!process.env.T3_ROOT)('a server killed between and inside the commits of a map keeps the map it had', options, async t => {
  const { temp, session, repository, stored, heads } = await world(t);
  const root = await repository('one', files('src', 5));
  const [, { lots }] = await session([create('alpha', root), doors('alpha')]);
  const saved = stored(), [head] = heads();
  await add(root, Array.from({ length: 4000 }, (_, i) => `lib/d${i}/a.ts`));
  // The first commits write parts. The next one dies before T3 finishes it.
  for (const crashAt of [2, 3]) {
    await session([doors('alpha')], { crashAt });
    assert.ok(stored().length > saved.length);
    assert.deepEqual(heads(), [head]);
  }
  // The folders are gone when T3 starts again, so nothing completes that save.
  await rename(join(root, 'lib'), join(temp, 'lib'));
  const [after] = await session([doors('alpha')]);
  assert.deepEqual(after, { lots, ms: after.ms });
  assert.deepEqual(stored().map(row => [row.record_key, row.value_json]), saved.map(row => [row.record_key, row.value_json]), 'the remains are gone');
  await rename(join(temp, 'lib'), join(root, 'lib'));
  const [whole] = await session([doors('alpha')]);
  assertKept(lots, whole.lots);
  assert.equal(stored().length, 1 + partsOf(heads()[0]).length);
});

test.skipIf(!process.env.T3_ROOT)('large repositories are saved, also after folders are regenerated and after much churn', options, async t => {
  const { session, repository, stored, heads } = await world(t);
  const show = (project: string, more?: object) => ({ act: 'show', project, ...more });
  const packages = await repository('packages', Array.from({ length: 1020 }, (_, i) => [`packages/p${i}/package.json`, `packages/p${i}/index.ts`]).flat());
  const flat = await repository('flat', files('gen', 8000).concat('src/a.ts')), busy = await repository('busy', files('src', 5));
  const answers = await session([create('packages', packages), show('packages'), create('flat', flat), doors('flat')]);
  const [, first, , { lots }] = answers;
  assert.deepEqual(first, { ms: first.ms });
  for (const [i, folder] of ['gen2', 'gen3', 'gen4'].entries()) {
    await rm(join(flat, i ? 'gen' + (i + 1) : 'gen'), { recursive: true });
    await add(flat, files(folder, 8000));
    const [shown] = await session([doors('flat')]);
    assert.deepEqual(shown, { lots, ms: shown.ms });
  }
  const [, churned, , last] = await session([create('busy', busy), { act: 'churn', project: 'busy', root: busy, files: 6000, rounds: 14 }, show('packages'), doors('busy')]);
  assert.deepEqual(churned, { ms: churned.ms });
  assert.equal(last.unkept, undefined);
  assert.equal(Object.keys(last.lots).length, 5);
  assert.equal(heads().length, 3);
  for (const { value_json } of stored()) assert.ok(Buffer.byteLength(value_json) <= 65_536);
});

test.skipIf(!process.env.T3_ROOT)('a new clone keeps the map, and a copy waits until its original has left the project', options, async t => {
  const { temp, session, repository, heads } = await world(t);
  const root = await repository('one', files('src', 5)), extra = await repository('extra', files('src', 5)), tree = join(temp, 'tree');
  const track = (folders: string[]) => ({ act: 'track', project: 'alpha', folders: folders.map((name: string) => ({ name, path: join(temp, name) })) });
  const repositories = { act: 'repositories', project: 'alpha' };
  const at = async (name: string) => {
    const [found] = await session([repositories]);
    return doors('alpha', { repository: (Object.values(found) as Repository[]).find((row: Repository) => row.name === name)!.id });
  };
  await session([create('alpha', root), track(['extra'])]);
  await session([doors('alpha'), await at('extra')]);
  // A place that planning once more would not give again.
  for (const path of [root, extra]) {
    await add(path, ['src/0.ts', 'src/00.ts']);
    git(path, 'add', '.');
    git(path, 'commit', '-qm', 'more');
  }
  const [before, inner] = await session([doors('alpha'), await at('extra')]);
  // The project's folder is cloned again, and a thread is the first to read it.
  git(temp, 'clone', '-q', root, 'copy');
  await rm(root, { recursive: true });
  await rename(join(temp, 'copy'), root);
  git(root, 'worktree', 'add', '-q', '-b', 'topic', tree);
  const [, thread, project] = await session([{ act: 'thread', project: 'alpha', thread: 'first', worktreePath: tree }, doors('alpha', { thread: 'first' }), doors('alpha')]);
  assert.deepEqual([thread.lots, project.lots], [before.lots, before.lots]);
  assert.equal(heads().length, 2);
  // Another repository moves to a folder that the project lists too. A copy stands in its place and is read first.
  await rename(extra, join(temp, 'moved'));
  git(temp, 'clone', '-q', 'moved', extra);
  await session([track(['extra', 'moved'])]);
  const [copied] = await session([await at('extra')]), [original] = await session([await at('moved')]);
  assert.equal(copied.error, undefined);
  assert.deepEqual(original.lots, inner.lots);
  assert.equal(heads().length, 3);
});

test.skipIf(!process.env.T3_ROOT)('storage that refuses a write, and maps of a later release, stay as they are and say so', options, async t => {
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

  const all = (db: DatabaseSync) => JSON.stringify(db.prepare('SELECT * FROM plugin_project_records ORDER BY 1, 2, 3, 4').all());
  const change = (collection: string, key: string, edit: (value: Saved) => object) => stored(db => {
    const where = 'collection_id=? AND record_key=?';
    const row = db.prepare('SELECT value_json FROM plugin_project_records WHERE ' + where).get(collection, key);
    assert.ok(row);
    const value_json = String(row.value_json);
    db.prepare('UPDATE plugin_project_records SET value_json=? WHERE ' + where).run(JSON.stringify(edit(JSON.parse(value_json))), collection, key);
    return value_json;
  });
  const [mapRow] = stored(db => db.prepare("SELECT record_key FROM plugin_project_records WHERE collection_id='map' AND record_key LIKE 'map:%'").all() as Row[]);
  assert.ok(mapRow);
  const key = mapRow.record_key;
  const newer = change('map', key, ({ stamp, ...head }) => ({ ...head, format: 2, stamp: stampOf({ ...head, format: 2 }) }));
  const claim = change('land', 'place', ({ claim, coast }) => ({ coast, claim: { ...claim, land: claim.land.map((run: object) => ({ ...run, layout: 2 })) } }));
  const before = stored(all);
  const [refused, place] = await session([doors('alpha'), { act: 'land', project: 'alpha' }]);
  assert.deepEqual([refused.error, place.error], ['incompatible', 'incompatible']);
  assert.equal(stored(all), before);
  // The upgrade: the release that knows them reads its own records again.
  change('map', key, () => JSON.parse(newer));
  change('land', 'place', () => ({ ...JSON.parse(claim), painted: true }));
  const [again, claimed] = await session([doors('alpha'), { act: 'land', project: 'alpha' }]);
  assert.deepEqual([again.lots, claimed.value], [kept.lots, land.value]);
});

test.skipIf(!process.env.T3_ROOT)('a removed project gives no map to the next one at the same folder', options, async t => {
  const { session, repository, caches, stored, heads } = await world(t);
  const root = await repository('one', files('src', 5));
  await session([create('alpha', root), doors('alpha')]);
  const initial = caches();
  assert.ok(initial.length > 0);
  const original = stored();
  await session([{ act: 'remove', project: 'alpha' }]);
  const [gone, , next] = await session([{ act: 'land', project: 'alpha' }, create('beta', root), doors('beta')]);
  assert.ok(gone.error);
  assert.equal(Object.keys(next.lots).length, 5);
  // The project and archived-land workers each have a cache. Neither may survive removal.
  const current = caches();
  assert.equal(current.length, initial.length);
  assert.deepEqual(current.filter(name => initial.includes(name)), []);
  // The pinned host soft-deletes projects. Its retained records are outside the
  // replacement project's scope, even when it opens the very same checkout.
  assert.deepEqual(stored().filter(row => row.project_id === 'alpha'), original);
  assert.ok(stored().some(row => row.project_id === 'beta'));
  assert.equal(new Set(heads().map(({ salt }) => salt)).size, 2, 'the two maps share no name');
});
