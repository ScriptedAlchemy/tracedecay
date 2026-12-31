import { isUtf8 } from 'node:buffer';
import { execFile, type ChildProcess } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';
import * as Effect from 'effect/Effect';

const windows = process.platform === 'win32';
// The list of a checkout with 125,000 files takes 10 MB.
const maxOutputBytes = 128 * 1024 * 1024;

// Git for Windows puts launchers in cmd and bin, and in mingw64/bin once Git itself
// has moved to ucrt64. A launcher runs Git as a second process and does not stop
// it when killed. Starting Git directly lets cancellation and deadlines end it.
const gitPrefixes = ['ucrt64', 'clangarm64', 'mingw64', 'mingw32'];
const isFile = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isFile();

function launchedGit(directory: string) {
  const parent = dirname(directory);
  const root = basename(parent).toLowerCase() === 'mingw64' ? dirname(parent) : parent;
  return gitPrefixes.map(prefix => join(root, prefix, 'bin', 'git.exe')).find(isFile);
}

export function windowsGit() {
  for (const entry of (process.env.PATH ?? '').split(delimiter)) {
    const directory = entry.replace(/^"(.*)"$/, '$1');
    if (!isAbsolute(directory)) continue;
    const executable = join(directory, 'git.exe');
    if (isFile(executable)) return launchedGit(directory) ?? executable;
  }
  throw new Error('Git for Windows must be on the execution host PATH.');
}

// /usr/bin/git on macOS is a launcher. It asks xcrun for the Git of the selected
// developer directory on every start, which takes longer than most reads here.
// Start that Git directly, by its real path as the launcher does, because Git finds
// its helpers from it. Without a selected directory, the launcher finds one.
export function macosGit(developerDirectory = '/var/db/xcode_select_link') {
  const executable = join(developerDirectory, 'usr/bin/git');
  return isFile(executable) ? realpathSync(executable) : 'git';
}

const finders: Partial<Record<NodeJS.Platform, () => string>> = { win32: windowsGit, darwin: macosGit };
const findGit = finders[process.platform] ?? (() => 'git');

/** `code` is the exit status of a program that ran, or Node's name for why it did not. A killed program has null. */
export type ProcessError = Error & {
  code?: number | string | null | undefined; syscall?: string | undefined; stdout?: string; stderr?: string;
};

export function captureProcess(executable: string, args: readonly string[], { cwd, env, input, timeoutMs, maxBuffer, requireUtf8 = false }: {
  readonly cwd: string; readonly env?: NodeJS.ProcessEnv; readonly input?: string | Buffer | undefined;
  readonly timeoutMs: number; readonly maxBuffer: number; readonly requireUtf8?: boolean | undefined;
}): Effect.Effect<string, ProcessError> {
  return Effect.callback<string, ProcessError>(resume => {
    let result: Effect.Effect<string, ProcessError>;
    let child: ChildProcess;
    try {
      child = execFile(executable, args, {
        cwd, env, maxBuffer, encoding: 'buffer', killSignal: 'SIGKILL', windowsHide: true,
      }, (error, stdout, stderr) => {
        result = error ? Effect.fail(Object.assign(error, { stdout: stdout.toString('utf8'), stderr: stderr.toString('utf8') }))
          : requireUtf8 && !isUtf8(stdout)
            ? Effect.fail(Object.assign(new Error('Subprocess output is not valid UTF-8'), { code: 'EILSEQ', stdout: '', stderr: '' }))
            : Effect.succeed(stdout.toString('utf8'));
      });
    } catch (error) {
      // Node throws an Error for arguments that it refuses, and for some that the system does.
      resume(Effect.fail(error as ProcessError));
      return;
    }
    let inputError: ProcessError | undefined;
    const closed = new Promise<void>(resolve => {
      child.once('close', () => {
        resolve();
        resume(inputError ? Effect.fail(inputError) : result);
      });
    });
    // Without a free file descriptor Node opens no pipes. It still reports the reason and closes.
    child.stdin?.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EPIPE' || error.code === 'ERR_STREAM_DESTROYED') return;
      inputError = error;
      child.kill('SIGKILL');
    });
    child.stdin?.end(input);
    return Effect.promise(() => {
      child.kill('SIGKILL');
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
      return closed;
    });
  }).pipe(
    // A failed spawn has not run the command or consumed its input.
    Effect.retry({ times: 1, while: error => error.code === 'EAGAIN' && !!error.syscall?.startsWith('spawn') }),
    Effect.timeoutOrElse({
      duration: timeoutMs,
      orElse: () => Effect.fail(Object.assign(new Error('Subprocess deadline exceeded'), { code: 'ETIMEDOUT' })),
    }),
  );
}

