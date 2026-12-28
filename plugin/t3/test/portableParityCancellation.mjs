import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { constants, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as wait } from 'node:timers/promises';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';

const limitMs = 30_000;
// src/core/git.mjs ends Git after 5 seconds whether or not anyone cancels. Git
// has to be gone by this age for the cancellation to be what stopped it.
const cancelledGitAgeMs = 3_000;

// A query that ignores cancellation has to fail here. Waiting for it forever
// would skip the cleanup below, and its live process would keep the test runner
// open after the test's own timeout.
function within(promise, step, ms = limitMs) {
  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${step} took longer than ${Math.round(ms)} ms`)), ms);
  });
  return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}

// `ps` reports elapsed time as [[dd-]hh:]mm:ss. Round up, so that Git is never
// taken to be younger than it is.
function ageMs(elapsed) {
  const [clock, days = '0'] = elapsed.split('-').reverse();
  const seconds = clock.split(':').reduce((total, part) => total * 60 + Number(part), 0);
  return (Number(days) * 86_400 + seconds + 1) * 1000;
}

function posixGitProcesses(started) {
  const darwin = process.platform === 'darwin';
  const matches = [];
  let parents = [process.pid];
  while (parents.length) {
    const result = spawnSync('pgrep', [darwin ? '-lf' : '-af', '-P', parents.join(',')], { encoding: 'utf8' });
    if (result.error) throw result.error;
    if (result.status === 1) break;
    assert.equal(result.status, 0, result.stderr);
    parents = [];
    for (const line of result.stdout.trim().split('\n')) {
      const [, pid, args] = line.match(/^\s*(\d+)\s+(.*)$/) ?? [];
      if (!pid) continue;
      parents.push(Number(pid));
      if (/\bgit\b.* (?:ls-files .*--exclude-standard|check-ignore --stdin)\b/.test(args)) matches.push(Number(pid));
    }
  }
  return matches.map(pid => {
    // Worker startup can take longer than the cancellation budget. Measure Git
    // itself where possible. A Mac sandbox may deny setuid ps, in which case
    // time since arming the gate still bounds the process age from above.
    const result = spawnSync('ps', ['-p', String(pid), '-o', 'etime='], { encoding: 'utf8' });
    if (darwin && result.status !== 0) return { pid, ageMs: performance.now() - started };
    if (result.error) throw result.error;
    assert.equal(result.status, 0, result.stderr);
    const elapsed = result.stdout;
    return { pid, ageMs: ageMs(elapsed.trim()) };
  });
}

function alive({ pid }) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

// Git opens info/exclude when enumerating untracked files. Blocking that open
// gives both readers the same cancellation point without replacing Git or
// either worker. Each gate offers:
//   entered    the Git processes under this test, once one waits on the file
//   interrupt  Ctrl+C for a child
//   exited     resolves when all of those processes have exited, or rejects
//              after `ms`. The file stays blocked meanwhile, so Git cannot
//              finish by itself and pass for one that was stopped.
//   release    unblocks the file after the exit check or a failed query
function posixGate(info) {
  const exclude = join(info, 'exclude');
  execFileSync('mkfifo', [exclude]);
  return async () => {
    let released = false;
    let processes = [];
    // Opening the write end lets Git stat the zero-length FIFO and skip
    // reading it. Keep the open blocked until cancellation has been proved.
    const entered = async () => {
      const started = performance.now();
      while (!released) {
        processes = posixGitProcesses(started);
        if (processes.length) return processes;
        await wait(25);
      }
      return [];
    };
    return {
      entered: entered(),
      interrupt: child => assert.ok(child.kill('SIGINT')),
      exited: async ms => {
        const deadline = performance.now() + ms;
        for (;;) {
          const running = processes.filter(alive);
          if (!running.length) return;
          if (performance.now() >= deadline) assert.fail(`Git is still running: ${running.map(row => row.pid).join(' ')}`);
          await wait(10);
        }
      },
      release: async () => {
        released = true;
        // Also works if the query failed before it ever started Git.
        const writer = await open(exclude, constants.O_RDWR | constants.O_NONBLOCK);
        await writer.close();
      },
    };
  };
}

function windowsGate(info) {
  const exclude = join(info, 'exclude');
  const executable = join(info, 'gate.exe');
  writeFileSync(exclude, '');
  // Windows ships this compiler with .NET Framework 4.
  execFileSync(join(process.env.SystemRoot, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'),
    ['/nologo', '/out:' + executable, join(import.meta.dirname, 'windowsEnumerationGate.cs')],
    { stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true });
  return async () => {
    const helper = spawn(executable, [exclude, String(process.pid)], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
    const closed = once(helper, 'close');
    // A helper that failed closes its output, which fails the next line read.
    helper.stdin.on('error', () => {});
    const lines = createInterface({ input: helper.stdout })[Symbol.asyncIterator]();
    const reply = async expected => {
      const { value = '' } = await lines.next();
      const [word, ...rest] = value.split(' ');
      assert.equal(word, expected, value);
      return rest;
    };
    let opened = false;
    const release = async () => {
      // Once a file is open, end of input makes the helper end Git and exit.
      // Before that it is still waiting for the open and holds nothing else.
      helper.stdin.end();
      if (!opened) helper.kill();
      const timer = setTimeout(() => helper.kill(), 10_000);
      await closed;
      clearTimeout(timer);
    };
    try {
      await within(reply('held'), 'Locking info/exclude');
    } catch (error) {
      await release();
      throw error;
    }
    return {
      launcher: executable,
      entered: reply('opened').then(rows => {
        opened = true;
        return rows.map(row => {
          const [pid, age] = row.split(':').map(Number);
          return { pid, ageMs: age };
        });
      }),
      interrupt: async child => {
        helper.stdin.write(`interrupt ${child.pid}\n`);
        await reply('interrupted');
      },
      exited: async ms => {
        helper.stdin.write(`await ${Math.ceil(ms)}\n`);
        await within(reply('exited'), 'Checking that Git exited', ms + 5_000);
      },
      release,
    };
  };
}

export async function withEnumerationGate(checkout, use) {
  const info = join(checkout, '.git/info');
  await mkdir(info, { recursive: true });
  // Hosted enumeration checks ignore rules only for names outside the index.
  // Without one, the gate can catch a later Git read after indexing has finished.
  const untracked = await mkdtemp(join(checkout, 'enumeration-'));
  try {
    return await use((process.platform === 'win32' ? windowsGate : posixGate)(info));
  } finally {
    await rm(untracked, { recursive: true, force: true });
    // Windows can hold a stopped program's file briefly. Node retries only when `recursive` is set.
    for (const name of ['exclude', 'gate.exe']) await rm(join(info, name), { recursive: true, force: true, maxRetries: 10 });
  }
}

export async function reachEnumeration(gate, done) {
  const ended = done.then(() => null, () => null);
  const processes = await within(Promise.race([gate.entered, ended]), 'Reaching the enumeration');
  assert.ok(processes, 'Query ended before enumerating the checkout');
  assert.ok(processes.length, 'No Git process was found behind the blocked file');
  return processes;
}

async function cancelDuringEnumeration(hold, reader, { start, cancel, stop }) {
  const gate = await hold();
  try {
    const done = start(gate);
    const processes = await reachEnumeration(gate, done);
    const at = performance.now();
    const budgetMs = cancelledGitAgeMs - Math.max(...processes.map(row => row.ageMs));
    assert.ok(budgetMs > 0, 'Git was already too old to tell cancellation from its own deadline');
    await within(Promise.resolve(cancel(gate)), `Sending cancellation to ${reader}`, budgetMs);
    const result = await within(done, `Cancelling the ${reader} query`, Math.max(0, budgetMs - (performance.now() - at)));
    const elapsedMs = performance.now() - at;
    await gate.exited(Math.max(0, budgetMs - elapsedMs));
    return { result, elapsedMs, gitExitMs: performance.now() - at };
  } finally {
    // Stop the query before Git, so that it cannot start another one.
    try {
      await stop();
    } finally {
      await gate.release();
    }
  }
}

export const cancelParity = Effect.fn('cancelParity')(function* (checkout, standalone, input, hostedQuery) {
  const run = Effect.runPromiseExitWith(yield* Effect.context());
  return yield* Effect.promise(() => withEnumerationGate(checkout, async hold => {
    const controller = new AbortController();
    const hosted = await cancelDuringEnumeration(hold, 'hosted', {
      start: () => run(hostedQuery, { signal: controller.signal }),
      cancel: () => controller.abort(),
      stop: () => controller.abort(),
    });
    assert.ok(Exit.hasInterrupts(hosted.result));

    let child, stdout = '', stderr = '';
    const local = await cancelDuringEnumeration(hold, 'standalone', {
      start: gate => {
        const args = [standalone.cli, checkout, '--project-code', JSON.stringify(input)];
        if (gate.launcher) args.unshift(process.execPath, '--cli-arguments');
        child = spawn(gate.launcher ?? process.execPath, args,
          { env: standalone.env, cwd: standalone.root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
        child.stdout.on('data', chunk => { stdout += chunk; });
        child.stderr.on('data', chunk => { stderr += chunk; });
        return once(child, 'close');
      },
      cancel: gate => gate.interrupt(child),
      stop: async () => {
        if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
        if (process.platform !== 'win32') {
          if (child.kill('SIGKILL')) await once(child, 'exit');
          return;
        }
        // On failure, stop both the launcher and its CLI before releasing Git.
        const exited = once(child, 'exit');
        spawnSync(join(process.env.SystemRoot, 'System32/taskkill.exe'), ['/T', '/F', '/PID', String(child.pid)],
          { stdio: 'ignore', windowsHide: true, timeout: 5_000 });
        await within(exited, 'Stopping the CLI', 10_000);
      },
    });
    assert.deepEqual(local.result, [130, null], stderr || stdout);
    assert.deepEqual(JSON.parse(stdout), { state: 'cancelled' });
    return { hostedInterruptMs: hosted.elapsedMs, hostedGitExitMs: hosted.gitExitMs,
      standaloneSigintToExitMs: local.elapsedMs, standaloneGitExitMs: local.gitExitMs };
  }));
});
