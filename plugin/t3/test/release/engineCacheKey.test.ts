import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { test } from '@rstest/core';

const root = resolve(import.meta.dirname, '../../../..');
const darwinTest = '//crates/tracedecay-process-resources:unit_test';

function key(target: string, linkOptions?: string, qualification = '') {
  const env: NodeJS.ProcessEnv = { ...process.env, ImageOS: 'release-runner' };
  delete env.BAZEL_LINKOPTS;
  if (linkOptions !== undefined) env.BAZEL_LINKOPTS = linkOptions;
  return execFileSync(process.execPath, ['.github/actions/build-engine/key.mjs', target, 'dist', qualification], {
    cwd: root, env, encoding: 'utf8',
  }).trim();
}

test('engine cache keys distinguish default, disabled and explicit link options', () => {
  const target = 'Linux-ARM64';
  const defaults = key(target);
  const disabled = key(target, '');
  const bfd = key(target, '-fuse-ld=bfd');
  assert.notEqual(defaults, disabled);
  assert.notEqual(defaults, bfd);
  assert.notEqual(disabled, bfd);
});

test('an unqualified release engine cannot satisfy a cache lookup that requires tests', () => {
  const release = key('macOS-ARM64');
  const qualified = key('macOS-ARM64', undefined, darwinTest);
  assert.notEqual(release, qualified);
  assert.equal(qualified, key('macOS-ARM64', undefined, darwinTest));
});
