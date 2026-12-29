import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { advertisedTargets, packageName } from '../plugin/t3/companion-release.mjs';
import { npmEnvironment, runNpm, startRegistry } from './npm-registry-fixture.mjs';

const run = promisify(execFile);
const script = join(import.meta.dirname, 'publish-npm-packages.mjs');
const npmCli = process.env.TD_NPM_CLI ?? join(dirname(process.execPath), process.platform === 'win32'
  ? 'node_modules/npm/bin/npm-cli.js' : '../lib/node_modules/npm/bin/npm-cli.js');
const engine = '@example/app-linux-x64';
const main = '@example/app';

async function fixture(t, { seed = [engine, main], waitForFirst = false } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'td-publish-'));
  const registry = await startRegistry();
  t.after(async () => { registry.close(); await rm(home, { recursive: true, force: true }); });
  for (const name of seed) registry.add({ name, version: '0.0.0' }, Buffer.from('seed'), ['latest']);
  const env = { PATH: process.env.PATH, HOME: home, NPM_CLI: npmCli, NPM_VISIBLE_WITHIN_MS: '1000', ...npmEnvironment(registry, home) };
  if (waitForFirst) env.NPM_WAIT_FOR_FIRST_PACKAGE = '1';
  // Trusted publishing needs GitHub, so the fixture's own token stands in.
  await writeFile(join(home, 'npmrc'), `//${new URL(registry.url).host}/:_authToken=fixture\n`);
  const pack = async (name, version, text = 'one') => {
    const directory = join(home, 'source', `${name}-${version}-${text}`);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'package.json'), JSON.stringify({ name, version, files: ['index.js'],
      ...(name === main && { optionalDependencies: { [engine]: version } }) }));
    await writeFile(join(directory, 'index.js'), text);
    const { stdout } = await run(process.execPath, [npmCli, 'pack', '--silent'], { cwd: directory, env });
    return join(directory, stdout.trim());
  };
  const publish = (files, command = 'publish') => run(process.execPath, [script, command, ...files], { env });
  const refused = async (files, message, command = 'publish') => {
    const writes = registry.writes.length;
    await assert.rejects(publish(files, command), error => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, message);
      return true;
    });
    assert.equal(registry.writes.length, writes);
  };
  const tags = name => registry.packages.get(name).document['dist-tags'];
  return { registry, env, home, pack, publish, refused, tags };
}

test('a beta publishes exact bytes in order under beta and leaves latest alone', async t => {
  const { registry, pack, publish, tags } = await fixture(t);
  const files = [await pack(engine, '1.0.0-beta.2'), await pack(main, '1.0.0-beta.2')];
  assert.match((await publish(files, 'check')).stdout, /app-linux-x64@1.0.0-beta.2 \(beta\): absent/);
  assert.deepEqual(registry.writes, []);
  await publish(files);
  assert.deepEqual(registry.writes, [`${engine}@1.0.0-beta.2`, `${main}@1.0.0-beta.2`]);
  for (const [index, name] of [engine, main].entries()) {
    assert.deepEqual(tags(name), { latest: '0.0.0', beta: '1.0.0-beta.2' });
    const [stored] = [...registry.packages.get(name).tarballs.values()].slice(-1);
    assert.deepEqual(stored, await readFile(files[index]));
  }
  const again = await publish(files);
  assert.equal(registry.writes.length, 2);
  assert.match(again.stdout, /app@1.0.0-beta.2 \(beta\): published$/m);

  await publish([await pack(engine, '1.0.0'), await pack(main, '1.0.0')]);
  assert.deepEqual(tags(main), { latest: '1.0.0', beta: '1.0.0-beta.2' });
});

test('a failed run never publishes the main package, and a rerun finishes it', async t => {
  const { registry, pack, publish } = await fixture(t);
  const files = [await pack(engine, '1.0.0-beta.2'), await pack(main, '1.0.0-beta.2')];
  registry.fail = name => name === engine;
  await assert.rejects(publish(files), /npm did not publish @example\/app-linux-x64@1.0.0-beta.2/);
  assert.deepEqual(registry.writes, []);
  registry.fail = name => name === main;
  await assert.rejects(publish(files), /npm did not publish @example\/app@1.0.0-beta.2/);
  assert.deepEqual(registry.writes, [`${engine}@1.0.0-beta.2`]);
  registry.fail = undefined;
  await publish(files);
  assert.deepEqual(registry.writes, [`${engine}@1.0.0-beta.2`, `${main}@1.0.0-beta.2`]);
});

test('changed bytes, unknown names and older versions stop before any publish', async t => {
  const { registry, pack, publish, refused } = await fixture(t);
  await publish([await pack(main, '1.0.0-beta.2')]);
  // The free engine version must stay free when the main package conflicts.
  await refused([await pack(engine, '1.0.0-beta.2'), await pack(main, '1.0.0-beta.2', 'two')],
    /app@1.0.0-beta.2 is already published with different bytes/);
  const unclaimed = [await pack(engine, '1.0.0-beta.2'), await pack('@example/unclaimed', '1.0.0-beta.2')];
  for (const command of ['check', 'publish'])
    await refused(unclaimed, /@example\/unclaimed/, command);
  await publish([await pack(engine, '1.0.0-beta.10')]);
  const older = await pack(engine, '1.0.0-beta.9');
  for (const command of ['check', 'publish'])
    await refused([older], /app-linux-x64@beta is already 1.0.0-beta.10/, command);
  assert.equal(registry.writes.length, 2);
});

