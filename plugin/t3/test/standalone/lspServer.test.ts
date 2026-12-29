import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { test, type TestContext } from '@rstest/core';
import { pathToFileURL } from 'node:url';
import * as Effect from 'effect/Effect';
import * as Stream from 'effect/Stream';
import { InvocationDeadline, layerInvocationDeadline } from '../../src/core/deadline.ts';
import { LspHeaderError, maxLspFrameBytes, readLspFrames, serveLspStdio, type WithQueries } from '../../src/core/lsp.ts';
import { documentPath, wordAt, type OpenDocument, type LspQueries } from '../../src/core/lspFeatures.ts';
import { openEditorSources } from '../../src/core/lspSource.ts';
import { checkoutIdentity } from '../../src/core/standaloneIdentity.ts';
import { FrameReadError } from '../../src/core/stdioFrames.ts';
import { frame, lspClient } from '../lspClient.mjs';

// The LSP protocol layer with controlled queries: framing, lifecycle,
// notification silence, cancellation and deadlines. Native answers are in
// lspNative.test.ts.

const unexpected = () => Effect.die(new Error('unexpected'));
const unavailableQueries = { projectCode: unexpected, source: unexpected, sourceRange: unexpected };
type CodeAnswer = Extract<Effect.Success<ReturnType<LspQueries['projectCode']>>, { nodes: unknown }>;
const emptyOutline = (root: string, digest: string): CodeAnswer => ({
  operation: 'symbols', checkoutPath: root, matches: [], nodes: [], edges: [], files: [],
  unresolvedReferences: [], selection: { state: 'not-required', candidates: [] },
  sourceDigests: [{ path: 'src/a.ts', verified: true, digest }],
  stats: null,
  coverage: {
    state: 'partial', catalogRevision: 'fixture', relationSemantics: 'static-candidates', columnEncoding: 'utf16-code-units',
    languages: [], filesListed: 1, filesIndexed: 1, filesSkipped: 0, filesUnsupported: 0, filesFailed: 0,
    pendingReferences: 0, resultLimitReached: false, limitations: [],
  },
  index: { state: 'partial', indexedCommit: null, headCommit: null, generation: 1, indexedAt: null, changedFiles: 0, changedPaths: [] },
});

const gitEnv = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };

async function checkout(t: TestContext) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'td-lsp-server-')));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const root = join(directory, 'repo');
  execFileSync('git', ['init', '-q', root], { env: gitEnv });
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src/a.ts'), 'export const a = 1;\n');
  return { directory, root };
}

// Runs the server in this process. `withQueries` defaults to one that fails
// the test if any request reaches the reader.
function serve(t: TestContext, root: string, withQueries: WithQueries = () => Effect.die(new Error('no request should reach the reader'))) {
  const input = new PassThrough();
  const output = new PassThrough();
  const client = lspClient(input, output);
  const done = Effect.runPromise(serveLspStdio({ checkoutPath: root, withQueries }, { input, output }));
  t.onTestFinished(() => { input.destroy(); });
  return { ...client, input, output, done };
}

const initialize = (root: string) => ({ rootUri: pathToFileURL(root).href, capabilities: {} });
const position = (uri: string, line = 0, character = 13) => ({ textDocument: { uri }, position: { line, character } });

async function repliesBeforeInitialize(chunks: Buffer[]) {
  const input = Readable.from(chunks);
  const output = new PassThrough();
  const { frames } = lspClient(input, output);
  const code = await Effect.runPromise(serveLspStdio(
    { checkoutPath: '/', withQueries: () => Effect.die(new Error('unexpected query')) },
    { input, output },
  ));
  assert.equal(code, 1);
  return frames.map(({ id, error }) => [id, error.code, error.data]);
}

test('a malformed header cannot discard a complete request in the same read', async () => {
  const request = frame({ jsonrpc: '2.0', id: 1, method: 'x' });
  const badHeader = Buffer.from('Content-Length: nope\r\n\r\n');
  for (const chunks of [[request, badHeader], [Buffer.concat([request, badHeader])]]) {
    assert.deepEqual(await repliesBeforeInitialize(chunks), [
      [1, -32002, undefined], [null, -32700, { reason: 'header', detail: 'content-length' }],
    ]);
  }
});

