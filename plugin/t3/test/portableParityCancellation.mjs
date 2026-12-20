import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { constants } from 'node:fs';
import { mkdir, open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';

// Git opens info/exclude when enumerating untracked files. A FIFO gives both
// readers the same cancellation point without replacing Git or either worker.
async function cancelDuringEnumeration(fifo, done, cancel) {
  const writer = open(fifo, constants.O_WRONLY);
  const started = await Promise.race([writer, done.then(() => null, () => null)]);
  if (!started) {
    const reader = await open(fifo, constants.O_RDONLY | constants.O_NONBLOCK);
    await (await writer).close();
    await reader.close();
    assert.fail('Query ended before enumerating the checkout');
  }
  try {
    const at = performance.now();
    cancel();
    const result = await done;
    return { result, elapsedMs: performance.now() - at };
  } finally {
    await started.close();
  }
}

export const cancelParity = Effect.fn('cancelParity')(function* (checkout, standalone, input, hostedQuery) {
  const run = Effect.runPromiseExitWith(yield* Effect.context());
  return yield* Effect.promise(async () => {
    const info = join(checkout, '.git/info');
    await mkdir(info, { recursive: true });
    const fifo = join(info, 'exclude');
    execFileSync('mkfifo', [fifo]);
    try {
      const controller = new AbortController();
      const hosted = await cancelDuringEnumeration(fifo, run(hostedQuery, { signal: controller.signal }),
        () => controller.abort());
      assert.ok(Exit.hasInterrupts(hosted.result));

      const child = spawn(process.execPath, [standalone.cli, checkout, '--project-code', JSON.stringify(input)],
        { env: standalone.env, cwd: standalone.root, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '', stderr = '';
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => { stderr += chunk; });
      const local = await cancelDuringEnumeration(fifo, once(child, 'close'), () => assert.ok(child.kill('SIGINT')));
      assert.deepEqual(local.result, [130, null], stderr || stdout);
      assert.deepEqual(JSON.parse(stdout), { state: 'cancelled' });
      return { hostedInterruptMs: hosted.elapsedMs, standaloneSigintToExitMs: local.elapsedMs };
    } finally {
      await unlink(fifo);
    }
  });
});
