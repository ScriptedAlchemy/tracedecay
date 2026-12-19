import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const fixture = fileURLToPath(new URL('./fixtures/stdioFramesEcho.mjs', import.meta.url));
const line = message => `${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`;
const notification = method => line({ method });
const request = (id, method, params) => line({ id, method, params });
const result = (id, method, params) => ({ jsonrpc: '2.0', id, result: { method, params } });

async function runEcho(chunks, { closeStdout = false } = {}) {
  const child = spawn(process.execPath, [fixture], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  const stdout = [];
  const stderr = [];
  let stdinError;
  child.stdin.on('error', error => { stdinError = error; });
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
    if (!(closeStdout && stdout.length > 0 && ['EPIPE', 'ECONNRESET'].includes(stdinError?.code))) {
      assert.ifError(stdinError);
    }
    return Buffer.concat(stdout);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
}

function replies(stdout) {
  const lines = stdout.toString('utf8').split('\n');
  assert.equal(lines.pop(), '', 'stdout ends with a newline');
  return lines.map(line => JSON.parse(line));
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
  assert.equal(typeof responses[1].error.message, 'string');
});

test('a reader that closes stdout early does not crash or hang the fixture', async () => {
  const params = { text: 'x'.repeat(2048) };
  const burst = Array.from({ length: 2048 }, (_, id) => request(id, 'echo', params)).join('');
  const stdout = await runEcho([burst], { closeStdout: true });
  assert.ok(stdout.length > 0, 'received output before closing the read side');
});
