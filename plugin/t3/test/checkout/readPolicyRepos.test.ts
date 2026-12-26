import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from '@rstest/core';
import { promisify } from 'node:util';
import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import { makeReadPolicy, type ReadClass, type ReadPolicy } from '../../src/core/readPolicy.ts';

const exec = promisify(execFile);
const gitEnv = {
  PATH: process.env.PATH,
  ...(process.platform === 'win32' && { SystemRoot: process.env.SystemRoot }),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
};
const errorCode = (error: unknown) =>
  typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
const git = (cwd: string, ...args: string[]) => exec('git', args, { cwd, env: gitEnv });
const openPolicy = (root: string) => Effect.runPromise(makeReadPolicy(root));
const encoder = new TextEncoder();

async function fixture(t: TestContext) {
  const parent = await mkdtemp(join(tmpdir(), 'read-policy-repos-'));
  t.onTestFinished(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, 'checkout');
  await git(parent, 'init', '-q', '--template=', root);
  return { parent, root };
}

async function trackReadme(root: string) {
  const contents = '# Read policy fixture\n';
  await writeFile(join(root, 'README.md'), contents);
  await git(root, 'add', '--', 'README.md');
  await git(root, '-c', 'user.name=Read Policy Test', '-c', 'user.email=read-policy@example.invalid',
    'commit', '-qm', 'Add README');
  return contents;
}

async function assertReadable(policy: ReadPolicy, path: string, expectedClass: ReadClass, contents: string) {
  assert.equal(await Effect.runPromise(policy.classify(path)), expectedClass, path);
  assert.deepEqual(await Effect.runPromise(policy.readAllowed(path)), encoder.encode(contents), path);
}

async function assertRefused(policy: ReadPolicy, path: string, expectedClass: ReadClass, reason = 'invalid-input') {
  assert.equal(await Effect.runPromise(policy.classify(path)), expectedClass, path);
  const exit = await Effect.runPromiseExit(policy.readAllowed(path));
  assert.ok(Exit.isFailure(exit), `expected ${path} to be refused`);
  const [failure] = exit.cause.reasons;
  assert.ok(exit.cause.reasons.length === 1 && failure && Cause.isFailReason(failure), String(exit.cause));
  const { _tag, reason: actualReason, policy: actualClass } = failure.error;
  assert.deepEqual({ _tag, reason: actualReason, policy: actualClass }, {
    _tag: 'FeatureProjectStorageError', reason, policy: expectedClass,
  }, path);
}

test('a nested .gitignore applies only within its directory', async t => {
  const { root } = await fixture(t);
  await mkdir(join(root, 'sub'));
  await writeFile(join(root, 'sub', '.gitignore'), '*.tmp\n');
  await writeFile(join(root, 'sub', 'x.tmp'), 'nested\n');
  await writeFile(join(root, 'x.tmp'), 'root\n');
  await writeFile(join(root, 'sub', 'keep.txt'), 'neighbor\n');

  const policy = await openPolicy(root);
  await assertRefused(policy, 'sub/x.tmp', 'ignored');
  await assertReadable(policy, 'x.tmp', 'untracked', 'root\n');
  await assertReadable(policy, 'sub/keep.txt', 'untracked', 'neighbor\n');
});

test('a negation re-includes a file but cannot re-include a child of an excluded directory', async t => {
  const { root } = await fixture(t);
  await writeFile(join(root, '.gitignore'), '*.log\n!keep.log\ndir/\n!dir/a\n');
  await writeFile(join(root, 'keep.log'), 'kept\n');
  await writeFile(join(root, 'other.log'), 'ignored\n');
  await mkdir(join(root, 'dir'));
  await writeFile(join(root, 'dir', 'a'), 'excluded parent\n');

  const policy = await openPolicy(root);
  await assertReadable(policy, 'keep.log', 'untracked', 'kept\n');
  await assertRefused(policy, 'other.log', 'ignored');
  await assertRefused(policy, 'dir/a', 'ignored');
});

test('user-level Git excludes do not affect read policy', async t => {
  const { parent, root } = await fixture(t);
  const home = join(parent, 'home');
  const xdg = join(home, 'xdg');
  const config = join(home, '.gitconfig');
  const file = 'global.tmp';
  await mkdir(xdg, { recursive: true });
  await writeFile(join(home, 'git-excludes'), `${file}\n`);
  await writeFile(config, '[core]\n\texcludesFile = ~/git-excludes\n');
  await writeFile(join(root, file), 'readable despite global excludes\n');

  // Plain Git must load the fake HOME's config without a global override.
  const { GIT_CONFIG_GLOBAL: _, ...plainGitEnv } = gitEnv;
  const { stdout } = await exec('git', ['check-ignore', '--', file], {
    cwd: root,
    env: { ...plainGitEnv, HOME: home, XDG_CONFIG_HOME: xdg },
  });
  assert.equal(stdout.trim(), file);

  const overrides = { HOME: home, XDG_CONFIG_HOME: xdg, GIT_CONFIG_GLOBAL: config };
  const previous = Object.keys(overrides).map(key => [key, process.env[key]] as const);
  try {
    Object.assign(process.env, overrides);
    await assertReadable(await openPolicy(root), file, 'untracked', 'readable despite global excludes\n');
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('repository-local .git/info/exclude is honored', async t => {
  const { root } = await fixture(t);
  await mkdir(join(root, '.git', 'info'), { recursive: true });
  await writeFile(join(root, '.git', 'info', 'exclude'), 'local.tmp\n');
  await writeFile(join(root, 'local.tmp'), 'local exclude\n');

  await assertRefused(await openPolicy(root), 'local.tmp', 'ignored');
});

test('a linked worktree reads its own untracked files but not its .git pointer', async t => {
  const { parent, root } = await fixture(t);
  await trackReadme(root);
  const linked = join(parent, 'linked');
  await git(root, 'worktree', 'add', '-q', '--detach', linked, 'HEAD');
  await writeFile(join(linked, 'only-linked.txt'), 'linked checkout\n');
  assert.ok((await lstat(join(linked, '.git'))).isFile());

  const linkedPolicy = await openPolicy(linked);
  await assertReadable(linkedPolicy, 'only-linked.txt', 'untracked', 'linked checkout\n');
  await assertRefused(await openPolicy(root), 'only-linked.txt', 'missing', 'unavailable');
  await assertRefused(linkedPolicy, '.git', 'git-internal');
});

test('a tracked pathname requires exact casing', async t => {
  const { root } = await fixture(t);
  const contents = await trackReadme(root);
  const variant = 'README.MD';
  const variantStat = await lstat(join(root, variant)).catch((error: unknown) => {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  });
  t.task.meta.filesystem = variantStat ? 'case-insensitive' : 'case-sensitive';

  const policy = await openPolicy(root);
  await assertReadable(policy, 'README.md', 'tracked', contents);
  await assertRefused(policy, variant, 'missing', 'unavailable');
});

test('a nested Git repository is outside the parent checkout', async t => {
  const { root } = await fixture(t);
  await git(root, 'init', '-q', '--template=', 'nested');
  await writeFile(join(root, 'nested', 'file.txt'), 'owned by nested checkout\n');

  await assertRefused(await openPolicy(root), 'nested/file.txt', 'outside');
});
