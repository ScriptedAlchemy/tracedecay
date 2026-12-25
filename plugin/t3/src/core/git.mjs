import { execFile } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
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

// /usr/bin/git on macOS is a launcher. It asks xcrun for the Git of the selected
// developer directory on every start, which takes longer than most reads here.
// Start that Git directly, by its real path as the launcher does, because Git finds
// its helpers from it. Without a selected directory, the launcher finds one.
export function macosGit(developerDirectory = '/var/db/xcode_select_link') {
  const executable = join(developerDirectory, 'usr/bin/git');
  return lstatSync(executable, { throwIfNoEntry: false })?.isFile() ? realpathSync(executable) : 'git';
}

const findGit = { win32: windowsGit, darwin: macosGit }[process.platform] ?? (() => 'git');

export function captureProcess(executable, args, { cwd, env, input, timeoutMs, maxBuffer }) {
  return Effect.callback(resume => {
    let result;
    let child;
    try {
      child = execFile(executable, args, {
        cwd, env, maxBuffer, encoding: 'buffer', killSignal: 'SIGKILL', windowsHide: true,
      }, (error, stdout, stderr) => {
        result = error ? Effect.fail(Object.assign(error, { stdout: stdout.toString('utf8'), stderr: stderr.toString('utf8') }))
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

export const git = (cwd, args, { patterns, timeoutMs = 5000, maxBuffer = maxOutputBytes } = {}) => Effect.suspend(() => {
  const env = {
    ...(windows && { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot }),
    GIT_NO_LAZY_FETCH: '1', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: windows ? 'NUL' : '/dev/null',
  };
  const input = patterns === undefined ? undefined : patterns.join('\n') + '\n';
  return Effect.try(() => findGit()).pipe(
    Effect.flatMap(executable => captureProcess(executable, ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
      cwd, env, input, timeoutMs, maxBuffer,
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
