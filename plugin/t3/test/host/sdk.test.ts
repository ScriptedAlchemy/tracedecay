import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from '@rstest/core';
import { promisify } from 'node:util';
import { featureSdk } from '../../sdk.ts';
import { nativeAddon } from '../engineResources.mjs';
import { copyPluginSource } from '../pluginSource.mjs';

const run = promisify(execFile);
const host = process.env.T3_ROOT;

test('source builds use the current example even when the retired package layout is present', async t => {
  const checkout = await mkdtemp(join(tmpdir(), 'td-source-sdk-'));
  t.onTestFinished(() => rm(checkout, { recursive: true, force: true }));
  const retired = join(checkout, 'packages/plugin-thread-context');
  await mkdir(retired, { recursive: true });
  await writeFile(join(retired, 'package.json'), '{}');
  const example = join(checkout, 'examples/plugin-thread-context');
  assert.equal((await featureSdk(checkout)).modules, join(example, 'node_modules'));
});

test('an incompatible SDK never falls back to the development checkout', async t => {
  const sdk = await mkdtemp(join(tmpdir(), 'td-incompatible-sdk-'));
  t.onTestFinished(() => rm(sdk, { recursive: true, force: true }));
  const descriptor = { format: 1, hostApiVersion: '1', platform: process.platform, arch: process.arch };
  for (const mismatch of [{ format: 2 }, { hostApiVersion: '0' }]) {
    await writeFile(join(sdk, 'feature-sdk.json'), JSON.stringify({ ...descriptor, ...mismatch }));
    await assert.rejects(featureSdk(sdk), /Incompatible T3 feature SDK/);
  }
});

// The export writes 20,000 small files one by one. On a busy disk that alone has taken three minutes.
const scratch = process.env.TD_SDK_TMPDIR ?? (process.platform === 'linux' ? '/dev/shm' : tmpdir());

test.skipIf(!process.env.TD_TEST_SDK_EXPORT)('a clean consumer builds, packages and installs both remotes after the SDK moves', { timeout: 120000 }, async t => {
  const directory = await realpath(await mkdtemp(join(scratch, 'td-sdk-')));
  // A timeout stops the running commands. Remove their files only after they have stopped writing.
  const writing: Promise<unknown>[] = [];
  t.onTestFinished(async () => {
    await Promise.allSettled(writing);
    await rm(directory, { recursive: true, force: true });
  });
  const node = (args: string[], options = {}) => {
    const result = run(process.execPath, args, { ...options, signal: t.signal });
    writing.push(new Promise(resolve => result.child.once('close', resolve)));
    return result;
  };
  const sdk = join(directory, 'relocated');
  assert.ok(host, 'T3_ROOT is required');
  const exporter = join(await realpath(host), 'scripts/export-feature-sdk.ts');
  const cwd = join(directory, 'consumer');
  const copying = copyPluginSource(cwd);
  writing.push(copying);
  await node([exporter, join(directory, 'export')]);
  await rename(join(directory, 'export'), sdk);
  const descriptor = join(sdk, 'feature-sdk.json');
  const text = await readFile(descriptor, 'utf8');
  const target = JSON.parse(text);
  for (const mismatch of [{ platform: 'unknown' }, { arch: 'unknown' },
    ...(target.platform === 'linux' ? [{ libc: undefined }, { libc: target.libc === 'glibc' ? 'musl' : 'glibc' }] : [])]) {
    await writeFile(descriptor, JSON.stringify({ ...target, ...mismatch }));
    await assert.rejects(featureSdk(sdk), /Feature SDK requires .* Build machine reports/);
  }
  await writeFile(descriptor, text);
  const plugin = await copying;
  const addon = await realpath(nativeAddon);
  const pin = createHash('sha256').update(await readFile(addon)).digest('hex');
  const invoke = (file: string, ...args: string[]) => node([join(plugin, file), ...args], {
    cwd, env: { PATH: process.env.PATH, HOME: directory, TMPDIR: directory },
  });
  await invoke('build.ts', sdk, '--engine', '--addon', addon, '--addon-sha256', pin);

  // This folder sorts before the consumer's and the first one after it, so a path that orders the output shows.
  const moved = join(directory, 'another location', 'renamed SDK');
  await mkdir(join(directory, 'another location'));
  await rename(sdk, moved);
  // Link the moved packages once. Both lines of work below import them.
  await invoke('build.ts', moved, '--prepare');
  const installing = (async () => {
    const manifest = JSON.parse((await invoke('package.ts', moved, 'release')).stdout);
    await invoke('distribution.ts', 'install', moved, 'installed', manifest.sha256, 'release');
    return manifest;
  })();
  const rebuilding = (async () => {
    await invoke('build.ts', moved, '--engine', '--addon', addon, '--addon-sha256', pin, '--dist', 'rebuilt');
    return JSON.parse((await invoke('package.ts', moved, 'second-release', '--dist', 'rebuilt')).stdout);
  })();
  const [manifest, rebuilt] = await Promise.all([installing, rebuilding]);
  const lock = JSON.parse(await readFile(join(cwd, 'installed/plugin-artifacts/lock.json'), 'utf8'));
  assert.deepEqual(lock, manifest.lock);
  const web = JSON.parse(await readFile(join(cwd, 'installed/public', manifest.web), 'utf8'));
  assert.ok(web.exposes.some((entry: { path: string }) => entry.path === './ui'));
  assert.equal(rebuilt.sha256, manifest.sha256);
});
