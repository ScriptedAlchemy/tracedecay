import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import { getEventListeners } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { rs, test, type TestContext } from '@rstest/core';
import { setTimeout as wait } from 'node:timers/promises';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import { TestClock } from 'effect/testing';
import { captureProcess, macosGit, runGit, windowsGit, worktreeList } from '../../src/core/git.mjs';

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tracedecay-git-')));
  t.onTestFinished(() => rm(root, { force: true, recursive: true }));
  return root;
}

const errorCode = (error: unknown) =>
  typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;

async function childPid(path: string, signal: AbortSignal) {
  for (;;) {
    const text = await readFile(path, 'utf8').catch((error: unknown) => {
      if (errorCode(error) !== 'ENOENT') throw error;
      return '';
    });
    const pid = Number(text);
    if (Number.isSafeInteger(pid) && pid > 0) return pid;
    await wait(10, undefined, { signal });
  }
}

const longRunningChild =
  "process.on('SIGTERM', () => {});" +
  "require('node:fs').writeFileSync(process.argv[1], String(process.pid));" +
  "setTimeout(() => {}, 8000);";

test('a subprocess has exited before abort is reported', { timeout: 10000 }, async t => {
  const cwd = await fixture(t);
  const path = join(cwd, 'pid');
  const controller = new AbortController();
  t.onTestFinished(() => controller.abort());
  const pending = Effect.runPromise(captureProcess(process.execPath, ['-e', longRunningChild, path], {
    cwd, timeoutMs: 5000, maxBuffer: 1024,
  }), { signal: controller.signal });
  const rejected = assert.rejects(pending, /interrupt/i);
  const pid = await childPid(path, t.signal);
  assert.doesNotThrow(() => process.kill(pid, 0));
  controller.abort();
  await rejected;
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  assert.deepEqual(getEventListeners(controller.signal, 'abort'), []);
});

