import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from '@rstest/core';

const root = resolve(import.meta.dirname, '../../../..');
const darwinTest = '//crates/tracedecay-process-resources:unit_test';

function key(target: string, linkOptions?: string, qualification = '', cwd = root) {
  const env: NodeJS.ProcessEnv = { ...process.env, ImageOS: 'release-runner' };
  delete env.BAZEL_LINKOPTS;
  if (linkOptions !== undefined) env.BAZEL_LINKOPTS = linkOptions;
  return execFileSync(process.execPath, ['.github/actions/build-engine/key.mjs', target, 'dist', qualification], {
    cwd, env, encoding: 'utf8',
  }).trim();
}

test('engine cache prefixes distinguish default, disabled and explicit link options', () => {
  const target = 'Linux-ARM64';
  const defaults = key(target);
  const disabled = key(target, '');
  const bfd = key(target, '-fuse-ld=bfd');
  assert.notEqual(defaults, disabled);
  assert.notEqual(defaults, bfd);
  assert.notEqual(disabled, bfd);
  assert.ok(!bfd.startsWith(defaults.slice(0, -'untested'.length)));
  assert.ok(!bfd.startsWith(disabled.slice(0, -'untested'.length)));
});

test('an unqualified release engine cannot satisfy a cache lookup that requires tests', () => {
  const release = key('macOS-ARM64');
  const qualified = key('macOS-ARM64', undefined, darwinTest);
  assert.notEqual(release, qualified);
  assert.ok(!release.startsWith(qualified));
  assert.equal(qualified, key('macOS-ARM64', undefined, darwinTest));
});

test('an unqualified release lookup can restore an engine qualified by a test', () => {
  const release = key('macOS-ARM64');
  const qualified = key('macOS-ARM64', undefined, darwinTest);
  const prefix = release.slice(0, -'untested'.length);
  assert.ok(qualified.startsWith(prefix));
  assert.ok(release.endsWith('-untested'));
});

test('a release changes no engine input, so it reuses the engine of master', async t => {
  const checkout = await mkdtemp(join(tmpdir(), 'td-engine-key-'));
  t.onTestFinished(() => rm(checkout, { recursive: true, force: true }));
  const configs = await Promise.all(['release-please-config.json', 'release-please-config-stable.json']
    .map(async file => JSON.parse(await readFile(join(root, file), 'utf8'))));
  const released = new Set(['version.txt', '.release-please-manifest.json', 'CHANGELOG.md',
    ...configs.flatMap(({ packages }) => packages['.']['extra-files'].map((file: { path: string }) => file.path as string))]);
  const input = 'engine/node/module.c';
  for (const path of [...released, input, '.github/actions/build-engine/key.mjs']) {
    await mkdir(dirname(join(checkout, path)), { recursive: true });
    await cp(join(root, path), join(checkout, path));
  }
  execFileSync('git', ['init', '-q'], { cwd: checkout });
  execFileSync('git', ['add', '-A'], { cwd: checkout });
  const append = async (path: string) => writeFile(join(checkout, path), await readFile(join(checkout, path), 'utf8') + '\n');
  const before = key('Linux-X64', undefined, '', checkout);
  for (const path of released) await append(path);
  assert.equal(key('Linux-X64', undefined, '', checkout), before);
  await append(input);
  assert.notEqual(key('Linux-X64', undefined, '', checkout), before);
});
