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
    const env = { PATH: process.env.PATH, HOME: root, T3_ROOT: process.env.T3_ROOT,
      T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE: store };
    const launch = () => promisify(execFile)(process.execPath, ['--test', join(import.meta.dirname, 'installedHost.mjs')],
      { env, timeout: 45000 });
    for (let run = 0; run < 2; run++) {
      const output = await launch().catch(error => { throw new Error(error.stdout + error.stderr, { cause: error }); });
      assert.match(output.stdout, /T3 selects and activates/);
    }
    const installed = join(store, 'installed', lock.plugins[0].inventorySha256);
    const inventory = JSON.parse(await readFile(join(installed, 'inventory.json'), 'utf8'));
    const helper = join(installed, 'files', inventory.targets.resources, 'engine.mjs');
    await rm(helper);
    await writeFile(helper, 'throw new Error("unexpected execution");', { mode: 0o444 });
    await assert.rejects(launch, error => error.code === 1 && !error.stdout.includes('unexpected execution'));
  });
