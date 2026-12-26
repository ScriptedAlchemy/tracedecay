import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from '@rstest/core';
import { fileURLToPath } from 'node:url';
import * as Schema from 'effect/Schema';

const cwd = fileURLToPath(new URL('../../', import.meta.url));
const fixture = fileURLToPath(new URL('../fixtures/stdioFramesEcho.mjs', import.meta.url));
const errorCode = (error: unknown) =>
  typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
const line = (message: object) => `${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`;
const notification = (method: string) => line({ method });
const request = (id: string | number, method: string, params: unknown) => line({ id, method, params });
const result = (id: string | number, method: string, params: unknown) => ({ jsonrpc: '2.0', id, result: { method, params } });

async function runEcho(chunks: string[], { closeStdout = false } = {}) {
  const child = spawn(process.execPath, [fixture], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  const stdinErrors: Error[] = [];
  child.stdin.on('error', error => stdinErrors.push(error));
  child.stderr.on('data', chunk => stderr.push(chunk));
  if (closeStdout) {
    child.stdout.once('data', chunk => {
      stdout.push(chunk);
      child.stdout.destroy();
      child.stdin.end();
    });
  } else {
    child.stdout.on('data', chunk => stdout.push(chunk));
  }

  try {
    const closed = once(child, 'close', { signal: AbortSignal.timeout(10_000) });
    for (const chunk of chunks) child.stdin.write(chunk);
    if (!closeStdout) child.stdin.end();
    const [code, signal] = await closed;
    assert.equal(Buffer.concat(stderr).toString('utf8'), '');
    assert.equal(signal, null);
    assert.equal(code, 0);
    // The fixture may close its input while the parent still has writes queued.
    const closedCodes: unknown[] = ['EPIPE', 'ECONNRESET'];
    const stdinError = stdinErrors.at(-1);
    if (!(closeStdout && stdout.length > 0 && closedCodes.includes(errorCode(stdinError)))) {
      assert.ifError(stdinError);
    }
    return Buffer.concat(stdout);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
}

const decodeReply = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown));
const decodeError = Schema.decodeUnknownSync(Schema.Struct({ message: Schema.String }));
function replies(stdout: Buffer) {
  const lines = stdout.toString('utf8').split('\n');
  assert.equal(lines.pop(), '', 'stdout ends with a newline');
  return lines.map(line => decodeReply(JSON.parse(line)));
}

test('notifications produce zero stdout bytes, even when handling one fails', async () => {
  const stdout = await runEcho([
    notification('notifications/initialized'),
    notification('notifications/roots/list_changed'),
    notification('explode'),
  ]);
  assert.equal(stdout.length, 0);
});

test('interleaved requests and notifications produce only request replies in order', async () => {
  const stdout = await runEcho([
    request(1, 'echo', { text: 'café\nsecond line' }),
    notification('notifications/roots/list_changed'),
    request('b', 'fail', {}),
    notification('explode'),
    request(3, 'echo', [3]),
    line({ id: 'upstream', result: true }),
    notification('notifications/cancelled'),
    request(4, 'echo', {}),
  ]);
  assert.deepEqual(replies(stdout), [
    result(1, 'echo', { text: 'café\nsecond line' }),
    { jsonrpc: '2.0', id: 'b', error: { code: -32000, message: 'failed' } },
    result(3, 'echo', [3]),
    result(4, 'echo', {}),
  ]);
});

test('stdin EOF mid-line yields one parse error after the preceding reply', async () => {
  const stdout = await runEcho([request(1, 'echo', {}), '{"jsonrpc":"2.0","id":9,"me']);
  const responses = replies(stdout);
  assert.equal(responses.length, 2);
  assert.deepEqual(responses[0], result(1, 'echo', {}));
  assert.partialDeepStrictEqual(responses[1], {
    jsonrpc: '2.0', id: null, error: { code: -32700, data: { reason: 'parse' } },
  });
  assert.equal(typeof decodeError(responses[1]?.error).message, 'string');
});

test('a reader that closes stdout early does not crash or hang the fixture', async () => {
  const params = { text: 'x'.repeat(2048) };
  const burst = Array.from({ length: 2048 }, (_, id) => request(id, 'echo', params)).join('');
  const stdout = await runEcho([burst], { closeStdout: true });
  assert.ok(stdout.length > 0, 'received output before closing the read side');
});
