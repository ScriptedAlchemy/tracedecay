import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, test } from 'node:test';
import * as Effect from 'effect/Effect';
import { dashboardLand, defaultMapFile } from '../src/core/dashboardLand.ts';
import { installDashboard, installStandalone, isolatedHome, openDashboard } from './standaloneFixture.mjs';

const posix = process.platform !== 'win32';
// Root ignores file modes.
const modes = posix && process.getuid() !== 0;
const real = defaultMapFile();
const realState = () => existsSync(real) ? statSync(real).mtimeMs : null;
const realBefore = realState();
let scratch, install;
before(async () => {
  scratch = await realpath(await mkdtemp(join(tmpdir(), 'td-dashboard-map-')));
  install = await installStandalone(scratch);
  await installDashboard(install);
});
after(async () => {
  await rm(scratch, { recursive: true, force: true });
  assert.equal(realState(), realBefore, 'A test dashboard wrote to the real home');
});

/** A temporary home and real checkouts. Every launch is a new process. */
async function world(t, names) {
  const temp = await mkdtemp(join(scratch, 'world-'));
  const home = join(temp, 'home');
  await mkdir(home);
  const env = { ...install.env, ...isolatedHome(home) };
  const roots = Object.fromEntries(names.map(name => [name, join(temp, name)]));
  const git = (name, ...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', ...args],
    { cwd: roots[name], env, encoding: 'utf8' });
  const commit = async (name, files) => {
    for (const file of files) await writeFile(join(roots[name], file), 'export const secretBody = 1;\n');
    git(name, 'add', '.');
    git(name, 'commit', '-qm', 'more');
  };
  for (const name of names) {
    await mkdir(roots[name]);
    git(name, 'init', '-q', '-b', 'main');
    await commit(name, ['m.ts', 'n.ts', 'o.ts']);
  }
  let launches = 0;
  async function launch(primary, others = [], args = [], options = {}) {
    const registry = join(temp, `projects-${++launches}.json`);
    const grant = states => writeFile(registry, JSON.stringify(Object.entries(states).map(([name, state]) => ({ root: roots[name], state }))));
    await grant(Object.fromEntries(others.map(name => [name, 'active'])));
    const dashboard = await openDashboard(t, { ...install, env }, scratch,
      [roots[primary], '--dashboard', '--dashboard-projects', registry, ...args], options);
    const ask = async (name, input) => {
      const { status, body } = await dashboard.request(name, input);
      assert.equal(status, 200, JSON.stringify(body));
      return body;
    };
    const projects = async () => Object.fromEntries((await ask('projects', {})).map(({ label, projectId, checkoutId }) => [label, { projectId, checkoutId }]));
    const rows = await projects();
    const place = async name => {
      const { gate, land } = await ask('land', rows[name]);
      return { gate, land };
    };
    /** The address of every file in the checkout's top folder. */
    const files = async name => {
      const found = {};
      for (let next = { offset: 0 }; next;) {
        const page = await ask('directory', { ...rows[name], directory: '', branches: false, ...next });
        for (const { path, parcel, entrance } of page.entries) found[path] = parcel ?? 'row ' + entrance.row;
        next = page.next;
      }
      return found;
    };
    return { ...dashboard, rows, projects, grant, place, files, async map() {
      const map = {};
      for (const name of Object.keys(rows)) map[name] = { ...await place(name), files: await files(name) };
      return map;
    } };
  }
  return { temp, home, roots, git, commit, launch, file: defaultMapFile(process.platform, env, home) };
}

/** Everything seen before stands where it stood. */
function assertKept(seen, now) {
  for (const [name, { gate, land, files }] of Object.entries(seen)) {
    assert.equal(now[name].gate, gate, name);
    assert.deepEqual(now[name].land.slice(0, land.length), land, name);
    for (const [path, lot] of Object.entries(files)) assert.equal(now[name].files[path], lot, `${name}/${path}`);
  }
}
const session = async (opening, use = dashboard => dashboard.map()) => {
  const dashboard = await opening;
  try { return await use(dashboard); } finally { await dashboard.close(); }
};
const records = file => {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare('SELECT project, revision, path, record FROM tracedecay_decisions ORDER BY revision').all(); } finally { db.close(); }
};
const digest = async file => createHash('sha256').update(await readFile(file)).digest('hex');

