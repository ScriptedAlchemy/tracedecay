import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from '@rstest/core';
import { promisify } from 'node:util';
import { copyPluginSource } from '../pluginSource.mjs';

const run = promisify(execFile);
const host = process.env.T3_ROOT;

// Records every script just before Rspack minifies it, at PROCESS_ASSETS_STAGE_OPTIMIZE_SIZE (400).
// Leaves out Rspack's comments, which give each module's relative path and are not minified.
const recorder = (target: string) => `
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import config from './rslib.${target}.original.ts';
const recorder = { apply(compiler) {
  compiler.hooks.thisCompilation.tap('recorder', compilation => {
    compilation.hooks.processAssets.tap({ name: 'recorder', stage: 399 }, assets => {
      for (const [name, source] of Object.entries(assets)) {
        if (!name.endsWith('.js')) continue;
        const file = join(import.meta.dirname, 'unminified/${target}', name);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, source.source().toString().replace(/^;?\\/\\/ .*$/gm, ''));
      }
    });
  });
} };
config.lib[0].tools.rspack.plugins = [recorder];
export default config;
`;

async function files(directory: string) {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  return new Map<string, Buffer>(await Promise.all(entries.filter(entry => entry.isFile()).map(async (entry): Promise<[string, Buffer]> => {
    const file = join(entry.parentPath, entry.name);
    return [file.slice(directory.length + 1), await readFile(file)];
  })));
}

async function build(checkout: string) {
  assert.ok(host);
  const plugin = await copyPluginSource(checkout);
  for (const target of ['node', 'web']) {
    await rename(join(plugin, `rslib.${target}.config.ts`), join(plugin, `rslib.${target}.original.ts`));
    await writeFile(join(plugin, `rslib.${target}.config.ts`), recorder(target));
  }
  await run(process.execPath, [join(plugin, 'build.mjs'), await realpath(host)], { cwd: checkout });
  return { unminified: await files(join(plugin, 'unminified')), built: await files(join(plugin, 'dist')) };
}

// Two builds can agree by luck: a path that reaches the minifier only sometimes changes the names
// it picks. Comparing the minifier's input finds the path every time.
test.skipIf(!host)('the checkout path reaches neither the minifier nor the built remotes', { timeout: 120_000 }, async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'td-reproducible-')));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const [first, second] = await Promise.all([
    build(join(directory, 'one')), build(join(directory, 'another location/two')),
  ]);
  for (const stage of ['unminified', 'built'] as const) {
    for (const remote of ['node', 'web']) assert.ok(first[stage].has(join(remote, 'remoteEntry.js')));
    assert.deepEqual([...first[stage].keys()].sort(), [...second[stage].keys()].sort());
    const different = [...first[stage]].filter(([name, bytes]) => !second[stage].get(name)?.equals(bytes));
    assert.deepEqual(different.map(([name]) => name), [], `${stage} files depend on the checkout path`);
  }
});
