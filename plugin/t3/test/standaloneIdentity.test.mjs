import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, open, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import { repositoryIdentity } from '../engine.mjs';
import { checkoutIdentity } from '../src/core/standaloneIdentity.ts';

const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' });
const sha256 = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const read = (root, signal) => Effect.runPromise(checkoutIdentity(root, signal));
const refusal = root => Effect.runPromise(Effect.flip(checkoutIdentity(root)));

async function scratch(t) {
  const directory = await mkdtemp(join(tmpdir(), 'standalone-identity-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function repository(t) {
  const root = join(await scratch(t), 'checkout');
  await mkdir(root);
  git(root, 'init', '-q');
  return root;
}

// The HEAD lookup is the last Git call and the only one that loads packed
// references. As a FIFO, that file blocks Git's open until a writer opens it,
// holding the read inside Git. While the lookup is visible as a child process,
// the test changes the checkout, then opens the writer to let Git finish.
function headLookup() {
  const children = spawnSync('pgrep', ['-P', String(process.pid)], { encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean);
  return children.length > 0 && spawnSync('ps', ['-ww', '-o', 'args=', '-p', children.join(',')], { encoding: 'utf8' })
    .stdout.includes('HEAD^{commit}');
}

async function holdHeadLookup(root) {
  execFileSync('mkfifo', [join(root, '.git', 'packed-refs')]);
  return {
    reached: async () => {
      while (!headLookup()) await setTimeout(5);
    },
    // Git opens the FIFO more than once and reads nothing from it, since its
    // size is zero, so the writer stays open until the read settles. Git may
    // also finish against a replacement without opening it; a reader of our
    // own then frees the blocked writer.
    release: async (fifo, pending) => {
      const writer = open(fifo, constants.O_WRONLY);
      const settled = pending.then(() => {}, () => {});
      const paired = await Promise.race([writer.then(() => true), settled.then(() => false)]);
      const reader = paired ? null : await open(fifo, constants.O_RDONLY | constants.O_NONBLOCK);
      await settled;
      await (await writer).close();
      await reader?.close();
    },
  };
}

test('identity names the physical project and checkout of a Git top level', async t => {
  const root = await repository(t);
  const identity = await read(root);
  assert.deepEqual(Object.keys(identity).sort(), ['checkoutId', 'commonDirectory', 'projectId', 'root']);
  assert.match(identity.projectId, /^[0-9a-f]{64}$/);
  assert.match(identity.checkoutId, /^[0-9a-f]{64}$/);
  assert.equal(identity.root, root);
  assert.equal(identity.commonDirectory, join(root, '.git'));

  const common = await lstat(identity.commonDirectory, { bigint: true });
  const directory = await lstat(root, { bigint: true });
  assert.equal(identity.projectId, sha256([identity.commonDirectory, `${common.dev}:${common.ino}:${common.birthtimeNs}`]));
  assert.equal(identity.projectId, await repositoryIdentity(root), 'decision history uses the same project key');
  assert.equal(identity.checkoutId, sha256([identity.projectId, root,
    String(directory.dev), String(directory.ino), String(directory.birthtimeNs)]));
  assert.notEqual(identity.checkoutId, sha256(root), 'the checkout is not keyed by its path alone');
});

test('reading the same checkout twice yields the same identity, before and after commits', async t => {
  const root = await repository(t);
  const first = await read(root);
  git(root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'one');
  git(root, 'checkout', '-q', '-b', 'other');
  assert.deepEqual(await read(root), first, 'commits and branch switches do not change identity');
  assert.deepEqual(await read(root + '/'), first, 'a trailing separator names the same checkout');
});

test('paths that are not a checkout top level are refused as invalid input', async t => {
  const root = await repository(t);
  const outside = await scratch(t);
  const file = join(root, 'file.txt');
  await writeFile(file, 'text');
  await mkdir(join(root, 'nested'));
  const bare = join(outside, 'bare.git');
  git(outside, 'init', '-q', '--bare', bare);

  for (const [path, problem] of [
    ['', 'missing'],
    ['a\0b', 'missing'],
    [join(outside, 'missing'), 'missing'],
    [file, 'not-directory'],
    [outside, 'not-git'],
    [bare, 'bare'],
    [join(root, 'nested'), 'inside-checkout'],
    [join(root, '.git'), 'inside-checkout'],
  ]) {
    const error = await refusal(path);
    assert.equal(error._tag, 'FeatureProjectStorageError', path);
    assert.equal(error.reason, 'invalid-input', path);
    assert.equal(error.diagnostic.problem, problem, path);
  }
});

test('a checkout read without interference through the held lookup succeeds', async t => {
  const root = await repository(t);
  const held = await holdHeadLookup(root);
  const pending = read(root);
  await held.reached();
  await held.release(join(root, '.git', 'packed-refs'), pending);
  assert.equal((await pending).root, root);
});

test('a checkout replaced while Git reads it is refused as unavailable', async t => {
  const root = await repository(t);
  const replacement = join(await scratch(t), 'replacement');
  await mkdir(replacement);
  git(replacement, 'init', '-q');
  const held = await holdHeadLookup(root);
  const pending = refusal(root);
  await held.reached();
  await rename(root, root + '.old');
  await rename(replacement, root);
  await held.release(join(root + '.old', '.git', 'packed-refs'), pending);
  const error = await pending;
  assert.equal(error._tag, 'FeatureProjectStorageError');
  assert.equal(error.reason, 'unavailable');
  assert.equal(error.diagnostic.checkoutPath, root);
});

test('a checkout moved away and replaced by a file during Git is refused', async t => {
  const root = await repository(t);
  const held = await holdHeadLookup(root);
  const pending = refusal(root);
  await held.reached();
  await rename(root, root + '.old');
  await writeFile(root, 'not a checkout');
  await held.release(join(root + '.old', '.git', 'packed-refs'), pending);
  assert.equal((await pending).reason, 'unavailable');
});

test('an alias retargeted while Git reads it is refused', async t => {
  const root = await repository(t);
  const other = join(await scratch(t), 'other');
  await mkdir(other);
  git(other, 'init', '-q');
  const alias = join(await scratch(t), 'alias');
  await symlink(root, alias);
  const held = await holdHeadLookup(root);
  const pending = refusal(alias);
  await held.reached();
  await unlink(alias);
  await symlink(other, alias);
  await held.release(join(root, '.git', 'packed-refs'), pending);
  const error = await pending;
  assert.equal(error.reason, 'unavailable');
  assert.equal(error.diagnostic.checkoutPath, root);
});

test('aborting the signal interrupts a read and stops a running Git', async t => {
  const root = await repository(t);
  const held = await holdHeadLookup(root);
  const controller = new AbortController();
  const pending = Effect.runPromiseExit(checkoutIdentity(root, controller.signal));
  await held.reached();
  controller.abort();
  assert.ok(Exit.hasInterrupts(await pending), 'the read ends as an interruption, not an error or success');
  assert.equal(headLookup(), false, 'interruption returns after Git exits');

  const aborted = new AbortController();
  aborted.abort();
  assert.ok(Exit.hasInterrupts(await Effect.runPromiseExit(checkoutIdentity(root, aborted.signal))));
});

test('interrupting the running fiber stops a running Git', async t => {
  const root = await repository(t);
  const held = await holdHeadLookup(root);
  const controller = new AbortController();
  const pending = Effect.runPromiseExit(checkoutIdentity(root), { signal: controller.signal });
  await held.reached();
  controller.abort();
  assert.ok(Exit.hasInterrupts(await pending));
  assert.equal(headLookup(), false);
});