// A POSIX name may end in a carriage return, so only Git for Windows output can use CRLF.
export function gitLines(stdout: string) {
  const lines = stdout.split(windows ? /\r?\n/ : '\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

const noFetch = { GIT_NO_LAZY_FETCH: '1' };

/** How this process starts Git: the program, its first arguments and its whole environment. */
export const gitCommand = () => ({
  program: findGit(),
  args: ['--no-optional-locks', '-c', 'core.fsmonitor=false'],
  env: {
    ...(windows && { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot }),
    ...noFetch, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: windows ? 'NUL' : '/dev/null',
  },
});

/** The user's own Git settings, which can add attributes. */
const personalEnv = () => ({ ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))), ...noFetch });

// Set `requireUtf8` when stdout names a path. Decoding other bytes would name a different one.
// Set `personal` only to ask which attributes apply.
export type GitOptions = {
  readonly patterns?: readonly string[] | undefined; readonly bytes?: string | Buffer | undefined; readonly timeoutMs?: number | undefined;
  readonly maxBuffer?: number | undefined; readonly requireUtf8?: boolean | undefined; readonly personal?: boolean | undefined;
};
export const git = (cwd: string, args: readonly string[], {
  patterns, bytes, timeoutMs = 5000, maxBuffer = maxOutputBytes, requireUtf8, personal,
}: GitOptions = {}): Effect.Effect<string, ProcessError> => Effect.suspend(() => {
  const input = patterns === undefined ? bytes : patterns.join('\n') + '\n';
  return Effect.try(gitCommand).pipe(
    Effect.flatMap(({ program, args: first, env }) => captureProcess(program, [...first, ...args], {
      cwd, env: personal ? personalEnv() : env, input, timeoutMs, maxBuffer, requireUtf8,
    })),
  );
});

// Whole records of `git worktree list --porcelain`, with each line ended by NUL.
const worktreeRecords = /^(?:worktree [^\0]+\0(?:bare\0|HEAD [0-9a-f]+\0(?:detached\0|branch refs\/[^\0]+\0)?)(?:locked(?: [^\0]*)?\0)?(?:prunable [^\0]*\0)?\0)+$/;

/** Git lists the main worktree of a submodule as its Git folder. That repository's settings name the real one. */
const namedMain = Effect.fnUntraced(function* (listing: string) {
  const end = listing.indexOf('\0'), folder = listing.slice('worktree '.length, end);
  if (!isFile(join(folder, 'HEAD'))) return listing;
  const top = yield* git(folder, ['--git-dir', folder, 'rev-parse', '--show-toplevel']).pipe(
    // A bare repository has no checkout, and a project can hold a file of that name.
    Effect.catchIf(error => error.code === 128, () => Effect.succeed('')));
  return top ? 'worktree ' + gitLines(top).join('\n') + listing.slice(end) : listing;
});

/**
 * The repository's worktrees as `git worktree list --porcelain -z` prints them, except that a submodule has its own folder.
 * Git before 2.36 has no `-z` there and prints each path as it is, never quoted.
 * A line break in a path makes that output ambiguous, so the list then fails as unsupported.
 */
export const worktreeList = (cwd: string) => git(cwd, ['worktree', 'list', '--porcelain', '-z']).pipe(
  Effect.catchIf(error => error.code === 129 && !!error.stderr?.includes("unknown switch `z'"), unsupported =>
    git(cwd, ['worktree', 'list', '--porcelain']).pipe(
      Effect.map(stdout => gitLines(stdout).map(line => line + '\0').join('')),
      Effect.filterOrFail(listing => worktreeRecords.test(listing), () => unsupported))),
  Effect.flatMap(namedMain));

export async function runGit(cwd: string, args: readonly string[], { signal, ...options }: GitOptions & { readonly signal?: AbortSignal | undefined } = {}) {
  signal?.throwIfAborted();
  try {
    return await Effect.runPromise(git(cwd, args, options), { signal });
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  }
}
