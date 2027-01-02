import assert from 'node:assert/strict';
import childProcess, { execFileSync, spawnSync } from 'node:child_process';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import fs, { lstat, mkdir, mkdtemp, open, readFile, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rs, test, type TestContext } from '@rstest/core';
import { setTimeout } from 'node:timers/promises';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import { physicalPath, physicalPathSync, resolveCheckout } from '../../src/core/checkoutRoot.ts';
import { checkoutIdentity, verifyQueryCheckout } from '../../src/core/standaloneIdentity.ts';

const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
const errorCode = (error: unknown) =>
  typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' });
const sha256 = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const read = (root: string) => Effect.runPromise(checkoutIdentity(root));
const refusal = (root: string) => Effect.runPromise(Effect.flip(checkoutIdentity(root)));

async function scratch(t: TestContext) {
  // macOS reaches its temporary folder through a symlink. Identities name the real path.
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'standalone-identity-')));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function repository(t: TestContext) {
  const root = join(await scratch(t), 'checkout');
  await mkdir(root);
  git(root, 'init', '-q');
  return root;
}

// An identity read runs one Git process. Git validates HEAD before it
// answers, so a FIFO in its place holds Git inside the read until served.
function topologyQuery() {
  const result = spawnSync('pgrep', ['-f', '-P', String(process.pid), 'git-common-dir'], { encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.status === 1) return false;
  assert.equal(result.status, 0, result.stderr);
  return true;
}

async function holdTopology(root: string) {
  const head = join(root, '.git', 'HEAD');
  const content = await readFile(head);
  await unlink(head);
  execFileSync('mkfifo', [head]);
  return {
    reached: async () => {
      while (!topologyQuery()) await setTimeout(5);
    },
    // Git may reopen HEAD. Restore the regular file before releasing its
    // first read so later opens need no second (racy) FIFO writer.
    release: async (fifo: string, pending: Promise<unknown>) => {
      let settled = false;
      pending.then(() => { settled = true; }, () => { settled = true; });
      while (!settled) {
        const writer = await open(fifo, constants.O_WRONLY | constants.O_NONBLOCK).catch(error => {
          if (errorCode(error) !== 'ENXIO') throw error;
          return undefined;
        });
        if (!writer) { await setTimeout(5); continue; }
        try {
          await unlink(fifo);
          await writeFile(fifo, content);
          await writer.writeFile(content);
        } finally {
          await writer.close();
        }
        return;
      }
    },
  };
}

// Records the Git processes started through the shared process helper.
function recordGit(t: TestContext, fail = false) {
  const calls: string[][] = [];
  const { execFile } = childProcess;
  const spawn = rs.spyOn(childProcess, 'execFile').mockImplementation((...call) => {
    const [file, args, ...rest] = call;
    assert.ok(Array.isArray(args));
    calls.push(args.filter(arg => !['--no-optional-locks', '-c', 'core.fsmonitor=false'].includes(arg)));
    return Reflect.apply(execFile, childProcess,
      [fail ? join(tmpdir(), 'missing-git-' + process.pid) : file, args, ...rest]);
  });
  syncBuiltinESMExports();
  t.onTestFinished(() => {
    spawn.mockRestore();
    syncBuiltinESMExports();
  });
  return calls;
}

const topologyArgs = ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'];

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
  assert.equal(identity.checkoutId, sha256([identity.projectId, root,
    String(directory.dev), String(directory.ino), String(directory.birthtimeNs)]));
  assert.notEqual(identity.checkoutId, sha256(root), 'the checkout is not keyed by its path alone');
});

test('an ill-formed checkout path cannot acquire a replacement character directory identity', async t => {
  const directory = await scratch(t);
  const root = join(directory, 'checkout-\ufffd');
  await mkdir(root);
  git(root, 'init', '-q');
  const { checkoutId } = await read(root);
  const malformed = join(directory, 'checkout-\ud800');
  assert.equal((await refusal(malformed)).reason, 'invalid-input');
  await assert.rejects(Effect.runPromise(verifyQueryCheckout(malformed, checkoutId)), { reason: 'unavailable' });
});

// Only Linux filesystems accept a name that is not UTF-8.
test.skipIf(process.platform !== 'linux')('a path that is not UTF-8 cannot acquire a replacement character directory identity', async t => {
  const directory = await scratch(t);
  const decoy = join(directory, 'checkout-\ufffd');
  await mkdir(decoy);
  git(decoy, 'init', '-q');
  const { checkoutId } = await read(decoy);
  const bytes = Buffer.concat([Buffer.from(join(directory, 'checkout-')), Buffer.from([0xff])]);
  await mkdir(bytes);
  const alias = join(directory, 'alias');
  await symlink(bytes, alias);
  git(alias, 'init', '-q');
  assert.equal(await realpath(alias), decoy, 'Node spells both directories the same');
  assert.equal((await refusal(alias)).reason, 'invalid-input');
  await assert.rejects(Effect.runPromise(verifyQueryCheckout(alias, checkoutId)), { reason: 'unavailable' });

  // This link and its target decode to the same string, so comparing strings would call the link physical.
  const same = join(directory, 'same');
  await mkdir(same);
  const link = join(same, 'folder-\ufffd');
  const target = Buffer.concat([Buffer.from(join(same, 'folder-')), Buffer.from([0xff])]);
  await mkdir(target);
  await symlink(target, link);
  assert.equal(await realpath(link), link);
  await assert.rejects(physicalPath(link), { code: 'EILSEQ' });
  assert.throws(() => physicalPathSync(link), { code: 'EILSEQ' });

  // The worktree has a valid name, but Git reports a common directory that has none.
  git(alias, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'one');
  const linked = join(directory, 'linked');
  git(alias, 'worktree', 'add', '-q', '--detach', linked);
  assert.equal((await refusal(linked)).reason, 'unavailable');
});