test('a subprocess has exited before the deadline is reported', { timeout: 10000 }, async t => {
  const cwd = await fixture(t);
  const path = join(cwd, 'pid');
  let pid = 0;
  const program = Effect.gen(function* () {
    const child = yield* Effect.forkChild(captureProcess(process.execPath, ['-e', longRunningChild, path], {
      cwd, timeoutMs: 5000, maxBuffer: 1024,
    }));
    pid = yield* Effect.promise(signal => childPid(path, signal));
    assert.doesNotThrow(() => process.kill(pid, 0));
    yield* TestClock.adjust(5000);
    return yield* Fiber.join(child);
  });
  await assert.rejects(Effect.runPromise(Effect.provide(program, TestClock.layer()), { signal: t.signal }),
    { code: 'ETIMEDOUT' });
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('early stdin close preserves subprocess stdout and exit status', { timeout: 10000 }, async t => {
  const cwd = await fixture(t);
  const options = { cwd, input: Buffer.alloc(8 * 1024 * 1024), timeoutMs: 5000, maxBuffer: 1024 };
  const command = "require('node:fs').closeSync(0); process.stdout.write('ready');";
  assert.equal(await Effect.runPromise(captureProcess(process.execPath, ['-e', command], options)), 'ready');
  await assert.rejects(Effect.runPromise(captureProcess(process.execPath,
    ['-e', command + 'process.exitCode = 1;'], options)), { code: 1 });
});

for (const stream of ['stdout', 'stderr']) {
  test(stream + ' over the byte limit fails and terminates the subprocess', { timeout: 10000 }, async t => {
    const cwd = await fixture(t);
    const path = join(cwd, 'pid');
    const command = longRunningChild + 'process.' + stream + '.write("é".repeat(513));';
    await assert.rejects(Effect.runPromise(captureProcess(process.execPath, ['-e', command, path], {
      cwd, timeoutMs: 5000, maxBuffer: 1024,
    })), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
    const pid = Number(await readFile(path, 'utf8'));
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  });
}

test('Git retries one transient spawn failure and never replays a started command', async t => {
  const cwd = await fixture(t);
  const { execFile } = childProcess;
  let failures = 1;
  let syscall = 'spawn git';
  const spawn = rs.spyOn(childProcess, 'execFile').mockImplementation((...args) => {
    if (failures-- > 0) throw Object.assign(new Error('Resource unavailable'), { code: 'EAGAIN', syscall });
    return Reflect.apply(execFile, childProcess, args);
  });
  syncBuiltinESMExports();
  try {
    assert.match(await runGit(cwd, ['--version']), /^git version /);
    assert.equal(spawn.mock.calls.length, 2);
    spawn.mockClear();
    failures = 2;
    await assert.rejects(runGit(cwd, ['--version']), { code: 'EAGAIN', syscall });
    assert.equal(spawn.mock.calls.length, 2);
    spawn.mockClear();
    failures = 1;
    syscall = 'read';
    await assert.rejects(runGit(cwd, ['--version']), { code: 'EAGAIN', syscall });
    assert.equal(spawn.mock.calls.length, 1);
  } finally {
    spawn.mockRestore();
    syncBuiltinESMExports();
  }
});

// Windows has no such limit to lower.
if (process.platform !== 'win32') {
  test('a process without a free file descriptor names the reason, and starts Git again once it has one', { timeout: 30_000 }, () => {
    const script = `
      import { closeSync, openSync } from 'node:fs';
      import * as Effect from 'effect/Effect';
      import { git } from './src/core/git.mjs';
      const version = () => Effect.runPromise(Effect.result(git('/', ['--version'])));
      const held = [];
      try { for (;;) held.push(openSync('/')); } catch {}
      const full = await version();
      for (const file of held) closeSync(file);
      console.log(JSON.stringify([full.failure?.code, (await version()).success]));`;
    const output = execFileSync('/bin/sh', ['-c', 'ulimit -n 100 && exec "$0" --input-type=module -e "$1"', process.execPath, script],
      { cwd: resolve(import.meta.dirname, '../..'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const [code, version] = JSON.parse(output);
    assert.equal(code, 'EMFILE');
    assert.match(version, /^git version /);
  });
}

test('Git without NUL-delimited worktree lists gives the same list, and other failures stand', async t => {
  const root = await fixture(t);
  const main = join(root, 'main');
  await mkdir(main);
  const git = (...args: string[]) => runGit(main, ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', ...args]);
  await git('init', '--quiet');
  await git('commit', '--quiet', '--allow-empty', '-m', 'first');
  const posix = process.platform !== 'win32';
  await git('worktree', 'add', '--quiet', '-b', 'odd', join(root, posix ? '"quoted" \\t é' : 'spaced é'));
  await git('worktree', 'add', '--quiet', '--detach', join(root, 'locked'));
  await git('worktree', 'lock', '--reason', 'away', join(root, 'locked'));
  await git('worktree', 'add', '--quiet', '-b', 'gone', join(root, 'gone'));
  await rm(join(root, 'gone'), { recursive: true });
  await git('-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', main, 'module');
  const module = join(main, 'module');
  const list = (cwd = main) => Effect.runPromise(worktreeList(cwd));
  const modern = await list(), inside = await list(module);
  assert.equal(modern.split('\0\0').length, 5);
  assert.equal(resolve(inside.split('\0')[0]?.slice(9) ?? ''), module, 'Git itself names the Git folder of a submodule');

  // Git 2.34 answers `worktree list -z` like this. Every other command reaches the installed Git.
  const { execFile } = childProcess;
  let refusal = "error: unknown switch `z'\nusage: git worktree list [<options>]\n";
  const spawn = rs.spyOn(childProcess, 'execFile').mockImplementation((...args) => {
    const [, command, ...rest] = args as unknown as [string, string[], ...unknown[]];
    if (command.includes('worktree') && command.includes('-z')) return Reflect.apply(execFile, childProcess,
      [process.execPath, ['-e', 'process.stderr.write(process.argv[1]); process.exitCode = 129;', refusal], ...rest]);
    return Reflect.apply(execFile, childProcess, args);
  });
  syncBuiltinESMExports();
  try {
    assert.equal(await list(), modern);
    assert.equal(await list(module), inside);
    await assert.rejects(list(root), { code: 128 });
    if (posix) {
      await git('worktree', 'add', '--quiet', '-b', 'broken', join(root, 'two\nlines'));
      await assert.rejects(list(), { code: 129 }, 'A path with a line break is refused, not cut short');
    }
    refusal = 'usage: git worktree list [<options>]\n';
    spawn.mockClear();
    await assert.rejects(list(), { code: 129 });
    assert.equal(spawn.mock.calls.length, 1, 'Only the missing option is answered another way');
  } finally {
    spawn.mockRestore();
    syncBuiltinESMExports();
  }
  await assert.rejects(list(root), { code: 128 });
});

test('a missing executable reports its launch error', async t => {
  const cwd = await fixture(t);
  await assert.rejects(Effect.runPromise(captureProcess(join(cwd, 'missing'), [], {
    cwd, timeoutMs: 5000, maxBuffer: 1024,
  })), { code: 'ENOENT' });
});

test('Git reads literal patterns, preserves the no-match status, and honors a pre-aborted signal', async t => {
  const cwd = await fixture(t);
  await runGit(cwd, ['init', '--quiet']);
  await writeFile(join(cwd, 'fixture.txt'), 'a.b\n');
  const args = ['grep', '--untracked', '-F', '-l', '-z', '-f', '-', '--'];
  assert.equal(await runGit(cwd, args, { patterns: ['a.b'] }), 'fixture.txt\0');
  await assert.rejects(runGit(cwd, args, { patterns: ['a*b'] }), { code: 1 });
  const reason = new Error('parent canceled');
  await assert.rejects(runGit(cwd, args, { signal: AbortSignal.abort(reason) }), error => error === reason);
});

test('Windows Git resolution starts Git itself instead of the launcher on PATH', async t => {
  const root = await fixture(t);
  const install = async (name: string, ...directories: string[]) => {
    for (const directory of directories) {
      await mkdir(join(root, name, directory), { recursive: true });
      await writeFile(join(root, name, directory, 'git.exe'), '');
    }
  };
  await install('current', 'cmd', 'bin', 'mingw64/bin');
  await install('ucrt', 'cmd', 'mingw64/bin', 'ucrt64/bin');
  await install('arm', 'cmd', 'clangarm64/bin');
  await install('msys', 'usr/bin', 'ucrt64/bin');
  await install('unknown', 'cmd');
  const previous = process.env.PATH;
  try {
    const cases: [entry: string, expected: string][] = [
      ['current/cmd', 'current/mingw64/bin'], ['current/bin', 'current/mingw64/bin'],
      ['current/mingw64/bin', 'current/mingw64/bin'],
      ['ucrt/cmd', 'ucrt/ucrt64/bin'], ['ucrt/mingw64/bin', 'ucrt/ucrt64/bin'],
      ['arm/cmd', 'arm/clangarm64/bin'], ['msys/usr/bin', 'msys/usr/bin'],
      ['unknown/cmd', 'unknown/cmd'],
    ];
    for (const [entry, expected] of cases) {
      process.env.PATH = join(root, entry);
      assert.equal(windowsGit(), join(root, expected, 'git.exe'), entry);
    }
  } finally {
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
  }
});

test('Windows Git resolution uses the first absolute PATH entry containing git.exe', async t => {
  const root = await fixture(t);
  const empty = join(root, 'directory named git');
  const preferred = join(root, 'Git with spaces');
  const later = join(root, 'later');
  await Promise.all([mkdir(join(empty, 'git.exe'), { recursive: true }), mkdir(preferred), mkdir(later)]);
  await Promise.all([writeFile(join(preferred, 'git.exe'), ''), writeFile(join(later, 'git.exe'), '')]);
  const previous = process.env.PATH;
  try {
    process.env.PATH = ['relative', empty, '"' + preferred + '"', later].join(delimiter);
    assert.equal(windowsGit(), join(preferred, 'git.exe'));
    process.env.PATH = ['relative', empty].join(delimiter);
    assert.throws(windowsGit, /Git for Windows must be on the execution host PATH/);
  } finally {
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
  }
});

test('macOS Git resolution follows the selected developer directory and otherwise keeps the launcher', async t => {
  const root = await fixture(t);
  const link = join(root, 'xcode_select_link');
  assert.equal(macosGit(link), 'git');
  const directory = join(root, 'CommandLineTools');
  await mkdir(join(directory, 'usr/bin'), { recursive: true });
  await symlink(directory, link, 'junction');
  assert.equal(macosGit(link), 'git');
  await writeFile(join(directory, 'usr/bin/git'), '');
  assert.equal(macosGit(link), join(directory, 'usr/bin/git'));
});

if (process.platform === 'darwin') test('macOS starts the Git its launcher would start', () => {
  for (const flag of ['--version', '--exec-path']) {
    const answer = (executable: string) => execFileSync(executable, [flag], { env: {}, encoding: 'utf8' });
    assert.equal(answer(macosGit()), answer('/usr/bin/git'), flag);
  }
});
