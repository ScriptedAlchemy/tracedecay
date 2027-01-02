import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { mkdir, mkdtemp, open, realpath, rename, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, test } from '@rstest/core';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';
import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import { makeReadPolicy, maxReadBytes, type ReadPolicyError } from '../../src/core/readPolicy.ts';

const run = promisify(execFile);
const gitEnv = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
const git = (cwd: string, ...args: string[]) => run('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, env: gitEnv });
const decoder = new TextDecoder();

let base: string;
let root: string;
let outsideFile: string;

beforeAll(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'read-policy-')));
  root = join(base, 'checkout');
  await mkdir(join(root, 'src'), { recursive: true });
  await git(base, 'init', '-q', root);
  await writeFile(join(root, '.gitignore'), 'build/\n*.secret\n');
  await writeFile(join(root, 'src/tracked.ts'), 'export const tracked = 1;\n');
  await writeFile(join(root, 'forced.secret'), 'forced\n');
  await git(root, 'add', '.gitignore', 'src/tracked.ts');
  await git(root, 'add', '-f', 'forced.secret');
  await git(root, 'commit', '-qm', 'init');
  await writeFile(join(root, 'src/new.ts'), 'export const fresh = 2;\n');
  await mkdir(join(root, 'build'));
  await writeFile(join(root, 'build/out.js'), 'built\n');
  await writeFile(join(root, 'token.secret'), 'secret\n');
  outsideFile = join(base, 'outside.txt');
  await writeFile(outsideFile, 'outside\n');
  await symlink(outsideFile, join(root, 'escape.txt'));
  await symlink('../../outside.txt', join(root, 'src/relative-escape.txt'));
  await symlink('tracked.ts', join(root, 'src/alias.ts'));
});

afterAll(() => rm(base, { recursive: true, force: true }));

const policy = () => Effect.runPromise(makeReadPolicy(root));
const failure = (exit: Exit.Exit<unknown, ReadPolicyError>) => {
  assert.ok(Exit.isFailure(exit), 'expected a refusal');
  const error = exit.cause.reasons.find(Cause.isFailReason)?.error;
  assert.ok(error, `expected a typed failure, got ${exit.cause}`);
  return { _tag: error._tag, reason: error.reason, policy: error.policy };
};
const refused = async (path: string, expected: Pick<ReadPolicyError, 'reason' | 'policy'>) => {
  const read = await Effect.runPromiseExit((await policy()).readAllowed(path));
  assert.deepEqual(failure(read), { _tag: 'FeatureProjectStorageError', ...expected }, path);
};

test.skipIf(process.platform === 'win32')('reads a checkout whose name ends in a carriage return', async () => {
  const named = join(base, 'returned\r');
  await mkdir(named);
  await git(named, 'init', '-q');
  await writeFile(join(named, 'file.ts'), 'export {};\n');
  await git(named, 'add', 'file.ts');
  const { readAllowed } = await Effect.runPromise(makeReadPolicy(named));
  assert.equal(decoder.decode(await Effect.runPromise(readAllowed('file.ts'))), 'export {};\n');
});

test('classifies each class from the repository and the filesystem', async () => {
  const p = await policy();
  const cases = {
    'src/tracked.ts': 'tracked',
    'forced.secret': 'tracked',
    'src/new.ts': 'untracked',
    'build/out.js': 'ignored',
    'token.secret': 'ignored',
    '.git/HEAD': 'git-internal',
    '.git/config': 'git-internal',
    'src/../.git/config': 'git-internal',
    '../outside.txt': 'outside',
    'src/../../outside.txt': 'outside',
    'escape.txt': 'outside',
    'src/relative-escape.txt': 'outside',
    [outsideFile]: 'outside',
    'src/gone.ts': 'missing',
    'src/tracked.ts/child': 'missing',
    'src/alias.ts': 'tracked',
  };
  for (const [path, expected] of Object.entries(cases))
    assert.equal(await Effect.runPromise(p.classify(path)), expected, path);
  assert.equal(await Effect.runPromise(p.classify(join(root, 'src/new.ts'))), 'untracked');
});

test('reads tracked and untracked files and refuses every other class with its policy', async () => {
  const p = await policy();
  assert.equal(decoder.decode(await Effect.runPromise(p.readAllowed('src/tracked.ts'))), 'export const tracked = 1;\n');
  assert.equal(decoder.decode(await Effect.runPromise(p.readAllowed('src/new.ts'))), 'export const fresh = 2;\n');
  const cases: [path: string, policy: NonNullable<ReadPolicyError['policy']>][] = [
    ['build/out.js', 'ignored'], ['token.secret', 'ignored'], ['.git/HEAD', 'git-internal'],
    ['escape.txt', 'outside'], ['../outside.txt', 'outside'], [outsideFile, 'outside'],
  ];
  for (const [path, policyClass] of cases) await refused(path, { reason: 'invalid-input', policy: policyClass });
  await refused('src/gone.ts', { reason: 'unavailable', policy: 'missing' });
});

