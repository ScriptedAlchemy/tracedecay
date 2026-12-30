import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { test, type TestContext } from '@rstest/core';
import type { FileImpactResult, SourceResult, SurveyResult } from '../../../../sdks/typescript/src/standalone.d.ts';
import type { ProjectCodeQueryResult } from '../../src/core/projectCode.ts';
import { standaloneConversation } from '../../standalone.mjs';

// The real `standalone.mjs <checkout> --mcp` process: framing, notifications,
// tool dispatch to the native reader and checkout-bound errors.
const cli = resolve(import.meta.dirname, '../../standalone.mjs');
const declaration = 'export function greet() { return 1; }\n';
const caller = 'import { greet } from "./defs";\nexport function start() { return greet(); }\n';

async function scratch(t: TestContext) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'td-standalone-mcp-')));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: directory, TMPDIR: directory,
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const root = join(directory, 'repo');
  execFileSync('git', ['init', '-q', root], { env });
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src/defs.ts'), declaration);
  await writeFile(join(root, 'src/use.ts'), caller);
  return { directory, root, env };
}

type Tool = {
  name: string;
  annotations: { readOnlyHint: boolean };
  inputSchema: { required?: string[]; anyOf?: { properties: { operation: { const?: string; enum?: string[] } }; required: string[] }[] };
};
type Frame = {
  id: number;
  result: {
    protocolVersion: string;
    tools: Tool[];
    isError: boolean;
    content: { text: string }[];
    structuredContent: Partial<SurveyResult> & { reason?: string; recovery?: string };
  };
};
type CodeResult = typeof ProjectCodeQueryResult.Type;
type SourceAnswer = Extract<SourceResult, { state: 'source' }>;
type Failure = { checkoutPath: string; reason: string; diagnostic: { problem: string }; recovery: string };

