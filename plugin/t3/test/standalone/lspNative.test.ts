import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { rs, test, type TestContext } from '@rstest/core';
import { pathToFileURL } from 'node:url';
import * as Effect from 'effect/Effect';
import type { Scope } from 'effect/Scope';
import type { EditorQueryScope, LspQueries } from '../../src/core/lspFeatures.ts';
import { openStandaloneQueries } from '../../standalone.ts';
import { serveLspStdio } from '../../src/core/lsp.ts';
import { checkoutAddon } from '../engineResources.mjs';
import { lspClient } from '../lspClient.mjs';

// The real CLI over the native reader. Positions are UTF-16 code units: the
// emoji before each call shift UTF-16 columns away from bytes and code points.

const cli = resolve(import.meta.dirname, '../../standalone.ts');
const defs = '// héllo 😀\nexport function greet(name: string) {\n  return name;\n}\n';
const use = 'import { greet } from "./defs";\nconst s = "😀😀"; export function start() { return greet("x") + greet("y"); }\n// greet is mentioned here\n';
type SymbolAnswer = { name: string; kind: number; location: { uri: string; range: ReturnType<typeof range> } };
const callColumns = [51, 64] as const;

async function fixture(t: TestContext, extra: Record<string, string> = {}) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'td-lsp-native-')));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: directory, TMPDIR: directory,
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', NODE_NO_WARNINGS: '1' };
  const root = join(directory, 'repo');
  execFileSync('git', ['init', '-q', root], { env });
  for (const [path, text] of Object.entries({ 'src/defs.ts': defs, 'src/use.ts': use, ...extra })) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  const uri = (path: string) => pathToFileURL(join(root, path)).href;
  return { directory, root, env, uri };
}