test('rejects malformed requests and non-repository roots', async () => {
  const p = await policy();
  const classify = (path: unknown): ReturnType<typeof p.classify> => Reflect.apply(p.classify, p, [path]);
  for (const path of ['', '.', 'src/\0x', 'src', 42])
    assert.equal(failure(await Effect.runPromiseExit(classify(path))).reason, 'invalid-input', String(path));
  assert.equal(failure(await Effect.runPromiseExit(makeReadPolicy(join(root, 'src')))).reason, 'invalid-input');
  assert.equal(failure(await Effect.runPromiseExit(makeReadPolicy(base))).reason, 'invalid-input');
  assert.equal(failure(await Effect.runPromiseExit(makeReadPolicy(join(base, 'absent')))).reason, 'invalid-input');
});

test('refuses a file over 8 MiB as too large', async () => {
  const path = 'src/large.bin';
  await truncate(join(root, path), maxReadBytes + 1).catch(async () => {
    await writeFile(join(root, path), '');
    await truncate(join(root, path), maxReadBytes + 1);
  });
  try {
    const p = await policy();
    assert.equal(await Effect.runPromise(p.classify(path)), 'untracked');
    await refused(path, { reason: 'unavailable', policy: 'too-large' });
    await truncate(join(root, path), maxReadBytes);
    assert.equal((await Effect.runPromise(p.readAllowed(path))).length, maxReadBytes);
  } finally {
    await rm(join(root, path), { force: true });
  }
});

test('refuses a file swapped for a symlink or replaced between inspection and read', async () => {
  const path = 'src/swap.ts';
  const absolute = join(root, path);
  await writeFile(absolute, 'original\n');
  try {
    const p = await policy();
    const inspected = await Effect.runPromise(p.inspect(path));
    assert.equal(inspected.class, 'untracked');
    await rm(absolute);
    await symlink(outsideFile, absolute);
    assert.deepEqual(failure(await Effect.runPromiseExit(p.read(inspected))),
      { _tag: 'FeatureProjectStorageError', reason: 'conflict', policy: 'changed' });

    await rm(absolute);
    await writeFile(absolute, 'original\n');
    const second = await Effect.runPromise(p.inspect(path));
    await writeFile(join(root, 'src/replacement.ts'), 'replaced\n');
    await rename(join(root, 'src/replacement.ts'), absolute);
    assert.equal(failure(await Effect.runPromiseExit(p.read(second))).policy, 'changed');

    await rm(absolute);
    const third = await Effect.runPromise((await policy()).inspect('src/tracked.ts'));
    assert.equal(failure(await Effect.runPromiseExit(p.read(third))).reason, 'invalid-input',
      'an inspection from another policy instance is not accepted');
    assert.equal(failure(await Effect.runPromiseExit(p.read({ path: 'src/tracked.ts', class: 'tracked' }))).reason,
      'invalid-input', 'a forged inspection is not accepted');
  } finally {
    await rm(absolute, { force: true });
  }
});

test.skipIf(process.platform === 'win32')('interrupting a read stops the Git that classifies its file', async t => {
  const held = join(base, 'held');
  await mkdir(held);
  await git(held, 'init', '-q');
  await writeFile(join(held, 'file.ts'), 'export {};\n');
  const { readAllowed } = await Effect.runPromise(makeReadPolicy(held));
  // Git reads HEAD before it lists files. Without a writer it blocks there.
  const head = join(held, '.git', 'HEAD');
  await rm(head);
  await run('mkfifo', [head]);
  // A nonblocking writer opens only once Git has HEAD open. It sends nothing, so Git keeps waiting.
  const writer = () => open(head, constants.O_WRONLY | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENXIO') return null;
    throw error;
  });

  const controller = new AbortController();
  const read = Effect.runPromiseExit(readAllowed('file.ts'), { signal: controller.signal });
  const started = Date.now();
  let handle: Awaited<ReturnType<typeof writer>>;
  while (!(handle = await writer())) {
    assert.ok(Date.now() - started < 4000, 'Git did not start reading HEAD');
    await wait(10);
  }
  t.onTestFinished(() => handle?.close());
  controller.abort();
  const exit = await read;
  assert.ok(Exit.isFailure(exit) && exit.cause.reasons.every(Cause.isInterruptReason), String(exit));
  assert.ok(Date.now() - started < 4500, 'the read waited for the Git deadline');
  await assert.rejects(handle.write('ref: refs/heads/main\n'), { code: 'EPIPE' }, 'Git still holds HEAD open');
});
