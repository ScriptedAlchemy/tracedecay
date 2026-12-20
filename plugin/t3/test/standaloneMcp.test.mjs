import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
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
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: directory, TMPDIR: directory,
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const root = join(directory, 'repo');
  execFileSync('git', ['init', '-q', root], { env });
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src/defs.ts'), declaration);
  await writeFile(join(root, 'src/use.ts'), caller);
  return { directory, root, env };
}

function serve(t, checkout, env, ...args) {
  const child = spawn(process.execPath, [cli, checkout, '--mcp', ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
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

test('the MCP server lists four tools, answers calls and never answers notifications', { timeout: 60_000 }, async t => {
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

test('MCP reuses the native reader, observes a saved edit and refuses a replacement checkout', { timeout: 60_000 }, async t => {
  const { root, env, directory } = await scratch(t);
  const mcp = serve(t, root, env);
  mcp.send(initialize, notification('notifications/initialized'));
  await mcp.reply(1);
  const symbol = { name: 'greet', filePath: 'src/defs.ts' };
  const ask = async (id, name, input) => {
    mcp.send(call(id, name, input));
    const frame = await mcp.reply(id);
    assert.equal(frame.result.isError, false, JSON.stringify(frame));
    return payload(frame);
  };
  const project = 'tracedecay_project_code';
  const code = await ask(2, project, { operation: 'callers', symbol });
  const file = await ask(3, 'tracedecay_file_impact', { path: symbol.filePath, symbol: symbol.name });
  assert.equal(file.analysis.reused, true);
  assert.deepEqual(file.decisions, []);
  const changed = declaration.replace('1', '2');
  await writeFile(join(root, symbol.filePath), changed);
  const stale = await ask(4, project, { operation: 'freshness' });
  assert.equal(stale.index.state, 'stale');
  assert.equal(stale.index.generation, code.index.generation);
  assert.deepEqual(stale.index.changedPaths, [symbol.filePath]);
  const updated = await ask(5, 'tracedecay_code_source', { symbol });
  assert.equal(updated.text, changed);
  assert.equal(updated.index.generation, code.index.generation + 1);

  await rename(root, join(directory, 'original'));
  execFileSync('git', ['init', '-q', root], { env });
  await writeFile(join(root, 'replacement.ts'), 'export const privateValue = 3;\n');
  mcp.send(call(6, 'tracedecay_survey', { directory: '', offset: 0, branches: false }));
  const refused = await mcp.reply(6);
  assert.equal(refused.result.isError, true);
  assert.equal(payload(refused).reason, 'unavailable');
  assert.doesNotMatch(JSON.stringify(refused), /replacement\.ts/);
  mcp.child.stdin.end();
  assert.deepEqual(await mcp.exited, [0, null]);
});

test('a deadline interrupts one MCP call and leaves discovery available', { timeout: 30_000 }, async t => {
  const { root, env } = await scratch(t);
  const mcp = serve(t, root, env, '--deadline-ms', '1');
  mcp.send(initialize, notification('notifications/initialized'),
    call(2, 'tracedecay_file_impact', { path: 'src/defs.ts' }));
  const refused = await mcp.reply(2);
  assert.equal(refused.result.isError, true);
  assert.partialDeepStrictEqual(payload(refused), { reason: 'deadline-exceeded', stage: 'file-impact', budgetMs: 1 });
  mcp.send({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
  assert.ok((await mcp.reply(3)).result.tools.some(tool => tool.name === 'tracedecay_file_impact'));
  mcp.child.stdin.end();
  assert.deepEqual(await mcp.exited, [0, null]);
});

test('MCP separates reaching tests from imports and inferred method calls after edits', { timeout: 60_000 }, async t => {
  const { root, env } = await scratch(t);
  await writeFile(join(root, 'src/reach.test.ts'), 'import { start } from "./use";\nexport function reaches() { start(); }\n');
  await writeFile(join(root, 'chunk.rs'), 'pub struct Chunk;\nimpl Chunk {\n  pub fn prevent_merge(&mut self) {}\n}\n');
  await writeFile(join(root, 'link.rs'), 'pub fn connect(new_chunk: &mut Chunk) { new_chunk.prevent_merge(); }\n' +
    '#[test]\nfn checks() { connect(&mut Chunk); }\nfn unused_candidate() {}\n');
  const mcp = serve(t, root, env);
  mcp.send(initialize, notification('notifications/initialized'));
  await mcp.reply(1);
  let id = 1;
  const code = async args => {
    mcp.send(call(++id, 'tracedecay_project_code', args));
    const response = await mcp.reply(id);
    assert.equal(response.result.isError, false, JSON.stringify(response));
    return payload(response);
  };
  const names = ({ nodes, symbolGroups }) =>
    symbolGroups[0].tests.map(id => nodes.find(node => node.id === id).name);
  const changed = { operation: 'affected', filePath: 'src/defs.ts', lineRanges: [{ start: 1, end: 1 }] };
  const before = await code(changed);
  assert.deepEqual(names(before), ['reaches']);
  await writeFile(join(root, 'src/use.ts'), caller.replace('return greet();', 'return 2;'));
  const after = await code(changed);
  assert.deepEqual(names(after), []);
  assert.deepEqual(after.edges.map(edge => edge.kind), ['imports']);
  const symbol = { filePath: 'chunk.rs', name: 'prevent_merge' };
  const inferred = await code({ operation: 'callers', symbol });
  assert.deepEqual(inferred.edges.map(edge => edge.evidenceGrade), ['heuristic-candidate']);
  assert.deepEqual(names(await code({ operation: 'tests', symbol })), []);
  assert.deepEqual(names(await code({ operation: 'tests', symbol: { name: 'connect' } })), ['checks']);
  const dead = await code({ operation: 'dead-code', filePath: 'link.rs' });
  assert.equal(dead.coverage.state, 'partial');
  assert.ok(dead.nodes.some(node => node.name === 'unused_candidate'));
  mcp.child.stdin.end();
  assert.deepEqual(await mcp.exited, [0, null]);
});

test('a server bound to a non-checkout stays silent on notifications and names the checkout in tool errors', { timeout: 30_000 }, async t => {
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
