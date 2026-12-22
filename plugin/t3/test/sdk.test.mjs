import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { featureSdk } from '../sdk.mjs';
import { nativeAddon } from './engineResources.mjs';

const run = promisify(execFile);
const root = resolve(import.meta.dirname, '../../..');
const host = process.env.T3_ROOT;

test('source builds use the thread-context example in both T3 layouts', async t => {
  const checkout = await mkdtemp(join(tmpdir(), 'td-source-sdk-'));
  t.after(() => rm(checkout, { recursive: true, force: true }));
  for (const parent of ['packages', 'examples']) {
    const example = join(checkout, parent, 'plugin-thread-context');
    await mkdir(example, { recursive: true });
    await writeFile(join(example, 'package.json'), '{}');
    assert.equal((await featureSdk(checkout)).modules, join(example, 'node_modules'));
  }
});

test('an incompatible SDK never falls back to the development checkout', async t => {
  const sdk = await mkdtemp(join(tmpdir(), 'td-incompatible-sdk-'));
  t.after(() => rm(sdk, { recursive: true, force: true }));
  const descriptor = { format: 1, hostApiVersion: '1', platform: process.platform, arch: process.arch };
  for (const mismatch of [{ format: 2 }, { platform: 'unknown' }, { arch: 'unknown' }, { hostApiVersion: '0' }]) {
    await writeFile(join(sdk, 'feature-sdk.json'), JSON.stringify({ ...descriptor, ...mismatch }));
    await assert.rejects(featureSdk(sdk), /Incompatible T3 feature SDK/);
  }
});

test('a clean consumer builds, packages and installs both remotes after the SDK moves', {
  skip: !process.env.TD_TEST_SDK_EXPORT && 'Opt in with TD_TEST_SDK_EXPORT=1 and a compatible T3_ROOT.',
  timeout: 120000,
}, async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'td-sdk-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sdk = join(directory, 'relocated');
  const exporter = join(await realpath(host), 'scripts/export-feature-sdk.ts');
  await run(process.execPath, [exporter, join(directory, 'export')]);
  await rename(join(directory, 'export'), sdk);
  const cwd = join(directory, 'consumer');
  const plugin = join(cwd, 'plugin/t3');
  await mkdir(plugin, { recursive: true });
  for (const file of [
    'LICENSE', 'NOTICE', 'crates/tracedecay-engine-node/Cargo.toml',
    'dashboard/src', 'dashboard/scripts/bramblewick-index', 'plugin/t3',
    'scripts/publish-npm-packages.mjs',
  ])
    await cp(join(root, file), join(cwd, file), { recursive: true,
      filter: file => !['node_modules', 'test', 'dist'].some(name => file === join(root, 'plugin/t3', name)) });
  await symlink(join(root, 'dashboard/node_modules'), join(cwd, 'dashboard/node_modules'), 'dir');
  const addon = await realpath(nativeAddon);
  const pin = createHash('sha256').update(await readFile(addon)).digest('hex');
  const invoke = (file, ...args) => run(process.execPath, [join(plugin, file), ...args], {
    cwd, env: { PATH: process.env.PATH, HOME: directory },
  });
  await invoke('build.mjs', sdk, '--engine', '--addon', addon, '--addon-sha256', pin);
  const { stdout } = await invoke('package.mjs', sdk, 'release');
  const manifest = JSON.parse(stdout);
  await invoke('distribution.mjs', 'install', sdk, 'installed', manifest.sha256, 'release');
  const lock = JSON.parse(await readFile(join(cwd, 'installed/plugin-artifacts/lock.json'), 'utf8'));
  assert.deepEqual(lock, manifest.lock);
  const web = JSON.parse(await readFile(join(cwd, 'installed/public', manifest.web), 'utf8'));
  assert.ok(web.exposes.some(entry => entry.path === './ui'));

  const moved = join(directory, 'another location', 'renamed SDK');
  await mkdir(join(directory, 'another location'));
  await rename(sdk, moved);
  await invoke('build.mjs', moved, '--engine', '--addon', addon, '--addon-sha256', pin, '--dist', 'rebuilt');
  const rebuilt = await invoke('package.mjs', moved, 'second-release', '--dist', 'rebuilt');
  assert.equal(JSON.parse(rebuilt.stdout).sha256, manifest.sha256);
});
