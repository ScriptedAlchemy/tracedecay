import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from '@rstest/core';
import { createReader } from '../../engine.ts';
import { nativeAddon } from '../engineResources.mjs';

// checkoutLookup.tla.ts says that a slow lookup keeps the index. A slow lookup fails before any rule that the model
// can import, so this test holds the reader to it.
test.skipIf(process.platform === 'win32')('a slow checkout lookup keeps the index for the next question', { timeout: 90_000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'td-slow-lookup-')));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', '--template=', root]);
  await writeFile(join(root, 'alpha.ts'), 'export function alpha() { return 1; }\n');
  const reader = createReader({ projectId: 'slow-index', workspaceRoot: root }, nativeAddon);
  t.onTestFinished(() => reader.close());
  const ask = async () => {
    const answer = await reader.query(null, { path: 'alpha.ts' }) as { state: string; reused?: boolean };
    return [answer.state, answer.reused];
  };
  assert.deepEqual(await ask(), ['ready', false]);
  assert.deepEqual(await ask(), ['ready', true]);
  // Every Git command reads this file first. It waits at a FIFO until its deadline.
  const config = join(root, '.git/config');
  await rename(config, config + '.kept');
  execFileSync('mkfifo', [config]);
  await assert.rejects(ask(), { code: 'ETIMEDOUT' });
  await rename(config + '.kept', config);
  assert.deepEqual(await ask(), ['ready', true]);
});
