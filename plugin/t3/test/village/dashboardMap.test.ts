import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, existsSync, openSync, statSync } from 'node:fs';
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, rs, test, type TestContext } from '@rstest/core';
import { setTimeout as pause } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';
import * as Effect from 'effect/Effect';
import * as Semaphore from 'effect/Semaphore';
import { bundleWorker } from '../../bundleWorker.mjs';
import { dashboardLand, defaultMapFile, type SavedLand } from '../../src/core/dashboardLand.ts';
import { installDashboard, installStandalone, isolatedHome, openDashboard } from '../standaloneFixture.mjs';
import type { DashboardCheckout } from '../../src/core/dashboardProjects.ts';
import type { LastingMap } from '../../src/core/lastingMap.mjs';

type Identity = DashboardCheckout;
type RequestInput = Record<string, unknown>;
type PageCursor = { offset: number };
type Place = Pick<NonNullable<ReturnType<SavedLand['get']>>, 'gate' | 'land'>;
type Page = Identity & {
  entries: { path: string; parcel?: number; entrance: { row: number } }[];
  tips: { name: string; worktree: string | null }[];
  next: PageCursor | null;
  head: string;
  generation: string;
  coverage: unknown;
  total: number;
};
type Answers = {
  projects: (Identity & { label: string })[];
  directory: Page;
  land: Identity & Place;
  routes: Identity & {
    head: string;
    generation: string;
    nodes: { id: string; path: string }[];
    edges: { id: string; source: string; target: string; kind: string; authority: string }[];
    coverage: { limitations: string[] };
  };
  file: Identity & {
    text: string;
    digest: string;
    coverage: { state: string };
    symbols: { id: string; qualifiedName: string; startLine: number; endLine: number }[];
  };
  places: Identity & { data: string; gzip?: boolean };
};
type Notice = { state: string; reason: string; file: string };
type DashboardMap = Record<string, Place & { files: Record<string, number | string> }>;
type DashboardOptions = { shell?: string; only?: number };
type Cleanup = { onTestFinished: (close: () => Promise<void>) => void };

const maxConcurrency = 3;
rs.setConfig({ maxConcurrency });
// Rstest limits concurrent tests, but a concurrent suite also holds a fixture.
const slots = Semaphore.makeUnsafe(maxConcurrency);

function concurrentCase(name: string, run: (context: TestContext) => Promise<void>) {
  test.concurrent(name, async t => {
    await Effect.runPromise(slots.take(1));
    try {
      await run(t);
    } finally {
      t.onTestFinished(async () => { await Effect.runPromise(slots.release(1)); });
    }
  });
}

const posix = process.platform !== 'win32';
// Root ignores file modes.
const modes = posix && process.getuid?.() !== 0;
const real = defaultMapFile();
const realState = () => existsSync(real) ? statSync(real).mtimeMs : null;
const realBefore = realState();
let scratch: string;
let install: Awaited<ReturnType<typeof installStandalone>>;
beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'td-dashboard-map-'));
  scratch = await realpath(scratch);
  install = await installStandalone(scratch);
  await installDashboard(install);
  // The shipped worker. Its source also loads modules that the staged files leave out.
  await writeFile(join(install.root, 'plugin/t3/engine.mjs'), await bundleWorker({ externalEffect: true }));
});
afterAll(async () => {
  if (scratch) await rm(scratch, { recursive: true, force: true });
  assert.equal(realState(), realBefore, 'A test dashboard wrote to the real home');
});

function suiteFixture<T>(create: (cleanup: Cleanup) => Promise<T>) {
  const close: (() => Promise<void>)[] = [];
  let fixture: T;
  beforeAll(async () => {
    await Effect.runPromise(slots.take(1));
    fixture = await create({
      onTestFinished(callback) {
        close.push(callback);
      },
    });
  });
  afterAll(async () => {
    try {
      await Promise.all(close.map(cleanup => cleanup()));
    } finally {
      await Effect.runPromise(slots.release(1));
    }
  });
  return () => fixture;
}