test('raw CR and LF inside JSON strings give a parse error and leave the next frame intact', async () => {
  for (const control of ['\n', '\r']) {
    const invalid = frame(`{"jsonrpc":"2.0","id":1,"method":"a${control}b"}`);
    const escaped = frame({ jsonrpc: '2.0', id: 2, method: `a${control}b` });
    for (const chunks of [[invalid.subarray(0, -4), invalid.subarray(-4), escaped], [Buffer.concat([invalid, escaped])]]) {
      assert.deepEqual(await repliesBeforeInitialize(chunks), [
        [null, -32700, { reason: 'parse' }], [2, -32002, undefined],
      ]);
    }
  }
});

const read = (chunks: Buffer[]) => Effect.runPromise(Stream.runCollect(readLspFrames(Readable.from(chunks))));

test('Content-Length frames reach the JSON-RPC reader whole, whatever the chunking', async () => {
  // Header names are case-insensitive, a UTF-8 charset is accepted, and the
  // body may hold raw newlines as JSON whitespace.
  const bytes = Buffer.concat([
    Buffer.from('content-length: ' + Buffer.byteLength('{\n "jsonrpc":"2.0",\r\n"id":1,"method":"x","params":{"text":"é😀\\nline"}}') +
      '\r\nContent-Type: application/vscode-jsonrpc; charset=utf-8\r\n\r\n'),
    Buffer.from('{\n "jsonrpc":"2.0",\r\n"id":1,"method":"x","params":{"text":"é😀\\nline"}}'),
    frame({ jsonrpc: '2.0', method: 'n' }),
  ]);
  for (const size of [1, 2, 3, 7, bytes.length]) {
    const chunks = [];
    for (let offset = 0; offset < bytes.length; offset += size) chunks.push(bytes.subarray(offset, offset + size));
    assert.deepEqual(await read(chunks), [
      { kind: 'request', id: 1, method: 'x', params: { text: 'é😀\nline' } },
      { kind: 'notification', method: 'n', params: undefined },
    ], `chunk size ${size}`);
  }
});

test('a malformed header stops framing with a typed error', async () => {
  for (const header of ['Content-Length: 1x\r\n\r\n', 'X: 1\r\n\r\n', 'Content-Length: 2\r\nContent-Length: 2\r\n\r\n',
    'Content-Length: 2\r\nContent-Type: a; charset=latin1\r\n\r\n', 'no colon\r\n\r\n']) {
    await assert.rejects(read([Buffer.from(header + '{}')]),
      error => error instanceof FrameReadError && error.cause instanceof LspHeaderError, header);
  }
});

test('a truncated body and invalid UTF-8 are each reported once', async () => {
  const invalid = { kind: 'invalid', reason: 'parse', id: null };
  assert.deepEqual(await read([
    Buffer.from('Content-Length: 3\r\n\r\n"'), Buffer.from([0xff, 0x22]),
    Buffer.from('Content-Length: 10\r\n\r\n{}'),
  ]), [invalid, invalid]);
});

test('interrupting a pending frame read immediately releases its input', async () => {
  const started = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<IteratorResult<Uint8Array>>();
  const controller = new AbortController();
  let returned = false;
  const input = {
    [Symbol.asyncIterator]() { return this; },
    next() { started.resolve(); return pending.promise; },
    async return() {
      returned = true;
      pending.resolve({ done: true, value: undefined });
      return { done: true as const, value: undefined };
    },
  };
  const done = Effect.runPromiseExit(Stream.runDrain(readLspFrames(input)), { signal: controller.signal });
  await started.promise;
  controller.abort();
  await done;
  assert.equal(returned, true);
});