test.skipIf(process.platform === 'win32')('a carriage return in a directory name is part of the path', async t => {
  const directory = await scratch(t);
  const root = join(directory, 'parent\r', 'checkout\r');
  await mkdir(root, { recursive: true });
  // Dropping the carriage return would name this other checkout.
  const sibling = join(directory, 'parent\r', 'checkout');
  await mkdir(sibling);
  for (const path of [root, sibling]) git(path, 'init', '-q');
  const commonDirectory = join(root, '.git');
  const identity = await read(root);
  assert.deepEqual([identity.root, identity.commonDirectory], [root, commonDirectory]);
  assert.notEqual(identity.checkoutId, (await read(sibling)).checkoutId);
  assert.deepEqual(await Effect.runPromise(resolveCheckout(root)), { root, commonDirectory, head: null });
});

test('reading the same checkout twice yields the same identity, before and after commits', async t => {
  const root = await repository(t);
  const first = await read(root);
  git(root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'one');
  git(root, 'checkout', '-q', '-b', 'other');
  assert.deepEqual(await read(root), first, 'commits and branch switches do not change identity');
  assert.deepEqual(await read(root + '/'), first, 'a trailing separator names the same checkout');
});

test('a symlink to a checkout names the same physical checkout', async t => {
  const root = await repository(t);
  const alias = join(await scratch(t), 'alias');
  await symlink(root, alias);
  const direct = await read(root);
  assert.equal(direct.root, root);
  assert.deepEqual(await read(alias), direct);
});

test('paths that are not a checkout top level are refused as invalid input', async t => {
  const root = await repository(t);
  const outside = await scratch(t);
  const file = join(root, 'file.txt');
  await writeFile(file, 'text');
  await mkdir(join(root, 'nested'));
  const bare = join(outside, 'bare.git');
  git(outside, 'init', '-q', '--bare', bare);

  const cases: [path: string, problem: string][] = [
    ['', 'missing'],
    ['a\0b', 'missing'],
    [join(outside, 'missing'), 'missing'],
    [file, 'not-directory'],
    [outside, 'not-git'],
    [bare, 'bare'],
    [join(root, 'nested'), 'inside-checkout'],
    [join(root, '.git'), 'inside-checkout'],
  ];
  for (const [path, problem] of cases) {
    const error = await refusal(path);
    assert.equal(error._tag, 'FeatureProjectStorageError', path);
    assert.equal(error.reason, 'invalid-input', path);
    assert.ok('problem' in error.diagnostic);
    assert.equal(error.diagnostic.problem, problem, path);
  }
});

test('a checkout read without interference through the held lookup succeeds', async t => {
  const root = await repository(t);
  const held = await holdTopology(root);
  const pending = read(root);
  await held.reached();
  await held.release(join(root, '.git', 'HEAD'), pending);
  assert.equal((await pending).root, root);
});

test('a checkout replaced while Git reads it is refused as unavailable', async t => {
  const root = await repository(t);
  const replacement = join(await scratch(t), 'replacement');
  await mkdir(replacement);
  git(replacement, 'init', '-q');
  const held = await holdTopology(root);
  const pending = refusal(root);
  await held.reached();
  await rename(root, root + '.old');
  await rename(replacement, root);
  await held.release(join(root + '.old', '.git', 'HEAD'), pending);
  const error = await pending;
  assert.equal(error._tag, 'FeatureProjectStorageError');
  assert.equal(error.reason, 'unavailable');
  assert.ok('checkoutPath' in error.diagnostic);
  assert.equal(error.diagnostic.checkoutPath, root);
});

test('a checkout moved away and replaced by a file during Git is refused', async t => {
  const root = await repository(t);
  const held = await holdTopology(root);
  const pending = refusal(root);
  await held.reached();
  await rename(root, root + '.old');
  await writeFile(root, 'not a checkout');
  await held.release(join(root + '.old', '.git', 'HEAD'), pending);
  assert.equal((await pending).reason, 'unavailable');
});

test('an alias retargeted while Git reads it is refused', async t => {
  const root = await repository(t);
  const other = join(await scratch(t), 'other');
  await mkdir(other);
  git(other, 'init', '-q');
  const alias = join(await scratch(t), 'alias');
  await symlink(root, alias);
  const held = await holdTopology(root);
  const pending = refusal(alias);
  await held.reached();
  await unlink(alias);
  await symlink(other, alias);
  await held.release(join(root, '.git', 'HEAD'), pending);
  const error = await pending;
  assert.equal(error.reason, 'unavailable');
  assert.ok('checkoutPath' in error.diagnostic);
  assert.equal(error.diagnostic.checkoutPath, root);
});

