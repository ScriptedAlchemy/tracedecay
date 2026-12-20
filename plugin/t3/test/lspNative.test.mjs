import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import * as Effect from 'effect/Effect';
import { openStandaloneQueries } from '../standalone.mjs';
import { serveLspStdio } from '../src/core/lsp.ts';
import { lspClient } from './lspClient.mjs';

// The real CLI over the native reader. Positions are UTF-16 code units: the
// emoji before each call shift UTF-16 columns away from bytes and code points.

const cli = resolve(import.meta.dirname, '../standalone.mjs');
const defs = '// héllo 😀\nexport function greet(name: string) {\n  return name;\n}\n';
const use = 'import { greet } from "./defs";\nconst s = "😀😀"; export function start() { return greet("x") + greet("y"); }\n// greet is mentioned here\n';
const callColumns = [51, 64];

async function fixture(t, extra = {}) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'td-lsp-native-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: directory, TMPDIR: directory,
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', NODE_NO_WARNINGS: '1' };
  const root = join(directory, 'repo');
  execFileSync('git', ['init', '-q', root], { env });
  for (const [path, text] of Object.entries({ 'src/defs.ts': defs, 'src/use.ts': use, ...extra })) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  const uri = path => pathToFileURL(join(root, path)).href;
  return { directory, root, env, uri };
}