test('only a stable 1.x companion may replace the latest tag of the old counter', async t => {
  const [mac, linux, windows, arm] = ['darwin-arm64', 'linux-x64-glibc', 'win32-x64', 'linux-arm64-glibc']
    .map(target => `@tracedecay/t3-companion-${target}`);
  const { registry, pack, publish, refused, tags } = await fixture(t, { seed: [] });
  const counted = (name, version) => registry.add({ name, version }, Buffer.from(version), ['latest']);
  for (const name of [mac, linux, windows, arm, main]) counted(name, '44.0.0');
  // Another package, another major version and another old tag keep the guard.
  for (const name of [arm, main]) await refused([await pack(name, '1.0.0')], /@latest is already 44\.0\.0/);
  for (const version of ['0.9.0', '2.0.0']) await refused([await pack(mac, version)], /@latest is already 44\.0\.0/);
  counted(windows, '44.0.1');
  await refused([await pack(windows, '1.0.0')], /@latest is already 44\.0\.1/);
  await publish([await pack(mac, '1.0.0-beta.200')]);
  assert.deepEqual(tags(mac), { latest: '44.0.0', beta: '1.0.0-beta.200' });

  await publish([await pack(mac, '1.2.0'), await pack(linux, '1.2.0')]);
  assert.deepEqual([tags(mac).latest, tags(linux).latest], ['1.2.0', '1.2.0']);
  // The exception ended with that release.
  await refused([await pack(mac, '1.1.0')], /@latest is already 1\.2\.0/);
});

test('a rolled-back tag cannot admit an older release or its dependencies', async t => {
  const { registry, pack, refused } = await fixture(t);
  registry.add({ name: main, version: '2.0.0' }, Buffer.from('newer'), ['latest']);
  registry.add({ name: main, version: '1.0.0' }, Buffer.from('rollback'), ['latest']);
  const files = [await pack(engine, '1.0.1'), await pack(main, '1.0.1')];
  for (const command of ['check', 'publish'])
    await refused(files, /npm has 2\.0\.0/, command);
});

test('a newer release that finishes meanwhile keeps its tag', async t => {
  const { registry, pack, publish, tags } = await fixture(t);
  const files = [await pack(engine, '1.0.0-beta.2'), await pack(main, '1.0.0-beta.2')];
  registry.fail = name => {
    if (name === engine) registry.add({ name: main, version: '1.0.0-beta.10' }, Buffer.from('newer'), ['beta']);
    return false;
  };
  await assert.rejects(publish(files), /app@beta is already 1.0.0-beta.10. Publishing 1.0.0-beta.2 would move it back/);
  assert.deepEqual(registry.writes, [`${engine}@1.0.0-beta.2`]);
  assert.equal(tags(main).beta, '1.0.0-beta.10');
});

test('overlapping publications detect a regressed tag after npm shows both uploads', async t => {
  const { registry, pack, publish, tags } = await fixture(t);
  const newer = await pack(engine, '1.0.0-beta.10');
  const older = await pack(engine, '1.0.0-beta.2');
  registry.stale.set(engine, structuredClone(registry.packages.get(engine).document));
  const { promise: uploaded, resolve: markUploaded } = Promise.withResolvers();
  const { promise: olderFinished, resolve: finishOlder } = Promise.withResolvers();
  let held = false;
  registry.read = async name => {
    if (name === engine && registry.writes.length === 1 && !held) {
      held = true;
      markUploaded();
      await olderFinished;
    }
    return true;
  };
  registry.fail = (name, version) => {
    if (name === engine && version === '1.0.0-beta.2') registry.stale.clear();
    return false;
  };
  const first = publish([newer]);
  const second = Promise.race([uploaded, first]).then(() => publish([older])).finally(finishOlder);
  const results = await Promise.allSettled([first, second]);
  const repair = /npm dist-tag add @example\/app-linux-x64@1\.0\.0-beta\.10 beta/;
  assert.deepEqual(registry.writes, [`${engine}@1.0.0-beta.10`, `${engine}@1.0.0-beta.2`]);
  assert.equal(tags(engine).beta, '1.0.0-beta.2');
  for (const result of results) {
    assert.equal(result.status, 'rejected');
    assert.match(result.reason.stderr, repair);
  }
  await assert.rejects(publish([newer]), error => repair.test(error.stderr));
  tags(engine).beta = '1.0.0-beta.10';
  assert.match((await publish([newer])).stdout, /\(beta\): published$/m);
  assert.equal(registry.writes.length, 2);
});

