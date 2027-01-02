import assert from 'node:assert/strict';
import { execFileSync, type ChildProcess } from 'node:child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { test, type TestContext } from '@rstest/core';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { DeadlineExceeded } from '../../src/core/deadline.ts';
import { makeMcpSurface, serveMcpStdio } from '../../src/core/mcpSurface.ts';

type RequestId = string | number;
const request = <Params>(id: RequestId, method: string, params?: Params) => ({ jsonrpc: '2.0', id, method, params });
const notification = (method: string, params?: unknown) => ({ jsonrpc: '2.0', method, params });
const initialize = request(1, 'initialize', {
  protocolVersion: '2025-11-25', capabilities: { roots: { listChanged: true } },
  clientInfo: { name: 'fixture', version: '1' },
});
const initialized = notification('notifications/initialized');
const call = (id: RequestId, name: string, args?: unknown) => request(id, 'tools/call', { name, arguments: args });
const source = 'tracedecay_code_source';
const projectCode = 'tracedecay_project_code';
const fileImpact = 'tracedecay_file_impact';
const survey = 'tracedecay_survey';
const symbol = { name: 'greet', filePath: 'src/a.ts', line: 1 };
const recovery = 'Start the server in the intended checkout: standalone.ts <checkout> --mcp';

async function fixture(t: TestContext, git = true) {
  const root = await mkdtemp(join(tmpdir(), 'tracedecay-mcp-'));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  if (git) execFileSync('git', ['init', '-q', root], {
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
  return root;
}

type Queries = Parameters<typeof makeMcpSurface>[0]['queries'];
type Tool = {
  name: string;
  description: string;
  annotations: { readOnlyHint: boolean };
  inputSchema: { type: string; properties: { operation: { enum: string[]; description: string } }; required: string[] };
};
type Reply = {
  protocolVersion?: string;
  tools: Tool[];
  isError: boolean;
  content: [{ text: string }];
  structuredContent: { checkoutPath: string; input: unknown; reason: string; recovery: string; detail: string;
    stage?: string; diagnostic: { problem?: string; ref?: string } };
};
type Frame = { id: RequestId; jsonrpc: string; result?: Reply; error?: { code: number } };

function session(t: TestContext, checkoutPath: string, overrides: Partial<Queries> = {}) {
  const seen: { method: string; input: unknown }[] = [];
  const query = (method: string) => (input: unknown) => Effect.sync(() => {
    seen.push({ method, input });
    return { method, input };
  });
  const queries = {
    source: query('source'), projectCode: query('projectCode'),
    fileImpact: query('fileImpact'), survey: query('survey'), ...overrides,
  };
  const input = new PassThrough();
  const frames: Frame[] = [];
  const output = new Writable({ write(chunk, _encoding, done) {
    frames.push(JSON.parse(chunk.toString()));
    done();
  } });
  const controller = new AbortController();
  const served = Effect.runPromise(serveMcpStdio(makeMcpSurface({ checkoutPath, queries }), { input, output }), {
    signal: controller.signal,
  });
  t.onTestFinished(async () => {
    input.destroy();
    controller.abort();
    await served.catch(() => {});
  });
  return {
    seen, frames,
    send: (...messages: unknown[]) => input.write(messages.map(message => JSON.stringify(message) + '\n').join('')),
    async end() { input.end(); await served; },
  };
}

function result(frames: readonly Frame[], id: RequestId) {
  const matching = frames.filter(frame => frame.id === id);
  assert.equal(matching.length, 1, JSON.stringify(frames));
  const [frame] = matching;
  assert.ok(frame);
  assert.equal(frame.jsonrpc, '2.0');
  assert.ok(frame.result, JSON.stringify(matching));
  return frame.result;
}

test('lists four read-only tools and dispatches their distinct operations', { timeout: 5000 }, async t => {
  const mcp = session(t, await fixture(t));
  const requests = [
    [source, { symbol }, 'source', { symbol, maxBytes: 16384 }],
    [projectCode, { operation: 'impact', symbol, depth: 4 }, 'projectCode'],
    [projectCode, { operation: 'tests', symbol }, 'projectCode'],
    [fileImpact, { path: 'src/a.ts', symbol: 'greet' }, 'fileImpact'],
    [survey, { directory: '', offset: 0, branches: false }, 'survey', { limit: 200, directory: '', offset: 0, branches: false }],
    [survey, { directory: '', offset: 0, branches: false, limit: 5 }, 'survey'],
    [survey, { directory: '', offset: 0, branches: true }, 'survey'],
  ] as const;
  mcp.send(initialize, initialized, request('catalog', 'tools/list'),
    ...requests.map(([name, args], i) => call(i + 10, name, args)));
  await mcp.end();
  assert.equal(result(mcp.frames, 1).protocolVersion, '2025-11-25');
  const { tools } = result(mcp.frames, 'catalog');
  assert.deepEqual(tools.map(tool => tool.name).sort(), [source, projectCode, fileImpact, survey].sort());
  assert.ok(tools.every(tool => tool.inputSchema.type === 'object' && tool.annotations.readOnlyHint));
  assert.match(tools.find(tool => tool.name === fileImpact)?.description ?? '', /not node-depth impact/);
  requests.forEach(([, args, method, decoded], i) => {
    const reply = result(mcp.frames, i + 10);
    assert.equal(reply.isError, false);
    assert.deepEqual(reply.structuredContent, { method, input: decoded ?? args });
    assert.deepEqual(JSON.parse(reply.content[0].text), reply.structuredContent);
  });
  assert.equal(mcp.seen.length, requests.length);
  assert.equal(mcp.frames.length, requests.length + 2);
});

test('tools/list publishes the path, recall, range and survey rules used by tool calls', async t => {
  const decisions = 'tracedecay_decisions';
  const history = 'tracedecay_history';
  const mcp = session(t, await fixture(t), { history: Effect.succeed, decisions: Effect.succeed });
  const recall = { operation: 'recall', query: '決定' };
  const conversation = { provider: 'local', sessionId: 'review', operation: 'recall' };
  mcp.send(initialize, initialized, request('catalog', 'tools/list'),
    call(2, decisions, recall), call(3, decisions, recall),
    call(4, decisions, { ...recall, query: '?!' }),
    call(5, history, { ...conversation, query: '  ' }),
    call(6, history, { ...conversation, query: '?!' }), call(7, history, conversation), call(8, decisions, { operation: 'context' }));
  await mcp.end();
  const { tools } = result(mcp.frames, 'catalog');
  const object = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown));
  function input(name: string, operation?: string) {
    const schema = tools.find(tool => tool.name === name)?.inputSchema;
    assert.ok(schema, name);
    if (operation) assert.ok(schema.properties.operation.enum.includes(operation), operation);
    return object(schema);
  }
  const property = (schema: unknown, key: string) => object(object(object(schema).properties)[key]);
  const pattern = (schema: unknown) => new RegExp(Schema.decodeUnknownSync(Schema.String)(object(schema).pattern), 'u');
  const affected = input(projectCode, 'affected');
  for (const field of [
    property(property(input(source), 'symbol'), 'filePath'), property(affected, 'filePath'),
    property(input(fileImpact), 'path'), property(input(decisions, 'context'), 'path'), property(input(survey), 'locate'),
  ]) {
    const valid = pattern(field);
    for (const path of ['.', 'src/..', 'src//a', 'src/.GiT/config', 'src\\a', '/src', 'src/', 'C:/src']) assert.doesNotMatch(path, valid);
    assert.match('src/.github/日本語.ts', valid);
  }
  const range = object(property(affected, 'lineRanges').items);
  assert.match(String(range.description), /start line must be less than or equal to the end line/);
  const page = input(survey);
  const cursor = pattern(property(page, 'continuation'));
  assert.match('a'.repeat(64), cursor);
  for (const invalid of ['', 'a', 'G'.repeat(64)]) assert.doesNotMatch(invalid, cursor);
  assert.deepEqual(page.required, ['directory', 'offset', 'branches']);
  const decisionText = property(input(decisions, 'recall'), 'query');
  const historyText = property(input(history, 'recall'), 'query');
  for (const field of [decisionText, historyText]) {
    assert.equal(field.minLength, 1);
    assert.doesNotMatch('  ', pattern(field));
    assert.match(recall.query, pattern(field));
  }
  assert.doesNotMatch('?!', pattern(decisionText));
  assert.match('?!', pattern(historyText));
  for (const id of [2, 3, 6]) assert.equal(result(mcp.frames, id).isError, false);
  for (const id of [4, 5]) assert.equal(result(mcp.frames, id).structuredContent.reason, 'invalid-input');
  // A refusal names what the requested operation lacks, and nothing that only another operation takes.
  for (const [id, missing, unrelated] of [[7, /"query"/, /revision|budget/], [8, /"path"/, /query/]] as const) {
    const { reason, detail } = result(mcp.frames, id).structuredContent;
    assert.equal(reason, 'invalid-input');
    assert.match(detail, missing);
    assert.doesNotMatch(detail, unrelated);
  }
});

