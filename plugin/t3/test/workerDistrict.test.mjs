import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { bundleWorker } from '../bundleWorker.mjs';
import { engineResourceDirectory, nativeAddon, stageFixtureAddon } from './engineResources.mjs';

test('a new project worker restores only live parcels from its derived checkout cache', async t => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'td-land-')));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const entry = join(temp, 'engine.mjs');
  const addon = join(temp, 'engine.node');
  const resources = engineResourceDirectory();
  if (resources) {
    await copyFile(join(resources, 'engine.mjs'), entry);
    await stageFixtureAddon(resources, addon);
  } else {
    await writeFile(entry, await bundleWorker());
    await writeFile(addon, await readFile(nativeAddon), { mode: 0o400 });
  }
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: temp,
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const workspaceRoot = join(temp, 'repository');
  const directory = join(temp, 'derived');
  await mkdir(directory, { mode: 0o700 });
  const git = (...args) => execFileSync('git', ['-c', 'user.name=fixture', '-c',
    'user.email=test@example.invalid', ...args], { cwd: workspaceRoot, env });
  const commit = () => { git('add', '.'); git('commit', '-qm', 'fixture'); };
  const plant = async () => {
    await mkdir(workspaceRoot);
    git('init', '-q', '-b', 'main', '--template=');
    for (const owner of ['a', 'b']) {
      await mkdir(join(workspaceRoot, owner));
      for (let i = 0; i < 16; i++) await writeFile(join(workspaceRoot, owner, i + '.ts'), 'private contents');
    }
    commit();
  };
  const cache = { retention: 'derived', directory, revision: 'fixture' };
  function restart(grant = cache) {
    const requests = [{}, { directory: 'a', offset: 12 }, { directory: 'a' }, { directory: 'b' }];
    const frames = [{ format: 1, project: { projectId: 'project', workspaceRoot }, cache: grant },
      ...requests.map((extra, id) => ({ id, worktreePath: null,
        input: { survey: { environmentId: 'fixture', directory: '', offset: 0, branches: false, ...extra } } }))];
    const input = frames.map(frame => JSON.stringify(frame)).join('\n') + '\n';
    const output = execFileSync(process.execPath, [entry], { cwd: workspaceRoot, input, encoding: 'utf8', env });
    const pages = output.trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(pages.map(row => row.id), requests.map((_, id) => id));
    const entries = pages.flatMap(({ value }) => value.entries);
    // A file stands on a lot. A folder has none, only the row where it is entered.
    assert.ok(entries.every(({ folder, parcel, entrance }) =>
      Number.isSafeInteger(folder ? entrance.row : parcel) && folder === (parcel === undefined)));
    const lots = new Map(entries.map(({ path, parcel, entrance }) => [path, parcel ?? 'row ' + entrance.row]));
    assert.equal(new Set(lots.values()).size, lots.size);
    return { lots, partial: pages[0].value.partial };
  }

  await plant();
  const first = restart();
  assert.equal(first.lots.size, 30);
  await mkdir(join(workspaceRoot, '0-earlier'));
  const arrival = join(workspaceRoot, '0-earlier', 'index.ts');
  await writeFile(arrival, 'private contents');
  commit();
  const grown = restart();
  for (const [name, parcel] of first.lots) assert.equal(grown.lots.get(name), parcel, name);
  for (let i = 0; i < 17; i++) {
    await writeFile(arrival, 'private contents ' + i);
    commit();
  }
  // Every restart runs an independent copy of the staged query-v1 process.
  const unbound = restart(null);
  assert.notEqual(unbound.lots.get('0-earlier'), grown.lots.get('0-earlier'));
  assert.deepEqual(restart(), grown);
  git('mv', 'a/0.ts', 'a/renamed.ts');
  git('rm', '-q', 'b/0.ts');
  commit();
  const moved = restart();
  assert.ok(!moved.lots.has('a/0.ts') && !moved.lots.has('b/0.ts'));
  assert.notEqual(moved.lots.get('a/renamed.ts'), first.lots.get('a/0.ts'));
  for (const [name, parcel] of grown.lots) {
    if (!name.endsWith('/0.ts')) assert.equal(moved.lots.get(name), parcel, name);
  }
  assert.deepEqual(restart(), moved);
  const files = await readdir(directory);
  assert.equal(files.length, 1);
  const file = join(directory, files[0]);
  assert.doesNotMatch(await readFile(file, 'utf8'), /0-earlier|private contents|renamed|\.ts/);
  assert.equal(git('status', '--porcelain').length, 0);

  // The same logical path can be rebound to an unrelated physical checkout.
  await rename(workspaceRoot, join(temp, 'previous'));
  await plant();
  await mkdir(join(workspaceRoot, '0-earlier'));
  await writeFile(arrival, 'other');
  git('add', '.');
  git('commit', '--amend', '-qm', 'single initial census');
  const replaced = restart();
  assert.deepEqual(replaced.lots, unbound.lots);
  await writeFile(file, 'truncated');
  const repaired = restart();
  assert.equal(repaired.partial, true);
  assert.deepEqual(repaired.lots, replaced.lots);
  assert.deepEqual(restart(), replaced);
});
