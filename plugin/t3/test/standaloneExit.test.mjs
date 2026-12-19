import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const cli = resolve(import.meta.dirname, '../standalone.mjs');

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'td-cli-exit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const history = join(dir, 'private.sqlite');
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: dir,
    NODE_NO_WARNINGS: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const run = (...args) => {
    const result = spawnSync(process.execPath, [cli, dir, ...args], { env, input: '', encoding: 'utf8', timeout: 30000 });
    assert.ifError(result.error);
    return result;
  };
  return { dir, env, history, run };
}

test('invalid command combinations exit 2 before opening a history or starting MCP', async t => {
  const { history, run } = await fixture(t);
  for (const args of [
    ['source.ts', '--remember', 'unsaved'],
    ['--conversation'],
    ['--adopt-history', '--history', history, '--remember', 'not a decision'],
    ['--conversation', '--history', history, '--history', 'different.sqlite'],
    ['--mcp', '--history', history],
    ['--mcp', '--deadline-ms', 'not-a-duration'],
    ['--unknown-option'],
  ]) {
    const { status, stdout, stderr } = run(...args);
    assert.equal(status, 2, stderr);
    assert.equal(stdout, '');
    assert.match(stderr, /^Usage: /);
    assert.doesNotMatch(stderr, /\n\s+at /);
    assert.equal(existsSync(history), false);
  }
});

test('impact and adoption report typed errors on stdout without stack traces', async t => {
  const { history, run } = await fixture(t);
  for (const [args, state] of [
    [['../escape'], 'invalid-input'],
    [['--adopt-history', '--history', history], 'unavailable'],
    [['file.ts', '--remember', '  ', '--history', history], 'invalid-input'],
  ]) {
    const { status, stdout, stderr } = run(...args);
    assert.equal(status, 1, stderr);
    assert.equal(stderr, '');
    assert.deepEqual(JSON.parse(stdout), { state });
    assert.equal(existsSync(history), false);
  }
});

test('SIGTERM interrupts a pending conversation read before it can open SQLite', { timeout: 30000 }, async t => {
  const { dir, env, history } = await fixture(t);
  // Signal only once the real CLI starts reading stdin, independent of module load time.
  const watch = `
    process.stdin.on('newListener', function started(event) {
      if (event !== 'readable') return;
      this.off('newListener', started);
      process.send('reading');
    });
  `;
  const child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(watch),
    cli, dir, '--conversation', '--history', history], { env, stdio: ['pipe', 'pipe', 'pipe', 'ipc'] });
  t.after(() => child.kill('SIGKILL'));
  const closed = once(child, 'close');
  const ready = once(child, 'message');
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const [event] = await Promise.race([ready, closed]);
  assert.equal(event, 'reading', stderr);
  child.kill('SIGTERM');
  assert.deepEqual(await closed, [143, null], stderr);
  assert.deepEqual(JSON.parse(stdout), { state: 'cancelled' });
  assert.equal(stderr, '');
  assert.equal(existsSync(history), false);
});
