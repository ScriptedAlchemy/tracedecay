import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';

// The real `standalone.mjs <checkout> --mcp` process: framing, notifications,
// tool dispatch to the native reader and checkout-bound errors.
const cli = resolve(import.meta.dirname, '../standalone.mjs');
const declaration = 'export function greet() { return 1; }\n';
const caller = 'import { greet } from "./defs";\nexport function start() { return greet(); }\n';

async function scratch(t) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'td-standalone-mcp-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: directory,
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const root = join(directory, 'repo');
  execFileSync('git', ['init', '-q', root], { env });
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src/defs.ts'), declaration);
  await writeFile(join(root, 'src/use.ts'), caller);
  return { directory, root, env };
}

function serve(t, checkout, env) {
  const child = spawn(process.execPath, [cli, checkout, '--mcp'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  t.after(() => child.kill('SIGKILL'));
  const frames = [];
  const waiters = [];
  createInterface({ input: child.stdout }).on('line', line => {
    frames.push(JSON.parse(line));
    for (const waiter of waiters.splice(0)) waiter();
  });
  const send = (...messages) => child.stdin.write(messages.map(message => JSON.stringify(message) + '\n').join(''));
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  let closed = false;
  child.stdout.on('close', () => { closed = true; for (const waiter of waiters.splice(0)) waiter(); });
  const reply = async id => {
    for (;;) {
      const frame = frames.find(entry => entry.id === id);
      if (frame) return frame;
      if (closed) assert.fail(`the server exited before answering ${id}: ${stderr}`);
      await new Promise(resolve => waiters.push(resolve));
    }
  };
  return { child, exited, frames, send, reply };
}

const initialize = { jsonrpc: '2.0', id: 1, method: 'initialize', params: {
  protocolVersion: '2025-11-25', capabilities: { roots: { listChanged: true } },
  clientInfo: { name: 'standalone-mcp-test', version: '0' } } };
const notification = method => ({ jsonrpc: '2.0', method });
const call = (id, name, args) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
const payload = frame => JSON.parse(frame.result.content[0].text);

test('the MCP server lists four tools, answers calls and never answers notifications', async t => {
  const { root, env } = await scratch(t);
  const mcp = serve(t, root, env);
  mcp.send(initialize, notification('notifications/initialized'),
    notification('notifications/roots/list_changed'), notification('notifications/unknown'),
    { jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.equal((await mcp.reply(1)).result.protocolVersion, '2025-11-25');
  const tools = (await mcp.reply(2)).result.tools.map(tool => tool.name).sort();
  assert.deepEqual(tools, ['tracedecay_code_source', 'tracedecay_file_impact', 'tracedecay_project_code', 'tracedecay_survey']);

  mcp.send(call(3, 'tracedecay_code_source', { symbol: { name: 'greet', filePath: 'src/defs.ts' } }),
    call(4, 'tracedecay_project_code', { operation: 'impact', symbol: { name: 'greet', filePath: 'src/defs.ts' } }),
    call(5, 'tracedecay_file_impact', { path: 'src/defs.ts', symbol: 'greet' }));
  const source = await mcp.reply(3);
  assert.equal(source.result.isError, false);
  assert.equal(payload(source).text, declaration);
  const impact = payload(await mcp.reply(4));
  // Node-depth impact follows the import as well as the call.
  assert.deepEqual(impact.nodes.map(node => node.name).sort(), ['greet', 'start', 'use.ts']);
  const file = payload(await mcp.reply(5));
  assert.equal(file.analysis.state, 'ready');
  assert.deepEqual(file.analysis.callers.map(entry => entry.name), ['start']);

  // Every frame answers a request; no notification got a reply.
  assert.deepEqual(mcp.frames.map(frame => frame.id).sort(), [1, 2, 3, 4, 5]);
  mcp.child.stdin.end();
  const [code] = await mcp.exited;
  assert.equal(code, 0);
});

test('a server bound to a non-checkout stays silent on notifications and names the checkout in tool errors', async t => {
  const { directory, env } = await scratch(t);
  const plain = join(directory, 'plain');
  await mkdir(plain);
  const mcp = serve(t, plain, env);
  mcp.send(notification('notifications/roots/list_changed'), initialize, notification('notifications/initialized'),
    notification('notifications/roots/list_changed'), notification('notifications/unknown'),
    call(2, 'tracedecay_project_code', { operation: 'status' }));
  await mcp.reply(1);
  const refused = await mcp.reply(2);
  assert.equal(refused.result.isError, true);
  const error = payload(refused);
  assert.equal(error.checkoutPath, plain);
  assert.equal(error.reason, 'invalid-input');
  assert.equal(error.diagnostic.problem, 'not-git');
  assert.match(error.recovery, /standalone\.mjs <checkout> --mcp/);
  assert.deepEqual(mcp.frames.map(frame => frame.id).sort(), [1, 2]);
});
