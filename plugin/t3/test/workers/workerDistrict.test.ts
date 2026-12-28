import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from '@rstest/core';
import { bundleWorker } from '../../bundleWorker.mjs';
import { engineResourceDirectory, nativeAddon, stageFixtureAddon } from '../engineResources.mjs';
import { mapHost, noRecords } from '../mapHost.mjs';

test('a new project worker restores only live parcels from project storage', async t => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'td-land-')));
  t.onTestFinished(() => rm(temp, { recursive: true, force: true }));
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
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=fixture', '-c',
    'user.email=test@example.invalid', ...args], { cwd: workspaceRoot, env });
  const commit = () => { git('add', '.'); git('commit', '-qm', 'fixture'); };
  const plant = async (prefix = '') => {
    await mkdir(workspaceRoot);
    git('init', '-q', '-b', 'main', '--template=');
    for (const owner of ['a', 'b']) {
      await mkdir(join(workspaceRoot, owner));
      for (let i = 0; i < 16; i++) await writeFile(join(workspaceRoot, owner, prefix + i + '.ts'), 'private contents');
    }
    commit();
  };
  const cache = { retention: 'derived', directory, revision: 'fixture' };
  const records = noRecords();
  async function restart(grant: typeof cache | null = cache) {
    const requests = [{}, { directory: 'a', offset: 12 }, { directory: 'a' }, { directory: 'b' }];
    const child = spawn(process.execPath, [entry], { cwd: workspaceRoot, env });
    const exit = once(child, 'exit');
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let errors = '', id = 0;
    child.stderr.on('data', bytes => { errors += bytes; });
    const send = (frame: object) => child.stdin.write(JSON.stringify(frame) + '\n');
    const head = git('rev-parse', 'HEAD').toString().trim();
    const snapshot = { state: 'ready', kind: 'snapshot', revision: head, head: { ref: 'refs/heads/main', oid: head },
      refs: [{ ref: 'refs/heads/main', oid: head, at: 1 }], defaultRef: null, shallow: false,
      partial: false, divergence: null, association: {}, changes: [] };
    const reader = { async query(frame: object) {
      send({ ...frame, id: ++id, checkoutGit: 1 });
      for (;;) {
        const line = await lines.next();
        assert.equal(line.done, false, errors);
        const reply = JSON.parse(line.value);
        assert.equal(reply.id, id);
        if (!reply.read) return reply.value;
        assert.equal(reply.read.checkoutGit?.kind, 'snapshot');
        send({ id, read: snapshot });
      }
    } };
    const host = grant && mapHost(records, directory, { projectId: 'project', environmentId: 'fixture' });
    const pages = [];
    try {
      send({ format: 1, project: { projectId: 'project', workspaceRoot }, cache: grant });
      for (const extra of requests) {
        const survey = { environmentId: 'fixture', directory: '', offset: 0, branches: false, ...extra };
        pages.push(await (host ? host.page(reader, survey) : reader.query({ worktreePath: null, input: { survey } })));
      }
    } finally {
      child.stdin.end();
      await host?.close();
      assert.deepEqual(await exit, [0, null], errors);
    }
    const entries = pages.flatMap(page => page.entries);
    // A file stands on a lot. A folder has none, only the row where it is entered.
    assert.ok(entries.every(({ folder, parcel, entrance }) =>
      Number.isSafeInteger(folder ? entrance.row : parcel) && folder === (parcel === undefined)));
    const lots = new Map(entries.map(({ path, parcel, entrance }) => [path, parcel ?? 'row ' + entrance.row]));
    assert.equal(new Set(lots.values()).size, lots.size);
    return { lots, partial: pages[0].partial };
  }

  await plant();
  const first = await restart();
  assert.equal(first.lots.size, 30);
  await mkdir(join(workspaceRoot, '0-earlier'));
  const arrival = join(workspaceRoot, '0-earlier', 'index.ts');
  await writeFile(arrival, 'private contents');
  commit();
  const grown = await restart();
  for (const [name, parcel] of first.lots) assert.equal(grown.lots.get(name), parcel, name);
  for (let i = 0; i < 17; i++) {
    await writeFile(arrival, 'private contents ' + i);
    commit();
  }
  // Every restart runs an independent copy of the staged query-v3 process.
  const unbound = await restart(null);
  assert.notEqual(unbound.lots.get('0-earlier'), grown.lots.get('0-earlier'));
  assert.deepEqual(await restart(), grown);
  git('mv', 'a/0.ts', 'a/renamed.ts');
  git('rm', '-q', 'b/0.ts');
  commit();
  const moved = await restart();
  assert.ok(!moved.lots.has('a/0.ts') && !moved.lots.has('b/0.ts'));
  assert.notEqual(moved.lots.get('a/renamed.ts'), first.lots.get('a/0.ts'));
  for (const [name, parcel] of grown.lots) {
    if (!name.endsWith('/0.ts')) assert.equal(moved.lots.get(name), parcel, name);
  }
  assert.deepEqual(await restart(), moved);
  const files = await readdir(directory);
  assert.ok(records.rows.size > 0);
  const privateNames = /0-earlier|private contents|renamed|\.ts/;
  assert.doesNotMatch(JSON.stringify([...records.rows]), privateNames);
  for (const file of files) {
    assert.doesNotMatch(await readFile(join(directory, file), 'utf8'), privateNames);
    await writeFile(join(directory, file), 'truncated');
  }
  // A damaged transfer file cannot change the authoritative map.
  assert.deepEqual(await restart(), moved);
  assert.equal(git('status', '--porcelain').length, 0);

  // A different history and different files at the same path are a new repository.
  await rename(workspaceRoot, join(temp, 'previous'));
  await plant('different-');
  await mkdir(join(workspaceRoot, '0-earlier'));
  await writeFile(arrival, 'other');
  git('add', '.');
  git('commit', '--amend', '-qm', 'single initial census');
  const replaced = await restart();
  assert.deepEqual(replaced.lots, (await restart(null)).lots);
  assert.deepEqual(await restart(), replaced);
});
