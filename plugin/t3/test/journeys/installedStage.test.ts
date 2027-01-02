import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from '@rstest/core';

const root = process.env.T3_ROOT;
const dist = resolve(import.meta.dirname, '../../dist');

/** T3's own browser runner needs T3's packages, so it runs beside this one. */
test.skipIf(!root)('one canvas on T3’s real stage, from the single entry through every way the world is moved', async () => {
  const web = join(root!, 'apps/web');
  const remote = process.env.TRACEDECAY_WEB_DIST ?? join(dist, 'web');
  const selection = process.env.TRACEDECAY_INSTALLED_SELECTION;
  const release: string = selection
    ? JSON.stringify(JSON.parse(JSON.parse(await readFile(selection, 'utf8')).environment.T3CODE_FEATURE_PLUGINS).plugins[0].release)
    : await readFile(join(dist, 'release.json'), 'utf8');
  const runner = join(web, 'node_modules/@rstest/core/bin/rstest.js');
  assert.ok(existsSync(runner), 'T3 has its browser test runner');
  const child = spawn(process.execPath, [runner, 'run', '--config', resolve(import.meta.dirname, '../stage/stage.config.mjs'), '--config-loader', 'jiti'],
    { cwd: web, env: { ...process.env, TD_STAGE_REMOTE: remote, TD_STAGE_RELEASE: release }, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { output += data; });
  const [code] = await once(child, 'close');
  assert.equal(code, 0, output.slice(-12_000));
}, 300_000);