function serve(t, { root, env }, ...args) {
  const server = spawn(process.execPath, [cli, root, '--lsp', ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = once(server, 'exit');
  t.after(() => server.kill('SIGKILL'));
  let stderr = '';
  server.stderr.on('data', chunk => { stderr += chunk; });
  const client = lspClient(server.stdin, server.stdout);
  return { ...client, exited, stderr: () => stderr, server };
}

const at = (uri, line, character) => ({ textDocument: { uri }, position: { line, character } });
const range = (line, start, end, endLine = line) => ({ start: { line, character: start }, end: { line: endLine, character: end } });

async function started(t, project, ...args) {
  const lsp = serve(t, project, ...args);
  await lsp.request('initialize', { rootUri: pathToFileURL(project.root).href, capabilities: {} });
  lsp.notify('initialized', {});
  return lsp;
}

test('definition, references, hover and symbols answer from saved files in UTF-16 positions', async t => {
  const project = await fixture(t);
  const { uri } = project;
  const lsp = await started(t, project);

  const definition = await lsp.request('textDocument/definition', at(uri('src/use.ts'), 1, callColumns[0] + 2));
  assert.deepEqual(definition.result, [{ uri: uri('src/defs.ts'), range: range(1, 7, 1, 3) }]);
  // The import binding and the second call resolve to the same declaration.
  for (const [line, character] of [[0, 10], [1, callColumns[1]]]) {
    assert.deepEqual((await lsp.request('textDocument/definition', at(uri('src/use.ts'), line, character))).result,
      definition.result, `${line}:${character}`);
  }
  // A name in a comment has no static edge, so it is not a definition.
  assert.equal((await lsp.request('textDocument/definition', at(uri('src/use.ts'), 2, 4))).result, null);
  // Inside a string, and past the end of the file.
  assert.equal((await lsp.request('textDocument/definition', at(uri('src/use.ts'), 1, 12))).result, null);
  assert.equal((await lsp.request('textDocument/definition', at(uri('src/use.ts'), 40, 0))).result, null);

  const uses = [
    { uri: uri('src/use.ts'), range: range(0, 9, 14) },
    { uri: uri('src/use.ts'), range: range(1, callColumns[0], callColumns[0] + 5) },
    { uri: uri('src/use.ts'), range: range(1, callColumns[1], callColumns[1] + 5) },
  ];
  // From the declaration's own name and from a use.
  const withDeclaration = await lsp.request('textDocument/references',
    { ...at(uri('src/defs.ts'), 1, 17), context: { includeDeclaration: true } });
  assert.deepEqual(withDeclaration.result, [{ uri: uri('src/defs.ts'), range: range(1, 16, 21) }, ...uses]);
  const fromUse = await lsp.request('textDocument/references',
    { ...at(uri('src/use.ts'), 1, callColumns[1] + 4), context: { includeDeclaration: false } });
  assert.deepEqual(fromUse.result, uses);

  const hover = await lsp.request('textDocument/hover', at(uri('src/use.ts'), 1, callColumns[1] + 1));
  assert.equal(hover.result.contents.kind, 'markdown');
  assert.equal(hover.result.contents.value, '```typescript\nexport function greet(name: string) {\n  return name;\n}\n```');
  assert.deepEqual(hover.result.range, range(1, callColumns[1], callColumns[1] + 5));

  const symbols = await lsp.request('textDocument/documentSymbol', { textDocument: { uri: uri('src/use.ts') } });
  assert.deepEqual(symbols.result.map(symbol => [symbol.name, symbol.kind, symbol.location.range]),
    [['s', 14, range(1, 6, 16)], ['start', 12, range(1, 25, 77)]]);
  const search = await lsp.request('workspace/symbol', { query: 'greet' });
  assert.deepEqual(search.result.map(symbol => [symbol.name, symbol.location.uri]), [['greet', uri('src/defs.ts')]]);

  assert.deepEqual((await lsp.request('shutdown')).result, null);
  lsp.notify('exit');
  const [code] = await lsp.exited;
  assert.equal(code, 0, lsp.stderr());
  // Only requests were answered; initialized and exit were not.
  assert.equal(lsp.frames.length, 13);
});

test('a UTF-8 signature stays in the saved digest but outside editor columns and hover text', async t => {
  const text = 'export function bomTarget() { return 1; }\nexport function bomCaller() { return bomTarget(); }\n';
  const project = await fixture(t, { 'src/bom.ts': '\uFEFF' + text });
  const uri = project.uri('src/bom.ts');
  const lsp = await started(t, project);
  lsp.notify('textDocument/didOpen', { textDocument: { uri, version: 1, languageId: 'typescript', text } });
  const request = (method, input) => lsp.request('textDocument/' + method, input).then(reply => reply.result);
  const target = { uri, range: range(0, 7, 41) };
  assert.deepEqual(await request('definition', at(uri, 0, 16)), [target]);
  assert.equal(await request('definition', at(uri, 0, 26)), null);
  const references = await request('references', { ...at(uri, 1, 38), context: { includeDeclaration: true } });
  assert.deepEqual(references[0], { uri, range: range(0, 16, 25) });
  assert.deepEqual((await request('documentSymbol', { textDocument: { uri } }))[0].location, target);
  assert.deepEqual((await lsp.request('workspace/symbol', { query: 'bomTarget' })).result[0].location, target);
  const hover = await request('hover', at(uri, 0, 17));
  assert.deepEqual(hover.range, range(0, 16, 25));
  assert.equal(hover.contents.value.includes('\uFEFF'), false);
});

test('an unsaved editor buffer withholds answers until it matches the saved file again', async t => {
  const project = await fixture(t);
  const { root, uri } = project;
  const lsp = await started(t, project);
  const call = at(uri('src/use.ts'), 1, callColumns[0]);
  const document = { uri: uri('src/use.ts'), languageId: 'typescript', version: 1 };

  lsp.notify('textDocument/didOpen', { textDocument: { ...document, text: use } });
  assert.equal((await lsp.request('textDocument/definition', call)).result.length, 1);
  lsp.notify('textDocument/didChange', { textDocument: { uri: document.uri, version: 2 }, contentChanges: [{ text: '\n' + use }] });
  const unsaved = await lsp.request('textDocument/definition', call);
  assert.equal(unsaved.error.code, -32801);
  assert.deepEqual(unsaved.error.data, { state: 'unsaved', uri: document.uri });
  // Answers that cite the unsaved file elsewhere are withheld too.
  const references = await lsp.request('textDocument/references', { ...at(uri('src/defs.ts'), 1, 17), context: { includeDeclaration: false } });
  assert.equal(references.error.code, -32801);

  // Saving makes the buffer current again; the answer follows the saved file.
  await writeFile(join(root, 'src/use.ts'), '\n' + use);
  lsp.notify('textDocument/didSave', { textDocument: { uri: document.uri } });
  assert.equal((await lsp.request('textDocument/definition', call)).result, null);
  const moved = await lsp.request('textDocument/definition', at(uri('src/use.ts'), 2, callColumns[0]));
  assert.deepEqual(moved.result, [{ uri: uri('src/defs.ts'), range: range(1, 7, 1, 3) }]);

  // A ranged change cannot be applied, so the buffer is unknown until closed.
  lsp.notify('textDocument/didChange', { textDocument: { uri: document.uri, version: 3 },
    contentChanges: [{ range: range(0, 0, 0), text: '' }] });
  assert.equal((await lsp.request('textDocument/definition', at(uri('src/use.ts'), 2, callColumns[0]))).error.data.state, 'unsynchronized');
  lsp.notify('textDocument/didClose', { textDocument: { uri: document.uri } });
  assert.deepEqual((await lsp.request('textDocument/definition', at(uri('src/use.ts'), 2, callColumns[0]))).result, moved.result);
});

test('a byte-order mark the editor drops still matches the saved file', async t => {
  const project = await fixture(t, { 'src/use.ts': '\uFEFF' + use });
  const { uri } = project;
  const lsp = await started(t, project);
  lsp.notify('textDocument/didOpen', { textDocument: { uri: uri('src/use.ts'), languageId: 'typescript', version: 1, text: use } });
  const answer = await lsp.request('textDocument/references', { ...at(uri('src/use.ts'), 1, callColumns[0]), context: { includeDeclaration: false } });
  assert.equal(answer.result?.length, 3, JSON.stringify(answer));
});

test('files outside the read policy are refused by name and class', async t => {
  const outsideFile = 'export function greet() {}\n';
  const project = await fixture(t, { '.gitignore': 'ignored.ts\n', 'ignored.ts': 'export function greet() {}\n' });
  const { directory, root, uri } = project;
  await writeFile(join(directory, 'outside.ts'), outsideFile);
  await symlink(join(directory, 'outside.ts'), join(root, 'src/link.ts'));
  const lsp = await started(t, project);

  const ignored = await lsp.request('textDocument/hover', at(uri('ignored.ts'), 0, 17));
  assert.equal(ignored.error.code, -32803);
  assert.equal(ignored.error.data.policy, 'ignored');
  const linked = await lsp.request('textDocument/definition', at(uri('src/link.ts'), 0, 17));
  assert.equal(linked.error.data.policy, 'outside');
  const missing = await lsp.request('textDocument/definition', at(uri('src/none.ts'), 0, 0));
  assert.equal(missing.error.data.policy, 'missing');
  const elsewhere = await lsp.request('textDocument/definition', at(pathToFileURL(join(directory, 'outside.ts')).href, 0, 17));
  assert.equal(elsewhere.error.data.policy, 'outside');
  const symbols = await lsp.request('textDocument/documentSymbol', { textDocument: { uri: pathToFileURL(join(directory, 'outside.ts')).href } });
  assert.equal(symbols.error.data.policy, 'outside');
  for (const answer of [ignored, linked, missing, elsewhere, symbols])
    assert.ok(!JSON.stringify(answer).includes('export function'), 'no refused file content is returned');
});

test('a source changed after indexing is withheld as stale', async t => {
  const project = await fixture(t);
  const { root, uri } = project;
  const defsPath = join(root, 'src/defs.ts');
  const input = new PassThrough();
  const output = new PassThrough();
  const lsp = lspClient(input, output);
  t.after(() => input.destroy());
  // The evidence check reads a different saved revision of defs.ts than the
  // native index did, as when the file is saved during a request.
  const readSource = path => Effect.tryPromise(async () => path === defsPath ? Buffer.from('\n' + defs) : readFile(path));
  const done = Effect.runPromise(serveLspStdio({
    checkoutPath: root,
    withQueries: (stage, use) => Effect.scoped(Effect.flatMap(openStandaloneQueries({ root, readSource }), use)),
  }, { input, output }));
  await lsp.request('initialize', { rootUri: pathToFileURL(root).href, capabilities: {} });
  const answer = await lsp.request('textDocument/definition', at(uri('src/use.ts'), 1, callColumns[0]));
  assert.equal(answer.error.code, -32801);
  assert.equal(answer.error.data.state, 'stale');
  assert.deepEqual(answer.error.data.changed.map(entry => entry.path), ['src/defs.ts']);
  // Symbols of an unaffected file stay available.
  const symbols = await lsp.request('textDocument/documentSymbol', { textDocument: { uri: uri('src/use.ts') } });
  assert.equal(symbols.result.length, 2);
  input.end();
  assert.equal(await done, 1);
});

test('each request has the invocation deadline the server was started with', async t => {
  const project = await fixture(t);
  const lsp = await started(t, project, '--deadline-ms', '1');
  const answer = await lsp.request('textDocument/definition', at(project.uri('src/use.ts'), 1, callColumns[0]));
  assert.equal(answer.error.code, -32803);
  assert.equal(answer.error.data.state, 'deadline-exceeded');
  assert.equal(answer.error.data.stage, 'lsp-definition');
});

test('the CLI cancels a request exactly once and still serves the next one', { timeout: 30_000 }, async t => {
  const project = await fixture(t);
  const lsp = await started(t, project);
  const method = 'textDocument/definition';
  const params = at(project.uri('src/use.ts'), 1, callColumns[0]);
  const id = 'cancel-me';
  lsp.write({ jsonrpc: '2.0', id, method, params },
    { jsonrpc: '2.0', method: '$/cancelRequest', params: { id } });
  assert.equal((await lsp.reply(id)).error.code, -32800);
  const next = await lsp.request(method, params);
  assert.deepEqual(next.result, [{ uri: project.uri('src/defs.ts'), range: range(1, 7, 1, 3) }]);
  assert.equal(lsp.frames.filter(frame => frame.id === id).length, 1);
  lsp.notify('exit');
  assert.deepEqual(await lsp.exited, [1, null], lsp.stderr());
});