test('each MCP history read checks checkout ownership with one Git process', async t => {
  const root = await fixture(t);
  const mcp = session(t, root, { history: input => Effect.succeed({ sessionId: input.sessionId }) });
  const launches: string[][] = [];
  const observe = (message: unknown) => {
    const { process: child } = message as { process: ChildProcess };
    child.once('spawn', () => {
      if (/^git(\.exe)?$/i.test(basename(child.spawnfile))) launches.push(child.spawnargs);
    });
  };
  subscribe('child_process', observe);
  t.onTestFinished(() => { unsubscribe('child_process', observe); });
  const lookup = (id: number) => call(id, 'tracedecay_history', { operation: 'handoff', provider: 'codex', sessionId: 'active' });
  mcp.send(initialize, initialized, lookup(2), lookup(3));
  await mcp.end();
  for (const id of [2, 3]) assert.deepEqual(result(mcp.frames, id).structuredContent, { sessionId: 'active' });
  assert.equal(launches.length, 2);
  assert.ok(launches.every(args => args.includes('--git-common-dir') && args.includes('--show-toplevel')));
});

test('graph arguments describe and validate only the requested operation', async t => {
  const mcp = session(t, await fixture(t));
  mcp.send(initialize, initialized, request('catalog', 'tools/list'),
    call(2, projectCode, { operation: 'search', text: 'x', limit: 201 }),
    call(3, projectCode, { operation: 'symbols' }),
    call(4, projectCode, { operation: 'affected', filePath: 'src/a.ts', lineRanges: [{ start: 4, end: 2 }] }),
    call(5, projectCode, { operation: 'dead-code', filePath: 'src/a.ts', depth: 2 }),
    call(6, projectCode, { operation: 'symbols', filePath: '../outside' }));
  await mcp.end();
  const schema = result(mcp.frames, 'catalog').tools.find(tool => tool.name === projectCode)?.inputSchema;
  assert.ok(schema);
  assert.deepEqual(schema.required, ['operation']);
  assert.match(schema.properties.operation.description, /; symbols: name \[filePath, limit\] or filePath \[name, limit\];/);
  const detail = (id: number) => result(mcp.frames, id).structuredContent.detail;
  assert.match(detail(2), /limit/);
  assert.doesNotMatch(detail(2), /"text"/);
  assert.match(detail(3), /name or filePath/);
  assert.match(detail(4), /start line/);
  assert.match(detail(5), /depth/);
  assert.doesNotMatch(detail(5), /"filePath"/);
  assert.match(detail(6), /checkout-relative/);
  assert.deepEqual(mcp.seen, []);
});