/** A temporary home and real checkouts. Every launch is a new process. */
async function world(t: Cleanup, names: readonly string[]) {
  const temp = await mkdtemp(join(scratch, 'world-'));
  const home = join(temp, 'home');
  await mkdir(home);
  const env = { ...install.env, ...isolatedHome(home) };
  const roots = Object.fromEntries(names.map(name => [name, join(temp, name)]));
  const root = (name: string) => {
    const path = roots[name];
    assert.ok(path, name);
    return path;
  };
  const git = (name: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', ...args],
    { cwd: root(name), env, encoding: 'utf8' });
  const commit = async (name: string, files: readonly string[]) => {
    for (const file of files) await writeFile(join(root(name), file), 'export const secretBody = 1;\n');
    git(name, 'add', '.');
    git(name, 'commit', '-qm', 'more');
  };
  for (const name of names) {
    await mkdir(root(name));
    git(name, 'init', '-q', '-b', 'main');
    await commit(name, ['m.ts', 'n.ts', 'o.ts']);
  }
  let launches = 0;
  async function launch(primary: string, others: string[] = [], args: string[] = [], options: DashboardOptions = {}) {
    const registry = join(temp, `projects-${++launches}.json`);
    const grant = (states: Record<string, 'active' | 'archived'>) => writeFile(registry, JSON.stringify(Object.entries(states).map(([name, state]) => ({ root: root(name), state }))));
    await grant(Object.fromEntries(others.map(name => [name, 'active'])));
    const dashboard = await openDashboard(t, { ...install, env }, scratch,
      [root(primary), '--dashboard', '--dashboard-projects', registry, ...args], options);
    const request = async <Body = unknown>(name: string, input: RequestInput): Promise<{ status: number; body: Body }> =>
      dashboard.request(name, input);
    const ask = async <Name extends keyof Answers>(name: Name, input: RequestInput): Promise<Answers[Name]> => {
      const { status, body } = await request<Answers[Name]>(name, input);
      assert.equal(status, 200, JSON.stringify(body));
      return body;
    };
    const projects = async () => Object.fromEntries((await ask('projects', {})).map(({ label, projectId, checkoutId }) => [label, { projectId, checkoutId }]));
    const rows = await projects();
    const place = async (name: string) => {
      const { gate, land } = await ask('land', { ...rows[name] });
      return { gate, land };
    };
    /** The address of every file in the checkout's top folder. */
    const files = async (name: string) => {
      const found: DashboardMap[string]['files'] = {};
      for (let next: PageCursor | null = { offset: 0 }; next;) {
        const page: Page = await ask('directory', { ...rows[name], directory: '', branches: false, ...next });
        for (const { path, parcel, entrance } of page.entries) found[path] = parcel ?? 'row ' + entrance.row;
        next = page.next;
      }
      return found;
    };
    return { ...dashboard, request, notices: (): Notice[] => dashboard.notices(), ask, rows, projects, grant, place, files, async map() {
      const map: DashboardMap = {};
      for (const name of Object.keys(rows)) map[name] = { ...await place(name), files: await files(name) };
      return map;
    } };
  }
  return { temp, home, roots, git, commit, launch, file: defaultMapFile(process.platform, env, home) };
}

/** Everything seen before stands where it stood. */
function assertKept(seen: DashboardMap, now: DashboardMap) {
  for (const [name, { gate, land, files }] of Object.entries(seen)) {
    const place = now[name];
    assert.ok(place, name);
    assert.equal(place.gate, gate, name);
    assert.deepEqual(place.land.slice(0, land.length), land, name);
    for (const [path, lot] of Object.entries(files)) assert.equal(place.files[path], lot, `${name}/${path}`);
  }
}
type Opening = ReturnType<Awaited<ReturnType<typeof world>>['launch']>;
type Dashboard = Awaited<Opening>;
function session(opening: Opening): Promise<DashboardMap>;
function session<T>(opening: Opening, use: (dashboard: Dashboard) => Promise<T>): Promise<T>;
async function session<T>(opening: Opening, use?: (dashboard: Dashboard) => Promise<T>) {
  const dashboard = await opening;
  try { return await (use ? use(dashboard) : dashboard.map()); } finally { await dashboard.close(); }
};
const records = (file: string) => {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare('SELECT project, revision, path, record FROM tracedecay_decisions ORDER BY revision').all(); } finally { db.close(); }
};
const digest = async (file: string) => createHash('sha256').update(await readFile(file)).digest('hex');

test('the default file follows each platform', () => {
  const at = (platform: string, env: NodeJS.ProcessEnv, home: string) => defaultMapFile(platform, env, home);
  assert.equal(at('darwin', { XDG_STATE_HOME: '/x' }, '/Users/a'), '/Users/a/Library/Application Support/tracedecay/dashboard-map.sqlite');
  assert.equal(at('linux', {}, '/home/a'), '/home/a/.local/state/tracedecay/dashboard-map.sqlite');
  assert.equal(at('linux', { XDG_STATE_HOME: '/state' }, '/home/a'), '/state/tracedecay/dashboard-map.sqlite');
  // XDG tells applications to ignore a relative path.
  assert.equal(at('linux', { XDG_STATE_HOME: 'state' }, '/home/a'), '/home/a/.local/state/tracedecay/dashboard-map.sqlite');
  assert.equal(at('win32', { LOCALAPPDATA: 'D:\\Local' }, 'C:\\Users\\a'), 'D:\\Local\\tracedecay\\dashboard-map.sqlite');
  assert.equal(at('win32', {}, 'C:\\Users\\a'), 'C:\\Users\\a\\AppData\\Local\\tracedecay\\dashboard-map.sqlite');
});