function serve(t: TestContext, { root, env }: Awaited<ReturnType<typeof fixture>>, ...args: string[]) {
  const server = spawn(process.execPath, [cli, root, '--lsp', ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = once(server, 'exit');
  t.onTestFinished(() => { server.kill('SIGKILL'); });
  let stderr = '';
  server.stderr.on('data', chunk => { stderr += chunk; });
  const client = lspClient(server.stdin, server.stdout);
  return { ...client, exited, stderr: () => stderr, server };
}

const at = (uri: string, line: number, character: number) => ({ textDocument: { uri }, position: { line, character } });
const range = (line: number, start: number, end: number, endLine = line) => ({ start: { line, character: start }, end: { line: endLine, character: end } });

async function started(t: TestContext, project: Awaited<ReturnType<typeof fixture>>, ...args: string[]) {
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
  for (const [line, character] of [[0, 10], [1, callColumns[1]]] as const) {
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
  assert.deepEqual(symbols.result.map((symbol: SymbolAnswer) => [symbol.name, symbol.kind, symbol.location.range]),
    [['s', 14, range(1, 6, 16)], ['start', 12, range(1, 25, 77)]]);
  const search = await lsp.request('workspace/symbol', { query: 'greet' });
  assert.deepEqual(search.result.map((symbol: SymbolAnswer) => [symbol.name, symbol.location.uri]), [['greet', uri('src/defs.ts')]]);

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
  const request = (method: string, input: object) => lsp.request('textDocument/' + method, input).then(reply => reply.result);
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

test('native editor answers follow the latest full-text revision through change, save and close', async t => {
  const project = await fixture(t);
  const { root, uri } = project;
  const lsp = await started(t, project);
  const def = uri('src/defs.ts');
  const caller = uri('src/use.ts');
  const name = 'greetInEditor';
  const editedDef = '\n' + defs.replace('greet', name);
  const editedCaller = '\n' + use.replaceAll('greet', name);
  const open = (uri: string, version: number, text: string) => lsp.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'typescript', version, text } });
  const change = (uri: string, version: number, text: string) => lsp.notify('textDocument/didChange', { textDocument: { uri, version }, contentChanges: [{ text }] });
  const close = (uri: string) => lsp.notify('textDocument/didClose', { textDocument: { uri } });
  const save = (uri: string) => lsp.notify('textDocument/didSave', { textDocument: { uri } });
  const request = (method: string, params: object) => lsp.request('textDocument/' + method, params);
  const site = at(caller, 2, callColumns[0] + 2);
  const definition = [{ uri: def, range: range(2, 7, 1, 4) }];

  open(def, 1, defs);
  open(caller, 1, use);
  assert.equal((await request('definition', at(caller, 1, callColumns[0]))).result.length, 1);
  change(def, 3, editedDef);
  change(caller, 3, editedCaller);
  assert.deepEqual((await request('definition', site)).result, definition);
  const references = await request('references', { ...site, context: { includeDeclaration: true } });
  assert.deepEqual(references.result, [
    { uri: def, range: range(2, 16, 16 + name.length) },
    { uri: caller, range: range(1, 9, 9 + name.length) },
    { uri: caller, range: range(2, callColumns[0], callColumns[0] + name.length) },
    { uri: caller, range: range(2, callColumns[1] + name.length - 5, callColumns[1] + 2 * name.length - 5) },
  ]);
  const hover = await request('hover', site);
  assert.equal(hover.result.contents.value, '\u0060\u0060\u0060typescript\nexport function greetInEditor(name: string) {\n  return name;\n}\n\u0060\u0060\u0060');
  assert.deepEqual(hover.result.range, references.result[2].range);
  const symbols = await request('documentSymbol', { textDocument: { uri: def } });
  assert.deepEqual(symbols.result.map((symbol: SymbolAnswer) => [symbol.name, symbol.location]), [[name, definition[0]]]);
  const search = await lsp.request('workspace/symbol', { query: name });
  assert.deepEqual(search.result.map((symbol: SymbolAnswer) => symbol.location), definition);
  assert.ok((await lsp.request('workspace/symbol', { query: 'greet' })).result.every((symbol: SymbolAnswer) => symbol.name !== 'greet'));

  change(def, 2, defs);
  change(caller, 3, use);
  open(def, 4, defs);
  save(caller);
  assert.deepEqual((await request('definition', site)).result, definition);
  assert.equal(await readFile(join(root, 'src/defs.ts'), 'utf8'), defs);
  assert.equal(await readFile(join(root, 'src/use.ts'), 'utf8'), use);

  await writeFile(join(root, 'src/defs.ts'), editedDef);
  await writeFile(join(root, 'src/use.ts'), editedCaller);
  save(def);
  save(caller);
  assert.deepEqual((await request('definition', site)).result, definition);
  lsp.notify('textDocument/didChange', { textDocument: { uri: caller, version: 4 },
    contentChanges: [{ range: range(0, 0, 0), text: '' }] });
  assert.equal((await request('definition', site)).error.data.state, 'unsynchronized');
  change(caller, 5, '\n' + editedCaller);
  assert.deepEqual((await request('definition', at(caller, 3, site.position.character))).result, definition);
  close(caller);
  close(def);
  change(caller, 6, use);
  assert.deepEqual((await request('definition', site)).result, definition);
  assert.equal((await request('definition', at(caller, 3, site.position.character))).result, null);
});

test('independent LSP connections own unsaved files and reopening starts a new revision sequence', async t => {
  const project = await fixture(t);
  const { root, uri } = project;
  const path = 'new/client.ts';
  const file = uri(path);
  const first = await started(t, project);
  const second = await started(t, project);
  const open = (lsp: Awaited<ReturnType<typeof started>>, version: number, text: string) => lsp.notify('textDocument/didOpen', {
    textDocument: { uri: file, languageId: 'typescript', version, text },
  });
  const symbols = (lsp: Awaited<ReturnType<typeof started>>) => lsp.request('textDocument/documentSymbol', { textDocument: { uri: file } });
  open(first, 10, 'export function firstClient() {}\n');
  open(second, 10, 'export function secondClient() {}\n');
  const results = await Promise.all([symbols(first), symbols(second)]);
  assert.deepEqual(results.map(answer => answer.result.map((symbol: SymbolAnswer) => symbol.name)), [['firstClient'], ['secondClient']]);
  first.notify('textDocument/didClose', { textDocument: { uri: file } });
  assert.equal((await symbols(first)).error.code, -32803);
  assert.deepEqual((await symbols(second)).result.map((symbol: SymbolAnswer) => symbol.name), ['secondClient']);
  open(first, 1, 'export function reopened() {}\n');
  assert.deepEqual((await symbols(first)).result.map((symbol: SymbolAnswer) => symbol.name), ['reopened']);
  await assert.rejects(readFile(join(root, path)), { code: 'ENOENT' });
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

  for (const path of ['ignored.ts', 'src/link.ts', 'new/ignored.ts']) {
    lsp.notify('textDocument/didOpen', { textDocument: {
      uri: uri(path), languageId: 'typescript', version: 1, text: 'export function refusedEditorSymbol() {}',
    } });
  }
  const ignored = await lsp.request('textDocument/hover', at(uri('ignored.ts'), 0, 17));
  assert.equal(ignored.error.code, -32803);
  assert.equal(ignored.error.data.policy, 'ignored');
  const linked = await lsp.request('textDocument/definition', at(uri('src/link.ts'), 0, 17));
  assert.equal(linked.error.data.policy, 'outside');
  const newIgnored = await lsp.request('textDocument/documentSymbol', { textDocument: { uri: uri('new/ignored.ts') } });
  assert.equal(newIgnored.error.data.policy, 'ignored');
  const search = await lsp.request('workspace/symbol', { query: 'refusedEditorSymbol' });
  assert.deepEqual(search.result, []);
  const missing = await lsp.request('textDocument/definition', at(uri('src/none.ts'), 0, 0));
  assert.equal(missing.error.data.policy, 'missing');
  const elsewhere = await lsp.request('textDocument/definition', at(pathToFileURL(join(directory, 'outside.ts')).href, 0, 17));
  assert.equal(elsewhere.error.data.policy, 'outside');
  const symbols = await lsp.request('textDocument/documentSymbol', { textDocument: { uri: pathToFileURL(join(directory, 'outside.ts')).href } });
  assert.equal(symbols.error.data.policy, 'outside');
  for (const answer of [ignored, linked, missing, elsewhere, symbols])
    assert.ok(!JSON.stringify(answer).includes('export function'), 'no refused file content is returned');
});

test('one kept reader answers each request from its own open documents and from nothing it held before', async t => {
  type Kept = LspQueries & { checkoutId: string;
    withEditor<A>(editor: EditorQueryScope, use: (queries: LspQueries) => Effect.Effect<A, unknown>): Effect.Effect<A, unknown> };
  const { CodeEngine }: { CodeEngine: { prototype: { index(files: unknown[]): unknown; indexRetained(files: { path: string }[]): unknown; close(): void } } } =
    createRequire(import.meta.url)(checkoutAddon());
  const extra = Object.fromEntries(Array.from({ length: 70 }, (_, i) => [`pad/p${i}.ts`, `export function pad${i}() {}\n`]));
  const { root, uri } = await fixture(t, extra);
  assert.ok(openStandaloneQueries);
  const openKept = openStandaloneQueries as unknown as (input: { root: string }) => Effect.Effect<Kept, unknown, Scope>;
  const index = rs.spyOn(CodeEngine.prototype, 'index'), update = rs.spyOn(CodeEngine.prototype, 'indexRetained');
  const close = rs.spyOn(CodeEngine.prototype, 'close');
  const file = 'src/defs.ts';
  const open = (texts: Record<string, string>) => new Map(Object.entries(texts).map(([path, text]) => [path, { uri: uri(path), version: 1, state: 'current' as const,
    text, size: Buffer.byteLength(text), digest: createHash('sha256').update(text).digest('hex') }]));
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const kept = yield* openKept({ root });
    const ask = (filePath: string) => (queries: LspQueries) => queries.projectCode({ operation: 'symbols', filePath }).pipe(
      Effect.map(answer => 'nodes' in answer ? answer.nodes.map(node => node.name) : answer.state));
    const callers = (queries: LspQueries) => queries.projectCode({ operation: 'callers', symbol: { name: 'greet', filePath: file } }).pipe(
      Effect.map(answer => 'nodes' in answer ? answer.nodes.map(node => node.name) : answer.state));
    const during = <A>(texts: Record<string, string>, use: (queries: LspQueries) => Effect.Effect<A, unknown>) =>
      kept.withEditor({ checkoutId: kept.checkoutId, documents: open(texts) }, use);
    const one = 'export function firstText() {}\n', two = 'export function secondText() {}\n';
    assert.deepEqual(yield* ask(file)(kept), ['greet']);
    assert.deepEqual(yield* during({ [file]: one }, ask(file)), ['firstText']);
    assert.deepEqual(yield* during({ [file]: two, 'src/new.ts': one }, ask(file)), ['secondText']);
    assert.deepEqual(yield* during({ [file]: two, 'src/new.ts': one }, ask('src/new.ts')), ['firstText']);
    // The first document closed again, the second one never saved.
    assert.deepEqual(yield* ask(file)(kept), ['greet']);
    assert.equal((yield* Effect.result(ask('src/new.ts')(kept)))._tag, 'Failure');
    assert.deepEqual(yield* during({ 'src/use.ts': 'export {};\n' }, callers), ['greet']);
    assert.deepEqual(yield* callers(kept), ['greet', 'start']);

    // A refused question and one whose document leaves the checkout keep the reader usable.
    assert.equal((yield* Effect.result(during({ [file]: one }, ask('../outside.ts'))))._tag, 'Failure');
    const moved = yield* Effect.result(during({ 'late/a.ts': one }, queries => Effect.tap(ask('late/a.ts')(queries),
      () => Effect.promise(() => symlink(tmpdir(), join(root, 'late'))))));
    assert.equal(moved._tag, 'Failure');
    const other = yield* Effect.result(kept.withEditor({ checkoutId: 'another', documents: open({ [file]: one }) }, ask(file)));
    assert.equal(other._tag, 'Failure');
    assert.deepEqual(yield* during({ [file]: one }, ask(file)), ['firstText']);
    assert.deepEqual(yield* ask(file)(kept), ['greet']);
    // No request opened an engine of its own.
    assert.equal(close.mock.calls.length, 0);
  })));
  assert.equal(close.mock.calls.length, 1);
  assert.ok(index.mock.calls.length + update.mock.calls.length > 0);
});