test('lifecycle: no answers before initialize, silent notifications, shutdown then exit 0', async t => {
  const { root } = await checkout(t);
  const lsp = serve(t, root);
  // Notifications before initialize, including document changes and
  // cancellation of an unknown request, are silent.
  lsp.notify('textDocument/didOpen', { textDocument: { uri: 'file:///x', text: 'x' } });
  lsp.notify('$/cancelRequest', { id: 77 });
  lsp.notify('$/setTrace', { value: 'off' });
  const early = await lsp.request('textDocument/definition', position(pathToFileURL(join(root, 'src/a.ts')).href));
  assert.equal(early.error.code, -32002);

  const init = await lsp.request('initialize', initialize(root));
  assert.equal(init.result.capabilities.positionEncoding, 'utf-16');
  assert.deepEqual(init.result.capabilities.textDocumentSync, { openClose: true, change: 1, save: { includeText: false } });
  assert.equal((await lsp.request('initialize', initialize(root))).error.code, -32600);
  lsp.notify('initialized', {});
  lsp.notify('workspace/didChangeConfiguration', { settings: {} });
  lsp.notify('textDocument/didOpen', { bad: true });
  lsp.notify('$/cancelRequest', { id: 'unknown' });
  lsp.notify('$/progress', { token: 1, value: {} });
  // A response from the client is never answered.
  lsp.write({ jsonrpc: '2.0', id: 5, result: null });
  assert.equal((await lsp.request('textDocument/formatting', {})).error.code, -32601);
  assert.equal((await lsp.request('textDocument/definition', { textDocument: {} })).error.code, -32602);

  assert.deepEqual((await lsp.request('shutdown')).result, null);
  assert.equal((await lsp.request('textDocument/hover', position('file:///x'))).error.code, -32600);
  lsp.notify('exit');
  assert.equal(await lsp.done, 0);
  // Every frame answers one of the seven requests.
  assert.equal(lsp.frames.length, 7);
  assert.ok(lsp.frames.every(entry => typeof entry.id === 'number'));
});

test('exit without shutdown, and end of input, return 1', async t => {
  const { root } = await checkout(t);
  const first = serve(t, root);
  await first.request('initialize', initialize(root));
  first.notify('exit');
  assert.equal(await first.done, 1);

  const second = serve(t, root);
  await second.request('initialize', initialize(root));
  second.input.end();
  assert.equal(await second.done, 1);
  assert.equal(second.frames.length, 1);
});

test('invalid frames are answered with JSON-RPC errors, and a bad header ends the session', async t => {
  const { root } = await checkout(t);
  const lsp = serve(t, root);
  await lsp.request('initialize', initialize(root));
  lsp.input.write(frame('{not json'));
  lsp.input.write(frame('[]'));
  lsp.input.write(frame('{"jsonrpc":"1.0","id":9,"method":"x"}'));
  lsp.input.write(Buffer.from('Content-Length: 0\r\n\r\n'));
  const errors = await lsp.until(() => lsp.frames.length >= 5, 'four errors').then(() => lsp.frames.slice(1));
  assert.deepEqual(errors.map(entry => [entry.id, entry.error.code, entry.error.data.reason]),
    [[null, -32700, 'parse'], [null, -32600, 'batch'], [9, -32600, 'bad-version'], [null, -32700, 'parse']]);
  lsp.input.write(Buffer.from('Content-Length: nope\r\n\r\n'));
  assert.equal(await lsp.done, 1);
  assert.deepEqual(lsp.frames.at(-1).error, { code: -32700, message: 'Parse error', data: { reason: 'header', detail: 'content-length' } });
});

test('an oversized message is refused without buffering it and later answers are withheld as unsynchronized', async t => {
  const { root } = await checkout(t);
  const uri = pathToFileURL(join(root, 'src/a.ts')).href;
  const text = 'export const a = 1;\n';
  const lsp = serve(t, root, (stage, use) => use({
    projectCode: () => Effect.die(new Error('unexpected')),
    source: () => Effect.die(new Error('unexpected')),
    sourceRange: () => Effect.succeed({ path: 'src/a.ts', startLine: 1, endLine: 1, totalLines: 1,
      text, truncated: false, nextLine: null, digest: createHash('sha256').update(text).digest('hex') }),
  }));
  await lsp.request('initialize', initialize(root));
  lsp.notify('textDocument/didOpen', { textDocument: { uri, version: 1, text } });
  const length = maxLspFrameBytes + 1024;
  lsp.input.write(`Content-Length: ${length}\r\n\r\n`);
  const chunk = Buffer.alloc(1 << 20, 0x20);
  for (let sent = 0; sent < length; sent += chunk.length) lsp.input.write(chunk.subarray(0, Math.min(chunk.length, length - sent)));
  const refused = await lsp.until((entry: { error?: { data?: { reason?: string } } }) => entry.error?.data?.reason === 'too-large', 'refusing the frame');
  assert.equal(refused.error.code, -32600);
  // The dropped message may have changed an open document.
  for (const path of [uri, pathToFileURL(join(root, 'src/b.ts')).href]) {
    const answer = await lsp.request('textDocument/definition', position(path));
    assert.equal(answer.error.code, -32801);
    assert.equal(answer.error.data.state, 'unsynchronized');
  }
});

