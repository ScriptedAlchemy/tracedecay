import { isUtf8 } from 'node:buffer';
import { execFile } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import * as Effect from 'effect/Effect';

const windows = process.platform === 'win32';
const maxOutputBytes = 8 * 1024 * 1024;

export function windowsGit() {
  for (const entry of (process.env.PATH ?? '').split(delimiter)) {
    const directory = entry.replace(/^"(.*)"$/, '$1');
    if (!isAbsolute(directory)) continue;
    const executable = join(directory, 'git.exe');
    if (lstatSync(executable, { throwIfNoEntry: false })?.isFile()) return executable;
  }
  throw new Error('Git for Windows must be on the execution host PATH.');
}

export function captureProcess(executable, args, { cwd, env, input, timeoutMs, maxBuffer, requireUtf8 = false }) {
  return Effect.callback(resume => {
    let result;
    let child;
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
      resume(Effect.fail(error));
      return;
    }
    let inputError;
    const closed = new Promise(resolve => {
      child.once('close', () => {
        resolve();
        resume(inputError ? Effect.fail(inputError) : result);
      });
    });
    child.stdin.on('error', error => {
      if (error.code === 'EPIPE' || error.code === 'ERR_STREAM_DESTROYED') return;
      inputError = error;
      child.kill('SIGKILL');
    });
    child.stdin.end(input);
    return Effect.promise(() => {
      child.kill('SIGKILL');
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      return closed;
    });
  }).pipe(
    // A failed spawn has not run the command or consumed its input.
    Effect.retry({ times: 1, while: error => error.code === 'EAGAIN' && error.syscall?.startsWith('spawn') }),
    Effect.timeoutOrElse({
      duration: timeoutMs,
      orElse: () => Effect.fail(Object.assign(new Error('Subprocess deadline exceeded'), { code: 'ETIMEDOUT' })),
    }),
  );
}

// A POSIX name may end in a carriage return, so only Git for Windows output can use CRLF.
export function gitLines(stdout) {
  const lines = stdout.split(windows ? /\r?\n/ : '\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

// Set `requireUtf8` when stdout names a path. Decoding other bytes would name a different one.
export const git = (cwd, args, { patterns, timeoutMs = 5000, maxBuffer = maxOutputBytes, requireUtf8 } = {}) => Effect.suspend(() => {
  const env = {
    ...(windows && { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot }),
    GIT_NO_LAZY_FETCH: '1', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: windows ? 'NUL' : '/dev/null',
  };
  const input = patterns === undefined ? undefined : patterns.join('\n') + '\n';
  return Effect.try(() => windows ? windowsGit() : 'git').pipe(
    Effect.flatMap(executable => captureProcess(executable, ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
      cwd, env, input, timeoutMs, maxBuffer, requireUtf8,
    })),
  );
});

export async function runGit(cwd, args, { signal, ...options } = {}) {
  signal?.throwIfAborted();
  try {
    return await Effect.runPromise(git(cwd, args, options), { signal });
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  }
}