function serve(t: TestContext, checkout: string, env: NodeJS.ProcessEnv, ...args: string[]) {
  const child = spawn(process.execPath, [cli, checkout, '--mcp', ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  t.onTestFinished(() => { child.kill('SIGKILL'); });
  const frames: Frame[] = [];
  const waiters: (() => void)[] = [];
  createInterface({ input: child.stdout }).on('line', line => {
    frames.push(JSON.parse(line));
    for (const waiter of waiters.splice(0)) waiter();
  });
  const send = (...messages: object[]) => child.stdin.write(messages.map(message => JSON.stringify(message) + '\n').join(''));
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  let closed = false;
  child.stdout.on('close', () => { closed = true; for (const waiter of waiters.splice(0)) waiter(); });
  const reply = async (id: number) => {
    for (;;) {
      const frame = frames.find(entry => entry.id === id);
      if (frame) return frame;
      if (closed) assert.fail(`the server exited before answering ${id}: ${stderr}`);
      await new Promise<void>(resolve => waiters.push(resolve));
    }
  };
  return { child, exited, frames, send, reply };
}

const initialize = { jsonrpc: '2.0', id: 1, method: 'initialize', params: {
  protocolVersion: '2025-11-25', capabilities: { roots: { listChanged: true } },
  clientInfo: { name: 'standalone-mcp-test', version: '0' } } };
const notification = (method: string) => ({ jsonrpc: '2.0', method });
const call = (id: number, name: string, args: object) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
function payload<Result = Failure>(frame: Frame): Result {
  const [content] = frame.result.content;
  assert.ok(content);
  return JSON.parse(content.text);
}

test('MCP returns the next survey page or a typed refusal after a working tree change', { timeout: 60_000 }, async t => {
  const { root, env } = await scratch(t);
  for (let i = 10; i < 24; i++) await writeFile(join(root, 'src', `page-${i}.ts`), '');
  const mcp = serve(t, root, env);
  mcp.send(initialize, notification('notifications/initialized'));
  const request = { directory: 'src', offset: 0, branches: false, search: 'page-' };
  const survey = async (id: number, input: object) => {
    mcp.send(call(id, 'tracedecay_survey', input));
    return (await mcp.reply(id)).result;
  };
  const whole = await survey(6, request);
  assert.equal(whole.isError, false);
  assert.equal(whole.structuredContent.entries?.length, 14, 'one call lists more than a map page');
  assert.equal(whole.structuredContent.next, null);
  const first = await survey(2, { ...request, limit: 12 });
  assert.equal(first.isError, false);
  assert.equal(first.structuredContent.next?.offset, 12);
  const input = { ...request, ...first.structuredContent.next };
  const second = await survey(3, input);
  assert.equal(second.isError, false);
  assert.deepEqual(second.structuredContent.entries?.map(row => row.path), ['src/page-22.ts', 'src/page-23.ts']);
  for (const response of [
    await survey(4, { ...request, offset: 12 }),
    await survey(7, { ...input, offset: 0 }),
  ]) {
    assert.equal(response.isError, true);
    assert.equal(response.structuredContent.reason, 'invalid-input');
    assert.match(response.structuredContent.recovery!, /Restart the survey at offset 0 without a continuation/);
  }

  await writeFile(join(root, 'src', 'page-00.ts'), '');
  const refused = await survey(5, input);
  assert.equal(refused.isError, true);
  assert.equal(refused.structuredContent.reason, 'stale');
  assert.match(refused.structuredContent.recovery!, /offset 0/);
  assert.equal(refused.structuredContent.entries, undefined);
  mcp.child.stdin.end();
  assert.deepEqual(await mcp.exited, [0, null]);
});

test('MCP history is opt-in and rechecks citations after redaction and checkout replacement', async t => {
  const { root, directory, env } = await scratch(t);
  const history = join(directory, 'history.sqlite');
  const session = { provider: 'local', sessionId: 'decisions' };
  const exchange = { ...session, runId: 'first' };
  const submit = (request: object): Promise<{ cursor: number; consentRevision: string; revision: string }> => {
    assert.ok(standaloneConversation);
    return standaloneConversation({ root, history, request }) as Promise<{ cursor: number; consentRevision: string; revision: string }>;
  };
  const { cursor, consentRevision } = await submit({ ...session, operation: 'capture-grant' });
  const messages = [{ id: 'question', role: 'user', text: 'Keep the greeting stable.' }];
  const { revision } = await submit({ ...exchange, operation: 'record', messages, cursor, consentRevision, revision: null });
  const recall = { ...session, operation: 'recall', query: 'greeting', target: 'messages' };
  const tool = 'tracedecay_history';
  const plain = serve(t, root, env);
  plain.send(initialize, notification('notifications/initialized'), call(2, tool, recall));
  assert.equal(payload(await plain.reply(2)).reason, 'unknown-tool');
  plain.child.stdin.end();
  assert.deepEqual(await plain.exited, [0, null]);

  const mcp = serve(t, root, env, '--history', history);
  mcp.send(initialize, notification('notifications/initialized'), { jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const listed = (await mcp.reply(2)).result.tools.find(entry => entry.name === tool);
  assert.equal(listed?.annotations.readOnlyHint, true);
  const query = async (id: number, request: object) => {
    mcp.send(call(id, tool, request));
    return payload<Failure & { hits: { revision: string; text?: string }[]; sources: { text: string }[] }>(await mcp.reply(id));
  };
  const redact = { ...exchange, operation: 'redact', revision };
  assert.equal((await query(3, redact)).reason, 'invalid-input');
  assert.equal((await query(4, { ...recall, history: 'elsewhere.db' })).reason, 'invalid-input');
  const { hits } = await query(5, recall);
  assert.equal(hits[0]?.revision, revision);
  assert.equal(hits[0]?.text, undefined);
  const expand = { ...exchange, revision, operation: 'expand', budget: 100 };
  assert.equal((await query(6, expand)).sources[0]?.text, messages[0]?.text);
  await submit(redact);
  assert.equal((await query(7, expand)).reason, 'stale');
  assert.equal((await query(8, recall)).reason, 'unavailable');
  await rename(root, join(directory, 'original'));
  execFileSync('git', ['init', '-q', root], { env });
  const replacement = await submit({ ...session, operation: 'capture-grant' });
  await submit({ ...exchange, operation: 'record', messages, revision: null,
    cursor: replacement.cursor, consentRevision: replacement.consentRevision });
  assert.equal((await query(9, recall)).reason, 'unavailable');
  mcp.child.stdin.end();
  assert.deepEqual(await mcp.exited, [0, null]);
});

test('the MCP server advertises full schemas before first calls and keeps the catalog stable', { timeout: 60_000 }, async t => {
  const { root, env } = await scratch(t);
  const mcp = serve(t, root, env);
  mcp.send(initialize, notification('notifications/initialized'),
    notification('notifications/roots/list_changed'), notification('notifications/unknown'),
    { jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.equal((await mcp.reply(1)).result.protocolVersion, '2025-11-25');
  const catalog = (await mcp.reply(2)).result;
  assert.deepEqual(catalog.tools.map(tool => tool.name).sort(),
    ['tracedecay_code_source', 'tracedecay_file_impact', 'tracedecay_project_code', 'tracedecay_survey']);
  const sourceSchema = catalog.tools.find(tool => tool.name === 'tracedecay_code_source')?.inputSchema;
  assert.ok(sourceSchema?.required?.includes('symbol'));
  const projectSchema = catalog.tools.find(tool => tool.name === 'tracedecay_project_code')?.inputSchema;
  const impactSchema = projectSchema?.anyOf?.find(branch => branch.properties.operation.const === 'impact' || branch.properties.operation.enum?.includes('impact'));
  assert.deepEqual(impactSchema?.required, ['operation', 'symbol']);

  const malformed = { operation: 'impact' };
  mcp.send(call(6, 'tracedecay_project_code', malformed));
  const invalid = await mcp.reply(6);
  assert.equal(invalid.result.isError, true);
  assert.partialDeepStrictEqual(payload(invalid), { input: malformed, reason: 'invalid-input' });
  mcp.send(call(7, 'tracedecay_impact', { symbol: { name: 'greet' } }));
  const retired = await mcp.reply(7);
  assert.equal(retired.result.isError, true);
  assert.equal(payload(retired).reason, 'unknown-tool');

  mcp.send(call(3, 'tracedecay_code_source', { symbol: { name: 'greet', filePath: 'src/defs.ts' } }),
    call(4, 'tracedecay_project_code', { operation: 'impact', symbol: { name: 'greet', filePath: 'src/defs.ts' } }),
    call(5, 'tracedecay_file_impact', { path: 'src/defs.ts', symbol: 'greet' }));
  const source = await mcp.reply(3);
  assert.equal(source.result.isError, false);
  assert.equal(payload<SourceAnswer>(source).text, declaration);
  const impact = payload<CodeResult>(await mcp.reply(4));
  // Node-depth impact follows the import as well as the call.
  assert.deepEqual(impact.nodes.map(node => node.name).sort(), ['greet', 'start', 'use.ts']);
  const file = payload<FileImpactResult>(await mcp.reply(5));
  assert.equal(file.analysis.state, 'ready');
  assert.deepEqual(file.analysis.callers.map(entry => entry.name), ['start']);

  mcp.send({ jsonrpc: '2.0', id: 8, method: 'tools/list' });
  assert.deepEqual((await mcp.reply(8)).result, catalog);
  mcp.child.stdin.end();
  assert.deepEqual(await mcp.exited, [0, null]);
  assert.deepEqual(mcp.frames.map(frame => frame.id).sort(), [1, 2, 3, 4, 5, 6, 7, 8]);
});

test('MCP reads a saved decision and reports a changed citation after an edit', async t => {
  const { directory, root, env } = await scratch(t);
  const history = join(directory, 'history.sqlite');
  const target = { path: 'src/defs.ts', symbol: 'greet' };
  const note = 'Keep the return value stable.';
  const saved = JSON.parse(execFileSync(process.execPath,
    [cli, root, target.path, target.symbol, '--history', history, '--remember', note], { env, encoding: 'utf8' }));
  const mcp = serve(t, root, env, '--history', history);
  mcp.send(initialize, notification('notifications/initialized'), call(2, 'tracedecay_file_impact', target));
  const read = payload<FileImpactResult>(await mcp.reply(2));
  assert.deepEqual(read.decisions, saved.decisions);
  assert.equal(read.decisions[0]?.source, 'matching');
  const tool = 'tracedecay_decisions';
  mcp.send(call(4, tool, { operation: 'recall', query: 'return value stable' }),
    call(5, tool, { operation: 'retract', path: target.path, revision: 1 }));
  assert.equal(payload<FileImpactResult>(await mcp.reply(4)).decisions[0]?.note, note);
  assert.equal(payload(await mcp.reply(5)).reason, 'invalid-input');
  await writeFile(join(root, target.path), declaration.replace('1', '2'));
  mcp.send(call(3, 'tracedecay_file_impact', target));
  const changed = payload<FileImpactResult>(await mcp.reply(3));
  assert.deepEqual(changed.decisions, [{ ...saved.decisions[0], source: 'changed' }]);
  assert.equal(changed.projectRevision, saved.projectRevision);
  mcp.send(call(6, tool, { operation: 'context', path: target.path }));
  assert.equal(payload<FileImpactResult>(await mcp.reply(6)).decisions[0]?.source, 'changed');
  mcp.child.stdin.end();
  assert.deepEqual(await mcp.exited, [0, null]);
});

test('MCP reuses the native reader, observes a saved edit and refuses a replacement checkout', { timeout: 60_000 }, async t => {
  const { root, env, directory } = await scratch(t);
  const mcp = serve(t, root, env);
  mcp.send(initialize, notification('notifications/initialized'));
  await mcp.reply(1);
  const symbol = { name: 'greet', filePath: 'src/defs.ts' };
  type Answers = { tracedecay_project_code: CodeResult; tracedecay_file_impact: FileImpactResult; tracedecay_code_source: SourceAnswer };
  const ask = async <Name extends keyof Answers>(id: number, name: Name, input: object) => {
    mcp.send(call(id, name, input));
    const frame = await mcp.reply(id);
    assert.equal(frame.result.isError, false, JSON.stringify(frame));
    return payload<Answers[Name]>(frame);
  };
  const project = 'tracedecay_project_code';
  const code = await ask(2, project, { operation: 'callers', symbol });
  const file = await ask(3, 'tracedecay_file_impact', { path: symbol.filePath, symbol: symbol.name });
  assert.equal(file.analysis.state, 'ready');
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

test('MCP keeps answering in JSON unless its registration or a request asks for text', { timeout: 60_000 }, async t => {
  const { root, env } = await scratch(t);
  await writeFile(join(root, 'chunk.rs'), 'pub struct Chunk;\nimpl Chunk {\n  pub fn prevent_merge(&mut self) {}\n}\n');
  await writeFile(join(root, 'link.rs'), 'pub fn connect(new_chunk: &mut Chunk) { new_chunk.prevent_merge(); }\n');
  const mcp = serve(t, root, { ...env, TRACEDECAY_MCP_ANSWERS: 'text' });
  mcp.send(initialize, notification('notifications/initialized'));
  await mcp.reply(1);
  let id = 1;
  const ask = async (args: object) => {
    mcp.send(call(++id, 'tracedecay_project_code', args));
    const { result } = await mcp.reply(id);
    assert.equal(result.isError, false, JSON.stringify(result));
    assert.equal(result.content.length, 1);
    return result;
  };
  const callers = { operation: 'callers', symbol: { name: 'greet', filePath: 'src/defs.ts' } };
  const text = await ask(callers);
  // Claude Code shows a model the structured part of an answer in place of its text.
  assert.equal(text.structuredContent, undefined);
  const [answer] = text.content;
  assert.match(answer!.text, /^callers, selection matched\nsrc\/defs\.ts:1-1 function greet, exported/);
  assert.match(answer!.text, /\nsrc\/use\.ts\n  \d+-\d+ function start, exported: calls greet at \d+\n/);
  assert.doesNotMatch(answer!.text, /[0-9a-f]{40}/);
  const full = await ask({ ...callers, format: 'json' });
  assert.deepEqual(JSON.parse(full.content[0]!.text), full.structuredContent);
  const { coverage, edges, nodes } = JSON.parse(full.content[0]!.text) as CodeResult;
  assert.ok(edges.length && nodes.every(node => /[0-9a-f]{64}/.test(node.id)));
  for (const limitation of coverage.limitations) assert.ok(answer!.text.includes('\n- ' + limitation));
  const guessed = await ask({ operation: 'callers', symbol: { name: 'prevent_merge', filePath: 'chunk.rs' } });
  assert.match(guessed.content[0]!.text, /connect, exported: calls prevent_merge.* \(heuristic, by name only\) at 1/);
  // A program that knows nothing of the choice starts the server as it always did.
  const plain = serve(t, root, env);
  plain.send(initialize, notification('notifications/initialized'), call(2, 'tracedecay_project_code', callers),
    call(3, 'tracedecay_project_code', { ...callers, format: 'text' }));
  const withoutTime = (result: { content: { text: string }[]; structuredContent: unknown }) => {
    assert.deepEqual(JSON.parse(result.content[0]!.text), result.structuredContent);
    const { index: _index, stats: _stats, ...rest } = result.structuredContent as CodeResult;
    return rest;
  };
  assert.deepEqual(withoutTime((await plain.reply(2)).result), withoutTime(full));
  assert.equal((await plain.reply(3)).result.structuredContent, undefined);
  plain.child.stdin.end();
  assert.deepEqual(await plain.exited, [0, null]);
  // A report on the index has nothing to shorten.
  assert.ok((await ask({ operation: 'status' })).structuredContent);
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
  const code = async (args: object) => {
    mcp.send(call(++id, 'tracedecay_project_code', args));
    const response = await mcp.reply(id);
    assert.equal(response.result.isError, false, JSON.stringify(response));
    return payload<CodeResult>(response);
  };
  const names = ({ nodes, symbolGroups }: CodeResult) =>
    symbolGroups?.[0]?.tests.map(id => nodes.find(node => node.id === id)?.name);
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
