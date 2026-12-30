import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { test, type TestContext } from '@rstest/core';

const run = promisify(execFile);
const source = resolve(import.meta.dirname, '../..');
const harness = join(import.meta.dirname, 'contractLinkRace.mjs');
const contracts = '@t3tools/contracts';
const exports = { './projectCode': './src/projectCode.ts' };
const directoryLink = process.platform === 'win32' ? 'junction' : 'dir';

async function manifest(directory: string, name: string) {
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'package.json'), JSON.stringify({ name, exports }));
}

async function fixture(t: TestContext, ...scripts: string[]) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tracedecay-contracts-')));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const plugin = join(root, 'plugin/t3');
  const link = join(plugin, 'node_modules', contracts);
  await mkdir(dirname(link), { recursive: true });
  await Promise.all(scripts.map(name => copyFile(join(source, name), join(plugin, name))));
  return { root, plugin, link };
}

test('concurrent standalone refreshes keep the new contracts link readable', async t => {
  const { root, plugin, link } = await fixture(t, 'prepare-contracts.mjs');
  const pin = '1'.repeat(40);
  const current = join(plugin, 'cache/t3-contracts', pin);
  const previous = join(plugin, 'cache/t3-contracts', '2'.repeat(40));
  const workflows = join(root, '.github/workflows');
  await mkdir(workflows, { recursive: true });
  await writeFile(join(workflows, 'td-remote-t3-bazel.yml'), `  T3_PIN_SHA: ${pin}\n`);
  await Promise.all([manifest(previous, contracts), manifest(current, contracts)]);
  await symlink(previous, link, directoryLink);

  await run(process.execPath, [harness, join(plugin, 'prepare-contracts.mjs'), link], { timeout: 15_000 });
  assert.equal(await realpath(link), await realpath(current));
});

test('concurrent host preparations keep the new SDK link readable', async t => {
  const { root, plugin, link } = await fixture(
    t, 'build.mjs', 'bundleSquadVisual.mjs', 'bundleWorker.mjs', 'prepare-contracts.mjs', 'sdk.mjs',
  );
  const host = join(root, 'host');
  const modules = join(host, 'examples/plugin-thread-context/node_modules');
  const previous = join(root, 'previous-contracts');
  await Promise.all([
    manifest(previous, contracts),
    manifest(join(host, 'packages/shared'), '@t3tools/shared'),
    ...[contracts, '@t3tools/plugin-api', '@module-federation/rsbuild-plugin', '@rslib/core',
      'effect', 'react', '@types/react', '@types/node'].map(name => manifest(join(modules, name), name)),
  ]);
  await symlink(previous, link, directoryLink);

  await run(process.execPath, [harness, join(plugin, 'build.mjs'), link, host], { timeout: 15_000 });
  assert.equal(await realpath(link), await realpath(join(modules, contracts)));
});
