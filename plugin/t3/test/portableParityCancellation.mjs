import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { constants, writeFileSync } from 'node:fs';
import { mkdir, open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';

// Git opens info/exclude when enumerating untracked files. Blocking that open
// gives both readers the same cancellation point without replacing Git or
// either worker. A gate's `entered` settles once Git is waiting on the file.
function posixGate(info) {
  const exclude = join(info, 'exclude');
  execFileSync('mkfifo', [exclude]);
  return async () => {
    const entered = open(exclude, constants.O_WRONLY);
    return {
      entered,
      interrupt: child => assert.ok(child.kill('SIGINT')),
      release: async () => {
        // Git may never have opened the FIFO. A reader lets the writer settle.
        const reader = await open(exclude, constants.O_RDONLY | constants.O_NONBLOCK);
        await (await entered).close();
        await reader.close();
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
    const helper = spawn(executable, [exclude], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
    const closed = once(helper, 'close');
    const lines = createInterface({ input: helper.stdout })[Symbol.asyncIterator]();
    const expectLine = async expected => assert.equal((await lines.next()).value, expected);
    await expectLine('held');
    return {
      entered: expectLine('opened'),
      interrupt: child => helper.stdin.write(child.pid + '\n'),
      release: async () => {
        helper.kill();
        await closed;
      },
    };
  };
}

async function cancelDuringEnumeration(hold, start, cancel) {
  const gate = await hold();
  try {
    const done = start();
    const ended = done.then(() => false, () => false);
    assert.ok(await Promise.race([gate.entered.then(() => true), ended]), 'Query ended before enumerating the checkout');
    const at = performance.now();
    cancel(gate);
    const result = await done;
    return { result, elapsedMs: performance.now() - at };
  } finally {
    await gate.release();
  }
}

export const cancelParity = Effect.fn('cancelParity')(function* (checkout, standalone, input, hostedQuery) {
  const run = Effect.runPromiseExitWith(yield* Effect.context());
  return yield* Effect.promise(async () => {
    const info = join(checkout, '.git/info');
    await mkdir(info, { recursive: true });
    const hold = (process.platform === 'win32' ? windowsGate : posixGate)(info);
    try {
      const controller = new AbortController();
      const hosted = await cancelDuringEnumeration(hold, () => run(hostedQuery, { signal: controller.signal }),
        () => controller.abort());
      assert.ok(Exit.hasInterrupts(hosted.result));

      let child, stdout = '', stderr = '';
      const local = await cancelDuringEnumeration(hold, () => {
        // On Windows, windowsHide gives the CLI its own console, so Ctrl+C
        // reaches it and not the test runner.
        child = spawn(process.execPath, [standalone.cli, checkout, '--project-code', JSON.stringify(input)],
          { env: standalone.env, cwd: standalone.root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
        child.stdout.on('data', chunk => { stdout += chunk; });
        child.stderr.on('data', chunk => { stderr += chunk; });
        return once(child, 'close');
      }, gate => gate.interrupt(child));
      assert.deepEqual(local.result, [130, null], stderr || stdout);
      assert.deepEqual(JSON.parse(stdout), { state: 'cancelled' });
      return { hostedInterruptMs: hosted.elapsedMs, standaloneSigintToExitMs: local.elapsedMs };
    } finally {
      for (const name of ['exclude', 'gate.exe']) await rm(join(info, name), { force: true, maxRetries: 10 });
    }
  });
});
