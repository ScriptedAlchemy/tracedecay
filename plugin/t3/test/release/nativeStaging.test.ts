import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from '@rstest/core';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';
import { bundleWorker } from '../../bundleWorker.mjs';
import { unpackAddon } from '../../distribution.mjs';

const run = promisify(execFile);
const bytes = Buffer.from('disposable addon fixture');
const packed = gzipSync(bytes);
const sha256 = createHash('sha256').update(bytes).digest('hex');

test('the packager uses the T3 expansion checks within the TraceDecay size limit', async () => {
  const gzip = { size: bytes.length, sha256 };
  assert.deepEqual(await unpackAddon(packed, { gzip }), bytes);
  await assert.rejects(unpackAddon(packed, { gzip: undefined }), /expanded addon .* required/);
  await assert.rejects(unpackAddon(packed, { gzip: { ...gzip, size: 192 * 1024 * 1024 + 1 } }), /TraceDecay size limit/);
  const mismatch = /Expanded worker resource size or SHA-256 differs/;
  await assert.rejects(unpackAddon(packed, { gzip: { ...gzip, sha256: 'a'.repeat(64) } }), mismatch);
  await assert.rejects(unpackAddon(packed, { gzip: { ...gzip, size: bytes.length + 1 } }), mismatch);
  await assert.rejects(unpackAddon(packed, { gzip: { ...gzip, size: bytes.length - 1 } }), mismatch);
  await assert.rejects(unpackAddon(packed.subarray(0, -1), { gzip }), mismatch);
});

test('concurrent and replacement workers load the staged addon without filesystem writes', async t => {
  const stage = await realpath(await mkdtemp(join(tmpdir(), 'tracedecay-native-staging-')));
  t.onTestFinished(() => rm(stage, { recursive: true, force: true }));
  const addon = join(stage, 'engine.node');
  await writeFile(join(stage, 'engine.mjs'), await bundleWorker());
  await writeFile(addon, bytes, { mode: 0o400 });
  const worker = `
    import assert from 'node:assert/strict';
    import { readFileSync } from 'node:fs';
    import { createReader } from './engine.mjs';
    process.dlopen = (module, filename) => {
      assert.equal(filename, process.argv[1]);
      assert.equal(readFileSync(filename, 'utf8'), process.argv[2]);
      module.exports.CodeEngine = class { indexRetained() {} declarationNames() {} selectProjectCodeV1() {} };
    };
    const reader = createReader({ workspaceRoot: process.cwd(), projectId: 'fixture' });
    await reader.ready;
    reader.close();
  `;
  const launch = () => run(process.execPath,
    ['--permission', '--allow-fs-read=*', '--allow-child-process', '--allow-addons', '--input-type=module', '-e', worker,
      addon, bytes.toString()], { cwd: stage, env: { HOME: stage, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
  await Promise.all([launch(), launch()]);
  await launch();
  assert.deepEqual((await readdir(stage)).sort(), ['engine.mjs', 'engine.node']);
  await chmod(addon, 0o600);
  await assert.rejects(launch(), /Invalid staged code engine addon/);
  await rm(addon);
  await writeFile(join(stage, 'engine.node.gz'), packed);
  await assert.rejects(launch(), /Invalid staged code engine addon/);
  await symlink('engine.mjs', addon);
  await assert.rejects(launch(), /Invalid staged code engine addon/);
});
