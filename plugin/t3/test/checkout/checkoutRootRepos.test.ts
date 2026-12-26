import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from '@rstest/core';
import { promisify } from 'node:util';
import * as Effect from 'effect/Effect';
import { resolveCheckout, resolveRevision } from '../../src/core/checkoutRoot.ts';

// Regression for #5353: a revision lookup is bound to one checkout. A commit
// that belongs to a different repository fails with a diagnostic naming the
// bound checkout and the ref, and tells the caller to rerun in the checkout
// that contains the commit. No other checkout is searched.

const exec = promisify(execFile);
const gitEnv = {
  PATH: process.env.PATH,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Team 8 Test',
  GIT_AUTHOR_EMAIL: 'team8-test@example.invalid',
  GIT_COMMITTER_NAME: 'Team 8 Test',
  GIT_COMMITTER_EMAIL: 'team8-test@example.invalid',
};

async function git(cwd: string, ...args: string[]) {
  const { stdout } = await exec('git', args, { cwd, env: gitEnv });
  return stdout.trim();
}

async function scratch(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'checkout-root-repos-')));
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function makeRepository(parent: string, name: string, content: string) {
  const root = join(parent, name);
  await mkdir(root);
  await git(root, 'init', '-q', '-b', 'main');
  await writeFile(join(root, 'file.txt'), content);
  await git(root, 'add', 'file.txt');
  await git(root, 'commit', '-q', '-m', `commit ${name}`);
  return realpath(root);
}

const runEffect = Effect.runPromise;
const failure = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(Effect.flip(effect));

test('a commit from repository B cannot resolve through a checkout bound to A', async t => {
  const parent = await scratch(t);
  const a = await makeRepository(parent, 'repo-a', 'alpha content for A\n');
  const b = await makeRepository(parent, 'repo-b', 'bravo content for B, different\n');
  const oidA = await git(a, 'rev-parse', 'HEAD');
  const oidB = await git(b, 'rev-parse', 'HEAD');
  assert.notEqual(oidA, oidB, 'distinct content must produce distinct commits');

  const checkoutA = await runEffect(resolveCheckout(a));
  const checkoutB = await runEffect(resolveCheckout(b));
  assert.equal(checkoutA.root, a);
  assert.equal(checkoutB.root, b);

  const foreign = await failure(resolveRevision(checkoutA, oidB));
  assert.equal(foreign._tag, 'FeatureProjectStorageError');
  assert.equal(foreign.reason, 'unresolved-revision');
  assert.equal(foreign.diagnostic.checkoutPath, a);
  assert.equal(foreign.diagnostic.ref, oidB);
  assert.ok(foreign.diagnostic.recovery.includes(oidB), 'recovery names the missing ref');
  assert.ok(
    !JSON.stringify(foreign.diagnostic).includes(b),
    'failure must not search or name the other checkout',
  );

  assert.deepEqual(await runEffect(resolveRevision(checkoutB, oidB)), { oid: oidB });
  assert.deepEqual(await runEffect(resolveRevision(checkoutA, oidA)), { oid: oidA });
});

test('a branch that exists only in B is unresolved in A but resolves in B', async t => {
  const parent = await scratch(t);
  const a = await makeRepository(parent, 'repo-a', 'alpha branch case\n');
  const b = await makeRepository(parent, 'repo-b', 'bravo branch case\n');
  const oidB = await git(b, 'rev-parse', 'HEAD');
  await git(b, 'branch', 'only-in-b');

  const checkoutA = await runEffect(resolveCheckout(a));
  const checkoutB = await runEffect(resolveCheckout(b));

  const error = await failure(resolveRevision(checkoutA, 'only-in-b'));
  assert.equal(error.reason, 'unresolved-revision');
  assert.equal(error.diagnostic.checkoutPath, a);
  assert.equal(error.diagnostic.ref, 'only-in-b');
  assert.ok(error.diagnostic.recovery.includes('only-in-b'));

  assert.deepEqual(await runEffect(resolveRevision(checkoutB, 'only-in-b')), { oid: oidB });
});

test('a linked worktree shares A objects but stays bound to its own root', async t => {
  const parent = await scratch(t);
  const a = await makeRepository(parent, 'repo-a', 'alpha worktree case\n');
  const b = await makeRepository(parent, 'repo-b', 'bravo worktree case\n');
  const oidA = await git(a, 'rev-parse', 'HEAD');
  const oidB = await git(b, 'rev-parse', 'HEAD');

  const linkedPath = join(parent, 'a-linked');
  await git(a, 'worktree', 'add', '-q', linkedPath, '-b', 'linked');
  const linked = await realpath(linkedPath);

  const checkoutA = await runEffect(resolveCheckout(a));
  const linkedCheckout = await runEffect(resolveCheckout(linked));
  assert.equal(linkedCheckout.root, linked);
  assert.equal(linkedCheckout.commonDirectory, checkoutA.commonDirectory);
  assert.deepEqual(await runEffect(resolveRevision(linkedCheckout, oidA)), { oid: oidA });

  await writeFile(join(linked, 'linked.txt'), 'commit created in the linked worktree\n');
  await git(linked, 'add', 'linked.txt');
  await git(linked, 'commit', '-q', '-m', 'linked worktree commit');
  const oidLinked = await git(linked, 'rev-parse', 'HEAD');
  assert.match(oidLinked, /^[0-9a-f]{40}$/);

  // The linked worktree and the main checkout share one object store.
  assert.deepEqual(await runEffect(resolveRevision(checkoutA, oidLinked)), { oid: oidLinked });

  const foreign = await failure(resolveRevision(linkedCheckout, oidB));
  assert.equal(foreign._tag, 'FeatureProjectStorageError');
  assert.equal(foreign.reason, 'unresolved-revision');
  assert.equal(foreign.diagnostic.checkoutPath, linked);
  assert.equal(foreign.diagnostic.ref, oidB);
  assert.ok(foreign.diagnostic.recovery.includes(oidB));
});