test('a change that cannot be read withholds later answers, and an unreadable request does not', async t => {
  const { root } = await checkout(t);
  const uri = pathToFileURL(join(root, 'src/a.ts')).href;
  const text = 'export const a = 1;\n';
  const opened = async () => {
    const lsp = serve(t, root, (stage, use) => use({ ...unavailableQueries,
      projectCode: () => Effect.succeed(emptyOutline(root, createHash('sha256').update(text).digest('hex'))),
    }));
    await lsp.request('initialize', initialize(root));
    lsp.notify('textDocument/didOpen', { textDocument: { uri, version: 1, text } });
    return lsp;
  };
  const change = { jsonrpc: '2.0', method: 'textDocument/didChange',
    params: { textDocument: { uri, version: 2 }, contentChanges: [{ text: '// caf\u00e9\n' }] } };
  const notUtf8 = Buffer.from(JSON.stringify(change), 'latin1');
  for (const [reason, body, refused] of [
    ['parse', notUtf8, true],
    ['batch', JSON.stringify([change]), true],
    ['bad-version', JSON.stringify({ ...change, jsonrpc: undefined }), true],
    ['not-object', JSON.stringify({ ...change, method: undefined }), true],
    // A document change has no id, so nothing that changes a buffer was lost.
    ['bad-version', JSON.stringify({ jsonrpc: '1.0', id: 90, method: 'x' }), false],
    ['bad-id', JSON.stringify({ jsonrpc: '2.0', id: {}, method: 'x' }), false],
  ] as const) {
    const lsp = await opened();
    lsp.input.write(Buffer.concat([Buffer.from(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n`), (typeof body === 'string' ? Buffer.from(body) : body)]));
    await lsp.until((entry: { error?: { data?: { reason?: string } } }) => entry.error?.data?.reason === reason, 'refusing the message');
    const answer = await lsp.request('textDocument/documentSymbol', { textDocument: { uri } });
    if (refused) assert.deepEqual([answer.error?.code, answer.error?.data], [-32801, { state: 'unsynchronized' }], reason);
    else assert.deepEqual(answer.result, [], reason);
  }
});

test('closing overflow documents restores answers from saved files', async t => {
  const { root } = await checkout(t);
  const uri = pathToFileURL(join(root, 'src/a.ts')).href;
  const text = 'export const a = 1;\n';
  const lsp = serve(t, root, (stage, use) => use({ ...unavailableQueries,
    sourceRange: () => Effect.succeed({ path: 'src/a.ts', startLine: 1, endLine: 1, totalLines: 1,
      text, truncated: false, nextLine: null, digest: createHash('sha256').update(text).digest('hex') }),
  }));
  await lsp.request('initialize', initialize(root));
  const admitted = Array.from({ length: 128 }, (_, i) => pathToFileURL(join(root, `src/open-${i}.ts`)).href);
  const overflow = ['extra.ts', 'other.ts'].map(path => pathToFileURL(join(root, 'src', path)).href);
  const open = (uri: string) => lsp.notify('textDocument/didOpen', { textDocument: { uri, version: 1, text } });
  const close = (uri: string) => lsp.notify('textDocument/didClose', { textDocument: { uri } });
  const ask = () => lsp.request('textDocument/definition', position(uri, 0, 15));

  admitted.forEach(open);
  assert.equal((await ask()).result, null);
  overflow.forEach(open);
  assert.equal((await ask()).error?.code, -32801);
  admitted.forEach(close);
  close(overflow[0]!);
  assert.equal((await ask()).error?.code, -32801);
  close(overflow[1]!);
  assert.equal((await ask()).result, null);
});

test('a buffer changed while a request runs invalidates the pending answer', async t => {
  const { root } = await checkout(t);
  const uri = pathToFileURL(join(root, 'src/a.ts')).href;
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const lsp = serve(t, root, (stage, use, editor) => use({
    ...unavailableQueries,
    projectCode: () => Effect.promise(async () => {
      const document = editor.documents.get('src/a.ts');
      assert.ok(document && document.state === 'current');
      assert.equal(document.version, 1);
      assert.equal(document.text, 'first version');
      started.resolve();
      await finish.promise;
      return emptyOutline(root, document.digest);
    }),
  }));
  await lsp.request('initialize', initialize(root));
  lsp.notify('textDocument/didOpen', { textDocument: { uri, version: 1, text: 'first version' } });
  const pending = lsp.request('textDocument/documentSymbol', { textDocument: { uri } });
  await started.promise;
  lsp.notify('textDocument/didChange', { textDocument: { uri, version: 2 }, contentChanges: [{ text: 'second version' }] });
  // Wait for dispatch to cross the document notification before finishing the query.
  assert.equal((await lsp.request('unknown')).error.code, -32601);
  finish.resolve();
  const answer = await pending;
  assert.equal(answer.error.code, -32801);
  assert.deepEqual(answer.error.data, { state: 'stale', changed: ['src/a.ts'] });
});

test('a server started outside a checkout refuses initialize with the searched path', async t => {
  const { directory } = await checkout(t);
  const plain = join(directory, 'plain');
  await mkdir(plain);
  const lsp = serve(t, plain);
  const refused = await lsp.request('initialize', initialize(plain));
  assert.equal(refused.error.code, -32803);
  assert.equal(refused.error.data.diagnostic.problem, 'not-git');
  assert.equal(refused.error.data.checkoutPath, plain);
  assert.match(refused.error.data.recovery, /--lsp/);
  assert.equal((await lsp.request('shutdown')).error.code, -32002);
});

test('$/cancelRequest interrupts the request, releases its reader and answers RequestCancelled', async t => {
  const { root } = await checkout(t);
  const events: string[] = [];
  const running = Promise.withResolvers<void>();
  const lsp = serve(t, root, (stage, use) => Effect.acquireUseRelease(
    Effect.sync(() => events.push(`open ${stage}`)),
    () => use({
      sourceRange: () => Effect.sync(running.resolve).pipe(Effect.andThen(Effect.never)),
      projectCode: () => Effect.never, source: () => Effect.never,
    }),
    () => Effect.sync(() => events.push('close')),
  ));
  await lsp.request('initialize', initialize(root));
  const uri = pathToFileURL(join(root, 'src/a.ts')).href;
  lsp.write({ jsonrpc: '2.0', id: 'slow', method: 'textDocument/definition', params: position(uri) });
  await running.promise;
  // A second request with the same id is refused while the first runs.
  lsp.write({ jsonrpc: '2.0', id: 'slow', method: 'textDocument/definition', params: position(uri) });
  assert.equal((await lsp.reply('slow')).error.code, -32600);
  lsp.notify('$/cancelRequest', { id: 'slow' });
  await lsp.until((entry: { id: string; error?: { code: number } }) => entry.id === 'slow' && entry.error?.code === -32800, 'cancelling', 5000);
  assert.deepEqual(events, ['open lsp-definition', 'close']);
  // Cancelling a finished request sends nothing more.
  lsp.notify('$/cancelRequest', { id: 'slow' });
  assert.deepEqual((await lsp.request('shutdown')).result, null);
  assert.equal(lsp.frames.filter((entry: { id: string }) => entry.id === 'slow').length, 2);
});

test('the shared invocation deadline bounds each request and names its stage', async t => {
  const { root } = await checkout(t);
  const lsp = serve(t, root, (stage, use) => Effect.gen(function* () {
    const deadline = yield* InvocationDeadline;
    return yield* deadline.within(stage, use({ sourceRange: () => Effect.never, projectCode: () => Effect.never, source: () => Effect.never }));
  }).pipe(Effect.provide(layerInvocationDeadline(30))));
  await lsp.request('initialize', initialize(root));
  const answer = await lsp.request('textDocument/hover', position(pathToFileURL(join(root, 'src/a.ts')).href));
  assert.equal(answer.error.code, -32803);
  assert.equal(answer.error.data.state, 'deadline-exceeded');
  assert.equal(answer.error.data.stage, 'lsp-hover');
  assert.equal(answer.error.data.budgetMs, 30);
});

test('document URIs map only to repository-relative paths inside the checkout', async t => {
  const { directory, root } = await checkout(t);
  const alias = join(directory, 'alias');
  await symlink(root, alias);
  const paths = { root, bases: [root, alias], outputBase: alias };
  const uri = (path: string) => pathToFileURL(path).href;
  assert.equal(documentPath(paths, uri(join(root, 'src/a.ts'))), 'src/a.ts');
  assert.equal(documentPath(paths, uri(join(alias, 'src/a.ts'))), 'src/a.ts');
  for (const outside of [join(directory, 'other.ts'), join(root, '.git/config'), join(root, 'src/.GIT/x'), root + '-sibling/a.ts', root])
    assert.equal(documentPath(paths, uri(outside)), null, outside);
  assert.equal(documentPath(paths, 'untitled:Untitled-1'), null);
  assert.equal(documentPath(paths, 'file://remote-host/share/a.ts'), null);
});

test('editor source admission binds new paths and refuses ignored and outside paths', async t => {
  const { directory, root } = await checkout(t);
  await writeFile(join(root, '.gitignore'), '*.ignored.ts\n');
  await symlink(directory, join(root, 'src', 'outside'));
  const { checkoutId } = await Effect.runPromise(checkoutIdentity(root));
  const text = 'export const edited = "😀";\n';
  const documents = new Map<string, Extract<OpenDocument, { state: 'current' }>>(['new/a.ts', 'new/hidden.ignored.ts', 'src/outside/foreign.ts'].map(path => [path, {
    uri: pathToFileURL(join(root, path)).href, version: 1, state: 'current', text,
    size: Buffer.byteLength(text), digest: createHash('sha256').update(text).digest('hex'),
  }]));
  const reader = await Effect.runPromise(openEditorSources(root, root, { checkoutId, documents }));
  assert.equal(Buffer.from(await Effect.runPromise(reader.range('new/a.ts'))).toString(), text);
  assert.equal(reader.refusal('new/hidden.ignored.ts')?.policy, 'ignored');
  assert.equal(reader.refusal('src/outside/foreign.ts')?.policy, 'outside');
  assert.equal(reader.documents.get('new/hidden.ignored.ts'), null);
  await Effect.runPromise(reader.verify);
  await symlink(directory, join(root, 'new'));
  const verified = await Effect.runPromise(Effect.result(reader.verify));
  assert.equal(verified._tag, 'Failure');
  assert.ok('policy' in verified.failure);
  assert.equal(verified.failure.policy, 'outside');
});

test('the identifier under a position is found in UTF-16 code units', () => {
  const line = 'const s = "😀😀"; greet(x);\n';
  const start = line.indexOf('greet');
  assert.equal(start, 18);
  for (const character of [start, start + 3, start + 5]) assert.equal(wordAt(line, character, false)?.word, 'greet');
  assert.deepEqual([wordAt(line, start, false)?.start, wordAt(line, start, false)?.end], [18, 23]);
  // Inside the surrogate pair, between emoji and past the end of the line.
  assert.equal(wordAt(line, 12, false), null);
  assert.equal(wordAt(line, 13, false), null);
  assert.equal(wordAt('foo\n', 99, false)?.word, 'foo');
  assert.equal(wordAt('𝑥𝑦 = 1\n', 1, false)?.word, '𝑥𝑦');
  assert.equal(wordAt('$el_1 + 2', 2, false)?.word, '$el_1');
  assert.equal(wordAt('123abc', 1, false), null);
  // A line cut by the byte budget cannot name an identifier that reaches the cut.
  assert.equal(wordAt('const abc', 7, true), null);
});