test('a stopped companion publication keeps its remaining packages free for the original run', async t => {
  const [first, second] = advertisedTargets.map(packageName);
  const { registry, pack, publish } = await fixture(t, { seed: [first, second], waitForFirst: true });
  const version = '1.0.0-beta.10';
  const fromRun = runId => Promise.all([pack(first, version, runId), pack(second, version, runId)]);
  const [original, newer] = await Promise.all([fromRun('7'), fromRun('9')]);
  registry.stale.set(first, structuredClone(registry.packages.get(first).document));
  registry.fail = name => name === second;
  await assert.rejects(publish(original), /the registry does not show it yet/);
  assert.deepEqual(registry.writes, [`${first}@${version}`]);

  registry.fail = name => {
    if (name === first) registry.stale.clear();
    return false;
  };
  await assert.rejects(publish(newer), /darwin-arm64@1\.0\.0-beta\.10 is already published with different bytes/);
  assert.deepEqual(registry.writes, [`${first}@${version}`]);
  await publish(original);
  assert.deepEqual(registry.writes, [`${first}@${version}`, `${second}@${version}`]);
});

test('a stale registry answer neither republishes a version nor releases its dependents early', async t => {
  const { registry, pack, publish } = await fixture(t);
  const files = [await pack(engine, '1.0.0-beta.2'), await pack(main, '1.0.0-beta.2')];
  registry.stale.set(engine, structuredClone(registry.packages.get(engine).document));
  await assert.rejects(publish(files), /npm accepted @example\/app-linux-x64@1.0.0-beta.2, but the registry does not show it yet/);
  assert.deepEqual(registry.writes, [`${engine}@1.0.0-beta.2`]);
  // The cache expires while the rerun is trying to publish the version again.
  registry.fail = name => { if (name === engine) registry.stale.clear(); return false; };
  await publish(files);
  assert.deepEqual(registry.writes, [`${engine}@1.0.0-beta.2`, `${main}@1.0.0-beta.2`]);
});

test('a rerun waits for a version that npm accepted but does not show yet', async t => {
  const { registry, pack, publish } = await fixture(t);
  const files = [await pack(engine, '1.0.0-beta.2'), await pack(main, '1.0.0-beta.2')];
  const hide = () => registry.stale.set(engine, structuredClone(registry.packages.get(engine).document));
  hide();
  await assert.rejects(publish(files), /the registry does not show it yet/);
  // The registry refuses the duplicate, stays stale, fails one read and then shows the version.
  let refused = false, reads = 0;
  registry.fail = name => { refused ||= name === engine; return false; };
  registry.read = name => {
    if (!refused || name !== engine) return true;
    reads += 1;
    if (reads === 3) registry.stale.clear();
    return reads !== 2;
  };
  await publish(files);
  assert.ok(reads >= 3);
  assert.deepEqual(registry.writes, [`${engine}@1.0.0-beta.2`, `${main}@1.0.0-beta.2`]);
});

test('a hidden version with other bytes never releases its dependents', async t => {
  const { registry, pack, publish } = await fixture(t);
  registry.stale.set(engine, structuredClone(registry.packages.get(engine).document));
  registry.add({ name: engine, version: '1.0.0-beta.2' }, Buffer.from('other'), ['beta']);
  registry.fail = name => { if (name === engine) registry.stale.clear(); return false; };
  await assert.rejects(publish([await pack(engine, '1.0.0-beta.2'), await pack(main, '1.0.0-beta.2')]),
    /app-linux-x64@1.0.0-beta.2 is already published with different bytes/);
  assert.deepEqual(registry.writes, []);
});

test('packages that do not need each other are all uploaded before npm shows any of them', async t => {
  const other = '@example/app-win32-x64';
  const { registry, pack, publish } = await fixture(t, { seed: [engine, other, main] });
  for (const name of [engine, other]) registry.stale.set(name, structuredClone(registry.packages.get(name).document));
  const files = [await pack(engine, '1.0.0-beta.2'), await pack(other, '1.0.0-beta.2'), await pack(main, '1.0.0-beta.2')];
  await assert.rejects(publish(files), /the registry does not show it yet/);
  assert.deepEqual(registry.writes, [`${engine}@1.0.0-beta.2`, `${other}@1.0.0-beta.2`]);
  registry.stale.clear();
  assert.match((await publish(files)).stdout, /app@1.0.0-beta.2 \(beta\): published-now/);
});

test('a stopped npm command says how much it wrote and how recently', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'td-npm-stopped-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const stuck = "require('fs').writeFileSync('unpacked', ''); setInterval(() => {}, 1000);";
  await assert.rejects(runNpm(['-e', stuck], { cwd, timeout: 5000 }), error => error.signal === 'SIGTERM'
    && /Stopped after 5000 ms with 1 files in .*\. The last was written \d+ ms earlier\./.test(error.message));
  await assert.rejects(runNpm(['-e', 'process.exit(3)'], { cwd, timeout: 60_000 }),
    error => error.code === 3 && !error.message.includes('Stopped after'));
});
