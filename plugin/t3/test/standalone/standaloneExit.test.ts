import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from '@rstest/core';

const cli = resolve(import.meta.dirname, '../../standalone.mjs');

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'td-cli-exit-'));
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const history = join(dir, 'private.sqlite');
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: dir,
    NODE_NO_WARNINGS: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const invoke = (...args: string[]) => {
    const result = spawnSync(process.execPath, [cli, ...args], { env, input: '', encoding: 'utf8', timeout: 30000 });
    assert.ifError(result.error);
    return result;
  };
  return { dir, env, history, invoke, run: (...args: string[]) => invoke(dir, ...args) };
}

test('CLI discovery describes the LSP server, request deadlines and history-bound automation', async t => {
  const { invoke } = await fixture(t);
  const help = invoke('--help');
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /<checkout> --lsp/);
  const list = invoke('--list-operations');
  assert.equal(list.status, 0, list.stderr);
  type Branch = { properties: { operation: { const?: string; enum?: string[] }; after: { type: string; required: string[] } } };
  type InputSchema = { anyOf?: Branch[]; oneOf?: Branch[] };
  const { operations, options }: {
    operations: { name: string; inputSchema: InputSchema | null }[];
    options: { name: string; appliesTo: string | string[] }[];
  } = JSON.parse(list.stdout);
  assert.partialDeepStrictEqual(operations.find(op => op.name === 'lsp'), { flag: '--lsp', inputSchema: null });
  assert.ok(options.find(option => option.name === 'deadline-ms')?.appliesTo.includes('lsp'));
  assert.ok(options.find(option => option.name === 'history')?.appliesTo.includes('automation'));
  const history = operations.find(op => op.name === 'conversation')?.inputSchema;
  assert.ok(history);
  const branches = history.anyOf ?? history.oneOf;
  const exported = branches?.find(({ properties: { operation } }) =>
    operation.const === 'export' || operation.enum?.includes('export'));
  assert.ok(exported);
  assert.equal(exported.properties.after.type, 'object');
  assert.deepEqual(exported.properties.after.required.slice().sort(), ['previousPage', 'revision', 'sequence']);
});

test('automation needs no checkout and distinguishes usage, malformed input and disabled scheduling', async t => {
  const { invoke, dir, history } = await fixture(t);
  const paths = ['--automation-store', history, '--automation-config', join(dir, 'config.json'),
    '--automation-output', join(dir, 'out'), '--deadline-ms', '5000'];
  const status = ['--automation', '{"operation":"status"}'];
  for (const args of [status, [dir, ...status, ...paths], ['--history', history, ...status, ...paths],
    [dir, '--history', history, ...status, ...paths],
    [dir, 'file.ts', '--automation-store', history]]) {
    const result = invoke(...args);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^Usage: /);
  }
  const bad = invoke('--automation', '{', ...paths);
  assert.equal(bad.status, 1, bad.stderr);
  assert.deepEqual(JSON.parse(bad.stdout), { state: 'invalid-input' });
  assert.equal(existsSync(history), false);
  const read = invoke(...status, ...paths);
  assert.equal(read.status, 0, read.stderr);
  assert.equal(JSON.parse(read.stdout).settings.enabled, false);
  const tick = invoke('--automation', '{"operation":"tick"}', ...paths);
  assert.equal(tick.status, 0, tick.stderr || tick.stdout);
  assert.equal(JSON.parse(tick.stdout).ran, 0);
});

test('invalid command combinations exit 2 before opening a history or starting a server', async t => {
  const { history, run } = await fixture(t);
  for (const args of [
    ['source.ts', '--remember', 'unsaved'],
    ['--conversation'],
    ['--adopt-history', '--history', history, '--remember', 'not a decision'],
    ['--conversation', '--history', history, '--history', 'different.sqlite'],
    ['--mcp', '--history', history, '--remember', 'unsaved'],
    ['--mcp', '--history', ''],
    ['--mcp', '--deadline-ms', 'not-a-duration'],
    ['--lsp', '--mcp'],
    ['--lsp', '--history', history],
    ['--lsp', '--deadline-ms', '0'],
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
  ] as const) {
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
  t.onTestFinished(() => { child.kill('SIGKILL'); });
  const closed = once(child, 'close');
  const ready = once(child, 'message');
  let stdout = '';
  let stderr = '';
  assert.ok(child.stdout && child.stderr);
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