test('interrupting checkout identity stops a running Git before returning', async t => {
  const root = await repository(t);
  const held = await holdTopology(root);
  const controller = new AbortController();
  const pending = Effect.runPromiseExit(checkoutIdentity(root), { signal: controller.signal });
  await held.reached();
  controller.abort();
  assert.ok(Exit.hasInterrupts(await pending), 'the read ends as an interruption, not an error or success');
  assert.equal(topologyQuery(), false, 'interruption returns after Git exits');

  const aborted = new AbortController();
  aborted.abort();
  assert.ok(Exit.hasInterrupts(await Effect.runPromiseExit(checkoutIdentity(root), { signal: aborted.signal })));
});

test('an identity read starts one Git process and needs no HEAD commit', async t => {
  const root = await repository(t);
  const calls = recordGit(t);
  const unborn = await read(root);
  assert.deepEqual(calls, [topologyArgs], 'an unborn checkout reads its topology once');
  git(root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'one');
  calls.length = 0;
  assert.deepEqual(await read(root), unborn);
  await Effect.runPromise(verifyQueryCheckout(root, unborn.checkoutId));
  assert.deepEqual(calls, [topologyArgs, topologyArgs], 'admission and its recheck each start one Git process');
});

test('replacing the Git directory behind the same root changes ownership and fails the recheck', async t => {
  const root = await repository(t);
  const first = await read(root);
  await rm(join(root, '.git'), { recursive: true });
  git(root, 'init', '-q');
  const second = await read(root);
  assert.equal(second.root, first.root, 'the root directory itself is unchanged');
  assert.notEqual(second.projectId, first.projectId);
  assert.notEqual(second.checkoutId, first.checkoutId);
  const stale = await Effect.runPromise(Effect.flip(verifyQueryCheckout(root, first.checkoutId)));
  assert.equal(stale.reason, 'unavailable');
});

test('a whole checkout deleted and created again at the same path is a new project and checkout', async t => {
  const root = await repository(t);
  const before = await read(root);
  await rm(root, { recursive: true });
  await mkdir(root);
  git(root, 'init', '-q');
  const after = await read(root);
  assert.deepEqual([after.root, after.commonDirectory], [before.root, before.commonDirectory], 'the paths are unchanged');
  assert.notEqual(after.projectId, before.projectId);
  assert.notEqual(after.checkoutId, before.checkoutId);
});

test('a linked checkout refuses replacement of the shared repository during identification', async t => {
  const root = await repository(t), linked = join(await scratch(t), 'linked');
  git(root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'one');
  git(root, 'worktree', 'add', '-q', linked);
  const common = join(root, '.git');
  const inspect = fs.lstat;
  let replaced = false;
  const hook = rs.spyOn(fs, 'lstat').mockImplementation(async (...args) => {
    const stat = await inspect(...args);
    if (args[0] === common && !replaced) {
      replaced = true;
      await rm(common, { recursive: true });
      git(root, 'init', '-q');
    }
    return stat;
  });
  syncBuiltinESMExports();
  try {
    assert.equal((await refusal(linked)).reason, 'unavailable');
    assert.ok(replaced);
  } finally {
    hook.mockRestore();
    syncBuiltinESMExports();
  }
});

test('linked and nested checkouts keep their own ownership', async t => {
  const root = await repository(t);
  git(root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'one');
  const linked = join(await scratch(t), 'linked');
  git(root, 'worktree', 'add', '-q', linked);
  const nested = join(root, 'nested');
  await mkdir(nested);
  git(nested, 'init', '-q');
  const [main, worktree, inner] = await Promise.all([read(root), read(linked), read(nested)]);
  assert.equal(worktree.projectId, main.projectId, 'a linked worktree shares its project');
  assert.notEqual(worktree.checkoutId, main.checkoutId);
  assert.equal(worktree.commonDirectory, main.commonDirectory);
  assert.notEqual(inner.projectId, main.projectId, 'a nested repository is its own project');
  assert.equal(inner.root, nested);

  // Retarget the linked checkout to the nested repository without touching its directory.
  git(nested, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'one');
  const other = join(await scratch(t), 'other');
  git(nested, 'worktree', 'add', '-q', other);
  await writeFile(join(linked, '.git'), await readFile(join(other, '.git')));
  const retargeted = await read(linked);
  assert.equal(retargeted.projectId, inner.projectId);
  assert.notEqual(retargeted.checkoutId, worktree.checkoutId);
});

test('ownership is unknown, never inferred, when Git cannot answer', async t => {
  const root = await repository(t);
  const calls = recordGit(t, true);
  const error = await refusal(root);
  assert.equal(error.reason, 'unavailable');
  assert.ok('problem' in error.diagnostic);
  assert.equal(error.diagnostic.problem, 'git-unavailable');
  assert.deepEqual(calls[0], topologyArgs);
});