// Every case has its own home, so slow launches can overlap.
describe('the saved map', () => {
  concurrentCase('a restart with no flags moves nothing after a checkout is added and 18 commits', async t => {
    const { home, roots, file, commit, launch } = await world(t, ['one', 'two', 'three']);
    const seen = await session(launch('one', ['two']), async dashboard => {
      const map = await dashboard.map();
      assert.match(await dashboard.page(), /data-history="disabled"/);
      // The textures inside a building model load from blob addresses. Nothing else may leave this origin.
      assert.match((await dashboard.policy()) ?? '', /^default-src 'none';.* connect-src 'self' blob:;/);
      const impact = (await dashboard.request<{ projectRevision: number }>('fileImpact', { path: 'm.ts' })).body;
      assert.equal(impact.projectRevision, 0);
      const refused = await dashboard.request('remember', { path: 'm.ts', digest: 'a'.repeat(64), worktree: 'a'.repeat(64), note: 'Private note', projectRevision: 0 });
      assert.notEqual(refused.status, 200);
      assert.deepEqual(dashboard.notices(), []);
      return map;
    });
    // The reader reconstructs lots from the last 16 commits. These sort before the existing files.
    for (let i = 0; i < 18; i++) await commit('one', [`a-${i}.ts`]);
    const now = await session(launch('three', ['two', 'one']));
    assertKept(seen, now);
    assert.equal(new Set(Object.values(now).map(({ gate }) => gate)).size, 3);
    assert.deepEqual(await session(launch('one', ['three', 'two'])), now);

    if (posix) {
      assert.equal(statSync(file).mode & 0o777, 0o600);
      assert.equal(statSync(dirname(file)).mode & 0o777, 0o700);
    }
    const rows = records(file);
    assert.deepEqual(new Set(rows.map(row => row.project)), new Set(['dashboard-land']));
    assert.equal(rows.length, 4);
    const bytes = (await readFile(file)).toString('latin1');
    for (const text of [...Object.values(roots), home, 'a-3.ts', 'm.ts', 'secretBody', 'Private note', 'Fixture'])
      assert.ok(!bytes.includes(text), text);
    assert.deepEqual((await session(launch('one'), dashboard => dashboard.map())).one, now.one);
  });

  concurrentCase('two dashboards on the default file agree, and new files keep the lots seen first', async t => {
    const { roots, launch } = await world(t, ['one', 'two', 'three']);
    const [a, b, c] = await Promise.all([launch('one', ['two']), launch('one'), launch('three')]);
    const [left, same, other] = await Promise.all([a.map(), b.map(), c.map()]);
    assert.deepEqual(same.one, left.one);
    assert.equal(new Set([left.one!, left.two!, other.three!].map(({ gate }) => gate)).size, 3);
    const bands = [left.one!, left.two!, other.three!].flatMap(({ land }) => land.flatMap(({ band, bands }) => Array.from({ length: bands }, (_, i) => band + i)));
    assert.equal(new Set(bands).size, bands.length);

    // A name picks its side of the street, so several files are needed to compete for one lot.
    const write = (letter: string) => Promise.all([1, 2, 3, 4].map(i => writeFile(join(roots.one!, `${letter}${i}.ts`), '')));
    // The first dashboard sees z, then y. The second sees both at once and would place y first.
    await write('z');
    const first = await a.files('one');
    await write('y');
    const second = await b.files('one');
    for (const [path, lot] of Object.entries(first)) assert.equal(second[path], lot, path);
    assert.deepEqual(await a.files('one'), second);
    await write('x');
    const [together, again] = await Promise.all([a.files('one'), b.files('one')]);
    assert.deepEqual(together, again);
    await Promise.all([a.close(), b.close(), c.close()]);
    const next = await session(launch('two', ['three', 'one']));
    assert.deepEqual(next.one!.files, together);
    assertKept({ ...left, ...other }, next);
  });

  concurrentCase('files return to their lots after a branch switch, a restart and another dashboard', async t => {
    const { temp, roots, commit, git, launch } = await world(t, ['one']);
    git('one', 'switch', '-qc', 'topic');
    await commit('one', ['a.ts', 'b.ts', 'c.ts', 'd.ts']);
    const history = ['--history', join(temp, 'review.sqlite')];
    const topic = await session(launch('one', [], history));
    git('one', 'switch', '-q', 'main');
    await commit('one', ['e.ts', 'f.ts', 'g.ts', 'h.ts']);
    // Two dashboards on one checkout read the same files, so they share its lots.
    const [a, b] = await Promise.all([launch('one'), launch('one', [], history)]);
    const main = await a.map();
    assert.deepEqual(await b.map(), main);
    git('one', 'switch', '-q', 'topic');
    assert.deepEqual(await b.map(), topic);
    assert.deepEqual(await a.map(), topic);
    await Promise.all([a.close(), b.close()]);
    git('one', 'switch', '-q', 'main');
    assert.deepEqual(await session(launch('one')), main);
    // A linked worktree on the other branch has its own place and lots.
    roots.linked = join(temp, 'linked');
    git('one', 'worktree', 'add', '-q', roots.linked, 'topic');
    const both = await session(launch('one', ['linked']));
    assert.deepEqual(both.one, main.one);
    assert.notEqual(both.linked!.gate, both.one!.gate);
    await commit('linked', ['i.ts']);
    assertKept(both, await session(launch('linked', ['one'])));
  });

  concurrentCase('adding --history and dropping it again moves nothing, even when it held another map', async t => {
    const { temp, file, commit, launch } = await world(t, ['one', 'two', 'three', 'four']);
    const history = ['--history', join(temp, 'review.sqlite')];
    // This history learned its map while nothing else was saved.
    const apart = await session(launch('two', ['one'], [...history, '--dashboard-map', 'off']));
    assert.equal(existsSync(file), false);
    await commit('one', ['a.ts', 'b.ts']);
    const plain = await session(launch('one'));
    assert.notDeepEqual(plain.one!.files, apart.one!.files);

    const added = await session(launch('one', ['two', 'three'], history));
    assertKept(plain, added);
    await commit('three', ['a.ts']);
    const dropped = await session(launch('four', ['three', 'two', 'one']));
    assertKept(added, dropped);
    const back = await session(launch('one', ['two', 'three', 'four'], history));
    assert.deepEqual(back, dropped);
    // Each file holds the whole map, so losing either one moves nothing.
    await rm(file);
    assert.deepEqual(await session(launch('one', ['two', 'three', 'four'], history)), back);
    assert.deepEqual(await session(launch('one', ['two', 'three', 'four'])), back);
  });

  concurrentCase('the command opens a folder of repositories, and a restart keeps each of them in place', async t => {
    const { temp, roots, launch } = await world(t, ['one', 'two']);
    roots.estate = join(temp, 'estate');
    await mkdir(roots.estate);
    await writeFile(join(roots.estate, 'todo.txt'), '');
    for (const name of ['one', 'two']) await rename(roots[name]!, join(roots.estate, name));
    const seen = await session(launch('estate'), async dashboard => {
      const { status } = await dashboard.request('source', { symbol: { filePath: 'todo.txt', name: 'x' } });
      assert.equal(status, 404, 'A folder has no symbols to look up');
      return dashboard.map();
    });
    assert.deepEqual(Object.keys(seen).sort(), ['estate', 'one', 'two']);
    assert.deepEqual(Object.keys(seen.one!.files).sort(), ['m.ts', 'n.ts', 'o.ts']);
    await rename(join(roots.estate, 'one'), join(temp, 'one'));
    const without = await session(launch('estate'));
    assert.deepEqual(without.two, seen.two);
    assert.equal(without.one, undefined);
    await rename(join(temp, 'one'), join(roots.estate, 'one'));
    assert.deepEqual(await session(launch('estate')), seen);
  });

  concurrentCase('--dashboard-map names another file or turns saving off', async t => {
    const { temp, roots, file, launch } = await world(t, ['one', 'two']);
    const off = await session(launch('one', [], ['--dashboard-map', 'off']), async dashboard => {
      await dashboard.map();
      return dashboard.notices();
    });
    assert.deepEqual(off, []);
    const named = join(temp, 'maps', 'mine.sqlite');
    const seen = await session(launch('two', ['one'], ['--dashboard-map', named]));
    assert.deepEqual(await session(launch('one', ['two'], ['--dashboard-map', named])), seen);
    // One file may be both.
    assert.deepEqual(await session(launch('one', ['two'], ['--dashboard-map', named, '--history', join(temp, 'maps/../maps/mine.sqlite')])), seen);
    const inside = join(roots.two!, 'state', 'map.sqlite');
    const notices = await session(launch('one', ['two'], ['--dashboard-map', inside]), async dashboard => {
      await dashboard.map();
      return dashboard.notices();
    });
    assert.deepEqual(notices.map(({ state, reason, file }) => ({ state, reason, file })), [{ state: 'map-not-saved', reason: 'denied', file: inside }]);
    assert.equal(existsSync(dirname(inside)), false);
    assert.equal(existsSync(file), false);
  });

  describe.concurrent('a file that cannot be used leaves the map open, says so once and stays as it was', () => {
    const setup = suiteFixture(async t => {
      const { temp, home, file, launch, commit } = await world(t, ['one', 'two']);
      const seen = await session(launch('one'));
      const good = join(temp, 'good.sqlite');
      await cp(file, good);
      await commit('one', ['a.ts']);
      return { home, file, launch, seen, good };
    });
    const sql = (text: string) => (file: string) => {
      const db = new DatabaseSync(file);
      try { db.exec(text); } finally { db.close(); }
    };
    const damageLots = (file: string) => {
      const db = new DatabaseSync(file);
      try {
        const record = db.prepare("SELECT record FROM tracedecay_decisions WHERE path<>''").get()?.record;
        assert.ok(typeof record === 'string');
        const map: { next: number } = JSON.parse(record);
        db.prepare("UPDATE tracedecay_decisions SET record=? WHERE path<>''").run(JSON.stringify({ ...map, next: map.next + 1 }));
      } finally { db.close(); }
    };
    const cases: Record<string, readonly [
      arrange: (file: string) => unknown,
      reason: string,
      kept?: boolean,
      options?: DashboardOptions,
    ]> = {
      'later table': [sql('CREATE TABLE tracedecay_later (a)'), 'incompatible'],
      // Only the damaged record is out of use. The places beside it are still saved.
      'damaged lots': [damageLots, 'invalid-record', false, { only: 1 }],
      'damaged file': [(file: string) => writeFile(file, 'not a database'.repeat(400), { mode: 0o600 }), 'unavailable'],
      ...(posix && {
        ...(modes && { 'read-only': [(file: string) => chmod(file, 0o400), 'unavailable', true] }),
        'readable by others': [(file: string) => chmod(file, 0o644), 'denied'],
        'full disk': [() => {}, 'unavailable', true, { shell: 'ulimit -f 1' }],
      }),
    };
    for (const [name, [arrange, reason, kept, options]] of Object.entries(cases)) test.sequential(name, async () => {
      const { file, launch, seen, good } = setup();
      await rm(file, { force: true });
      await cp(good, file);
      await chmod(file, 0o600);
      await arrange(file);
      const only = options?.only;
      const content = only ? () => JSON.stringify(records(file)[only]) : () => digest(file);
      const before = await content();
      await session(launch('one', ['two'], [], options), async dashboard => {
        const map = await dashboard.map();
        assert.notEqual(map.one!.gate, map.two!.gate);
        if (kept) assertKept(seen, map);
        assert.deepEqual(await dashboard.map(), map);
        const notices = dashboard.notices();
        assert.deepEqual(notices.map(({ state, reason }) => ({ state, reason })), [{ state: 'map-not-saved', reason }]);
        assert.equal(notices[0]!.file, file);
      });
      assert.equal(await content(), before);
    });
    test.sequential('a missing file is saved again', async () => {
      const { file, launch } = setup();
      await rm(dirname(file), { recursive: true });
      const map = await session(launch('one', ['two']));
      assert.deepEqual(await session(launch('one', ['two'])), map);
    });
    if (modes) test.sequential('a home that cannot be written', async () => {
      const { home, file, launch } = setup();
      await rename(home, home + '-old');
      await mkdir(home, { mode: 0o500 });
      await session(launch('one', ['two']), async dashboard => {
        await dashboard.map();
        assert.deepEqual(dashboard.notices().map(({ reason }) => reason), ['unavailable']);
      });
      assert.equal(existsSync(file), false);
    });
  });

  concurrentCase('a removed or revoked checkout is not listed because its place was saved', async t => {
    const { roots, launch } = await world(t, ['one', 'two', 'three']);
    const seen = await session(launch('one', ['two', 'three']), async dashboard => {
      const map = await dashboard.map();
      await dashboard.grant({ two: 'archived', three: 'active' });
      assert.deepEqual(Object.keys(await dashboard.projects()), ['one', 'three']);
      assert.equal((await dashboard.request('land', dashboard.rows.two!)).status, 403);
      return { map, revoked: dashboard.rows.two! };
    });
    await session(launch('one', ['three']), async dashboard => {
      assert.deepEqual(Object.keys(await dashboard.projects()), ['one', 'three']);
      const refused = await dashboard.request('land', seen.revoked);
      assert.deepEqual([refused.status, refused.body], [403, { state: 'denied' }]);
      await rm(roots.three!, { recursive: true });
      assert.deepEqual(Object.keys(await dashboard.projects()), ['one']);
      assert.equal((await dashboard.request('land', dashboard.rows.three!)).status, 403);
    });
    // Access returns on a later launch, at the same address.
    assertKept({ two: seen.map.two! }, await session(launch('one', ['two'])));
  });

  concurrentCase('the file forgets the checkouts opened longest ago before it grows past its limits', async () => {
    const file = join(await mkdtemp(join(scratch, 'growth-')), 'map.sqlite');
    const id = (text: string | number) => createHash('sha256').update(String(text)).digest('hex');
    const open = (ids: readonly string[]) => dashboardLand({ map: file }, ids.map(placeId => ({ root: file, placeId })), reason => assert.fail(reason));
    const add = (names: readonly string[]) => (saved: SavedLand): SavedLand => {
      let next = Math.max(0, ...[...saved.values()].map(({ gate }) => gate + 1));
      return new Map([...saved, ...names.filter(name => !saved.has(name)).map(name => [name, { gate: next, land: [{ band: ++next, bands: 1, width: 1 }], settled: 0 }] as const)]);
    };
    const mine = [id('mine')] as const;
    const first = await Effect.runPromise(open(mine).settle(add(mine)));
    await Effect.runPromise(open([]).settle(add(Array.from({ length: 900 }, (_, i) => id(i)))));
    await Effect.runPromise(open(mine).places);
    const after = await Effect.runPromise(open([]).settle(add(Array.from({ length: 600 }, (_, i) => id('later' + i)))));
    assert.equal(after.size, 1024);
    assert.deepEqual(after.get(mine[0]), first.get(mine[0]), 'a checkout in use stays');
    assert.equal(after.has(id(0)), false);

    type MutableFilePart = { stamp: string | undefined; rest: Record<string, string> };
    type PlaceOn = (map: LastingMap | undefined, paths: string[], options: { salt?: string }) =>
      { map: LastingMap & { files: { parts: MutableFilePart[] } } };
    const { placeOn, packMap, unpackMap } = await import('../../src/core/lastingMap.mjs') as
      typeof import('../../src/core/lastingMap.mjs') & { placeOn: PlaceOn };
    const signal = new AbortController().signal;
    /** A map of 8 MiB, most of it a field from a later release. */
    const large = (i: number) => {
      const { map } = placeOn(undefined, ['a.ts'], { salt: id(i) });
      // This deliberately edits the internal part to simulate a later release.
      const [part] = map.files.parts;
      assert.ok(part);
      part.stamp = undefined;
      part.rest = { later: 'x'.repeat(8 * 1024 * 1024) };
      return unpackMap(packMap(placeOn(map, ['a.ts', 'b.ts'], {}).map));
    };
    const add8 = async (i: number) => { const { lots } = open([]); assert.equal(await lots.save(id(i), large(i), (await lots.previous(id(i)))?.stamp, signal), true); };
    for (let i = 0; i < 12; i++) await add8(i);
    const kept = records(file).filter(row => row.path);
    assert.deepEqual(kept.map(row => row.path), Array.from({ length: 7 }, (_, i) => id(i + 5)));
    const { size } = statSync(file);
    assert.ok(size < 80 * 1024 * 1024, String(size));
    for (let i = 0; i < 3; i++) await add8(i);
    assert.ok(statSync(file).size <= size * 1.02);
  });
});

