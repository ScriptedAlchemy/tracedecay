import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { packageRelease } from '../package.mjs';

test('locked artifacts run offline, restart and reject an altered helper',
  { skip: !process.env.T3_ROOT, timeout: 120000 }, async t => {
    const resources = JSON.parse(await readFile(new URL('../dist/resources.json', import.meta.url), 'utf8'));
    if (!resources.length) return t.skip('Requires the native worker.');
    const root = await mkdtemp(join(tmpdir(), 'tracedecay-distribution-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const destination = join(root, 'release');
    const { lock } = await packageRelease(process.env.T3_ROOT, destination);
    const store = join(destination, 'plugin-artifacts');
    const state = join(root, 'state');
    const env = { PATH: process.env.PATH, HOME: root, T3_ROOT: process.env.T3_ROOT,
      T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE: store, TD_INSTALLED_TEST_STATE: state };
    const launch = () => promisify(execFile)(process.execPath, ['--test', join(import.meta.dirname, 'installedHost.mjs')],
      { env, timeout: 45000 });
    const check = async () => {
      const output = await launch().catch(error => { throw new Error(error.stdout + error.stderr, { cause: error }); });
      assert.match(output.stdout, /T3 selects and activates/);
      assert.doesNotMatch(output.stdout + output.stderr, /unexpected execution/);
    };
    await check();
    // Change source bytes with the first worker and its host process both gone.
    await writeFile(join(state, 'repo/src/library.ts'), 'export function checkout() { return false; }');
    env.TD_INSTALLED_TEST_REOPEN = '1';
    await check();
    const installed = join(store, 'installed', lock.plugins[0].inventorySha256);
    const inventory = JSON.parse(await readFile(join(installed, 'inventory.json'), 'utf8'));
    const helper = join(installed, 'files', inventory.targets.resources, 'engine.mjs');
    await rm(helper);
    await writeFile(helper, 'throw new Error("unexpected execution");', { mode: 0o444 });
    // The existing profile uses its own already verified installation. A fresh
    // profile must reject the damaged distribution before loading the helper.
    await check();
    env.TD_INSTALLED_TEST_STATE = join(root, 'fresh');
    delete env.TD_INSTALLED_TEST_REOPEN;
    env.TD_INSTALLED_TEST_DAMAGED = '1';
    await check();
  });
