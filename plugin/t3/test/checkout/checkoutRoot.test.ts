import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { mkdir, mkdtemp, open, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from '@rstest/core';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';
import * as Effect from 'effect/Effect';
import { CheckoutRootError, RevisionError, resolveCheckout, resolveRevision } from '../../src/core/checkoutRoot.ts';

const run = promisify(execFile);
const env = {
  PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
};
const git = async (cwd: string, ...args: string[]) => (await run('git', args, { cwd, env })).stdout.trim();

async function scratch(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tracedecay-checkout-')));
  t.onTestFinished(() => rm(root, { force: true, recursive: true }));
  return root;
}

async function repository(parent: string, name = 'repo', { commit = true } = {}) {
  const root = join(parent, name);
  await mkdir(root);
  await git(root, 'init', '-q', '-b', 'main');
  if (commit) {
    await writeFile(join(root, 'file.txt'), `${name}\n`);
    await git(root, 'add', 'file.txt');
    await git(root, 'commit', '-q', '-m', name);
  }
  return root;
}

const fails = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(Effect.flip(effect));

test('a checkout root resolves to its root, Git directory and head', async t => {
  const repo = await repository(await scratch(t));
  const checkout = await Effect.runPromise(resolveCheckout(repo));
  assert.deepEqual(checkout, {
    root: repo, commonDirectory: join(repo, '.git'), head: await git(repo, 'rev-parse', 'HEAD'),
  });
  const unborn = await repository(await scratch(t), 'empty', { commit: false });
  assert.equal((await Effect.runPromise(resolveCheckout(unborn))).head, null);
});

test('each refused checkout names the searched path, the problem and a rerun', async t => {
  const parent = await scratch(t);
  const repo = await repository(parent);
  const nested = join(repo, 'src', 'deep');
  await mkdir(nested, { recursive: true });
  const plain = join(parent, 'plain');
  await mkdir(plain);
  const bare = join(parent, 'bare.git');
  await run('git', ['init', '-q', '--bare', bare], { env });
  const broken = await repository(parent, 'broken');
  await writeFile(join(broken, '.git', 'config'), '[core\n');

  const cases = [
    [join(parent, 'absent'), 'missing', 'invalid-input'],
    [join(repo, 'file.txt'), 'not-directory', 'invalid-input'],
    [plain, 'not-git', 'invalid-input'],
    [bare, 'bare', 'invalid-input'],
    [nested, 'inside-checkout', 'invalid-input'],
    [join(repo, '.git'), 'inside-checkout', 'invalid-input'],
    [broken, 'git-unavailable', 'unavailable'],
  ] as const;
  for (const [path, problem, reason] of cases) {
    const error = await fails(resolveCheckout(path));
    assert.equal(error._tag, 'FeatureProjectStorageError', path);
    assert.equal(error.reason, reason, path);
    assert.equal(error.diagnostic.problem, problem, path);
    assert.equal(error.diagnostic.searched, path, path);
    assert.match(error.diagnostic.recovery, /^[^.]*(?:\.[^. ][^.]*)*\.$/, 'one sentence');
    assert.match(error.diagnostic.recovery, /standalone\.mjs|git /);
  }

  const inside = await fails(resolveCheckout(nested));
  assert.equal(inside.diagnostic.root, repo, 'the enclosing root is reported, never used');
  assert.ok(inside.diagnostic.recovery.includes(`standalone.mjs ${JSON.stringify(repo)}`));
  assert.equal((await fails(resolveCheckout(plain))).diagnostic.root, undefined);

  for (const argument of ['', 'a\0b', 'x'.repeat(4097), 42]) {
    const error = await fails(Reflect.apply(resolveCheckout, undefined, [argument]));
    assert.ok(error instanceof CheckoutRootError);
    assert.deepEqual([error.reason, error.diagnostic.problem], ['invalid-input', 'missing']);
  }
});

test('a symlinked checkout path is reported by its real path', async t => {
  const parent = await scratch(t);
  const repo = await repository(parent);
  const { symlink } = await import('node:fs/promises');
  await symlink(repo, join(parent, 'alias'));
  assert.equal((await Effect.runPromise(resolveCheckout(join(parent, 'alias')))).root, repo);
  await mkdir(join(repo, 'sub'));
  const error = await fails(resolveCheckout(join(parent, 'alias', 'sub')));
  assert.equal(error.diagnostic.searched, join(repo, 'sub'));
});

test('revisions resolve in the bound checkout and malformed refs are refused before Git', async t => {
  const repo = await repository(await scratch(t));
  const checkout = await Effect.runPromise(resolveCheckout(repo));
  const head = await git(repo, 'rev-parse', 'HEAD');
  await git(repo, 'tag', 'v1');
  for (const ref of ['HEAD', 'main', 'v1', head, head.slice(0, 12)])
    assert.deepEqual(await Effect.runPromise(resolveRevision(checkout, ref)), { oid: head }, ref);

  const blob = await git(repo, 'rev-parse', 'HEAD:file.txt');
  for (const ref of ['nope', blob, 'x'.repeat(256)]) {
    const error = await fails(resolveRevision(checkout, ref));
    assert.equal(error.reason, 'unresolved-revision', ref);
    assert.deepEqual([error.diagnostic.checkoutPath, error.diagnostic.ref], [repo, ref]);
    assert.ok(error.diagnostic.recovery.includes(JSON.stringify(ref)));
    assert.match(error.diagnostic.recovery, /checkout that contains that commit/);
  }

  for (const ref of ['', '-h', '--output=/tmp/x', 'a b', 'a\tb', 'a\nb', 'a\0b', 'x'.repeat(257), 'é'.repeat(129), null]) {
    const error = await fails(Reflect.apply(resolveRevision, undefined, [checkout, ref]));
    assert.ok(error instanceof RevisionError);
    assert.equal(error._tag, 'FeatureProjectStorageError');
    assert.equal(error.reason, 'invalid-input', String(ref));
    assert.equal(error.diagnostic.checkoutPath, repo);
  }
});

test.skipIf(process.platform === 'win32')('interrupting a checkout lookup stops Git', async t => {
  const parent = await scratch(t);
  const stuck = join(parent, 'stuck');
  await mkdir(join(stuck, '.git', 'objects'), { recursive: true });
  await mkdir(join(stuck, '.git', 'refs'));
  // Git blocks opening HEAD until a writer appears.
  await run('mkfifo', [join(stuck, '.git', 'HEAD')]);
  const head = join(stuck, '.git', 'HEAD');
  // A nonblocking writer opens only once Git has HEAD open for reading. The
  // writer stays open without data, so Git keeps blocking in read().
  const writer = () => open(head, constants.O_WRONLY | constants.O_NONBLOCK).catch(error => {
    if (error.code === 'ENXIO') return null;
    throw error;
  });

  const controller = new AbortController();
  const lookup = Effect.runPromise(resolveCheckout(stuck), { signal: controller.signal });
  const started = Date.now();
  let handle: Awaited<ReturnType<typeof writer>>;
  while (!(handle = await writer())) {
    assert.ok(Date.now() - started < 4000, 'Git did not start reading HEAD');
    await wait(10);
  }
  t.onTestFinished(() => handle?.close());
  controller.abort();
  await assert.rejects(lookup);
  assert.ok(Date.now() - started < 4500, 'interruption did not wait for the Git deadline');
  await assert.rejects(handle.write('ref: refs/heads/main\n'), { code: 'EPIPE' }, 'Git still holds HEAD open');
});