/**
 * Two linked worktrees of one repository, `left` and `right`. They hold the
 * same paths, and every body names its own side.
 */
async function worktrees(t: Cleanup) {
  const made = await world(t, ['left']);
  const { temp, roots, git, launch } = made;
  roots.right = join(temp, 'right');
  const pipe = (name: Side) => join(temp, name + '.pipe');
  const source = (side: string) => `export function ${side}Only(value: unknown) { return value; }\n`;
  git('left', 'config', 'extensions.worktreeConfig', 'true');
  git('left', 'worktree', 'add', '-q', '-b', 'topic', roots.right);
  for (const side of ['left', 'right'] as const) {
    const files = {
      'src/app.ts': `import { ${side}Only } from './part.ts';\nexport function entry() { return ${side}Only(1); }\n`,
      'src/part.ts': source(side), 'data.bin': Buffer.from([0, 1]),
      ...Object.fromEntries(Array.from({ length: 14 }, (_, i) => [`note${i}.md`, side])),
    };
    await mkdir(join(roots[side]!, 'src'));
    for (const [path, body] of Object.entries(files)) await writeFile(join(roots[side]!, path), body);
    await symlink(temp, join(roots[side]!, 'outside'));
    git(side, 'add', '.');
    git(side, 'commit', '-qm', 'one side');
    git(side, 'config', '--worktree', 'core.excludesFile', pipe(side));
  }
  const dashboard = await launch('left', ['right']);
  const { ask, request, rows } = dashboard;
  const paths = ['src/app.ts', 'src/part.ts'];
  const body = { path: 'src/part.ts', startLine: 1, endLine: 1 };
  const inputs = (head?: string) => ({ directory: { directory: '', offset: 0, branches: false }, routes: { head, paths },
    file: { head, ...body }, places: { head, path: 'src/app.ts' }, land: {} });
  /** One answer about a worktree, without the time it was given. */
  const see = async <Name extends WorktreeMethod>(side: Side, name: Name, head?: string): Promise<Answers[Name]> => {
    const at = rows[side];
    assert.ok(at, side);
    const answer = await ask(name, { ...at, ...inputs(head)[name] });
    assert.deepEqual([answer.projectId, answer.checkoutId], [at.projectId, at.checkoutId]);
    Reflect.deleteProperty(answer, 'observedAt');
    if (name === 'places') {
      const places = answer as Answers['places'];
      const room = Buffer.from(places.data, 'base64');
      places.data = (places.gzip ? gunzipSync(room) : room).toString();
    }
    return answer;
  };
  const view = async (side: Side) => {
    const directory = await see(side, 'directory');
    const { head } = directory;
    return { directory, routes: await see(side, 'routes', head), file: await see(side, 'file', head),
      places: await see(side, 'places', head), land: await see(side, 'land', head) };
  };
  // Git opens core.excludesFile and then the worktree's .gitignore. The first
  // open proves admission. The second holds only this worktree while its peer reads.
  const hold = async <T>(side: Side, start: () => Promise<T>, during: () => Promise<void>) => {
    const admission = pipe(side), exclude = join(roots[side]!, '.gitignore');
    execFileSync('mkfifo', [admission, exclude]);
    let early = false;
    const answer = start();
    const settled = () => { early = true; };
    answer.then(settled, settled);
    const release = async (file: string) => {
      while (!early) {
        let writer;
        try {
          writer = openSync(file, constants.O_WRONLY | constants.O_NONBLOCK);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENXIO') throw error;
          await pause(5);
          continue;
        }
        try { await rm(file); } finally { closeSync(writer); }
        return;
      }
      assert.fail('The answer did not wait for ' + file + ': ' + JSON.stringify(await answer));
    };
    try {
      await release(admission);
      try { await during(); } finally { await release(exclude); }
      return await answer;
    } finally {
      await Promise.all([admission, exclude].map(file => rm(file, { force: true })));
    }
  };
  return { ...made, dashboard, ask, request, rows, paths, body, inputs, source, see, view, hold };
}
type WorktreeView = Awaited<ReturnType<Awaited<ReturnType<typeof worktrees>>['view']>>;
type Side = 'left' | 'right';
type WorktreeMethod = 'directory' | 'routes' | 'file' | 'places' | 'land';