test('notifications emit no frames in a healthy checkout', { timeout: 5000 }, async t => {
  const mcp = session(t, await fixture(t));
  mcp.send(initialize, initialized, notification('notifications/roots/list_changed'),
    notification('notifications/unknown'), notification('tools/call', { name: source, arguments: { symbol } }),
    request('ping', 'ping'));
  await mcp.end();
  assert.deepEqual(mcp.frames.map(frame => frame.id).sort(), [1, 'ping']);
  assert.deepEqual(result(mcp.frames, 'ping'), {});
  assert.deepEqual(mcp.seen, []);
});

test('invalid checkouts leave notifications silent and refuse each tool request', { timeout: 5000 }, async t => {
  const directory = await fixture(t, false);
  const file = join(directory, 'file');
  await writeFile(file, '');
  const invalidCheckouts = [[join(directory, 'missing'), 'missing'], [file, 'not-directory'], [directory, 'not-git']] as const;
  for (const [checkoutPath, problem] of invalidCheckouts) {
    const mcp = session(t, checkoutPath);
    mcp.send(initialized, notification('notifications/roots/list_changed'), notification('notifications/unknown'),
      initialize, initialized, notification('notifications/roots/list_changed'), notification('notifications/unknown'),
      call('bad', source, { symbol }));
    await mcp.end();
    assert.deepEqual(mcp.frames.map(frame => frame.id).sort(), [1, 'bad']);
    const reply = result(mcp.frames, 'bad');
    assert.equal(reply.isError, true);
    const data = reply.structuredContent;
    assert.deepEqual(JSON.parse(reply.content[0].text), data);
    assert.equal(data.checkoutPath, checkoutPath);
    assert.deepEqual(data.input, { symbol });
    assert.equal(data.reason, 'invalid-input');
    assert.equal(data.diagnostic.problem, problem);
    assert.equal(data.recovery, recovery);
    assert.deepEqual(mcp.seen, []);
  }
});

