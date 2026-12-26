import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from '@rstest/core';
import { installDistribution } from '../../distribution.mjs';
import { checkInstalled, pinnedRefusals, pinnedUpgrade } from '../pinnedInstall.mjs';
import { packageRelease } from '../../package.mjs';

const dist = process.env.TD_BUILD_DIST ?? resolve(import.meta.dirname, '../../dist');
const t3 = process.env.T3_ROOT;
const previous = process.env.TD_PREVIOUS_DISTRIBUTION;

test.skipIf(!process.env.TD_CANDIDATE_DISTRIBUTION)('a fresh cache refuses redirects and wrong pins, and restarts require an enabled matching selection',
  { timeout: 120000 }, async t => {
    await pinnedRefusals(t);
  });

test.skipIf(!process.env.TD_CANDIDATE_DISTRIBUTION)('pinned acquisition survives interruption, restarts from the selected cache and rolls back',
  { timeout: 120000 }, async t => {
    await pinnedUpgrade(t);
  });

test.skipIf(!previous)('a decision and its original receipt survive a packaged upgrade and rollback',
  { timeout: 240000 }, async t => {
    assert.ok(previous);
    assert.ok(process.env.T3_ROOT, 'Set T3_ROOT to the host shared by both distributions.');
    const root = await mkdtemp(join(tmpdir(), 'tracedecay-upgrade-'));
    t.onTestFinished(() => rm(root, { recursive: true, force: true }));
    const state = join(root, 'state');
    const previousPin = process.env.TD_PREVIOUS_SHA256;
    const manifest = await readFile(resolve(previous, 'federation-artifacts.json'));
    assert.equal(createHash('sha256').update(manifest).digest('hex'), previousPin,
      'The previous distribution must match its trusted TD_PREVIOUS_SHA256 pin.');
    const old = JSON.parse(manifest.toString('utf8'));
    const destination = join(root, 'candidate');
    const { release, companion } = await packageRelease(process.env.T3_ROOT, destination, { dist });
    assert.equal(old.pluginId, release.pluginId);
    assert.ok(old.releaseId);
    assert.notEqual(old.releaseId, release.releaseId, 'The candidate must have its own immutable release ID.');
    const prior = resolve(previous, 'plugin-artifacts');
    const previousOptions = { TD_INSTALLED_TEST_EXPECT_RELEASE_ID: old.releaseId, TD_QUALIFY_SHA256: previousPin };
    await checkInstalled(root, prior, state, previousOptions);
    await writeFile(join(state, 'repo/src/library.ts'), 'export function checkout() { return false; }');
    const reopen = { TD_INSTALLED_TEST_REOPEN: '1', TD_INSTALLED_TEST_WRITER_RELEASE_ID: old.releaseId };
    await checkInstalled(root, join(destination, 'plugin-artifacts'), state,
      { ...reopen, TD_INSTALLED_TEST_EXPECT_RELEASE_ID: release.releaseId, TD_QUALIFY_SHA256: companion.sha256 });
    await checkInstalled(root, prior, state, { ...reopen, ...previousOptions });
  });

test.skipIf(!t3)('locked artifacts run offline, restart and reject an altered helper',
  { timeout: 120000 }, async t => {
    assert.ok(t3);
    const resources: unknown[] = JSON.parse(await readFile(join(dist, 'resources.json'), 'utf8'));
    if (!resources.length) {
      console.log('Requires the native worker.');
      t.skip();
    }
    const root = await mkdtemp(join(tmpdir(), 'tracedecay-distribution-'));
    t.onTestFinished(() => rm(root, { recursive: true, force: true }));
    const destination = join(root, 'release');
    const directory = join(root, 'source');
    const { lock, companion } = await packageRelease(t3, directory, { dist });
    await installDistribution(t3, destination, { directory, pin: companion.sha256 });
    await rm(directory, { recursive: true });
    const store = join(destination, 'plugin-artifacts');
    const state = join(root, 'state');
    const options = { TD_QUALIFY_SHA256: companion.sha256 };
    await checkInstalled(root, store, state, options);
    // Change source bytes with the first worker and its host process both gone.
    await writeFile(join(state, 'repo/src/library.ts'), 'export function checkout() { return false; }');
    const reopen = { ...options, TD_INSTALLED_TEST_REOPEN: '1' };
    await checkInstalled(root, store, state, reopen);
    const installed = join(store, 'installed', lock.plugins[0].inventorySha256);
    const inventory = JSON.parse(await readFile(join(installed, 'inventory.json'), 'utf8'));
    const cachedAddon = join(state, 'test-home', 'userdata', 'feature-artifacts', 'installed',
      lock.plugins[0].inventorySha256, 'files', inventory.targets.resources, 'engine.node.gz');
    const original = await readFile(cachedAddon);
    const mode = (await stat(cachedAddon)).mode & 0o777;
    const replaceCache = async (bytes: Buffer) => {
      await chmod(cachedAddon, 0o600);
      await writeFile(cachedAddon, bytes);
      await chmod(cachedAddon, mode);
    };
    // The packaged source remains pristine. The host must reject a damaged cache even after a successful run.
    const damaged = Buffer.from(original);
    const originalByte = damaged[100];
    assert.ok(originalByte !== undefined);
    damaged[100] = originalByte ^ 0xff;
    await replaceCache(damaged);
    await checkInstalled(root, store, state, { ...reopen, TD_INSTALLED_TEST_DAMAGED: '1' });
    await replaceCache(original);
    const helper = join(installed, 'files', inventory.targets.resources, 'engine.mjs');
    await rm(helper);
    await writeFile(helper, 'throw new Error("unexpected execution");', { mode: 0o444 });
    // The existing profile uses its own already verified installation. A fresh
    // profile must reject the damaged distribution before loading the helper.
    await checkInstalled(root, store, state, reopen);
    await assert.rejects(checkInstalled(root, store, join(root, 'fresh'), options), error => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /ProviderInstallationError/);
      assert.match(error.message, /Artifact file size or SHA-256 differs from inventory/);
      assert.doesNotMatch(error.message, /unexpected execution/);
      return true;
    });
  });