const denied = { status: 403, body: { state: 'denied' } }, stale = { status: 409, body: { state: 'stale' } };

concurrentCase('the standalone dashboard checks unused functions only on request in an authorized checkout', async t => {
  const { roots, git, launch } = await world(t, ['app', 'library']);
  const path = 'm.ts';
  const file = join(roots.library!, path);
  const text = 'export function entry() {}\nfunction spareHelper() {}\n';
  await writeFile(file, text);
  const { rows, ask, request, grant } = await launch('app', ['library']);
  const head = git('library', 'rev-parse', 'HEAD').trim();
  const query = { ...rows.library, head, paths: [path] };
  const ordinary = await ask('routes', query);
  assert.ok(!('unused' in ordinary));
  const review = { ...query, generation: ordinary.generation, reviewUnused: true };
  assert.partialDeepStrictEqual(await ask('routes', review), {
    ...rows.library, head, generation: ordinary.generation,
    unused: { limited: false, candidates: [{ path, name: 'spareHelper', startLine: 2 }] },
  });
  const invalid = { status: 400, body: { state: 'invalid-input' } };
  assert.deepEqual(await request('routes', { ...review, reviewUnused: 'yes' }), invalid);
  assert.deepEqual(await request('routes', { ...review, paths: ['../m.ts'] }), invalid);
  const route = { head, paths: [path], generation: ordinary.generation, edgeId: '0'.repeat(64), reviewUnused: true };
  assert.deepEqual(await request('file', { ...rows.library, head, path, startLine: 1, endLine: 1, route }), invalid);
  await writeFile(file, text + 'spareHelper();\n');
  assert.deepEqual(await request('routes', review), stale);
  await grant({ library: 'archived' });
  assert.deepEqual(await request('routes', review), denied);
});

