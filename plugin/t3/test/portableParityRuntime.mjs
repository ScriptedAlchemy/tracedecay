import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join, posix, resolve } from 'node:path';
import { promisify } from 'node:util';
import { featureResourceDirectory } from '@t3tools/plugin-api/feature-resources';
import * as Effect from 'effect/Effect';
import { nativeAddon, stageFixtureAddon } from './engineResources.mjs';
import { serverImports } from './fixtureHost.mjs';
import { isolatedHome } from './standaloneFixture.mjs';

const run = promisify(execFile);

export async function checkInstalledEffect(installation, active) {
  assert.deepEqual(installation.unavailable, []);
  const [{ enabled, release }] = installation.selection.plugins;
  assert.equal(enabled, true);
  assert.equal(release.pluginId, active.pluginId);
  assert.equal(release.releaseId, active.releaseId);
  const { node, web } = release.artifacts;
  const entry = posix.join(posix.dirname(posix.dirname(web.entry)), node.entry);
  const manifest = JSON.parse(Buffer.from(installation.nodeFiles.get(entry)));
  const { require, load } = serverImports();
  const { featureNodeShares } = await load('plugins/featureShares');
  assert.equal(featureNodeShares['effect/Effect'].lib(), Effect);

  // Inspect the container already activated by FeatureRuntime. Its scoped URL belongs
  // to the installed host and cannot be replayed through a second artifact server.
  const { getInstance } = require('@module-federation/runtime');
  const remote = getInstance(instance => instance.name === manifest.name);
  assert.ok(remote);
  const versions = remote.shareScopeMap.default['effect/Effect'];
  assert.deepEqual(Object.keys(versions), [release.effectVersion]);
  const share = versions[release.effectVersion];
  assert.equal(share.lib(), Effect);
  const host = getInstance(instance => instance.name === share.from);
  assert.ok(host);
  const registration = host.options.remotes.find(item => item.entry.endsWith(entry));
  assert.ok(registration);
  const { featurePlugin } = await host.loadRemote(registration.name + '/' + node.expose.slice(2));
  assert.equal(Object.getPrototypeOf(featurePlugin.activate), Object.getPrototypeOf(Effect.succeed(null)));
}

export async function parityStandalone(scratch, installation, developmentResources) {
  const root = join(scratch, 'standalone');
  const home = join(scratch, 'standalone-home');
  await mkdir(home);
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TMPDIR: scratch, TEMP: scratch, TMP: scratch,
    ...isolatedHome(home), NODE_NO_WARNINGS: '1',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const addon = installation ? join(scratch, 'engine.node') : nativeAddon;
  const release = installation?.selection.plugins[0].release;
  const resources = release ? release.projectWorkers[0].resources : developmentResources;
  const pin = resources.find(row => row.localId === 'addon').gzip.sha256;
  if (installation) {
    const directory = join(installation.resourceRoots.get(release.pluginId),
      featureResourceDirectory(release.pluginId, release.releaseId));
    await stageFixtureAddon(directory, addon);
  }
  // The hosted worker bundles the host's Effect. Package the standalone worker
  // with the stock one, keeping the native bytes identical.
  await run(process.execPath, [resolve(import.meta.dirname, '../package-standalone.mjs'),
    root, '--addon', addon, '--addon-sha256', pin], {
    env: { ...env, NODE_PATH: process.env.NODE_PATH, RAYON_NUM_THREADS: process.env.RAYON_NUM_THREADS },
  });
  if (installation) await rm(addon);
  const { tracedecayStandalone: { bundledPackages } } = JSON.parse(await readFile(join(root, 'package.json')));
  const { version } = bundledPackages.find(item => item.name === 'effect');
  const { devDependencies } = JSON.parse(await readFile(resolve(import.meta.dirname, '../../../package.json')));
  assert.equal(version, devDependencies.effect);
  return { root, env, cli: join(root, 'plugin/t3/standalone.mjs'), version, pin };
}