test('a source changed after indexing is withheld as stale', async t => {
  const project = await fixture(t);
  const { root, uri } = project;
  const defsPath = join(root, 'src/defs.ts');
  const input = new PassThrough();
  const output = new PassThrough();
  const lsp = lspClient(input, output);
  t.onTestFinished(() => { input.destroy(); });
  // The evidence check reads a different saved revision of defs.ts than the
  // native index did, as when the file is saved during a request.
  const readSource = (path: string) => Effect.tryPromise(async () => path === defsPath ? Buffer.from('\n' + defs) : readFile(path));
  const done = Effect.runPromise(serveLspStdio({
    checkoutPath: root,
    withQueries: (_stage, use) => {
      assert.ok(openStandaloneQueries);
      const queries = openStandaloneQueries({ root, readSource }) as Effect.Effect<LspQueries, unknown, Scope>;
      return Effect.scoped(Effect.flatMap(queries, use));
    },
  }, { input, output }));
  await lsp.request('initialize', { rootUri: pathToFileURL(root).href, capabilities: {} });
  const answer = await lsp.request('textDocument/definition', at(uri('src/use.ts'), 1, callColumns[0]));
  assert.equal(answer.error.code, -32801);
  assert.equal(answer.error.data.state, 'stale');
  assert.deepEqual(answer.error.data.changed.map((entry: { path: string }) => entry.path), ['src/defs.ts']);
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
  const uri = project.uri('src/use.ts');
  lsp.notify('textDocument/didOpen', { textDocument: { uri, version: 1, languageId: 'typescript', text: '\n' + use } });
  const params = at(uri, 2, callColumns[0]);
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