describe.skipIf(!posix)('two worktrees of one repository', () => {
  concurrentCase('a branch search does not confirm the folder name of a worktree', async t => {
    const { ask, rows } = await worktrees(t); // The folder `right` has the branch `topic`.
    const names = async (search: string) => (await ask('directory', { ...rows.left, directory: '', branches: true, offset: 0, search }))
      .tips.map(tip => [tip.name, tip.worktree]);
    assert.deepEqual(await names('topic'), [['topic', null]]);
    assert.deepEqual(await names('right'), []);
  });

  concurrentCase('pages, routes and sources belong to the worktree they name, and to its revision', async t => {
    const { roots, git, ask, request, rows, paths, body, source, view } = await worktrees(t);
    assert.equal(rows.left!.projectId, rows.right!.projectId);
    assert.notEqual(rows.left!.checkoutId, rows.right!.checkoutId);
    const both = { left: await view('left'), right: await view('right') };
    for (const [side, other] of [['left', 'right'], ['right', 'left']] as const) {
      const { directory: page, routes, file } = both[side], at = rows[side], { head } = page;
      assert.doesNotMatch(JSON.stringify(both[side]), new RegExp(other));

      assert.equal(head, git(side, 'rev-parse', 'HEAD').trim());
      const count = git(side, 'ls-files').trim().split('\n').length;
      assert.deepEqual([page.entries.length, page.coverage], [12, { files: count, entries: page.total, partial: false }]);
      const last = await ask('directory', { ...at, directory: '', branches: false, ...page.next });
      assert.deepEqual([last.generation, last.head, last.next], [page.generation, head, null]);
      assert.equal(new Set([...page.entries, ...last.entries].map(entry => entry.path)).size, page.total);
      // The place reached in one worktree is not a place in the other.
      assert.deepEqual(await request('directory', { ...rows[other], directory: '', branches: false, ...page.next }), stale);

      const nodes = new Map(routes.nodes.map(node => [node.id, node]));
      const symbol = file.symbols.find(row => row.qualifiedName === `src/part.ts::${side}Only`);
      assert.ok(symbol);
      const roads = routes.edges.map(({ source, target, kind, authority }) => [nodes.get(source)!.path, nodes.get(target)!.path, target === symbol.id, kind, authority]);
      assert.deepEqual(roads.sort(), [
        ['src/app.ts', 'src/part.ts', false, 'imports', 'module_resolved'],
        ['src/app.ts', 'src/part.ts', true, 'calls', 'name_resolved'],
        ['src/app.ts', 'src/part.ts', true, 'imports', 'name_resolved'],
      ]);
      assert.equal(routes.head, head);
      // Static evidence only: no field holds an agent, a journey or a run.
      assert.deepEqual(Object.keys(routes).sort(),
        ['buildings', 'checkoutId', 'coverage', 'edges', 'generation', 'head', 'nodes', 'projectId', 'state']);
      assert.ok(routes.coverage.limitations.some(text => /do not record agent travel/.test(text)));
      for (const query of [{ head: both[other].directory.head }, { head, generation: both[other].routes.generation }])
        assert.deepEqual(await request('routes', { ...at, paths, ...query }), stale);
      assert.deepEqual(await request('routes', { ...at, head, paths: ['data.bin'] }), { status: 409, body: { state: 'unavailable' } });

      assert.deepEqual([file.text, file.digest, symbol.startLine, symbol.endLine, file.coverage.state],
        [source(side), createHash('sha256').update(source(side)).digest('hex'), 1, 1, 'indexed']);
      const door = { ...body, head, digest: file.digest };
      for (const { id: edgeId } of routes.edges) {
        const route = { paths, head, generation: routes.generation, edgeId };
        assert.equal((await ask('file', { ...at, ...door, route })).text, source(side));
        // A road leads only to its own end, and only in its own worktree.
        assert.deepEqual(await request('file', { ...at, ...door, path: 'src/app.ts', digest: undefined, route }), stale);
        assert.deepEqual(await request('file', { ...rows[other], ...body, head: both[other].directory.head, route: { ...route, head: both[other].directory.head } }), stale);
      }
      for (const [path, state, reason] of [['data.bin', 'unsupported', 'binary'], ['outside', 'boundary', 'outside'], ['gone.ts', 'boundary', 'missing']])
        assert.partialDeepStrictEqual(await ask('file', { ...at, ...body, head, path }), { state, reason, path });
    }
    // An edit without a commit keeps the revision, so the generation has to refuse it.
    const { directory: { head }, routes: { generation } } = both.right;
    await writeFile(join(roots.right!, 'src/part.ts'), source('edited'));
    assert.deepEqual(await request('routes', { ...rows.right, head, paths, generation }), stale);
    assert.deepEqual(await view('left'), both.left);
  });

  describe.concurrent('switching projects while a read waits, and editing its file, mixes nothing', () => {
    const setup = suiteFixture(async t => {
      const worktree = await worktrees(t);
      const left = await worktree.view('left'), right = await worktree.view('right');
      return { ...worktree, left, right };
    });
    let edits = 0;
    const cases = [
      { name: 'directory', method: 'directory', input: () => ({ directory: 'src', offset: 0, branches: false }),
        current: (answer: Identity) => (answer as Answers['directory']).entries.some(entry => entry.path === `src/edit${edits}.ts`) },
      { name: 'places', method: 'places', input: ({ directory: { head } }: WorktreeView) => ({ head, path: 'src/part.ts' }),
        current: (answer: Identity) => Buffer.from((answer as Answers['places']).data, 'base64').includes(`edit${edits}Only`) },
      { name: 'file', method: 'file', input: ({ directory: { head } }: WorktreeView, body: RequestInput) => ({ head, ...body }),
        current: (answer: Identity, source: (side: string) => string) => (answer as Answers['file']).text === source('edit' + edits) },
      { name: 'file with its digest', method: 'file', input: ({ directory: { head }, file }: WorktreeView, body: RequestInput) => ({ head, ...body, digest: file.digest }) },
      { name: 'routes with their generation', method: 'routes', input: ({ directory: { head }, routes }: WorktreeView, _body: RequestInput, paths: string[]) => ({ head, paths, generation: routes.generation }) },
    ] as const;
    for (const { name, method, input, ...check } of cases) test.sequential(name, async () => {
      const { roots, rows, request, paths, body, source, see, view, hold, left, right } = setup();
      const at = rows.right!;
      await writeFile(join(roots.right!, 'src/part.ts'), source('right'));
      const late = await hold('right', () => request<Identity & { data?: string }>(method, { ...at, ...input(right, body, paths) }), async () => {
        // The other worktree answers meanwhile, exactly as before.
        assert.deepEqual(await see('left', method, left.directory.head), left[method]);
        edits++;
        await writeFile(join(roots.right!, 'src/part.ts'), source('edit' + edits));
        await writeFile(join(roots.right!, `src/edit${edits}.ts`), '');
      });
      if (!('current' in check)) return assert.deepEqual(late, stale);
      assert.equal(late.status, 200, JSON.stringify(late.body));
      assert.deepEqual([late.body.projectId, late.body.checkoutId], [at.projectId, at.checkoutId]);
      assert.ok(check.current(late.body, source), 'The late answer holds the edit: ' + JSON.stringify(late.body));
      assert.doesNotMatch(JSON.stringify(late.body) + Buffer.from(late.body.data ?? '', 'base64'), /left/);
      assert.deepEqual(await view('left'), left);
    });
  });

  describe.concurrent('access withdrawn while a read waits leaves only a refusal', () => {
    const setup = suiteFixture(async t => {
      const worktree = await worktrees(t);
      const left = await worktree.view('left'), right = await worktree.view('right');
      return { ...worktree, left, right };
    });
    const names = ['directory', 'routes', 'file', 'places', 'land'] as const;
    for (const [i, name] of names.entries()) test.sequential(name, async () => {
      const { dashboard, rows, request, inputs, see, view, hold, left, right } = setup();
      const at = rows.right;
      const cases = { ...inputs(right.directory.head), land: { more: true } };
      await dashboard.grant({ right: 'active' });
      const late = await hold('right', () => request(name, { ...at, ...cases[name] }), async () => {
        // Archiving a row and removing it both withdraw the checkout.
        await dashboard.grant(i % 2 ? {} : { right: 'archived' });
        assert.deepEqual(Object.keys(await dashboard.projects()), ['left']);
        // Its settled land does not wait for the land that is being counted.
        assert.deepEqual(await see('left', name, left.directory.head), left[name]);
      });
      assert.deepEqual(late, denied);
      for (const other of names) assert.deepEqual(await request(other, { ...at, ...cases[other] }), denied);
      assert.deepEqual(await view('left'), left);
      // Nothing that the refused read worked out was kept, such as more land.
      await dashboard.grant({ right: 'active' });
      assert.deepEqual(await view('right'), right);
    });
    test.sequential('the list of projects', async () => {
      const { dashboard, request, hold } = setup();
      const { status, body } = await hold('left', () => request<Answers['projects']>('projects', {}),
        () => dashboard.grant({ right: 'archived' }));
      assert.deepEqual([status, body.map(row => row.label)], [200, ['left']]);
    });
  });
});