test('the default file follows each platform', () => {
  const at = (platform, env, home) => defaultMapFile(platform, env, home);
  assert.equal(at('darwin', { XDG_STATE_HOME: '/x' }, '/Users/a'), '/Users/a/Library/Application Support/tracedecay/dashboard-map.sqlite');
  assert.equal(at('linux', {}, '/home/a'), '/home/a/.local/state/tracedecay/dashboard-map.sqlite');
  assert.equal(at('linux', { XDG_STATE_HOME: '/state' }, '/home/a'), '/state/tracedecay/dashboard-map.sqlite');
  // XDG tells applications to ignore a relative path.
  assert.equal(at('linux', { XDG_STATE_HOME: 'state' }, '/home/a'), '/home/a/.local/state/tracedecay/dashboard-map.sqlite');
  assert.equal(at('win32', { LOCALAPPDATA: 'D:\\Local' }, 'C:\\Users\\a'), 'D:\\Local\\tracedecay\\dashboard-map.sqlite');
  assert.equal(at('win32', {}, 'C:\\Users\\a'), 'C:\\Users\\a\\AppData\\Local\\tracedecay\\dashboard-map.sqlite');
});

// Every case has its own home, so slow launches can overlap.
describe('the saved map', { concurrency: 3 }, () => {
  test('a restart with no flags moves nothing after a checkout is added and 18 commits', async t => {
    const { home, roots, file, commit, launch } = await world(t, ['one', 'two', 'three']);
    const seen = await session(launch('one', ['two']), async dashboard => {
      const map = await dashboard.map();
      assert.match(await dashboard.page(), /data-history="disabled"/);
      const impact = (await dashboard.request('fileImpact', { path: 'm.ts' })).body;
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

  test('two dashboards on the default file agree, and new files keep the lots seen first', async t => {
    const { roots, launch } = await world(t, ['one', 'two', 'three']);
    const [a, b, c] = await Promise.all([launch('one', ['two']), launch('one'), launch('three')]);
    const [left, same, other] = await Promise.all([a.map(), b.map(), c.map()]);
    assert.deepEqual(same.one, left.one);
    assert.equal(new Set([left.one, left.two, other.three].map(({ gate }) => gate)).size, 3);
    const bands = [left.one, left.two, other.three].flatMap(({ land }) => land.flatMap(({ band, bands }) => Array.from({ length: bands }, (_, i) => band + i)));
    assert.equal(new Set(bands).size, bands.length);

    // A name picks its side of the street, so several files are needed to compete for one lot.
    const write = letter => Promise.all([1, 2, 3, 4].map(i => writeFile(join(roots.one, `${letter}${i}.ts`), '')));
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
    assert.deepEqual(next.one.files, together);
    assertKept({ ...left, ...other }, next);
  });

  test('files return to their lots after a branch switch, a restart and another dashboard', async t => {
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
    assert.notEqual(both.linked.gate, both.one.gate);
    await commit('linked', ['i.ts']);
    assertKept(both, await session(launch('linked', ['one'])));
  });

  test('adding --history and dropping it again moves nothing, even when it held another map', async t => {
    const { temp, file, commit, launch } = await world(t, ['one', 'two', 'three', 'four']);
    const history = ['--history', join(temp, 'review.sqlite')];
    // This history learned its map while nothing else was saved.
    const apart = await session(launch('two', ['one'], [...history, '--dashboard-map', 'off']));
    assert.equal(existsSync(file), false);
    await commit('one', ['a.ts', 'b.ts']);
    const plain = await session(launch('one'));
    assert.notDeepEqual(plain.one.files, apart.one.files);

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

  test('the command opens a folder of repositories, and a restart keeps each of them in place', async t => {
    const { temp, roots, launch } = await world(t, ['one', 'two']);
    roots.estate = join(temp, 'estate');
    await mkdir(roots.estate);
    await writeFile(join(roots.estate, 'todo.txt'), '');
    for (const name of ['one', 'two']) await rename(roots[name], join(roots.estate, name));
    const seen = await session(launch('estate'), async dashboard => {
      const { status } = await dashboard.request('source', { symbol: { filePath: 'todo.txt', name: 'x' } });
      assert.equal(status, 404, 'A folder has no symbols to look up');
      return dashboard.map();
    });
    assert.deepEqual(Object.keys(seen).sort(), ['estate', 'one', 'two']);
    assert.deepEqual(Object.keys(seen.one.files).sort(), ['m.ts', 'n.ts', 'o.ts']);
    await rename(join(roots.estate, 'one'), join(temp, 'one'));
    const without = await session(launch('estate'));
    assert.deepEqual(without.two, seen.two);
    assert.equal(without.one, undefined);
    await rename(join(temp, 'one'), join(roots.estate, 'one'));
    assert.deepEqual(await session(launch('estate')), seen);
  });

  test('--dashboard-map names another file or turns saving off', async t => {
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
    const inside = join(roots.two, 'state', 'map.sqlite');
    const notices = await session(launch('one', ['two'], ['--dashboard-map', inside]), async dashboard => {
      await dashboard.map();
      return dashboard.notices();
    });
    assert.deepEqual(notices.map(({ state, reason, file }) => ({ state, reason, file })), [{ state: 'map-not-saved', reason: 'denied', file: inside }]);
    assert.equal(existsSync(dirname(inside)), false);
    assert.equal(existsSync(file), false);
  });

  test('a file that cannot be used leaves the map open, says so once and stays as it was', async t => {
    const { temp, home, file, launch, commit } = await world(t, ['one', 'two']);
    const seen = await session(launch('one'));
    const good = join(temp, 'good.sqlite');
    await cp(file, good);
    const sql = text => async () => {
      const db = new DatabaseSync(file);
      try { db.exec(text); } finally { db.close(); }
    };
    const damageLots = async () => {
      const db = new DatabaseSync(file);
      try {
        const { record } = db.prepare("SELECT record FROM tracedecay_decisions WHERE path<>''").get();
        const map = JSON.parse(record);
        db.prepare("UPDATE tracedecay_decisions SET record=? WHERE path<>''").run(JSON.stringify({ ...map, next: map.next + 1 }));
      } finally { db.close(); }
    };
    await commit('one', ['a.ts']);
    const cases = {
      'later table': [sql('CREATE TABLE tracedecay_later (a)'), 'incompatible'],
      // Only the damaged record is out of use. The places beside it are still saved.
      'damaged lots': [damageLots, 'invalid-record', false, { only: 1 }],
      'damaged file': [() => writeFile(file, 'not a database'.repeat(400), { mode: 0o600 }), 'unavailable'],
      ...(posix && {
        ...(modes && { 'read-only': [() => chmod(file, 0o400), 'unavailable', true] }),
        'readable by others': [() => chmod(file, 0o644), 'denied'],
        'full disk': [() => {}, 'unavailable', true, { shell: 'ulimit -f 1' }],
      }),
    };
    for (const [name, [arrange, reason, kept, options]] of Object.entries(cases)) await t.test(name, async t => {
      await rm(file, { force: true });
      await cp(good, file);
      await chmod(file, 0o600);
      await arrange();
      const content = options?.only ? () => JSON.stringify(records(file)[options.only]) : () => digest(file);
      const before = await content();
      await session(launch('one', ['two'], [], options), async dashboard => {
        const map = await dashboard.map();
        assert.notEqual(map.one.gate, map.two.gate);
        if (kept) assertKept(seen, map);
        assert.deepEqual(await dashboard.map(), map);
        const notices = dashboard.notices();
        assert.deepEqual(notices.map(({ state, reason }) => ({ state, reason })), [{ state: 'map-not-saved', reason }]);
        assert.equal(notices[0].file, file);
      });
      assert.equal(await content(), before);
    });
    await t.test('a missing file is saved again', async () => {
      await rm(dirname(file), { recursive: true });
      const map = await session(launch('one', ['two']));
      assert.deepEqual(await session(launch('one', ['two'])), map);
    });
    if (modes) await t.test('a home that cannot be written', async () => {
      await rename(home, home + '-old');
      await mkdir(home, { mode: 0o500 });
      await session(launch('one', ['two']), async dashboard => {
        await dashboard.map();
        assert.deepEqual(dashboard.notices().map(({ reason }) => reason), ['unavailable']);
      });
      assert.equal(existsSync(file), false);
    });
  });

  test('a removed or revoked checkout is not listed because its place was saved', async t => {
    const { roots, launch } = await world(t, ['one', 'two', 'three']);
    const seen = await session(launch('one', ['two', 'three']), async dashboard => {
      const map = await dashboard.map();
      await dashboard.grant({ two: 'archived', three: 'active' });
      assert.deepEqual(Object.keys(await dashboard.projects()), ['one', 'three']);
      assert.equal((await dashboard.request('land', dashboard.rows.two)).status, 403);
      return { map, revoked: dashboard.rows.two };
    });
    await session(launch('one', ['three']), async dashboard => {
      assert.deepEqual(Object.keys(await dashboard.projects()), ['one', 'three']);
      const refused = await dashboard.request('land', seen.revoked);
      assert.deepEqual([refused.status, refused.body], [403, { state: 'denied' }]);
      await rm(roots.three, { recursive: true });
      assert.deepEqual(Object.keys(await dashboard.projects()), ['one']);
      assert.equal((await dashboard.request('land', dashboard.rows.three)).status, 403);
    });
    // Access returns on a later launch, at the same address.
    assertKept({ two: seen.map.two }, await session(launch('one', ['two'])));
  });

  test('the file forgets the checkouts opened longest ago before it grows past its limits', async () => {
    const file = join(await mkdtemp(join(scratch, 'growth-')), 'map.sqlite');
    const id = text => createHash('sha256').update(String(text)).digest('hex');
    const open = ids => dashboardLand({ map: file }, ids.map(placeId => ({ root: file, placeId })), reason => assert.fail(reason));
    const add = names => saved => {
      let next = Math.max(0, ...[...saved.values()].map(({ gate }) => gate + 1));
      return new Map([...saved, ...names.filter(name => !saved.has(name)).map(name => [name, { gate: next, land: [{ band: ++next, bands: 1, width: 1 }], settled: 0 }])]);
    };
    const mine = [id('mine')];
    const first = await Effect.runPromise(open(mine).settle(add(mine)));
    await Effect.runPromise(open([]).settle(add(Array.from({ length: 900 }, (_, i) => id(i)))));
    await Effect.runPromise(open(mine).places);
    const after = await Effect.runPromise(open([]).settle(add(Array.from({ length: 600 }, (_, i) => id('later' + i)))));
    assert.equal(after.size, 1024);
    assert.deepEqual(after.get(mine[0]), first.get(mine[0]), 'a checkout in use stays');
    assert.equal(after.has(id(0)), false);

    const { placeOn, packMap, unpackMap } = await import('../src/core/lastingMap.mjs');
    const signal = new AbortController().signal;
    /** A map of 8 MiB, most of it a field from a later release. */
    const large = i => {
      const { map } = placeOn(undefined, ['a.ts'], { salt: id(i) });
      map.files.parts[0].stamp = undefined;
      map.files.parts[0].rest = { later: 'x'.repeat(8 * 1024 * 1024) };
      return unpackMap(packMap(placeOn(map, ['a.ts', 'b.ts'], {}).map));
    };
    const add8 = async i => { const { lots } = open([]); assert.equal(await lots.save(id(i), large(i), (await lots.previous(id(i)))?.stamp, signal), true); };
    for (let i = 0; i < 12; i++) await add8(i);
    const kept = records(file).filter(row => row.path);
    assert.deepEqual(kept.map(row => row.path), Array.from({ length: 7 }, (_, i) => id(i + 5)));
    const { size } = statSync(file);
    assert.ok(size < 80 * 1024 * 1024, String(size));
    for (let i = 0; i < 3; i++) await add8(i);
    assert.ok(statSync(file).size <= size * 1.02);
  });
});