test('tool failures retain the input, reason, recovery and typed evidence', { timeout: 5000 }, async t => {
  const checkoutPath = await fixture(t);
  const args = { symbol };
  const queries = {
    source: () => Effect.succeed({ state: 'not-found', checkoutPath }),
    projectCode: () => Effect.fail(new DeadlineExceeded({ stage: 'index', budgetMs: 10, elapsedMs: 11 })),
    fileImpact: () => Effect.fail({ reason: 'unavailable', diagnostic: { ref: 'missing-ref' } }),
    survey: () => Effect.die(new Error('private details')),
  };
  const mcp = session(t, checkoutPath, queries);
  const badDepth = { operation: 'impact', symbol, depth: 9 };
  const fileArgs = { path: 'src/a.ts' };
  const surveyArgs = { directory: '', offset: 0, branches: false };
  mcp.send(initialize, initialized, call(2, source, args), call(3, projectCode, { operation: 'tests', symbol }),
    call(4, projectCode, badDepth), call(5, 'unknown', args), call(6, fileImpact, fileArgs), call(7, survey, surveyArgs));
  await mcp.end();
  const expected = [
    [2, args, 'not-found'],
    [3, { operation: 'tests', symbol }, 'deadline-exceeded'],
    [4, badDepth, 'invalid-input'],
    [5, { name: 'unknown', arguments: args }, 'unknown-tool'],
    [6, fileArgs, 'unavailable'],
    [7, surveyArgs, 'internal-error'],
  ] as const;
  for (const [id, input, reason] of expected) {
    const reply = result(mcp.frames, id);
    assert.equal(reply.isError, true);
    assert.deepEqual(JSON.parse(reply.content[0].text), reply.structuredContent);
    const data = reply.structuredContent;
    assert.equal(data.checkoutPath, checkoutPath);
    assert.deepEqual(data.input, input);
    assert.equal(data.reason, reason);
    assert.notEqual(data.recovery, recovery);
    assert.ok(data.recovery.length > 0);
  }
  assert.match(result(mcp.frames, 2).structuredContent.recovery, /search/);
  assert.match(result(mcp.frames, 3).structuredContent.recovery, /deadline-ms/);
  assert.match(result(mcp.frames, 4).structuredContent.recovery, /input schema/);
  assert.match(result(mcp.frames, 5).structuredContent.recovery, /tracedecay_project_code/);
  assert.equal(result(mcp.frames, 3).structuredContent.stage, 'index');
  assert.equal(result(mcp.frames, 6).structuredContent.diagnostic.ref, 'missing-ref');
  assert.ok(!JSON.stringify(mcp.frames).includes('private details'));
  assert.equal(mcp.frames.length, expected.length + 1);
});

test('cancellation interrupts an in-flight tool without a reply and leaves the session usable', { timeout: 5000 }, async t => {
  const { promise: started, resolve: start } = Promise.withResolvers<void>();
  const { promise: interrupted, resolve: interrupt } = Promise.withResolvers<void>();
  const mcp = session(t, await fixture(t), { source: () => Effect.sync(start).pipe(
    Effect.andThen(Effect.never), Effect.onInterrupt(() => Effect.sync(interrupt)),
  ) });
  mcp.send(initialize, initialized, call('slow', source, { symbol }));
  await started;
  mcp.send(notification('notifications/cancelled', { requestId: 'slow' }));
  await interrupted;
  mcp.send(request(2, 'ping'));
  await mcp.end();
  assert.deepEqual(mcp.frames.map(frame => frame.id).sort(), [1, 2]);
  assert.deepEqual(result(mcp.frames, 2), {});
});

test('drains requests from the benchmark client protocol before closing', { timeout: 5000 }, async t => {
  const mcp = session(t, await fixture(t));
  mcp.send({ ...initialize, params: { ...initialize.params, protocolVersion: '2025-03-26' } }, initialized,
    call(2, source, { symbol }));
  await mcp.end();
  assert.equal(result(mcp.frames, 1).protocolVersion, '2025-03-26');
  assert.equal(result(mcp.frames, 2).isError, false);
  assert.equal(JSON.parse(result(mcp.frames, 2).content[0].text).method, 'source');
  assert.equal(mcp.frames.length, 2);
});

test('unknown requests get one error and an empty input closes cleanly', { timeout: 5000 }, async t => {
  const checkoutPath = await fixture(t);
  const mcp = session(t, checkoutPath);
  mcp.send(initialize, initialized, request('unknown', 'notifications/unknown'));
  await mcp.end();
  assert.equal(mcp.frames.length, 2);
  assert.equal(mcp.frames.find(frame => frame.id === 'unknown')?.error?.code, -32601);
  const empty = session(t, checkoutPath);
  await empty.end();
  assert.deepEqual(empty.frames, []);
});
