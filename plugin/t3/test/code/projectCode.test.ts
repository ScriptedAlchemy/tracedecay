import assert from 'node:assert/strict';
import childProcess, { execFileSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rs, test, type TestContext } from '@rstest/core';
import { setTimeout } from 'node:timers/promises';
import { EnvironmentId, PluginOperationJson, ProjectId, ThreadId } from '@t3tools/contracts';
import {
  ProjectCodeQuery as T3ProjectCodeQuery, ProjectCodeQueryResult as T3ProjectCodeQueryResult,
} from '@t3tools/contracts/projectCode';
import { FeatureEvidence } from '@t3tools/plugin-api/feature-evidence';
import { FeatureInvocation } from '@t3tools/plugin-api/feature-server';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Schema from 'effect/Schema';
import type * as Scope from 'effect/Scope';
import * as TestClock from 'effect/testing/TestClock';
import { createReader, createWorker } from '../../engine.ts';
import { codeQuery, readCode } from '../../src/codeQuery.ts';
import { makeLspFeatures, responseError } from '../../src/core/lspFeatures.ts';
import { ProjectCodeQuery, ProjectCodeQueryResult } from '../../src/core/projectCode.ts';
import { RepositoryGraph } from '../../src/core/survey.ts';
import { openStandaloneQueries } from '../../standalone.ts';
import { nativeAddon } from '../engineResources.mjs';
import type { ProjectCodeAnswer } from '../nativeFixture.ts';

// The reader answers each operation with one shape. A test reads the fields its own operation fills.
type Answer = ProjectCodeAnswer &
  Required<Pick<ProjectCodeAnswer, 'files' | 'matches' | 'pathSearch' | 'selection' | 'stats' | 'symbolGroups' | 'unresolvedReferences'>>;
type Reply = Answer & { state?: string; cause?: string };
type Evidence = {
  state: string; reused: boolean; selection: string; tests: { name: string }[]; coverage: { state: string };
  symbols: { name: string; line: number; qualifiedName?: string }[];
};
type Survey = { branch: string; entries: { path: string }[] };
type Reader = { query<Result = Reply>(path: string | null, input: object): Promise<Result>; close(): Promise<void> };
type Row = { path: string };
type Engine = {
  outline(rows: Row[]): Promise<unknown>;
  declarationNames(rows: Row[]): Promise<unknown>;
  selectProjectCodeV1(...args: unknown[]): Promise<unknown>;
  facts(): Promise<unknown>;
  index(files: unknown[], ...rest: unknown[]): Promise<unknown>;
  indexRetained(files: unknown[], ...rest: unknown[]): Promise<unknown>;
};
type Words = { refresh(...args: unknown[]): Promise<{ changed: number }> };
const native: { CodeEngine: { prototype: Engine }; WordIndex: { prototype: Words } } =
  createRequire(import.meta.url)(nativeAddon);
const { CodeEngine, WordIndex } = native;
const openReader = (options: { projectId: string; workspaceRoot?: string }) =>
  createReader(options as Parameters<typeof createReader>[0], nativeAddon) as Reader;


const definition = 'export function greet() {\n  return "hello";\n}\nexport function separate() {}\n';
const caller = 'export function caller() { const label = "😀"; return greet(); }';
const symbol = { name: 'greet', filePath: 'src/defs.ts' };
const validateResult = Schema.decodeUnknownSync(ProjectCodeQueryResult);
const validateFrame = Schema.decodeUnknownSync(PluginOperationJson);
const validateQuery = Schema.decodeUnknownSync(ProjectCodeQuery);

async function fixture(t: TestContext) {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'tracedecay-query-')));
  t.onTestFinished(() => rm(temp, { recursive: true, force: true }));
  const root = join(temp, 'project');
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', ...args], {
    cwd: temp, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
  git('init', '-q', root);
  await mkdir(join(root, 'src'));
  await writeFile(join(root, symbol.filePath), definition);
  await writeFile(join(root, 'src/use.ts'), 'import { greet } from "./defs";\n' + caller + '\n');
  await writeFile(join(root, 'src/reach.test.ts'), 'import { caller } from "./use";\nexport function reaches() { caller(); }\n');
  await writeFile(join(root, 'lib.rs'), 'pub fn target() {}\npub fn wrapper() { target(); }\n#[test]\nfn checks() { wrapper(); }\n');
  const reader = openReader({ projectId: 'fixture', workspaceRoot: root });
  t.onTestFinished(() => reader.close());
  async function run(query: { operation: string; [field: string]: unknown }, path: string | null = null) {
    const result = await reader.query(path, { projectCode: validateQuery(query) });
    const frame = { id: 123456789, value: result };
    validateFrame(frame);
    assert.ok(Buffer.byteLength(JSON.stringify(frame)) <= 65536);
    assert.deepEqual(validateResult(result), result);
    assert.equal(result.operation, query.operation);
    assert.equal(result.checkoutPath, path ?? root);
    for (const edge of result.edges) {
      assert.ok(result.nodes.some(node => node.id === edge.source));
      assert.ok(result.nodes.some(node => node.id === edge.target));
    }
    return result;
  }
  return { root, reader, run, temp, git };
}

const strict = { onExcessProperty: 'error' } as const;
const decodeT3Query = Schema.decodeUnknownSync(T3ProjectCodeQuery, strict);
const decodeT3Result = Schema.decodeUnknownSync(T3ProjectCodeQueryResult, strict);
const decodeHostedQuery = Schema.decodeUnknownSync(readCode.input, strict);
const decodeHostedResult = Schema.decodeUnknownSync(readCode.output, strict);

test('hosted and T3 decode shared operations with one worker dispatch and exact PR Lens results', async t => {
  const { root, run } = await fixture(t);
  await writeFile(join(root, 'src/other.ts'), definition);
  const scope = {
    environmentId: EnvironmentId.make('local'), projectId: ProjectId.make('fixture'), threadId: ThreadId.make('thread'),
  };
  const worker = createWorker({ workspaceRoot: root, projectId: scope.projectId }, native);
  t.onTestFinished(() => worker.close());
  const double = <Service>(members: Partial<Service>) => members as Service;
  type Evidence = typeof FeatureEvidence.Service;
  const workspace = Effect.succeed(double<Effect.Success<Evidence['readWorkspace']>>({
    scope, workspaceRoot: root, cwd: root, worktreePath: null,
    threadArchived: false, threadDeleted: false, projectArchived: false, projectDeleted: false,
  }));
  let calls = 0;
  const invoke = (query: unknown) => Effect.runPromise(codeQuery.handle(decodeHostedQuery(query)).pipe(
    Effect.provideService(FeatureInvocation, double<typeof FeatureInvocation.Service>({
      scope,
      queryProjectWorker: (workerId, resourceId, input) => {
        calls++;
        assert.deepEqual([workerId, resourceId, input], ['project', 'engine', { projectCode: query }]);
        return Effect.promise(async () => {
          const result = validateFrame(await worker.query({ input }));
          // The draft path consumes the worker reply without going through the operation.
          assert.deepEqual(decodeT3Result(result), result);
          return result;
        });
      },
    })),
    Effect.provideService(FeatureEvidence, double<Evidence>({ readWorkspace: workspace })),
  ) as Effect.Effect<typeof readCode.output.Type, unknown>);

  const queries = [
    { operation: 'freshness' },
    { operation: 'status' },
    { operation: 'dead-code', filePath: symbol.filePath },
    { operation: 'search', text: 'greet', limit: 200 },
    { operation: 'symbols', filePath: symbol.filePath },
    { operation: 'callers', symbol: { name: 'greet' }, limit: 1 },
    { operation: 'callees', symbol: { name: 'caller', filePath: 'src/use.ts' } },
    { operation: 'references', symbol },
    { operation: 'dependencies', filePath: 'src/use.ts', direction: 'imports' },
    { operation: 'impact', symbol, depth: 4 },
    { operation: 'tests', symbol },
    { operation: 'affected', filePath: symbol.filePath, lineRanges: [{ start: 1, end: 3 }] },
    { operation: 'path', from: { name: 'caller', filePath: 'src/use.ts' }, to: symbol, depth: 8 },
  ] satisfies readonly { operation: T3ProjectCodeQuery['operation']; [field: string]: unknown }[];

  for (const [index, query] of queries.entries()) {
    assert.deepEqual(decodeT3Query(query), decodeHostedQuery(query));
    const result = await invoke(query);
    assert.equal(calls, index + 1, query.operation);
    assert.deepEqual(decodeT3Result(result), result);
    assert.equal(result.operation, query.operation);
    assert.equal(result.checkoutPath, root);
    if (query.operation === 'callees') {
      assert.ok(result.edges.length);
      const shared = {
        ...result,
        index: { ...result.index, state: 'ready' },
        edges: result.edges.map(edge => ({ ...edge, evidenceGrade: 'compiler-indexed' })),
      };
      assert.deepEqual(decodeHostedResult(shared), decodeT3Result(shared));
    }
    if (query.operation === 'search') {
      assert.ok(result.matches.length);
      assert.ok(result.matches.some(match => match.symbol.name === 'greet'));
    }
    if (query.operation === 'callers') {
      assert.equal(result.selection.state, 'ambiguous');
      assert.equal(result.selection.candidates.length, 1);
      assert.equal(result.coverage.resultLimitReached, true);
    }
  }

  assert.equal((await run({ operation: 'dead-code', filePath: symbol.filePath })).operation, 'dead-code');
  const standalone = await run({ operation: 'search', text: 'greet' });
  assert.ok(standalone.matches.some(({ symbol }) => symbol.identity));
  assert.throws(() => decodeT3Result(standalone), Schema.isSchemaError);
});

test('the hosted decoder preserves checkout restrictions and rejects excess fields', () => {
  // T3's own schema still wants a path. Ours reviews the whole checkout without one.
  assert.throws(() => decodeT3Query({ operation: 'dead-code' }), Schema.isSchemaError);
  assert.deepEqual(decodeHostedQuery({ operation: 'dead-code' }), { operation: 'dead-code' });
  for (const query of [
    { operation: 'symbols' },
    { operation: 'status', checkoutPath: '/private' },
    { operation: 'callers', symbol: { ...symbol, repository: 'nested' } },
    { operation: 'search', text: 'greet', limit: 201 },
    { operation: 'affected', filePath: symbol.filePath, lineRanges: Array.from({ length: 201 }, () => ({ start: 1, end: 1 })) },
  ]) {
    assert.throws(() => decodeT3Query(query), Schema.isSchemaError);
    assert.throws(() => decodeHostedQuery(query), Schema.isSchemaError);
  }
  for (const query of [
    { operation: 'affected', filePath: symbol.filePath, lineRanges: [{ start: 2, end: 1 }] },
    { operation: 'symbols', filePath: '../outside.ts' },
    { operation: 'callers', symbol: { ...symbol, filePath: '界'.repeat(121) } },
    { operation: 'path', from: symbol, to: { ...symbol, filePath: '/outside.ts' } },
  ]) {
    assert.deepEqual(decodeT3Query(query), query);
    assert.throws(() => decodeHostedQuery(query), Schema.isSchemaError);
  }
});

const names = (result: Answer) => result.nodes.map(node => node.name);
const groupNames = (result: Answer, key: 'callers' | 'tests') =>
  result.symbolGroups[0]![key].map(id => result.nodes.find(node => node.id === id)!.name);

test('repository world graph retains real native call and import evidence across a dirty checkout update', async t => {
  const { root, reader, run, git } = await fixture(t);
  git('-C', root, 'add', '.');
  git('-C', root, 'commit', '-qm', 'graph fixture');
  const environmentId = 'world-native-fixture';
  const input = { paths: ['src', 'lib.rs'], environmentId,
    checkoutId: createHash('sha256').update(JSON.stringify([environmentId, root])).digest('hex'),
    head: git('-C', root, 'rev-parse', 'HEAD').toString().trim() };
  const decode = Schema.decodeUnknownSync(RepositoryGraph);
  const outline = await run({ operation: 'symbols', filePath: symbol.filePath });
  const greet = outline.nodes.find(node => node.name === 'greet');
  const first = decode(await reader.query(null, { worldGraph: input }));
  assert.equal(first.state, 'partial');
  assert.ok(first.nodes.some(node => node.id === greet?.id && node.path === symbol.filePath));
  const byId = new Map(first.nodes.map(node => [node.id, node]));
  assert.ok(first.edges.some(edge => edge.kind === 'calls' && edge.target === greet?.id &&
    byId.get(edge.source)?.path === 'src/use.ts'));
  assert.ok(first.edges.some(edge => edge.kind === 'imports' && edge.authority === 'module_resolved' &&
    byId.get(edge.source)?.path === 'src/use.ts' && byId.get(edge.target)?.path === symbol.filePath));
  assert.ok(first.edges.every(edge => ['syntax_exact', 'name_resolved', 'compiler_or_lsp_resolved', 'module_resolved'].includes(edge.authority)));
  assert.equal(first.coverage.filesIndexed, 4);
  assert.equal((await reader.query<{ generation: unknown }>(null, { worldGraph: input })).generation, first.generation);
  await writeFile(join(root, symbol.filePath), 'export function renamed() {}\n');
  const changed = decode(await reader.query(null, { worldGraph: input }));
  assert.equal(changed.state, 'partial');
  assert.notEqual(changed.generation, first.generation);
  assert.ok(!changed.nodes.some(node => node.id === greet?.id));
  assert.ok(!changed.edges.some(edge => edge.source === greet?.id || edge.target === greet?.id));
  const stale = decode(await reader.query(null, { worldGraph: { ...input, head: '0'.repeat(40) } }));
  assert.equal(stale.state, 'stale');
  assert.deepEqual(stale.edges, []);
});

test('a small caller query refreshes only the index that includes non-source mentions', async t => {
  const { root, run } = await fixture(t);
  await writeFile(join(root, 'notes.txt'), 'greet\n');
  const refresh = rs.spyOn(WordIndex.prototype, 'refresh');
  const answer = await run({ operation: 'callers', symbol });
  assert.deepEqual(names(answer), ['greet', 'caller']);
  assert.ok(answer.coverage.limitations.some(note => note.includes('notes.txt')));
  assert.equal(refresh.mock.calls.length, 1);
});

test('project queries preserve native symbol and call evidence, UTF-16 locations and shortest routes', async t => {
  const { run, reader } = await fixture(t);
  const outline = await run({ operation: 'symbols', filePath: symbol.filePath });
  assert.deepEqual(names(outline), ['greet', 'separate']);
  const [greet] = outline.nodes;
  assert.ok(greet);
  assert.deepEqual([greet.startLine, greet.startColumn, greet.endLine, greet.endColumn], [1, 7, 3, 1]);
  assert.equal(greet.isExported, true);
  assert.deepEqual(outline.sourceDigests, [{ path: symbol.filePath, verified: true,
    digest: createHash('sha256').update(definition).digest('hex') }]);
  const search = await run({ operation: 'search', text: 'GREE' });
  assert.equal(search.matches[0]?.symbol.id, greet?.id);
  const callers = await run({ operation: 'callers', symbol: { ...symbol, line: 2 } });
  assert.equal(callers.selection.state, 'matched');
  assert.deepEqual(names(callers), ['greet', 'caller']);
  assert.equal(callers.edges[0]?.kind, 'calls');
  assert.equal(callers.edges[0]?.referenceName, 'greet');
  assert.equal(callers.edges[0]?.evidenceGrade, 'static-candidate');
  assert.deepEqual([callers.edges[0]?.line, callers.edges[0]?.column], [2, caller.indexOf('greet()')]);
  const references = await run({ operation: 'references', symbol });
  assert.deepEqual(names(references), ['greet', 'caller', 'use.ts', 'defs.ts']);
  assert.deepEqual(references.edges.map(({ kind }) => kind), ['calls', 'imports', 'contains']);
  const container = references.nodes[3];
  assert.equal(container?.kind, 'file');
  assert.deepEqual([container?.startLine, container?.startColumn, container?.endLine, container?.endColumn], [1, 0, 5, 0]);
  const membership = references.edges[2];
  assert.deepEqual([membership?.source, membership?.target, membership?.line, membership?.column, membership?.evidenceGrade],
    [container?.id, greet?.id, null, null, 'static-candidate']);
  assert.deepEqual([references.edges[1]?.line, references.edges[1]?.column], [1, 9]);
  assert.deepEqual(names(await run({ operation: 'callees', symbol: { name: 'caller' } })), ['caller', 'greet']);
  const impact = await run({ operation: 'impact', symbol });
  assert.deepEqual(names(impact), ['greet', 'caller', 'use.ts', 'reaches', 'reach.test.ts']);
  assert.deepEqual(impact.edges.map(edge => edge.kind), ['calls', 'imports', 'calls', 'imports']);
  const route = { operation: 'path', from: { name: 'reaches' }, to: symbol };
  assert.equal((await run({ ...route, depth: 1 })).pathSearch.found, false);
  const found = await run(route);
  assert.equal(found.pathSearch.found, true);
  assert.deepEqual(names(found), ['reaches', 'caller', 'greet']);
  assert.deepEqual(found.edges.map(edge => [edge.source, edge.target]),
    found.nodes.slice(1).map((node, i) => [found.nodes[i]?.id, node.id]));
  const legacy = await reader.query<Evidence>(null, { path: 'lib.rs', symbol: 'target' });
  assert.equal(legacy.reused, true);
  assert.deepEqual(legacy.tests.map(item => item.name), ['checks']);
});

test('callback-local requires keep same-named exports separate across tests', async t => {
  const { root, run } = await fixture(t);
  const suite = 'src/both.test.ts';
  await writeFile(join(root, 'src/alpha.ts'), 'export function run(n: number) { return n + 1 }\n');
  await writeFile(join(root, 'src/beta.ts'), 'export function run(n: number) { return n - 1 }\n');
  await writeFile(join(root, suite), [
    "test('first', () => {",
    "  const { run } = require('./alpha')",
    '  expect(run(1)).toBe(2)',
    '})',
    "test('second', () => {",
    "  const { run } = require('./beta')",
    '  expect(run(1)).toBe(0)',
    '})',
    "test('own', () => { const run = (n: number) => n; run(1) })",
    "test('unknown', () => { run(1) })",
  ].join('\n'));
  for (const [filePath, title, line] of [['src/alpha.ts', 'first', 3], ['src/beta.ts', 'second', 7]] as const) {
    const target = { name: 'run', filePath };
    const callers = await run({ operation: 'callers', symbol: target });
    assert.deepEqual(callers.edges.map(edge => [edge.kind, edge.line]), [['calls', line]]);
    assert.deepEqual(groupNames(await run({ operation: 'tests', symbol: target }), 'tests'), [title]);
    const refs = await run({ operation: 'references', symbol: target });
    assert.deepEqual(refs.edges.filter(edge => edge.kind === 'calls').map(edge => edge.line), [line]);
    const incoming = await run({ operation: 'dependencies', filePath, direction: 'imported-by' });
    assert.deepEqual(incoming.files.map(row => row.path), [filePath, suite]);
  }

  await writeFile(join(root, suite), [
    "import { run, run as go } from './beta'",
    "test('renamed', () => { const { run: go } = require('./alpha'); go(1) })",
    "test('computed', () => { const { run } = require(path); run(1) })",
    "test('module', () => { go(1); run(1) })",
  ].join('\n'));
  for (const [filePath, title] of [['src/alpha.ts', 'renamed'], ['src/beta.ts', 'module']] as const) {
    const result = await run({ operation: 'tests', symbol: { name: 'run', filePath } });
    assert.deepEqual(groupNames(result, 'tests'), [title]);
  }

  const filePath = 'src/show.ts';
  await writeFile(join(root, filePath), "import { run } from './beta'; export function show(rows) { rows.map(({ run }) => run); return run(1) }");
  const callees = await run({ operation: 'callees', symbol: { name: 'show', filePath } });
  assert.deepEqual(callees.edges.map(edge => edge.referenceName), ['run']);
});

test('file impact identifies colliding methods only at unique source lines', async t => {
  const { root, reader } = await fixture(t);
  const path = 'src/library.ts';
  await writeFile(join(root, path), [
    'export class Writer { run() {} }',
    'export class Reader { run() {} }',
    'class A { stop() {} } class B { stop() {} }',
  ].join('\n'));
  const whole = await reader.query<Evidence>(null, { path });
  assert.equal(whole.selection, 'file');
  const methods = whole.symbols.filter(row => row.name === 'run').sort((a, b) => a.line - b.line);
  assert.deepEqual(methods.map(row => [row.line, row.qualifiedName]), [
    [1, path + '::Writer::run'], [2, path + '::Reader::run'],
  ]);
  const shared = whole.symbols.filter(row => row.name === 'stop');
  assert.deepEqual(shared.map(row => [row.line, row.qualifiedName]), [[3, undefined]]);
});

test('a TypeScript import by emitted .js name is evidence without a reaching call', async t => {
  const { root, run } = await fixture(t);
  const source = 'import { greet as alias } from "./defs.js";\nexport function caller() {}\n';
  await writeFile(join(root, 'src/use.ts'), source);
  const refs = await run({ operation: 'references', symbol });
  assert.deepEqual(refs.edges.map(({ kind, referenceName, line, column }) => [kind, referenceName, line, column]),
    [['imports', 'greet', 1, 9], ['contains', null, null, null]]);
  const dependency = await run({ operation: 'dependencies', filePath: 'src/use.ts', direction: 'imports' });
  const importer = await run({ operation: 'dependencies', filePath: symbol.filePath, direction: 'imported-by' });
  for (const answer of [dependency, importer]) {
    assert.deepEqual(answer.files.map(row => row.path).sort(), [symbol.filePath, 'src/use.ts']);
  }
  assert.deepEqual((await run({ operation: 'callers', symbol })).edges, []);
  assert.deepEqual(groupNames(await run({ operation: 'tests', symbol }), 'tests'), []);
});

test('dependencies join each related file to the queried one', async t => {
  const { root, run } = await fixture(t);
  const use = 'src/use.ts';
  await writeFile(join(root, use), 'import { greet } from "./defs";\nimport { separate } from "./defs";\n' + caller + '\nexport const other = separate();\n');
  const file = (path: string) => 'file:' + path;
  const joined = (answer: Answer) => answer.edges.map(edge => [edge.source, edge.target, edge.kind, edge.line, edge.referenceName]);
  const outgoing = await run({ operation: 'dependencies', filePath: use, direction: 'imports' });
  // One edge per statement, from the file that imports to the file it names, and one for the calls between them.
  assert.deepEqual(joined(outgoing), [
    [file(use), file(symbol.filePath), 'imports', 1, './defs'], [file(use), file(symbol.filePath), 'imports', 2, './defs'],
    [file(use), file(symbol.filePath), 'calls', 3, 'greet'],
  ]);
  const incoming = await run({ operation: 'dependencies', filePath: symbol.filePath, direction: 'imported-by' });
  assert.deepEqual(joined(incoming), joined(outgoing));
  for (const answer of [outgoing, incoming]) {
    assert.ok(answer.edges.every(edge => edge.evidenceGrade === 'static-candidate'));
    assert.deepEqual(answer.nodes.filter(node => node.kind === 'file').map(node => node.path).sort(), [symbol.filePath, use]);
  }

  // A call within one package needs no import. Its first site stands for the relation.
  await writeFile(join(root, 'go.mod'), 'module example.invalid/app\n\ngo 1.22\n');
  await writeFile(join(root, 'a.go'), 'package app\n\nfunc A() { B(); B() }\n');
  await writeFile(join(root, 'b.go'), 'package app\n\nfunc B() {}\n');
  const call = [file('a.go'), file('b.go'), 'calls', 3, 'B'];
  assert.deepEqual(joined(await run({ operation: 'dependencies', filePath: 'a.go', direction: 'imports' })), [call]);
  assert.deepEqual(joined(await run({ operation: 'dependencies', filePath: 'b.go', direction: 'imported-by' })), [call]);
  assert.deepEqual((await run({ operation: 'dependencies', filePath: 'b.go', direction: 'imports' })).edges, []);

  // A list that is cut still joins every file it shows.
  await Promise.all(Array.from({ length: 12 }, (_, i) => writeFile(join(root, 'src/many' + i + '.ts'), 'import { greet } from "./defs";\ngreet();\n')));
  const cut = await run({ operation: 'dependencies', filePath: symbol.filePath, direction: 'imported-by', limit: 5 });
  assert.equal(cut.coverage.resultLimitReached, true);
  const shown = cut.nodes.filter(node => node.kind === 'file' && node.path !== symbol.filePath).map(node => node.path);
  assert.ok(shown.length > 0);
  assert.deepEqual([...new Set(cut.edges.map(edge => edge.source))].sort(), shown.map(file).sort());
});

test('a literal dynamic import links files without claiming a call and disappears on edit', async t => {
  const { root, run } = await fixture(t);
  const page = 'src/page.tsx';
  const route = 'src/routes.tsx';
  await writeFile(join(root, page), 'export default function Screen() { return <div /> }\n');
  await writeFile(join(root, route), [
    "import { lazy } from 'react'",
    "const Screen = lazy(() => import('./page'))",
    'export function Route() { return <Screen /> }',
  ].join('\n'));
  const incoming = { operation: 'dependencies', filePath: page, direction: 'imported-by' };
  const outgoing = { operation: 'dependencies', filePath: route, direction: 'imports' };
  assert.deepEqual((await run(incoming)).files.map(row => row.path), [page, route]);
  assert.deepEqual((await run(outgoing)).files.map(row => row.path), [route, page]);
  const callers = await run({ operation: 'callers', symbol: { name: 'Screen', filePath: page } });
  assert.deepEqual(callers.edges, []);
  await writeFile(join(root, route), "const path = './page'; export const load = () => import(path)\n");
  assert.deepEqual((await run(incoming)).files.map(row => row.path), [page]);
});

test('multiline module statements and binding sites have separate verified UTF-16 spans', async t => {
  const { root, run } = await fixture(t);
  const prefix = '/* 😀 */ ';
  const source = prefix + 'import {\n  greet as alias, separate\n} from "./defs.js"; // trailing\n' +
    'import "./defs";\nexport function caller() { alias(); }\n';
  await writeFile(join(root, 'src/use.ts'), source);
  const inbound = await run({ operation: 'dependencies', filePath: symbol.filePath, direction: 'imported-by' });
  const imports = inbound.nodes.filter(node => node.kind === 'import');
  assert.deepEqual(imports.map(n => [n.name, n.startLine, n.startColumn, n.endLine, n.endColumn]), [
    ['./defs.js', 1, prefix.length, 3, '} from "./defs.js";'.length],
    ['./defs', 4, 0, 4, 'import "./defs";'.length],
  ]);
  assert.equal(new Set(imports.map(node => node.id)).size, 2);
  assert.deepEqual(inbound.sourceDigests.find(row => row.path === 'src/use.ts'),
    { path: 'src/use.ts', digest: createHash('sha256').update(source).digest('hex'), verified: true });
  const refs = await run({ operation: 'references', symbol });
  const binding = refs.edges.find(row => row.kind === 'imports');
  assert.deepEqual([binding?.line, binding?.column, binding?.referenceName], [2, 2, 'greet']);
  const noDeclaration = await run({ operation: 'affected', filePath: 'src/use.ts', lineRanges: [{ start: 1, end: 4 }] });
  assert.deepEqual(noDeclaration.nodes, []);
  const outbound = await run({ operation: 'dependencies', filePath: 'src/use.ts', direction: 'imports' });
  assert.deepEqual(names(outbound), ['use.ts', 'defs.ts', 'greet', 'separate']);
  assert.deepEqual(outbound.edges.map(({ source, target, kind, line, column, referenceName }) =>
    [source, target, kind, line, column, referenceName]),
  [
    ['file:src/use.ts', 'file:src/defs.ts', 'imports', 1, prefix.length, './defs.js'],
    ['file:src/use.ts', 'file:src/defs.ts', 'imports', 4, 0, './defs'],
    ['file:src/use.ts', 'file:src/defs.ts', 'calls', 5, 'export function caller() { '.length, 'greet'],
  ]);
});

test('removing only the call preserves dependency evidence without claiming callers or test reachability', async t => {
  const { root, run } = await fixture(t);
  const use = 'src/use.ts', test = 'src/reach.test.ts';
  const line = 'export function caller() { const label = "😀"; greet(); unknown(); }';
  const source = 'import { greet } from "./defs";\n' + line + '\n';
  const edit = source.replace('greet();', '    42 ;');
  assert.equal(Buffer.byteLength(source), Buffer.byteLength(edit));
  await writeFile(join(root, use), source);
  const affected = { operation: 'affected', filePath: symbol.filePath, lineRanges: [{ start: 2, end: 2 }] };
  const before = await run(affected);
  assert.deepEqual(groupNames(before, 'callers'), ['caller']);
  assert.deepEqual(groupNames(before, 'tests'), ['reaches']);
  assert.deepEqual(before.edges.map(edge => edge.kind), ['calls', 'calls', 'imports']);
  for (const operation of ['references', 'callers', 'impact', 'tests']) {
    const answer = await run({ operation, symbol });
    const from = answer.nodes.find(node => node.name === 'caller');
    assert.deepEqual(answer.unresolvedReferences, [{ from: from?.id, name: 'unknown', kind: 'calls',
      filePath: use, language: 'typescript', line: 2, column: line.indexOf('unknown()'), candidates: [] }]);
    assert.equal(answer.sourceDigests.find(row => row.path === use)?.digest, createHash('sha256').update(source).digest('hex'));
  }
  await writeFile(join(root, use), edit);
  assert.deepEqual((await run({ operation: 'freshness' })).index.changedPaths, [use]);
  const after = await run(affected);
  assert.equal(after.index.generation, before.index.generation + 1);
  assert.deepEqual(groupNames(after, 'callers'), []);
  assert.deepEqual(groupNames(after, 'tests'), []);
  assert.deepEqual(after.edges.map(row => row.kind), ['imports']);
  assert.deepEqual(after.sourceDigests.find(row => row.path === use),
    { path: use, verified: true, digest: createHash('sha256').update(edit).digest('hex') });
  assert.deepEqual((await run({ operation: 'callers', symbol })).edges, []);
  const tests = await run({ operation: 'tests', symbol });
  assert.deepEqual(groupNames(tests, 'tests'), []);
  assert.deepEqual(tests.edges, []);
  const impact = await run({ operation: 'impact', symbol });
  assert.deepEqual(names(impact), ['greet', 'use.ts', 'reach.test.ts']);
  assert.deepEqual(impact.edges.map(edge => [edge.kind, edge.line, edge.column]), [['imports', 1, 9], ['imports', 1, 0]]);
  assert.deepEqual(names(await run({ operation: 'impact', symbol, depth: 1 })), ['greet', 'use.ts']);
  assert.deepEqual(impact.unresolvedReferences, []);
  const route = await run({ operation: 'path', from: { name: 'reaches', filePath: test }, to: symbol });
  assert.equal(route.pathSearch.found, false);
  assert.deepEqual([route.nodes, route.edges], [[], []]);
  assert.deepEqual(route.selection.candidates.map(node => node.path), [test, symbol.filePath]);
  assert.deepEqual(route.sourceDigests, [
    { path: test, verified: true, digest: createHash('sha256').update(
      'import { caller } from "./use";\nexport function reaches() { caller(); }\n').digest('hex') },
    { path: symbol.filePath, verified: true, digest: createHash('sha256').update(definition).digest('hex') },
  ]);
});

test('affected ranges, reaching tests and file dependencies stay tied to extracted occurrences', async t => {
  const { run } = await fixture(t);
  const result = await run({ operation: 'affected', filePath: symbol.filePath, lineRanges: [{ start: 2, end: 2 }] });
  assert.equal(result.symbolGroups.length, 1);
  assert.equal(result.symbolGroups[0]?.symbol, result.nodes.find(node => node.name === 'greet')?.id);
  assert.deepEqual(groupNames(result, 'callers'), ['caller']);
  assert.deepEqual(groupNames(result, 'tests'), ['reaches']);
  const crowded = await run({ operation: 'affected', filePath: symbol.filePath,
    lineRanges: [{ start: 3, end: 4 }, { start: 2, end: 3 }], limit: 2 });
  assert.deepEqual(names(crowded), ['greet', 'separate']);
  assert.deepEqual(crowded.symbolGroups.map(group => group.symbol), crowded.nodes.map(node => node.id));
  assert.equal(crowded.coverage.resultLimitReached, true);
  assert.deepEqual(groupNames(await run({ operation: 'tests', symbol, depth: 1 }), 'tests'), []);
  const rust = await run({ operation: 'tests', symbol: { name: 'target' } });
  assert.deepEqual(groupNames(rust, 'tests'), ['checks']);
  assert.equal(rust.nodes.find(node => node.name === 'checks')?.startLine, 4);
  for (const [filePath, direction] of [['src/use.ts', 'imports'], [symbol.filePath, 'imported-by']]) {
    const dependencies = await run({ operation: 'dependencies', filePath, direction });
    assert.deepEqual(dependencies.files.map(file => file.path).sort(), [symbol.filePath, 'src/use.ts']);
  }
});

test('freshness never builds and compares saved bytes against the retained generation', async t => {
  const { root, run } = await fixture(t);
  const freshness = { operation: 'freshness' };
  assert.equal((await run(freshness)).index.state, 'unindexed');
  assert.equal((await run(freshness)).index.generation, 0);
  const status = await run({ operation: 'status' });
  assert.equal(status.coverage.state, 'partial');
  assert.deepEqual(status.coverage.indexedLanguages, ['rust', 'typescript']);
  assert.equal(status.stats?.files, 4);
  assert.equal((await run(freshness)).index.state, 'partial');
  await writeFile(join(root, symbol.filePath), 'export function changed() {}\n');
  const stale = await run(freshness);
  assert.equal(stale.index.state, 'stale');
  assert.deepEqual(stale.index.changedPaths, [symbol.filePath]);
  assert.equal(stale.index.generation, status.index.generation);
  assert.equal((await run(freshness)).index.state, 'stale');
  const next = await run({ operation: 'symbols', name: 'changed' });
  assert.deepEqual(names(next), ['changed']);
  assert.equal(next.index.generation, status.index.generation + 1);
  await rm(join(root, symbol.filePath));
  assert.deepEqual((await run(freshness)).index.changedPaths, [symbol.filePath]);
});

test('a listed file of an unsupported type says so, and an unknown one is missing', async t => {
  const { reader, run, root } = await fixture(t);
  await writeFile(join(root, 'notes.txt'), 'greet\n');
  for (const projectCode of [{ operation: 'symbols', filePath: 'notes.txt' },
    { operation: 'callers', symbol: { name: 'greet', filePath: 'notes.txt' } }]) {
    const result = await run(projectCode);
    assert.equal(result.coverage.state, 'unavailable');
    assert.equal(result.coverage.filesUnsupported, 1);
    assert.deepEqual(result.coverage.limitations, ['TraceDecay cannot read code in this type of file: notes.txt.']);
    assert.deepEqual(result.nodes, []);
  }
  assert.deepEqual(await reader.query(null, { projectCode: { operation: 'symbols', filePath: 'gone.txt' } }),
    { state: 'unavailable', cause: 'missing', retryable: false });
});

test('ambiguous and missing selectors abstain, invalid paths and unrelated repositories are refused', async t => {
  const { reader, run, root, git, temp } = await fixture(t);
  await writeFile(join(root, 'duplicate.ts'), 'export function greet() {}\n');
  const ambiguous = await run({ operation: 'callers', symbol: { name: 'greet' }, limit: 1 });
  assert.equal(ambiguous.selection.state, 'ambiguous');
  assert.equal(ambiguous.coverage.resultLimitReached, true);
  assert.deepEqual(ambiguous.edges, []);
  assert.equal((await run({ operation: 'callers', symbol: { ...symbol, line: 4 } })).selection.state, 'not-found');
  const path = await run({ operation: 'path', from: { name: 'caller' }, to: { name: 'greet' } });
  assert.equal(path.pathSearch.unresolvedEndpoint, 'to');
  const foreign = join(temp, 'foreign');
  git('init', '-q', foreign);
  await symlink(join(root, 'lib.rs'), join(root, 'alias.rs'));
  for (const projectCode of [{ operation: 'unknown' },
    { operation: 'callers', symbol: { name: 'target', filePath: '../lib.rs' } }]) {
    assert.deepEqual(await reader.query(null, { projectCode }), { state: 'unavailable', cause: 'invalid-input', retryable: false });
  }
  assert.deepEqual(await reader.query(null, { projectCode: { operation: 'symbols', filePath: 'alias.rs' } }),
    { state: 'unavailable', cause: 'missing', retryable: false });
  assert.deepEqual(await reader.query(foreign, { projectCode: { operation: 'status' } }), { state: 'unavailable', cause: 'missing', retryable: false });
  const pending = reader.query(null, { projectCode: { operation: 'status' } });
  reader.close();
  await assert.rejects(pending, { name: 'AbortError' });
});

test('dense results fit a query-v3 frame without orphaning evidence', async t => {
  const { run, root } = await fixture(t);
  await writeFile(join(root, 'dense.rs'), 'pub fn dense_target() {}\n' + Array.from({ length: 220 }, (_, i) =>
    'pub fn candidate_' + i + '() { dense_target(); }').join('\n'));
  const search = await run({ operation: 'search', text: 'candidate_', limit: 200 });
  assert.ok(search.matches.length > 0 && search.matches.length < 200);
  assert.equal(search.coverage.resultLimitReached, true);
  assert.deepEqual(search.matches.map(match => match.symbol), search.nodes);
  const callers = await run({ operation: 'callers', symbol: { name: 'dense_target' }, limit: 200 });
  assert.ok(callers.edges.length > 0);
  assert.equal(callers.coverage.resultLimitReached, true);
});

test('a linked checkout never borrows the main generation or its source evidence', async t => {
  const { root, temp, git, run } = await fixture(t);
  const linked = join(temp, 'linked');
  git('-C', root, 'worktree', 'add', '--quiet', '--orphan', linked);
  await writeFile(join(linked, 'lib.rs'), 'pub fn linked() { missing(); }\n');
  const main = await run({ operation: 'symbols', filePath: 'lib.rs' });
  assert.ok(names(main).includes('target'));
  assert.equal((await run({ operation: 'freshness' }, linked)).index.state, 'unindexed');
  const alias = join(temp, 'linked-alias');
  await symlink(linked, alias, 'dir');
  const result = await run({ operation: 'callees', symbol: { name: 'linked' } }, alias);
  const direct = await run({ operation: 'status' }, linked);
  assert.equal(direct.index.generation, result.index.generation);
  assert.notEqual(result.index.generation, main.index.generation);
  assert.deepEqual(names(result), ['linked']);
  assert.notEqual(result.sourceDigests[0]?.digest, main.sourceDigests[0]?.digest);
  assert.equal(result.unresolvedReferences[0]?.name, 'missing');
  assert.equal(result.unresolvedReferences[0]?.column, 'pub fn linked() { '.length);
  assert.equal(result.coverage.pendingReferences, 1);
  assert.deepEqual((await run({ operation: 'freshness' })).index, main.index);
  assert.deepEqual(names(await run({ operation: 'symbols', name: 'linked' })), []);
  assert.deepEqual(names(await run({ operation: 'symbols', filePath: 'lib.rs' }, linked)), ['linked']);
  assert.deepEqual(names(await run({ operation: 'symbols', filePath: 'lib.rs' })), names(main));
});

test('declaration discovery excludes tracked files that now belong to a nested checkout', async t => {
  const { root, run, git } = await fixture(t);
  const member = join(root, 'member');
  await mkdir(member);
  await writeFile(join(member, 'private.ts'), 'export function memberOnly() {}\nexport const x = 2;\n');
  git('-C', root, 'add', 'member/private.ts');
  git('-C', member, 'init', '-q', '-b', 'main');
  git('-C', member, 'add', 'private.ts');
  git('-C', member, 'commit', '-qm', 'member');
  await Promise.all(Array.from({ length: 70 }, (_, i) => writeFile(join(root, i + '.ts'), 'export const x = 1;\n')));
  const batches = rs.spyOn(CodeEngine.prototype, 'outline');
  await run({ operation: 'search', text: 'x' });
  const parsed = batches.mock.calls.flatMap(call => call[0].map(row => row.path));
  assert.ok(parsed.includes('0.ts'));
  assert.ok(!parsed.includes('member/private.ts'));
  // The only file that declares the name is not this checkout's.
  assert.deepEqual(names(await run({ operation: 'symbols', name: 'memberOnly' })), []);
});

test('checkout discovery finds a late method behind misleading mentions and refreshes one edited file', async t => {
  const { root, run } = await fixture(t);
  const file = 'z-last.ts';
  const method = (name: string) => 'export class Reader { ' + name + '() {} }\n';
  const noise = '// function readReceipt() {}\n' + '// ' + 'x'.repeat(2048) + '\n';
  await Promise.all(Array.from({ length: 520 }, (_, i) => writeFile(join(root, 'a' + i + '.ts'), noise)));
  await writeFile(join(root, file), method('readReceipt'));
  await writeFile(join(root, 'notes.md'), 'function readReceipt() {}');
  const query = { operation: 'symbols', name: 'readReceipt' };
  assert.deepEqual(names(await run(query)), ['readReceipt']);
  const batches = rs.spyOn(CodeEngine.prototype, 'declarationNames');
  const fresh = openReader({ projectId: 'fresh', workspaceRoot: root });
  t.onTestFinished(() => fresh.close());
  const read = async (projectCode: object) => validateResult(await fresh.query(null, { projectCode })) as Answer;
  // A checkout that nobody asked about is not analyzed to say so.
  for (const operation of ['status', 'freshness']) {
    const cold = await read({ operation });
    assert.equal(cold.index.state, 'unindexed');
    assert.equal(cold.coverage.filesListed, 526);
  }
  assert.equal(batches.mock.calls.length, 0);
  assert.deepEqual(names(await read(query)), ['readReceipt']);
  assert.equal((await read({ operation: 'status' })).index.state, 'partial');
  await writeFile(join(root, file), method('readInvoice'));
  const stale = await read({ operation: 'freshness' });
  // Another file can take its place in the sample.
  assert.ok(stale.index.changedPaths.includes(file));
  assert.equal(stale.index.state, 'stale');
  assert.deepEqual(names(await read(query)), []);
  await writeFile(join(root, file), method('readReceipt'));
  const search = await read({ operation: 'search', text: 'readReceipt' });
  assert.deepEqual(names(search), ['readReceipt']);
  assert.equal(search.sourceDigests.find(row => row.path === file)?.verified, true);
  assert.ok(search.coverage.filesIndexed < 525);
  assert.ok(Buffer.byteLength(JSON.stringify(search)) < 65536);
  // Cached names belong to the reader, not the answer. A fresh reader answers the same query with the same text.
  const cached = (answer: Answer) => answer.coverage.limitations?.some(text => text.includes('cached separately'));
  const again = await read(query);
  assert.deepEqual(again.coverage.limitations, (await run(query)).coverage.limitations);
  assert.equal(cached(again), false);
});

test('the byte budget can hide a method even when all paths fit the file limit', async t => {
  const { root, run } = await fixture(t);
  const method = 'export class Reader { readReceipt() {} }\n';
  await writeFile(join(root, 'a.ts'), '// function readReceipt() {}' + 'x'.repeat(512 * 1024));
  await writeFile(join(root, 'z.ts'), method);
  assert.deepEqual(names(await run({ operation: 'symbols', name: 'readReceipt' })), ['readReceipt']);
});

test('a search refuses a file that Git started to ignore while it ran', async t => {
  const { root, run, reader } = await fixture(t);
  await Promise.all(Array.from({ length: 70 }, (_, i) => writeFile(join(root, 'entry' + i + '.ts'), 'export const a = 1;')));
  await writeFile(join(root, 'z-tail.ts'), 'export const lateName = 1;');
  const search = { operation: 'search', text: 'lateName' };
  const outline = CodeEngine.prototype.outline;
  rs.spyOn(CodeEngine.prototype, 'outline').mockImplementationOnce(async function (this: Engine, ...args) {
    const result = await outline.apply(this, args);
    await writeFile(join(root, '.gitignore'), 'z-tail.ts\n');
    return result;
  });
  assert.deepEqual(await reader.query(null, { projectCode: search }), { state: 'unavailable', cause: 'stale', retryable: true });
  assert.deepEqual(names(await run(search)), []);
});

test('literal queries can find late paths and status preserves the focused generation', async t => {
  const { root, run, git } = await fixture(t);
  await Promise.all(Array.from({ length: 75 }, (_, i) =>
    writeFile(join(root, 'a' + i + '.ts'), 'export function filler' + i + '() {}\n')));
  await writeFile(join(root, 'zz.ts'), 'export function distinctZebra() {}\n');
  const search = await run({ operation: 'search', text: 'DISTINCTzeb' });
  assert.deepEqual(names(search), ['distinctZebra']);
  assert.ok(search.coverage.filesSkipped > 0);
  git('-C', root, 'add', '.');
  await writeFile(join(root, 'zz.ts'), 'export function distinctZebraEdited() {}\n');
  assert.deepEqual(names(await run({ operation: 'search', text: 'ZebraEdited' })), ['distinctZebraEdited']);
  await writeFile(join(root, 'zz.ts'), 'export function distinctZebra() {}\n');
  assert.deepEqual(names(await run({ operation: 'symbols', name: 'distinctZebra' })), ['distinctZebra']);
  const focused = await run({ operation: 'symbols', filePath: 'zz.ts' });
  const status = await run({ operation: 'status' });
  assert.equal(status.index.generation, focused.index.generation);
  await writeFile(join(root, 'zz.ts'), 'export function changed() {}\n');
  assert.deepEqual((await run({ operation: 'freshness' })).index.changedPaths, ['zz.ts']);
  assert.equal((await run({ operation: 'status' })).index.generation, focused.index.generation + 1);
});

test('search finds a tracked file under an ignored directory alongside literal untracked paths', async t => {
  const { root, run, git } = await fixture(t);
  await Promise.all(Array.from({ length: 65 }, (_, i) =>
    writeFile(join(root, 'a' + i + '.ts'), 'export const filler' + i + ' = 0;\n')));
  await mkdir(join(root, 'zz'));
  await writeFile(join(root, 'zz/kept.ts'), 'export function mixedSourceTracked() {}\n');
  git('-C', root, 'add', '.');
  await writeFile(join(root, '.gitignore'), 'zz/\n');
  await writeFile(join(root, 'zz/ignored.ts'), 'export function mixedSourceIgnored() {}\n');
  await writeFile(join(root, 'z[1].ts'), 'export function mixedSourceNew() {}\n');
  const search = await run({ operation: 'search', text: 'MixedSource' });
  assert.deepEqual(names(search).sort(), ['mixedSourceNew', 'mixedSourceTracked']);

  // The untracked path list no longer fits in a single Git invocation.
  await Promise.all(Array.from({ length: 160 }, (_, i) =>
    writeFile(join(root, 'x'.repeat(100) + i + '.ts'), 'export const filler' + i + ' = 0;\n')));
  const crowded = await run({ operation: 'search', text: 'MixedSource' });
  assert.deepEqual(names(crowded).sort(), ['mixedSourceNew', 'mixedSourceTracked']);
  const symbols = await run({ operation: 'symbols', name: 'mixedSourceTracked' });
  assert.deepEqual(names(symbols), ['mixedSourceTracked']);
});

test('name-only search reads and ranks the implementation before tests and larger mentions', async t => {
  const { root, run } = await fixture(t);
  await Promise.all(Array.from({ length: 70 }, (_, i) =>
    writeFile(join(root, 'f' + i + '.ts'), 'export function filler' + i + '() {}\n')));
  // Two alphabetically earlier mentions fill the relevant byte budget exactly.
  await mkdir(join(root, 'a'));
  const mention = '// Gate\n';
  for (const name of ['a/big0.ts', 'a/big1.ts'])
    await writeFile(join(root, name), mention.repeat(512 * 1024 / mention.length));
  await writeFile(join(root, 'src/Gate.test.ts'),
    'import { Gate } from "./Gate";\ndescribe("Gate", () => { it("opens", () => new Gate()); });\n');
  await writeFile(join(root, 'src/Gate.ts'), 'export class Gate {}\n');

  const search = await run({ operation: 'search', text: 'Gate' });
  assert.deepEqual(search.matches.map(({ symbol }) => [symbol.name, symbol.kind, symbol.path]).slice(0, 2),
    [['Gate', 'class', 'src/Gate.ts'], ['Gate', 'function', 'src/Gate.test.ts']]);
});

test('name-only search prioritizes the matching filename in a small checkout', async t => {
  const { root, run } = await fixture(t);
  const mention = '// Gate\n';
  await writeFile(join(root, 'aaa.ts'), mention.repeat(512 * 1024 / mention.length));
  await writeFile(join(root, 'src/Gate.ts'), 'export class Gate {}\n');

  const search = await run({ operation: 'search', text: 'Gate' });
  assert.equal(search.matches[0]?.symbol.path, 'src/Gate.ts');
  assert.ok(search.coverage.filesSkipped > 0);
});

test('multiword search ranks joined names, then names with every word, then partial matches', async t => {
  const { root, run } = await fixture(t);
  await writeFile(join(root, 'src/bundle.ts'), ['release', 'bundleCache', 'signedBundleRelease', 'bundleReleaseStore',
    'bundle_release', 'unrelated'].map(name => 'export function ' + name + '() {}\n').join(''));
  await writeFile(join(root, 'src/lock.ts'), 'export function release() {}\n');
  const ranked = (result: Answer) => result.matches.map(({ symbol, score }) => [symbol.path, symbol.name, score]);

  const search = await run({ operation: 'search', text: ' Bundle  release ' });
  assert.deepEqual(ranked(search), [
    ['src/bundle.ts', 'bundle_release', 7],
    ['src/bundle.ts', 'release', 6],
    ['src/bundle.ts', 'bundleReleaseStore', 5],
    ['src/bundle.ts', 'signedBundleRelease', 4],
    ['src/lock.ts', 'release', 3],
    ['src/bundle.ts', 'bundleCache', 2],
    ['src/bundle.ts', 'unrelated', 1],
  ]);
  assert.deepEqual(ranked(await run({ operation: 'search', text: 'release bundle' })).map(row => row[1]).sort(),
    ranked(search).map(row => row[1]).sort());
  assert.ok(!search.coverage.limitations.some(text => text.startsWith('Search used')));

  const limited = await run({ operation: 'search', text: 'a bundle b c d1 d2 d3 d4 d5 d6 d7 release' });
  assert.ok(limited.coverage.limitations.some(text => text.startsWith('Search used 8 of 12 distinct words.')));
  assert.deepEqual(ranked(await run({ operation: 'search', text: 'release' })).map(row => row[2]), [4, 4, 2, 2, 2]);
});

test('multiword search samples a late file with every word before files that declare one', async t => {
  const { root, run } = await fixture(t);
  await Promise.all(Array.from({ length: 260 }, (_, i) =>
    writeFile(join(root, 'a' + i + '.ts'), 'export const bundle = ' + i + ';\n')));
  await writeFile(join(root, 'zz.ts'), 'export class SignedBundleRelease {}\n');

  const search = await run({ operation: 'search', text: 'bundle release', limit: 20 });
  assert.deepEqual([search.matches[0]?.symbol.path, search.matches[0]?.symbol.name], ['zz.ts', 'SignedBundleRelease']);
  assert.equal(search.coverage.filesIndexed, 256);
  assert.equal(search.coverage.resultLimitReached, true);
  assert.ok(search.coverage.limitations.some(text => text.startsWith('5 of 261 source files matching the query')));
});

test('a search parses only files that can match and resumes a scan that was stopped', async t => {
  const { root, reader, run } = await fixture(t);
  // The word index takes these for declarations. The parser does not list them.
  await Promise.all(Array.from({ length: 600 }, (_, i) =>
    writeFile(join(root, 'a' + String(i).padStart(3, '0') + '.ts'), 'declare module "x" { const bundle: 1; }\nexport const entry' + i + ' = 1;\n')));
  await Promise.all(Array.from({ length: 300 }, (_, i) =>
    writeFile(join(root, 'b' + i + '.ts'), 'declare module "x" { const release: 1, bundle: 1; }\nexport const other' + i + ' = 1;\n')));
  await writeFile(join(root, 'zz.ts'), 'export class SignedBundleRelease {}\n');
  const discover = CodeEngine.prototype.declarationNames;
  const batches: string[][] = [];
  let stopAt = Infinity;
  rs.spyOn(CodeEngine.prototype, 'declarationNames').mockImplementation(function (this: Engine, rows) {
    if (batches.length === stopAt) return Promise.reject(new Error('stopped'));
    batches.push(rows.map(row => row.path));
    return discover.call(this, rows);
  });
  // A name with both words can only come from a file with both words.
  const both = await run({ operation: 'search', text: 'bundle release' });
  assert.equal(names(both)[0], 'SignedBundleRelease');
  // Of the files that hold the words apart, only some are read.
  assert.equal(batches.flat()[0], 'zz.ts');
  assert.equal(batches.flat().length, 257);
  assert.ok(batches.flat().every(path => !path.startsWith('a')));

  const single = { operation: 'search', text: 'bundle' };
  stopAt = batches.length + 1;
  assert.deepEqual(await reader.query(null, { projectCode: single }), { state: 'unavailable', cause: 'internal', retryable: false });
  const parsed = batches.at(-1)!.length;
  assert.equal(parsed, 512);
  stopAt = Infinity;
  batches.length = 0;
  // The standalone server closes a reader when a deadline stops its query.
  await reader.close();
  const next = openReader({ projectId: 'fixture', workspaceRoot: root });
  t.onTestFinished(() => next.close());
  assert.deepEqual(names(await next.query(null, { projectCode: single })), ['SignedBundleRelease']);
  // 901 files seem to declare the word. Neither the first search's files nor the finished batch are parsed again.
  const again = batches.flat();
  assert.equal(new Set(again).size, again.length);
  assert.ok(again.length <= 901 - parsed, `parsed ${again.length} files again`);
});

test('a search reads project files, then generated ones, then vendored ones', async t => {
  const { root, run, git } = await fixture(t);
  const write = async (path: string, text: string) => {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), text);
  };
  const many = (count: number, path: (i: number) => string, text: (i: number) => string) => Promise.all(Array.from({ length: count }, (_, i) => write(path(i), text(i))));
  // The first three folders sort before `src`, so path order alone would read them first.
  await many(150, i => `.repos/pkg/v${i}.ts`, i => `export const beacon = ${i};\n`);
  await many(60, i => `api/g${i}.ts`, i => `// Generated by a script. DO NOT EDIT.\nexport const beacon = ${i};\n`);
  await many(60, i => `marked/m${i}.ts`, i => `export const beacon = ${i};\n`);
  await write('.gitattributes', 'marked/** linguist-generated\n');
  await many(30, i => `src/p${i}.ts`, i => `export const beacon = ${i};\n`);
  await write('src/late.ts', `${'\n'.repeat(20)}// Generated by hand.\nexport const beacon = 0;\n`);
  git('-C', root, 'add', '.');
  const search = (limit: number) => run({ operation: 'search', text: 'beacon', limit });
  const folders = (result: Answer) => [...new Set(result.matches.map(({ symbol }) => symbol.path.split('/')[0]))];
  const noted = (result: Answer) => result.coverage.limitations?.find(text => text.includes('Project files are read first'));

  const few = await search(10);
  assert.deepEqual([few.matches.length, folders(few)], [10, ['src']]);
  assert.equal(few.coverage.resultLimitReached, true);
  assert.ok(few.coverage.filesIndexed < 20);
  assert.match(noted(few) ?? '', /more matches than the answer shows.* 120 of those left out are generated and 150 are vendored/);

  const more = await search(40);
  assert.equal(more.matches.length, 40);
  assert.ok(folders(more)[0] === 'src' && folders(more).slice(1).every(folder => ['api', 'marked'].includes(folder!)));
  assert.equal(more.matches.filter(({ symbol }) => symbol.path.startsWith('src/')).length, 31);
  assert.match(noted(more) ?? '', / and 150 are vendored/);

  // A question that names a vendored file reads its package like project code.
  const named = await run({ operation: 'symbols', filePath: '.repos/pkg/v7.ts' });
  assert.deepEqual(names(named), ['beacon']);
  await write('.repos/pkg/only.ts', 'export const vendoredBeacon = 1;\n');
  assert.deepEqual(names(await run({ operation: 'search', text: 'vendoredBeacon' })), ['vendoredBeacon']);
});

test('a search never leaves out an exact name for weaker matches', async t => {
  const { root, run, git } = await fixture(t);
  const write = async (path: string, text: string) => {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), text);
  };
  await Promise.all(Array.from({ length: 300 }, (_, i) =>
    write(`src/p${i}.ts`, `export const beaconPart${i} = 1;\nexport const oldBeacon${i} = 1;\n`)));
  await Promise.all(Array.from({ length: 90 }, (_, i) => write(`.repos/pkg/v${i}.ts`, `export const beaconCopy${i} = 1;\n`)));
  await write('.repos/pkg/zz.ts', 'export class Holder {\n  Beacon() {}\n}\n');
  await write('node_modules/pkg/index.ts', 'export namespace Light { export const x = 1; }\n');
  git('-C', root, 'add', '-f', '.');
  const found = await run({ operation: 'search', text: 'Beacon', limit: 10 });
  assert.deepEqual([names(found)[0], found.matches[0]?.symbol.path, found.matches.length], ['Beacon', '.repos/pkg/zz.ts', 10]);
  assert.ok(found.matches.slice(1).every(({ symbol }) => symbol.path.startsWith('src/')));
  assert.ok(found.coverage.limitations.some(text =>
    / None of them declares exactly this name, but other matches may be among them\. .* 90 are vendored\. A match may be in one of them\./.test(text)));
});

test('a project file is not taken for generated or vendored code because of a word', async t => {
  const { root, run, git } = await fixture(t);
  const headers = {
    order: '// Do not edit the order of these.', ids: '// Maps ids generated by the server.', wrapped: '/*\n * ids\n * generated by the server\n */',
    module: '// This module caches keys that were generated from a seed.',
  };
  const markers = {
    plain: '// DO NOT EDIT.', tool: '// Generated by buf 1.2', go: '// Code generated by protoc-gen-go. DO NOT EDIT.', at: '/* @generated SignedSource<<1>> */',
    file: '# This file is automatically generated.', auto: '// Auto-generated from schema.json', hand: '// Do not modify this file by hand',
  };
  const write = async (path: string, text: string) => {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), text);
  };
  const body = 'export const lantern = 1;\n';
  await Promise.all([
    ...Object.entries(headers).map(([name, text]) => write(`own/${name}.ts`, text + '\n' + body)),
    ...['a', 'b', 'c'].map(name => write(`src/vendor/${name}/index.ts`, body)),
    ...Object.entries(markers).map(([name, text]) => write(`own/marked-${name}.ts`, text + '\n' + body)),
    ...['vendor/pkg/i.ts', 'svc/vendor/pkg/i.ts', 'third_party/pkg/i.ts', 'web/node_modules/@a/b/i.ts'].map(path => write(path, body)),
    write('svc/go.mod', 'module svc\n'),
    ...Array.from({ length: 300 }, (_, i) => write(`zz/f${i}.ts`, `export const lanternPart${i} = 1;\n`)),
  ]);
  git('-C', root, 'add', '-f', '.');
  const search = await run({ operation: 'search', text: 'lantern', limit: 18 });
  const paths = search.matches.map(({ symbol }) => symbol.path);
  const own = paths.slice(0, 7), generated = paths.slice(7, 14), vendored = paths.slice(14);
  assert.deepEqual(own.sort(), [...Object.keys(headers).map(name => `own/${name}.ts`), ...['a', 'b', 'c'].map(name => `src/vendor/${name}/index.ts`)].sort());
  assert.deepEqual(generated.sort(), Object.keys(markers).map(name => `own/marked-${name}.ts`).sort());
  assert.deepEqual(vendored.sort(), ['svc/vendor/pkg/i.ts', 'third_party/pkg/i.ts', 'vendor/pkg/i.ts', 'web/node_modules/@a/b/i.ts']);
});

test('a search shortens long signatures before it leaves a match out', async t => {
  const { root, run } = await fixture(t);
  const wide = Array.from({ length: 25 }, (_, i) => `parameterWithALongName${i}: ReadonlyMap<string, number>`).join(', ');
  await writeFile(join(root, 'src/wide.ts'), Array.from({ length: 50 }, (_, i) => `export function wide${i}(${wide}) {}\n`).join(''));
  const { matches, nodes } = await run({ operation: 'search', text: 'wide', limit: 50 });
  assert.equal(matches.length, 50);
  assert.deepEqual(matches.map(match => match.symbol), nodes);
  assert.ok(matches.every(({ symbol }) => symbol.signature?.startsWith('wide') || symbol.signature?.includes('function wide')));
  const [one] = (await run({ operation: 'search', text: 'wide7', limit: 50 })).matches;
  assert.ok((one?.symbol.signature?.length ?? 0) > 1000);
});

test('a shortened signature never ends in half a character', async t => {
  const { root, run } = await fixture(t);
  // One name is a letter longer, so every cut falls inside a character of one of them.
  const wide = ['even', 'other'].flatMap(name => Array.from({ length: 25 }, (_, i) =>
    `export function wide_${name}${10 + i}(face = "${'😀'.repeat(900)}") {}\n`));
  await writeFile(join(root, 'src/wide.ts'), wide.join(''));
  const { matches } = await run({ operation: 'search', text: 'wide', limit: 50 });
  assert.equal(matches.length, 50);
  assert.ok(matches.every(({ symbol }) => symbol.signature?.endsWith('…') && symbol.signature.isWellFormed()));
});

test('a search reads the checkout once and then only the files that changed', async t => {
  const { root, reader } = await fixture(t);
  await Promise.all(Array.from({ length: 80 }, (_, i) => writeFile(join(root, `f${i}.ts`), `export const beacon${i} = 1;\n`)));
  await writeFile(join(root, 'quiet.ts'), 'export const silent = 1;\n');
  // A change this recent could hide a second one, so such a file is read again.
  await setTimeout(2100);
  const { refresh } = WordIndex.prototype;
  let read: number | undefined;
  rs.spyOn(WordIndex.prototype, 'refresh').mockImplementation(async function (this: Words, ...args) {
    const view = await refresh.apply(this, args);
    read = view.changed;
    return view;
  });
  const search = (from: Reader) => from.query(null, { projectCode: { operation: 'search', text: 'beacon', limit: 200 } });
  const first = await search(reader);
  assert.ok((read ?? 0) > 80);
  await reader.close();
  // The index belongs to the process, so another reader starts from it.
  const next = openReader({ projectId: 'fixture', workspaceRoot: root });
  t.onTestFinished(() => next.close());
  assert.deepEqual(names(await search(next)), names(first));
  assert.equal(read, 0);
  const { atime, mtime } = await stat(join(root, 'quiet.ts'));
  await writeFile(join(root, 'quiet.ts'), 'export const beacon = 1;\n');
  await utimes(join(root, 'quiet.ts'), atime, mtime);
  assert.equal(names(await search(next))[0], 'beacon');
  assert.equal(read, 1);
  await rm(join(root, 'f7.ts'));
  await writeFile(join(root, 'added.ts'), 'export const beaconAdded = 1;\n');
  const later = names(await search(next));
  assert.ok(later.includes('beaconAdded') && !later.includes('beacon7'));
  assert.equal(read, 2);
});

test('a search that runs out of time is reported as incomplete or as a timeout', async t => {
  const { root, git } = await fixture(t);
  await Promise.all(Array.from({ length: 260 }, (_, i) =>
    writeFile(join(root, 'a' + i + '.ts'), 'export const bundle' + i + ' = 1;\n')));
  await writeFile(join(root, 'zz.ts'), 'export class Bundle {}\n');
  git('-C', root, 'add', '.');

  // `started` settles once the slow Git command of a read runs.
  let slow: string | undefined, started: (value?: unknown) => void;
  type ExecFile = (file: string, args: string[], ...rest: unknown[]) => ChildProcess;
  const { execFile } = childProcess, stalled: ChildProcess[] = [];
  const start = execFile as ExecFile;
  const stall: ExecFile = (file, args, ...rest) => {
    if (slow === undefined || !args.includes(slow)) return start(file, args, ...rest);
    const child = start('sleep', ['60'], ...rest);
    stalled.push(child);
    setImmediate(started);
    return child;
  };
  const mock = rs.spyOn(childProcess, 'execFile').mockImplementation(stall as typeof execFile);
  syncBuiltinESMExports();
  t.onTestFinished(() => { mock.mockRestore(); syncBuiltinESMExports(); });

  type Worker = { read(frame: object): Effect.Effect<Reply, unknown>; close(): Promise<void> };
  // The JavaScript worker's Effects have `any` requirements, which no narrower type overlaps.
  const worker = createWorker(
    { projectId: 'fixture', workspaceRoot: root }, createRequire(import.meta.url)(nativeAddon)) as unknown as Worker;
  t.onTestFinished(() => worker.close());
  const timed = <A, E>(read: Effect.Effect<A, E>, command?: string) => {
    slow = command;
    const waiting = new Promise(resolve => { started = resolve; });
    return Effect.runPromise(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(read);
      if (command) {
        // A read that ends early never gets there. Let its own result fail the test.
        yield* Effect.race(Effect.promise(() => waiting), Fiber.await(fiber));
        yield* TestClock.adjust(10_000);
      }
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestClock.layer())));
  };
  type Queries = Parameters<Parameters<Parameters<typeof makeLspFeatures>[0]['withQueries']>[1]>[0] & {
    checkoutId: string; partialProjectCode(query: object): Effect.Effect<Reply, unknown>;
  };
  const standalone = <A, E>(use: (queries: Queries) => Effect.Effect<A, E>) => Effect.scoped(
    Effect.flatMap(openStandaloneQueries!({ root }) as Effect.Effect<Queries, unknown, Scope.Scope>, use));
  const editor = standalone(queries => makeLspFeatures({
    checkout: { root, bases: [root], outputBase: root, checkoutId: queries.checkoutId },
    withQueries: (_stage, use) => use(queries),
  })['workspace/symbol']!({ query: 'bundle' }, { documents: new Map(), desynchronized: false }));
  const refused = responseError(await timed(Effect.flip(editor), 'ls-files'), root);
  assert.equal(refused.code, -32803);
  const { diagnostic } = refused.data as { diagnostic: { recovery: string } };
  assert.match(diagnostic.recovery, /^Git did not finish reading .* in time/);
  assert.ok(stalled.length && stalled.every(child => child.signalCode === 'SIGKILL'));
  // An editor's symbol list has no place for the limitation, so it waits for the whole scan.
  const [quick, slowly] = [await timed(editor), await timed(editor, 'check-attr')];
  assert.equal(quick[0]?.name, 'Bundle');
  assert.deepEqual(slowly, quick);

  const ask = (query: object, command?: string) => timed(worker.read({ input: { projectCode: query, partial: true } }), command);
  const query = { operation: 'search', text: 'bundle', limit: 20 };
  const incomplete = (result: unknown) => validateResult(result).coverage.limitations?.some(text => text.startsWith('This search is incomplete.'));
  // The files that can hold the best name are parsed first.
  const cut = await ask(query, 'check-attr');
  assert.ok(incomplete(cut));
  assert.equal(cut.matches[0]?.symbol.name, 'Bundle');
  // The complete ranking picks other files, which must not read as an edit.
  assert.equal((await ask({ operation: 'freshness' })).state, 'unavailable');
  const whole = await ask(query);
  assert.equal(incomplete(whole), false);
  assert.equal(whole.matches[0]?.symbol.name, 'Bundle');
  assert.equal(whole.matches.length, 20);
  assert.equal((await ask(query, 'ls-files')).cause, 'timeout');
  assert.deepEqual(await timed(worker.read({ input: { projectCode: query } }), 'ls-files'), { state: 'unavailable', cause: 'timeout', retryable: true });
  assert.ok(incomplete(await timed(standalone(queries => queries.partialProjectCode(query)), 'check-attr')));
});

test('name-only queries extract a late declaration when earlier mentions fill the sample', async t => {
  const { root, run } = await fixture(t);
  await Promise.all(Array.from({ length: 64 }, (_, i) =>
    writeFile(join(root, 'a' + i + '.test.ts'), 'export const mention = "greet";\n')));
  await writeFile(join(root, 'a-caller.ts'),
    '// function greet() {}\nimport { greet } from "./src/defs";\nexport function directCaller() { greet(); }\n');

  const search = await run({ operation: 'search', text: 'GREET' });
  assert.deepEqual(search.matches.map(match => match.symbol.path), [symbol.filePath]);
  assert.deepEqual(names(await run({ operation: 'symbols', name: 'greet' })), ['greet']);
  const query = { operation: 'callers', symbol: { name: 'greet' } };
  const calls = await run(query);
  assert.equal(calls.selection.state, 'matched');
  const [declaration] = calls.selection.candidates;
  assert.equal(declaration?.path, symbol.filePath);
  const caller = calls.nodes.find(node => node.name === 'directCaller' && node.path === 'a-caller.ts');
  assert.ok(calls.edges.some(edge => edge.source === caller?.id && edge.target === declaration?.id &&
    edge.kind === 'calls' && edge.evidenceGrade === 'static-candidate'));
  // The files left out do not hold the name.
  assert.equal(calls.coverage.state, 'partial');
  assert.ok(calls.coverage.filesSkipped > 0);

  await writeFile(join(root, symbol.filePath), 'export function renamed() {}\n');
  const freshness = await run({ operation: 'freshness' });
  assert.equal(freshness.index.state, 'stale');
  assert.ok(freshness.index.changedPaths.includes(symbol.filePath));
  assert.equal((await run(query)).selection.state, 'not-found');
});

test('path-qualified queries and the impact inspector retain distant callers beyond a crowded directory', async t => {
  const { root, run, reader } = await fixture(t);
  await Promise.all(Array.from({ length: 80 }, (_, i) =>
    writeFile(join(root, 'src', 'b' + i + '.ts'), 'export function spacer' + i + '() {}\n')));
  await mkdir(join(root, 'external'));
  await writeFile(join(root, 'external', 'late.test.ts'),
    'import { greet } from "../src/defs";\nexport function distantTest() { greet(); }\n');
  const callers = await run({ operation: 'callers', symbol });
  assert.ok(names(callers).includes('distantTest'));
  assert.ok(names(callers).includes('caller'));
  const tests = await run({ operation: 'tests', symbol });
  assert.ok(groupNames(tests, 'tests').includes('distantTest'));
  const affected = await run({ operation: 'affected', filePath: symbol.filePath, lineRanges: [{ start: 2, end: 2 }] });
  assert.ok(groupNames(affected, 'tests').includes('distantTest'));
  const impact = await reader.query<Evidence>(null, { path: symbol.filePath, symbol: symbol.name });
  assert.ok(impact.tests.some(row => row.name === 'distantTest'));
  assert.equal(impact.coverage.state, 'partial');
});

test('imported Effect.fn definitions retain their cross-file callers', async t => {
  const { root, run } = await fixture(t);
  await writeFile(join(root, 'src/plan.ts'), 'import * as Effect from "effect/Effect";\n' +
    'export const plan = Effect.fn("plan")(function* () { return 42; });');
  await writeFile(join(root, 'src/entry.ts'), 'import { plan } from "./plan";\n' +
    'export function compute() { return plan(); }');
  const result = await run({ operation: 'callers', symbol: { name: 'plan', filePath: 'src/plan.ts' } });
  assert.deepEqual(names(result), ['plan', 'compute']);
  assert.equal(result.edges[0]?.kind, 'calls');
});

test('changing the destination of a registered symlink cannot redirect a retained project reader', async t => {
  const { root, temp, git } = await fixture(t);
  const alias = join(temp, 'alias');
  await symlink(root, alias, 'dir');
  const reader = openReader({ projectId: 'fixture', workspaceRoot: alias });
  t.onTestFinished(() => reader.close());
  const input = { projectCode: { operation: 'symbols', filePath: 'lib.rs' } };
  const first = await reader.query(null, input);
  assert.equal(first.checkoutPath, alias);
  assert.ok(names(first).includes('target'));
  const foreign = join(temp, 'foreign');
  git('init', '-q', foreign);
  await writeFile(join(foreign, 'lib.rs'), 'pub fn elsewhere() {}');
  await rm(alias);
  await symlink(foreign, alias, 'dir');
  assert.deepEqual(await reader.query(null, input), { state: 'unavailable', cause: 'missing', retryable: false });
  assert.deepEqual(await reader.query(null, { survey: {
    directory: '', branches: false, environmentId: 'fixture', offset: 0,
  }}), { state: 'unavailable', cause: 'missing', retryable: false });
});

test('a retained reader refuses code, survey, and impact from a replacement at the registered path', async t => {
  const { root, temp, git, reader } = await fixture(t);
  const code = { projectCode: { operation: 'symbols', filePath: 'lib.rs' } };
  const survey = { survey: { directory: '', branches: false, environmentId: 'fixture', offset: 0 } };
  const impact = { path: 'lib.rs', symbol: 'target' };
  const linked = join(temp, 'linked');
  git('-C', root, 'worktree', 'add', '--quiet', '--orphan', linked);
  await writeFile(join(linked, 'lib.rs'), 'pub fn linked() {}\n');
  assert.ok(names(await reader.query(null, code)).includes('target'));
  assert.ok((await reader.query<Survey>(null, survey)).entries.some(entry => entry.path === 'lib.rs'));
  assert.equal((await reader.query(null, impact)).state, 'ready');
  assert.deepEqual(names(await reader.query(linked, code)), ['linked']);

  const replacement = join(temp, 'replacement');
  git('init', '-q', replacement);
  await writeFile(join(replacement, 'lib.rs'), 'pub fn target() {}\npub fn foreign() { target(); }\n');
  await rename(root, join(temp, 'moved'));
  await rename(replacement, root);
  for (const input of [code, { projectCode: { operation: 'freshness' } }, survey, impact]) {
    assert.deepEqual(await reader.query(null, input), { state: 'unavailable', cause: 'missing', retryable: false });
  }
  await rename(join(root, '.git'), join(temp, 'replacement-git'));
  await rename(join(temp, 'moved', '.git'), join(root, '.git'));
  assert.deepEqual(await reader.query(null, code), { state: 'unavailable', cause: 'missing', retryable: false });
  assert.deepEqual(await reader.query(linked, code), { state: 'unavailable', cause: 'missing', retryable: false });
});

test('a retained query rechecks Git identity before returning native code evidence', async t => {
  const { root, temp, git, reader, run } = await fixture(t);
  const replacement = join(temp, 'replacement');
  git('init', '-q', replacement);
  const code = { operation: 'symbols', filePath: 'lib.rs' };
  assert.ok(names(await run(code)).includes('target'));
  const select = CodeEngine.prototype.selectProjectCodeV1;
  const replaceGit = rs.spyOn(CodeEngine.prototype, 'selectProjectCodeV1').mockImplementationOnce(async function (this: Engine, ...args) {
    const value = await select.apply(this, args);
    await rename(join(root, '.git'), join(temp, 'old-git'));
    await rename(join(replacement, '.git'), join(root, '.git'));
    return value;
  });
  assert.deepEqual(await reader.query(null, { projectCode: code }), { state: 'unavailable', cause: 'stale', retryable: true });
  assert.equal(replaceGit.mock.calls.length, 1);
  assert.deepEqual(await reader.query(null, { projectCode: { operation: 'freshness' } }), { state: 'unavailable', cause: 'missing', retryable: false });
  assert.deepEqual(await reader.query(null, { survey: {
    directory: '', branches: false, environmentId: 'fixture', offset: 0,
  }}), { state: 'unavailable', cause: 'missing', retryable: false });
  assert.deepEqual(await reader.query(null, { path: 'lib.rs', symbol: 'target' }), { state: 'unavailable', cause: 'missing', retryable: false });
});

test('a retained reader follows Git branch switches within the same repository', async t => {
  const { root, git, reader, run } = await fixture(t);
  const main = git('-C', root, 'symbolic-ref', '--short', 'HEAD').toString().trim();
  git('-C', root, 'add', 'lib.rs');
  git('-C', root, 'commit', '-qm', 'main sources');
  const code = { operation: 'symbols', filePath: 'lib.rs' };
  const initial = await run(code);
  assert.ok(names(initial).includes('target'));
  git('-C', root, 'switch', '-qc', 'topic');
  await writeFile(join(root, 'lib.rs'), 'pub fn topic() {}\n');
  git('-C', root, 'commit', '-qam', 'topic sources');
  const switched = await run(code);
  assert.deepEqual(names(switched), ['topic']);
  assert.ok(switched.index.generation > initial.index.generation);
  assert.equal((await reader.query<Survey>(null, { survey: {
    directory: '', branches: false, environmentId: 'fixture', offset: 0,
  }})).branch, 'topic');
  git('-C', root, 'switch', '-q', main);
  assert.deepEqual(names(await run(code)), names(initial));
});

test('memory-only ranking works without a Git checkout', async t => {
  const reader = openReader({ projectId: 'fixture' });
  t.onTestFinished(() => reader.close());
  const [score] = await reader.query<{ scoreMillionths: number }[]>(null, { memoryRank: {
    query: 'sqlite',
    tokens: ['sqlite'],
    candidates: [{
      content: 'sqlite', entities: ['sqlite'], trust: 1, updatedAt: 1,
      retrievalCount: 0, fts: 1, jaccard: 1,
    }],
    now: 1,
  }});
  assert.equal(score?.scoreMillionths, 1_000_000);
});

test('status revalidates the generation with one native census and no graph copies', async t => {
  const { root, run } = await fixture(t);
  const census = rs.spyOn(CodeEngine.prototype, 'selectProjectCodeV1');
  const facts = rs.spyOn(CodeEngine.prototype, 'facts');
  const first = await run({ operation: 'status' });
  assert.equal(census.mock.calls.length, 1);
  assert.deepEqual(await run({ operation: 'status' }), first);
  assert.equal(census.mock.calls.length, 1);
  await writeFile(join(root, symbol.filePath), 'export function edited() {}');
  const next = await run({ operation: 'status' });
  assert.equal(next.index.generation, first.index.generation + 1);
  assert.equal(census.mock.calls.length, 2);
  assert.deepEqual(await run({ operation: 'status' }), next);
  assert.equal(census.mock.calls.length, 2);
  assert.equal(facts.mock.calls.length, 0);
});

test('name-only Rust receiver evidence stays heuristic, direct and separate from test reachability', async t => {
  const { run, root } = await fixture(t);
  await writeFile(join(root, 'chunk.rs'), 'pub struct Chunk;\nimpl Chunk {\n  pub fn set_prevent_integration(&mut self, value: bool) {}\n}\n');
  await writeFile(join(root, 'link.rs'), 'pub fn connect(new_chunk: &mut Chunk) { new_chunk.set_prevent_integration(true); }\n' +
    'pub fn unrelated(component: &mut Widget) { component.set_prevent_integration(true); }\n' +
    '#[test]\nfn reaches_connect() { connect(&mut Chunk); }\n');
  const symbol = { filePath: 'chunk.rs', name: 'set_prevent_integration' };
  const facts = rs.spyOn(CodeEngine.prototype, 'facts');
  const answer = await run({ operation: 'callers', symbol, depth: 2 });
  assert.equal(facts.mock.calls.length, 0);
  assert.deepEqual(names(answer), [symbol.name, 'connect']);
  assert.equal(answer.edges[0]?.evidenceGrade, 'heuristic-candidate');
  assert.equal(answer.edges[0]?.resolvedBy, 'heuristic_candidate');
  assert.equal(answer.edges[0]?.referenceName, 'new_chunk.set_prevent_integration');
  assert.equal(answer.edges[0]?.line, 1);
  assert.equal(answer.edges[0]?.column, 'pub fn connect(new_chunk: &mut Chunk) { new_chunk.'.length);
  assert.deepEqual(answer.unresolvedReferences[0]?.candidates, [answer.nodes[0]?.id]);
  const refs = await run({ operation: 'references', symbol });
  assert.deepEqual(refs.edges.filter(edge => edge.resolvedBy === 'heuristic_candidate'), answer.edges);
  assert.deepEqual(refs.unresolvedReferences.filter(row => row.candidates.length),
    answer.unresolvedReferences.filter(row => row.candidates.length));
  assert.equal((await run({ operation: 'path', from: {name:'connect'}, to:symbol })).pathSearch.found, false);
  assert.deepEqual(groupNames(await run({ operation: 'tests', symbol: { name: 'connect' } }), 'tests'), ['reaches_connect']);
  assert.deepEqual(groupNames(await run({ operation: 'tests', symbol }), 'tests'), []);

  const limited = await run({ operation: 'callers', symbol, limit: 1 });
  assert.deepEqual(names(limited), [symbol.name]);
  assert.deepEqual(limited.edges, []);
  assert.ok(limited.unresolvedReferences.every(row => row.from === limited.nodes[0]?.id && !row.candidates.length));
  assert.equal(limited.coverage.resultLimitReached, true);
  const limitedReferences = await run({ operation: 'callers', symbol, limit: 2 });
  assert.deepEqual(limitedReferences.edges, answer.edges);
  assert.equal(limitedReferences.unresolvedReferences.length, 2);
  assert.deepEqual(limitedReferences.unresolvedReferences[0], answer.unresolvedReferences[0]);
  // Every relation is shown. Only calls that belong to the shown declarations were cut.
  assert.equal(limitedReferences.coverage.resultLimitReached, false);
  assert.ok(limitedReferences.coverage.limitations.some(text => text.startsWith('Some unresolved calls were left out')));

  await writeFile(join(root, 'elsewhere.rs'), 'pub struct Other;\nimpl Other {\n  pub fn set_prevent_integration(&mut self, value: bool) {}\n}\n');
  assert.deepEqual(names(await run({ operation: 'callers', symbol })), [symbol.name]);
  const ambiguousRefs = await run({ operation: 'references', symbol });
  assert.ok(ambiguousRefs.edges.every(edge => edge.resolvedBy !== 'heuristic_candidate'));
});

test('imported-by resolves nearby relative modules before unrelated same-name paths fill the sample', async t => {
  const { run, root } = await fixture(t);
  await Promise.all(Array.from({ length: 75 }, (_, i) => writeFile(join(root, 'a' + i + '.ts'),
    'import { different } from "./elsewhere/defs";\nexport const unrelated' + i + ' = different;\n')));
  const result = await run({ operation: 'dependencies', filePath: symbol.filePath, direction: 'imported-by' });
  assert.deepEqual(result.files.map(file => file.path).sort(), ['src/defs.ts', 'src/use.ts']);
});

test('callers and importers beyond the old 64-file sample stay in one fresh roster', async t => {
  const { root, run } = await fixture(t);
  await mkdir(join(root, 'callers'));
  await Promise.all([
    ...Array.from({ length: 80 }, (_, i) => writeFile(join(root, 'src', 'b' + i + '.ts'),
      'export function spacer' + i + '() {}\n')),
    ...Array.from({ length: 90 }, (_, i) => writeFile(join(root, 'callers', 'c' + i + '.ts'),
      'import { greet } from "../src/defs";\nexport function c' + i + '() { greet(); }\n')),
    writeFile(join(root, 'callers', 'zz.test.ts'),
      'import { greet } from "../src/defs";\nexport function lateTest() { greet(); }\n'),
  ]);
  // The symbols of one file need no context.
  const unrelated = await run({ operation: 'symbols', filePath: 'lib.rs' });
  assert.equal(unrelated.stats?.files, 1);

  const importers = await run({ operation: 'dependencies', filePath: symbol.filePath, direction: 'imported-by', limit: 200 });
  const paths = importers.files.map(file => file.path);
  assert.equal(paths.filter(path => path.startsWith('callers/')).length, 91);
  assert.ok(paths.includes('src/use.ts'));
  assert.equal(importers.coverage.state, 'partial');
  assert.ok(importers.coverage.filesSkipped > 0);
  assert.equal(importers.coverage.limitations.some(text => text.includes('matching the query were not analyzed')), false);

  const callers = await run({ operation: 'callers', symbol, limit: 200 });
  assert.equal(callers.stats?.files, 93);
  assert.ok(names(callers).length > 64);
  const tests = await run({ operation: 'tests', symbol });
  assert.ok(groupNames(tests, 'tests').includes('lateTest'));

  const late = 'callers/c89.ts';
  await writeFile(join(root, late), 'export function c89() {}\n');
  const stale = await run({ operation: 'freshness' });
  assert.equal(stale.index.state, 'stale');
  assert.deepEqual(stale.index.changedPaths, [late]);
  const next = await run({ operation: 'callers', symbol, limit: 200 });
  assert.ok(next.index.generation > tests.index.generation);
  assert.equal(names(next).includes('c89'), false);
  // The same question again starts from the walk that answered it.
  assert.deepEqual(await run({ operation: 'callers', symbol, limit: 200 }), next);
});

test('large matching sources yield to the byte budget and the omission is reported', async t => {
  const { root, run } = await fixture(t);
  const padding = ('// ' + 'x'.repeat(76) + '\n').repeat(3000);
  await Promise.all(['big', 'zfar', 'fill'].map(name => mkdir(join(root, name))));
  await Promise.all([
    ...Array.from({ length: 70 }, (_, i) => writeFile(join(root, 'fill', 'f' + i + '.ts'),
      'export function filler' + i + '() {}\n')),
    ...Array.from({ length: 14 }, (_, i) => writeFile(join(root, 'big', 'm' + i + '.ts'),
      'import { greet } from "../src/defs";\nexport function big' + i + '() { greet(); }\n' + padding)),
    writeFile(join(root, 'zfar', 'late.ts'), 'import { greet } from "../src/defs";\nexport function late() { greet(); }\n'),
  ]);
  const callers = await run({ operation: 'callers', symbol });
  assert.ok(names(callers).includes('late'));
  assert.ok(names(callers).includes('caller'));
  const bigs = names(callers).filter(name => name.startsWith('big'));
  assert.ok(bigs.length >= 1 && bigs.length < 14);
  assert.equal(callers.coverage.state, 'partial');
  const omission = callers.coverage.limitations.find(text => text.includes('matching the query were not analyzed'));
  assert.match(omission ?? '', new RegExp('^' + (14 - bigs.length) + ' of 16 source files'));
  const status = await run({ operation: 'status' });
  assert.ok(status.coverage.limitations.includes(omission!));
  await writeFile(join(root, 'zfar', 'late.ts'), 'export function late() {}\n');
  const stale = await run({ operation: 'freshness' });
  assert.equal(stale.index.state, 'stale');
  assert.ok(stale.coverage.limitations.includes(omission!));
});

test('a walk in a large checkout finds an untracked caller in another folder', async t => {
  const { root, run, git } = await fixture(t);
  // Populate only the Git index, like a checkout with an absent vendor tree.
  const blob = git('-C', root, 'hash-object', '-w', symbol.filePath).toString().trim();
  execFileSync('git', ['-C', root, 'update-index', '--index-info'], {
    input: Array.from({ length: 4200 }, (_, i) => `100644 ${blob}\tvendor/pkg/file${i}.ts\n`).join(''),
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
  await mkdir(join(root, 'client'));
  await writeFile(join(root, 'client/remote.ts'),
    'import { greet } from "../src/defs";\nexport function outside() { greet(); }\n');
  const callers = await run({ operation: 'callers', symbol });
  assert.equal(callers.coverage.state, 'partial');
  assert.ok(callers.coverage.limitations.some(text => text.startsWith('Vendored folders were not searched')));
  // The caller sits outside the folder of the declaration and is not tracked yet.
  assert.deepEqual(names(callers).sort(), ['caller', 'greet', 'outside']);
  const path = await run({ operation: 'path', from: { name: 'outside', filePath: 'client/remote.ts' }, to: symbol });
  assert.equal(path.pathSearch.found, true);
  assert.deepEqual(names(path), ['outside', 'greet']);
  await writeFile(join(root, symbol.filePath), 'export function replacement() {}\n');
  assert.deepEqual((await run({ operation: 'freshness' })).index.changedPaths, [symbol.filePath]);
});

// More sources than one sample holds, so every file read has to be found.
async function monorepo(t: TestContext, files: Record<string, string>) {
  const made = await fixture(t);
  const all = { ...Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`filler/f${i}.ts`, `export const filler${i} = ${i};\n`])), ...files };
  for (const [path, text] of Object.entries(all)) {
    await mkdir(join(made.root, path, '..'), { recursive: true });
    await writeFile(join(made.root, path), text);
  }
  return made;
}

test('a checkout that fits in one sample resolves other packages and aliases by its own manifests', async t => {
  const { root, run, git } = await fixture(t);
  const manifest = 'packages/shared/package.json', shared = (name: string) => JSON.stringify({ name, exports: { './limits': './src/limits.ts' } }, null, 2);
  const files = {
    [manifest]: shared('@acme/shared'),
    'packages/shared/src/limits.ts': 'export const maxRows = 5;\n',
    'apps/web/package.json': '{ "name": "web", "dependencies": { "@acme/shared": "workspace:*" } }\n',
    'apps/web/tsconfig.json': '{ "compilerOptions": { "paths": { "~limits": ["../../packages/shared/src/limits.ts"] } } }\n',
    'apps/web/src/byPackage.ts': "import { maxRows } from '@acme/shared/limits';\nexport const rows = [maxRows];\n",
    'apps/web/src/byAlias.ts': "import { maxRows } from '~limits';\nexport const rows = [maxRows];\n",
    'apps/web/src/elsewhere.ts': "import { maxRows } from '@other/shared/limits';\nexport const rows = [maxRows];\n",
  };
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), text);
  }
  git('-C', root, 'add', '.');
  git('-C', root, 'commit', '-qm', 'packages');
  const linked = join(root, '../linked');
  git('-C', root, 'worktree', 'add', '-q', '-b', 'linked', linked);
  await writeFile(join(linked, manifest), shared('@acme/renamed'));
  const at = { filePath: 'packages/shared/src/limits.ts' }, both = ['apps/web/src/byAlias.ts', 'apps/web/src/byPackage.ts'];
  const users = async (selector: object, path: string | null = null) => {
    const { nodes, edges } = await run({ operation: 'references', symbol: { name: 'maxRows', ...selector } }, path);
    const paths = new Map(nodes.map(node => [node.id, node.path]));
    return [...new Set(edges.map(edge => paths.get(edge.source)))].filter(source => source !== at.filePath).sort();
  };
  assert.deepEqual(await users(at), both);
  assert.deepEqual(await users({}), both);
  // Each worktree is resolved by the manifests it holds itself.
  assert.deepEqual(await users(at, linked), ['apps/web/src/byAlias.ts']);
  assert.deepEqual(await users(at), both);
  await writeFile(join(root, manifest), shared('@acme/renamed'));
  assert.deepEqual((await run({ operation: 'freshness' })).index.changedPaths, [manifest]);
  assert.deepEqual(await users(at), ['apps/web/src/byAlias.ts']);
  // The keys of a manifest are no declarations that anyone looks for by name.
  assert.deepEqual((await run({ operation: 'search', text: 'dependencies' })).matches, []);
  assert.deepEqual((await run({ operation: 'symbols', name: 'dependencies' })).nodes, []);
});

test('outgoing calls follow package subpaths and re-exports beyond the nearest files', async t => {
  const filePath = 'apps/web/src/settings/Map.tsx', manifest = 'packages/client/package.json';
  const target = 'packages/client/src/graphBuilder.ts';
  const { root, run } = await monorepo(t, {
    [manifest]: JSON.stringify({ name: '@acme/client', exports: { './graph-builder': './src/graphBuilder.ts' } }),
    [target]: 'export function buildGraph() { return 1; }',
    'apps/web/tsconfig.json': JSON.stringify({ compilerOptions: { paths: { '~/*': ['./src/*'] } } }),
    'apps/web/src/index.ts': "export { refresh } from './remote.js';",
    'apps/web/src/remote.ts': 'export function refresh() {}',
    [filePath]: [
      "import { buildGraph } from '@acme/client/graph-builder';",
      "import { refresh } from '~/index';",
      'function useGraph() { refresh(); return buildGraph(); }',
      'export function MapView() { return useGraph(); }',
    ].join('\n'),
    ...Object.fromEntries(Array.from({ length: 70 }, (_, i) => [`apps/web/src/settings/near${i}.tsx`, 'export function buildGraph() {}'])),
  });
  const direct = { operation: 'callees', symbol: { name: 'useGraph', line: 3, filePath }, depth: 1, limit: 100 };
  const calls = await run(direct);
  const destinations = (answer: Reply) => answer.edges.filter(edge => edge.kind === 'calls')
    .map(edge => answer.nodes.find(node => node.id === edge.target)?.path).sort();
  assert.deepEqual(destinations(calls), ['apps/web/src/remote.ts', target]);
  assert.equal(calls.index.state, 'partial');
  assert.equal(calls.coverage.resultLimitReached, false);
  assert.ok(calls.coverage.filesIndexed < 20);
  const two = await run({ ...direct, symbol: { name: 'MapView', line: 4, filePath }, depth: 2 });
  assert.deepEqual(destinations(two), ['apps/web/src/remote.ts', filePath, target]);
  const dependencies = await run({ operation: 'dependencies', filePath, direction: 'imports' });
  assert.ok(dependencies.files.some(file => file.path === target));
  await writeFile(join(root, manifest), JSON.stringify({ name: '@acme/client', exports: {} }));
  assert.ok((await run({ operation: 'freshness' })).index.changedPaths.includes(target));
  const changed = await run(direct);
  assert.deepEqual(destinations(changed), ['apps/web/src/remote.ts']);
  assert.ok(changed.unresolvedReferences.some(row => row.name === 'buildGraph'));
});

test('a wide outgoing sample keeps the first package binding and reports the cut', async t => {
  const filePath = 'apps/web/view.ts';
  const modules = Array.from({ length: 405 }, (_, i) => `fn${i}`);
  const { run } = await monorepo(t, {
    'packages/tools/package.json': JSON.stringify({ name: 'tools', exports: { './*': './src/*.ts' } }),
    ...Object.fromEntries(modules.map(name => [`packages/tools/src/${name}.ts`, `export function ${name}() {}`])),
    [filePath]: modules.map(name => `import { ${name} } from 'tools/${name}';`).join('\n') +
      '\nexport function view() { fn0(); fn404(); }',
  });
  const answer = await run({ operation: 'callees', symbol: { name: 'view', filePath } });
  assert.deepEqual(answer.edges.map(edge => edge.referenceName), ['fn0']);
  assert.ok(answer.unresolvedReferences.some(row => row.name === 'fn404'));
  assert.equal(answer.coverage.state, 'partial');
  assert.ok(answer.coverage.limitations.some(note => note.includes('Some imported files')));
});

test('a walk crosses packages, barrels and several hops', async t => {
  const exports = { '.': './src/index.ts', './deep/thing-name': './src/deep/thingName.ts',
    ...Object.fromEntries(Array.from({ length: 900 }, (_, i) => [`./unused/${i}`, `./src/unused/${i}.ts`])) };
  const { run } = await monorepo(t, {
    'packages/core/package.json': JSON.stringify({ name: '@acme/core', exports }, null, 2),
    'packages/core/src/index.ts': "export * from './deep/thingName';\n",
    'packages/core/src/deep/thingName.ts': 'const make = f => f;\nexport function target() {}\nexport const built = make(target);\n',
    'apps/one/use.ts': "import { target } from '@acme/core';\nexport function direct() { target(); }\n",
    'apps/two/use.ts': "import { target } from '@acme/core/deep/thing-name';\nexport function byPath() { target(); }\n",
    'apps/two/far.ts': "import { byPath } from './use';\nexport function second() { byPath(); }\n",
    'apps/two/far.test.ts': "import { second } from './far';\ntest('reaches', () => { second(); });\n",
    'apps/two/beside.ts': "import { nothing } from './use';\nexport function beside() { nothing(); }\n",
    'apps/two/built.ts': "import { built } from '@acme/core';\nexport function usesConstant() { built(); }\n",
    // The same name from elsewhere, and a local that hides the import.
    'apps/three/other.ts': "import { target } from 'elsewhere';\nexport function unrelated() { target(); }\n",
    'apps/three/hidden.test.ts': "import { target } from '@acme/core';\ntest('hides it', () => wrap(() => { const target = () => 1; target(); }));\n",
  });
  const thing = { name: 'target', filePath: 'packages/core/src/deep/thingName.ts' };
  const callers = await run({ operation: 'callers', symbol: thing });
  assert.deepEqual(names(callers).sort(), ['byPath', 'direct', 'target']);
  // Each round of a walk builds a graph, but one question makes one generation.
  assert.equal(callers.index.generation, 1);
  assert.ok(callers.coverage.filesIndexed < 20);
  assert.deepEqual(names(await run({ operation: 'callers', symbol: { ...thing, name: 'built' } })).sort(), ['built', 'usesConstant']);
  const tests = await run({ operation: 'tests', symbol: thing });
  assert.deepEqual(groupNames(tests, 'tests'), ['reaches']);
  const impact = names(await run({ operation: 'impact', symbol: thing }));
  assert.ok(['direct', 'byPath', 'second', 'reaches'].every(name => impact.includes(name)));
  assert.equal(impact.includes('unrelated'), false);
  // This file imports `use.ts` for something that never reaches the target.
  assert.equal(impact.includes('beside.ts'), false);
  const path = await run({ operation: 'path', from: { name: 'reaches', filePath: 'apps/two/far.test.ts' }, to: thing });
  assert.deepEqual(names(path), ['reaches', 'second', 'byPath', 'target']);
  const affected = await run({ operation: 'affected', filePath: thing.filePath, lineRanges: [{ start: 2, end: 2 }] });
  assert.deepEqual([groupNames(affected, 'callers').sort(), groupNames(affected, 'tests')], [['byPath', 'direct'], ['reaches']]);
  const nowhere = await run({ operation: 'affected', filePath: thing.filePath, lineRanges: [{ start: 900, end: 900 }] });
  assert.equal(nowhere.coverage.state, 'partial');
});

test('impact stops at a file that loads itself or only forwards the name, and names the constants whose reads it cannot follow', async t => {
  const { run } = await monorepo(t, {
    'lib/base.ts': 'export function base() {}\nexport const limit = 5;\n',
    'app/page.ts': "import { base, limit } from '../lib/base';\nexport class Own {}\nexport function page() { base(); new Own(); return limit; }\nexport const again = () => import('./page');\nexport const plain = 1;\n",
    'app/plain.ts': "import { plain } from './page';\nexport const shown = [plain];\n",
    'app/facade.ts': "export { base } from '../lib/base';\nexport const label = 'facade';\n",
    'app/through.ts': "import { base } from './facade';\nexport function through() { base(); }\n",
    'app/labels.ts': "import { label } from './facade';\nexport const labels = [label];\n",
    'app/typed.ts': "import type { base } from '../lib/base';\nexport type Base = ReturnType<typeof base>;\nexport const size = 2;\n",
    'app/sizes.ts': "import { size } from './typed';\nexport const sizes = [size];\n",
    'app/make.ts': "import { Own } from './page';\nclass Local {}\nexport function make() { return [new Own(), new Local()]; }\n",
  });
  const impact = await run({ operation: 'impact', symbol: { name: 'base', filePath: 'lib/base.ts' } });
  assert.ok(['page', 'through', 'facade.ts'].every(name => names(impact).includes(name)));
  assert.ok(['plain.ts', 'labels.ts', 'sizes.ts'].every(name => !names(impact).includes(name)));
  const reads = await run({ operation: 'references', symbol: { name: 'limit', filePath: 'lib/base.ts' } });
  assert.equal(reads.coverage.state, 'partial');
  assert.ok(reads.coverage.limitations[0]?.includes('app/page.ts:3:52 (a use that is no resolved call)'));
  // Two classes made in one function are two uses.
  assert.deepEqual(names(await run({ operation: 'callers', symbol: { name: 'Own', filePath: 'app/page.ts' } })).sort(), ['Own', 'make', 'page']);
});

test('an answer that follows uses lists the mentions that it cannot explain and never says that it is complete', async t => {
  const { root, run } = await monorepo(t, {
    'lib/a.ts': 'export function used() {}\nexport class Box { open() {} }\n',
    'lib/barrel.ts': "import { used } from './a';\nexport { used };\n",
    'app/one.ts': "import * as lib from '../lib/barrel';\nexport function one() { lib.used(); }\n",
    'app/box.ts': 'export function other(box) { box.open(); }\n',
    'lib/menu.ts': 'function Popup() {}\nfunction Bar() {}\nexport { Popup as Dropdown };\nexport default Bar;\n',
    'app/menu.ts': "import Anything, { Dropdown } from '../lib/menu';\nexport function menu() { Dropdown(); Anything(); }\n",
  });
  const of = (name: string) => ({ operation: 'callers', symbol: { name, filePath: 'lib/a.ts' } });
  const said = (answer: Answer, text: string) => answer.coverage.limitations?.some(row => row.includes(text));
  const plain = await run(of('used'));
  assert.deepEqual(names(plain), ['used', 'one']);
  assert.deepEqual([plain.coverage.state, plain.index.state], ['partial', 'partial']);
  assert.equal(plain.coverage.limitations[0], 'There can be more uses of `used` than shown: code can be loaded and called without its name.');
  assert.equal(plain.coverage.limitations[1], 'Not searched: all files that Git ignores.');
  for (const name of ['Popup', 'Bar'])
    assert.deepEqual(names(await run({ operation: 'callers', symbol: { name, filePath: 'lib/menu.ts' } })), [name, 'menu']);
  const method = await run(of('open'));
  assert.ok(said(method, 'app/box.ts:1:34 (a member of something)'));
  await writeFile(join(root, 'app/two.ts'), "import { used } from '../lib/a';\nexport function two() { [{ used }][0].used(); }\n");
  const unbound = await run(of('used'));
  assert.ok(said(unbound, 'app/two.ts:2:28 (a use that is no resolved call)'));
  // A deeper question goes on from the same walk, so both answers share one index.
  const tests = await run({ operation: 'tests', symbol: of('used').symbol });
  assert.equal((await run(of('used'))).index.generation, tests.index.generation);
});

// Each row adds files to a checkout where every mention is explained. The last item
// is a place that the answer then has to list, or nothing when there is still none.
type Listed = [label: string, files: Record<string, string | Buffer>, place?: string];
async function lists(
  t: TestContext, base: Record<string, string>, question: { operation: string; [field: string]: unknown }, rows: Listed[],
) {
  const { root, run, git } = await monorepo(t, base);
  git('-C', root, 'add', '.');
  const nothing: Listed = ['nothing', {}];
  for (const [label, files, place] of [nothing, ...rows]) {
    for (const [path, text] of Object.entries(files)) {
      await mkdir(join(root, path, '..'), { recursive: true });
      await writeFile(join(root, path), text);
    }
    const [note = ''] = (await run(question)).coverage.limitations ?? [];
    // Each listed line also names its column, which these rows leave open.
    const at = place && new RegExp(place.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/(:\d+)(?=[ ,]|$)/g, '$1:\\d+'));
    assert.ok(at ? at.test(note) : !note.includes(' not resolved: '), `${label}: ${note}`);
    for (const path of Object.keys(files)) {
      const original = base[path];
      await (original === undefined ? rm(join(root, path)) : writeFile(join(root, path), original));
    }
  }
  return { root, run, git };
}

test('an answer lists each place of the name that nothing explains', async t => {
  const from = "import { used } from '../lib/a';\n", question = { operation: 'callers', symbol: { name: 'used', filePath: 'lib/a.ts' } };
  const { root, run, git } = await lists(t, {
    'package.json': '{ "name": "root", "dependencies": { "outside": "^1.0.0" } }\n',
    'lib/a.ts': 'export function used() {}\n',
    'app/one.ts': from + 'export function one() { used(); }\n',
  }, question, [
    ['a value that is passed on', { 'app/x.ts': from + 'export const list = [used];\n' }, 'app/x.ts:2 (a use that is no resolved call)'],
    ['a member of a module that is read', { 'app/x.ts': "import * as lib from '../lib/a';\nexport const it = lib.used;\n" }, 'app/x.ts:2'],
    ['a property of a loaded module', { 'app/x.ts': "const { used } = require('../lib/a');\nexport function x() { used(); }\n" }, 'app/x.ts:1'],
    ['another name', { 'app/x.ts': "export { used as other } from '../lib/a';\n" }, 'app/x.ts:1 (an export)'],
    ['a default export', { 'lib/a.ts': 'export function used() {}\nexport default used;\n' }, 'lib/a.ts:2 (a default export)'],
    ['a default export of another file', { 'app/x.ts': from + 'export default used;\n' }, 'app/x.ts:2 (a default export)'],
    ['another name that is passed on', { 'app/x.ts': "import { used as other } from '../lib/a';\nexport { other };\n" }, 'app/x.ts:2 (an export)'],
    ['a module that is not listed', { 'app/x.ts': "import { used } from '#generated/x';\nexport function x() { used(); }\n" }, 'app/x.ts:1 (an import that was not resolved)'],
    ['the same name from a package', { 'app/x.ts': "import { used } from 'outside';\nexport function x() { used(); }\n" }, 'app/x.ts:1'],
    ['a member of something else', { 'app/x.ts': 'export function x(row) { return row.used; }\n' }, 'app/x.ts:1 (a member of something)'],
    ['a template', { 'app/x.astro': `---\n${from}---\n<p>{used()}</p>\n` }, 'app/x.astro:2 (text), app/x.astro:4 (text)'],
    ['a component', { 'app/x.vue': `<script>\n${from}</script>\n` }, 'app/x.vue:2'],
    ['a script without an extension', { 'bin/x': "#!/usr/bin/env node\nimport('../lib/a.js').then(lib => lib.used());\n" }, 'bin/x:2 (text)'],
    ['a build file', { 'Makefile': 'all:\n\tnode -e "require(\'./lib/a\').used()"\n' }, 'Makefile:2 (text)'],
    ['a setting', { 'app.yaml': 'handler: lib/a.used\n' }, 'app.yaml:1 (text)'],
    ['a comment and a text', { 'app/x.ts': "// used\nexport const x = 'used';\n" }, 'app/x.ts:1 (a comment), app/x.ts:2 (a string or comment)'],
    ['prose', { 'notes.md': 'Call `used` first.\n' }, 'notes.md:1 (text)'],
    ['a file that is too large', { 'app/x.ts': from + `used();\n// ${'-'.repeat(1024 * 1024)}\n` }, 'app/x.ts:2'],
    ['a stray zero byte', { 'app/x.ts': from + 'used("\0");\n' }, 'app/x.ts (text)'],
    ['text in an old encoding', { 'app/x.ts': Buffer.from(from + 'used(); // caf\xe9\n', 'latin1') }, 'app/x.ts:1'],

    ['only its type', { 'app/x.ts': from + 'export type X = ReturnType<typeof used>;\n' }],
    ['a file of that name', { 'app/used.ts': 'export const it = 1;\n', 'app/x.ts': "import { it } from './used';\nexport const x = it;\n" }],
    ['a parameter of that name', { 'app/x.ts': 'export function x(used) { return used(); }\n' }],
    ['the same name from another file', { 'app/x.ts': "import { used } from './y';\nexport const x = [used];\n", 'app/y.ts': 'export function used() {}\n' }, 'app/x.ts:1 (an import that was not resolved)'],
  ]);
  await writeFile(join(root, 'logo.png'), Buffer.from('\x89PNG\0used', 'latin1'));
  assert.match((await run(question)).coverage.limitations[1] ?? '', /^Not searched: 1 images, fonts, archives and the like; all files/);
  await rm(join(root, 'logo.png'));
  // Another repository inside this one. Git lists it as one name.
  git('init', '-q', join(root, 'inner'));
  await writeFile(join(root, 'inner/x.ts'), from);
  assert.match((await run(question)).coverage.limitations[1] ?? '', /^Not searched: all files that Git ignores; submodules and other repositories: inner\/\.$/);
  await rm(join(root, 'inner'), { recursive: true });
  // Whoever owns this checkout did not fetch all of its files.
  await writeFile(join(root, 'app/away.ts'), from + 'export function away() { used(); }\n');
  git('-C', root, 'add', '.');
  git('-C', root, 'update-index', '--skip-worktree', 'app/away.ts');
  await rm(join(root, 'app/away.ts'));
  const sparse = await run(question);
  assert.ok(sparse.coverage.limitations[1]?.includes('files that this sparse checkout leaves out: app/away.ts'));
});

test('an answer without users warns that the declaration can still be used, and says how', async t => {
  const { run } = await monorepo(t, {
    'lib/index-tasks.ts': 'export function rebuildIndex() {}\nfunction hidden() {}\n', 'lib/plain.ts': "import { other } from './index-tasks';\n",
    'bin/task': '#!/usr/bin/env node\nimport * as tasks from "../lib/index-tasks.ts";\nawait tasks[process.argv[2]]();\n',
    'api/app.py': "app = make()\n\n@app.template_filter(\n    'money'\n)\ndef format_money(cents):\n    return cents\n\ndef lonely():\n    return 0\n",
    'lib.rs': '#[inline]\nfn quiet() {}\n#[no_mangle]\npub extern "C" fn loud() {}\n',
    'store/store.ts': 'export interface Store { purgeExpired(): void }\nexport class DiskStore implements Store {\n  purgeExpired() {}\n}\n',
    'store/use.ts': "import type { Store } from './store';\nexport function sweep(store: Store) { store.purgeExpired(); }\n",
  });
  const first = async (name: string, filePath: string, more?: { line: number }) =>
    (await run({ operation: 'callers', symbol: { name, filePath, ...more } })).coverage.limitations?.[0] ?? '';
  const none = (name: string) => `No use of \`${name}\` was found. That does not show that it is unused: `;
  const outside = 'it is public or exported, so code outside this repository or a framework can use it';
  const always = 'code can be loaded and called without its name.';
  assert.equal(await first('rebuildIndex', 'lib/index-tasks.ts'), none('rebuildIndex') +
    `these files load the whole module and can use it without naming it: bin/task; ${outside}; ${always}`);
  assert.equal(await first('hidden', 'lib/index-tasks.ts'), none('hidden') + always);
  assert.ok((await first('format_money', 'api/app.py')).startsWith(none('format_money') + '`format_money` has @app.template_filter, so a framework'));
  assert.equal(await first('lonely', 'api/app.py'), none('lonely') + `${outside}; ${always}`);
  assert.equal(await first('quiet', 'lib.rs'), none('quiet') + always);
  assert.ok((await first('loud', 'lib.rs')).includes('`loud` has #[no_mangle], so'));
  // The call goes through the interface, and can run the method of the class.
  assert.ok((await first('purgeExpired', 'store/store.ts', { line: 3 })).startsWith(none('purgeExpired') +
    '1 place holds the name and was not resolved: store/use.ts:2:45 (a member of something); '));
  assert.match(await first('purgeExpired', 'store/store.ts'), /^Several declarations have this name, so no users were looked for\./);
  const tests = await run({ operation: 'tests', symbol: { name: 'rebuildIndex', filePath: 'lib/index-tasks.ts' } });
  assert.match(tests.coverage.limitations[0] ?? '', /^No test of `rebuildIndex` was found\. That does not show that it is untested: /);
});

test('a Rust answer lists the places in macros, attributes and other crates', async t => {
  const own = 'crates/core/src/lib.rs', body = 'pub fn limit() {}\npub struct Rows;\nimpl Rows { pub fn total() {} }\npub fn outer() { fn inner() { limit(); } inner(); Rows::total(); }\n';
  const base = { 'crates/core/Cargo.toml': '[package]\nname = "acme-core"\n', [own]: body,
    'crates/app/Cargo.toml': '[package]\nname = "app"\n', 'crates/app/src/lib.rs': 'use acme_core::limit;\npub fn caller() { limit(); }\n' };
  const of = (name: string, operation = 'callers') => ({ operation, symbol: { name, filePath: own } });
  const extra = (text: string) => ({ [own]: body + text });
  const { root, run } = await lists(t, base, of('limit'), [
    ['a function value', extra('pub fn all() { [1].iter().map(limit); }\n'), own + ':5 (a use that is no resolved call)'],
    ['the body of a macro', extra('macro_rules! go { () => { limit() } }\n'), own + ':5'],
    ['a text in an attribute', extra('#[derive(Deserialize)]\npub struct Read { #[serde(default = "limit")] a: u8 }\n'), own + ':6'],
    ['another name', extra('pub use self::limit as other;\n'), own + ':5'],
    ['a crate that passes it on', { 'crates/facade/Cargo.toml': '[package]\nname = "facade"\n', 'crates/facade/src/lib.rs': 'pub use acme_core::*;\n',
      'crates/user/Cargo.toml': '[package]\nname = "user"\n', 'crates/user/src/lib.rs': 'use facade::limit;\npub fn user() { limit(); }\n' }, 'crates/user/src/lib.rs:1'],
    ['a library with a name of its own', { 'crates/core/Cargo.toml': '[package]\nname = "acme-core"\n[lib]\nname = "rows"\n',
      'crates/app/src/lib.rs': 'use rows::limit;\npub fn caller() { limit(); }\n' }, 'crates/app/src/lib.rs:1'],
    ['a crate under another name', { 'crates/user/Cargo.toml': '[package]\nname = "user"\n[dependencies]\nshort = { package = "acme-core" }\n',
      'crates/user/src/lib.rs': 'use short::limit;\npub fn user() { limit(); }\n' }, 'crates/user/src/lib.rs:1'],


    ['a local variable', extra('pub fn local() { let limit = 1; limit; }\n')],
    ['an unrelated crate', { 'crates/user/Cargo.toml': '[package]\nname = "user"\n', 'crates/user/src/lib.rs': 'fn limit() {}\npub fn user() { limit(); }\n' }],
  ]);
  // The call in a function that is declared inside another belongs to the outer one.
  assert.deepEqual(names(await run(of('limit'))).sort(), ['caller', 'limit', 'outer']);
  // Nothing calls a type. What uses it looks different, and is listed.
  await writeFile(join(root, own), body + '#[test]\nfn makes_rows() { let _ = Rows; }\n');
  const [note = ''] = (await run({ operation: 'tests', symbol: { name: 'Rows', filePath: own, line: 2 } })).coverage.limitations ?? [];
  assert.ok(note.includes(own + ':6'), note);
  // An answer about references lists importing files, but not that a file imports from itself.
  await writeFile(join(root, own), body + 'mod tests { use super::limit; }\n');
  const references = await run(of('limit', 'references'));
  assert.ok(references.coverage.limitations[0]?.includes(own + ':5'));
  assert.ok(references.edges.every(edge => edge.kind !== 'annotates'));
});

test('a branch that changes during a question never gives an answer without its callers', async t => {
  const { root, reader, run, git } = await monorepo(t, {
    'lib/s.ts': 'export function before() {}\n',
    'lib/u.ts': "import { before } from './s';\nexport function user() { before(); }\n",
  });
  const inside = (...args: string[]) => git('-C', root, ...args);
  inside('add', '.');
  inside('commit', '-qm', 'one');
  inside('branch', 'one');
  await writeFile(join(root, 'lib/s.ts'), 'export function after() {}\n');
  await writeFile(join(root, 'lib/u.ts'), "import { after } from './s';\nexport function user() { after(); }\n");
  inside('commit', '-qam', 'two');
  inside('branch', 'two');
  inside('checkout', '-q', 'one');
  const { index } = CodeEngine.prototype;
  t.onTestFinished(() => { CodeEngine.prototype.index = index; });
  CodeEngine.prototype.index = async function (this: Engine, ...args) {
    CodeEngine.prototype.index = index;
    const built = await index.apply(this, args);
    inside('checkout', '-q', 'two');
    return built;
  };
  const question = { operation: 'callers', symbol: { name: 'after', filePath: 'lib/s.ts' } };
  assert.deepEqual(await reader.query(null, { projectCode: question }), { state: 'unavailable', cause: 'stale', retryable: true });
  const next = await run(question);
  assert.deepEqual(names(next), ['after', 'user']);
});

test('a question with time reads the files that a slow one before it left out', async t => {
  const padding = ('// ' + 'x'.repeat(76) + '\n').repeat(2500), numbers = [0, 1, 2, 3];
  const { run } = await monorepo(t, {
    'lib/base.ts': 'export function base() {}\n',
    ...Object.fromEntries(numbers.flatMap(i => [
      [`one/m${i}.ts`, `import { base } from '../lib/base';\nexport function middle${i}() { base(); }\n${padding}`],
      [`two/t${i}.ts`, `import { middle${i} } from '../one/m${i}';\nexport function top${i}() { middle${i}(); }\n${padding}`],
    ])),
  });
  const { now } = Date, engine = CodeEngine.prototype, { index, indexRetained } = engine;
  t.onTestFinished(() => { Date.now = now; Object.assign(engine, { index, indexRetained }); });
  let late = 0;
  Date.now = () => now() + late;
  // The first large build takes nearly half of the time that a walk has.
  for (const name of ['index', 'indexRetained'] as const) {
    const build = name === 'index' ? index : indexRetained;
    engine[name] = async function (this: Engine, files, ...rest) {
      const built = await build.call(this, files, ...rest);
      if (!late && files.length >= numbers.length) late = 5000;
      return built;
    };
  }
  const question = { operation: 'impact', symbol: { name: 'base', filePath: 'lib/base.ts' }, depth: 2 };
  const tops = (answer: Answer) => names(answer).filter(name => /^top\d$/.test(name)).length;
  const slow = await run(question);
  assert.ok(late && tops(slow) < 4);
  const next = await run(question);
  assert.equal(tops(next), 4);
});

test('a walk whose word index is late times out instead of naming no users, and the next one answers', async t => {
  const { run, reader } = await monorepo(t, {
    'lib/lone.ts': 'export function lone() {}\n',
    'lib/near.ts': 'export function near() {}\nexport function beside() { near(); }\n',
    'use/far.ts': "import { lone } from '../lib/lone';\nimport { near } from '../lib/near';\nexport function far() { lone(); near(); }\n",
  });
  const { now } = Date, { refresh } = WordIndex.prototype;
  t.onTestFinished(() => { Date.now = now; WordIndex.prototype.refresh = refresh; });
  let late = 0, slow: 'reading' | 'finished' | undefined, finish = 15_000;
  Date.now = () => now() + late;
  WordIndex.prototype.refresh = async function (this: Words, root, paths, ticket, buffers, budget) {
    if (!slow) return refresh.call(this, root, paths, ticket, buffers, budget);
    // A read without a limit takes longer than T3 waits. One with a limit ends there, before it has every file.
    const cut = slow === 'reading' && budget !== undefined;
    const view = await refresh.call(this, root, paths, ticket, buffers, cut ? 0 : budget);
    late += cut ? Number(budget) : slow === 'reading' ? 20_000 : finish;
    slow = undefined;
    return view;
  };
  const timedOut = { state: 'unavailable', cause: 'timeout', retryable: true };
  const of = (name: string, operation = 'callers') => ({ operation, symbol: { name, filePath: `lib/${name}.ts` } });
  for (const state of ['reading', 'finished'] as const) for (const operation of ['callers', 'references', 'impact', 'tests']) {
    // Another declaration in between, so that each walk starts anew.
    await run(of('near'));
    const began = Date.now();
    slow = state;
    assert.deepEqual(await reader.query(null, { projectCode: of('lone', operation) }), timedOut, `${operation} ${state}`);
    assert.ok(Date.now() - began < 18_000, `${operation} ${state}`);
    assert.ok(names(await run(of('lone', operation))).includes(operation === 'tests' ? 'lone' : 'far'), `${operation} ${state}`);
  }

  // This index is ready while T3 still waits. Without it the question could only fail.
  finish = 12_000;
  for (const operation of ['callers', 'references', 'impact', 'tests']) {
    await run(of('near'));
    slow = 'finished';
    const answer = await run(of('lone', operation));
    assert.ok(names(answer).includes(operation === 'tests' ? 'lone' : 'far'), operation);
    assert.equal(slow, undefined, operation);
  }

  // A caller that the first file holds is worth an answer, which says that it is not complete.
  for (const state of ['reading', 'finished'] as const) {
    await run(of('lone'));
    slow = state;
    const partial = await run(of('near'));
    assert.deepEqual(names(partial).sort(), ['beside', 'near']);
    assert.match(partial.coverage.limitations[0] ?? '', /^Time ran out .* Callers or tests may be missing\.$/);
    assert.deepEqual(names(await run(of('near'))).sort(), ['beside', 'far', 'near']);
  }

  // A name without its file is looked up in the same index first.
  slow = 'reading';
  const bare = { operation: 'callers', symbol: { name: 'lone' } };
  assert.deepEqual(await reader.query(null, { projectCode: bare }), timedOut);
  assert.deepEqual(names(await run(bare)).sort(), ['far', 'lone']);
});

test('a declaration that becomes public is followed outside its module by the same question', async t => {
  const { root, run } = await monorepo(t, {
    'Cargo.toml': '[package]\nname = "demo"\n', 'src/lib.rs': 'mod a;\nmod b;\n',
    'src/a.rs': 'fn hidden() {}\nfn near() { hidden(); }\n', 'src/b.rs': 'pub fn user() {}\n',
  });
  const question = { operation: 'callers', symbol: { name: 'hidden', filePath: 'src/a.rs' } };
  assert.deepEqual(names(await run(question)), ['hidden', 'near']);
  await writeFile(join(root, 'src/a.rs'), 'pub fn hidden() {}\nfn near() { hidden(); }\n');
  await writeFile(join(root, 'src/b.rs'), 'pub fn user() { crate::a::hidden(); }\n');
  const next = await run(question);
  assert.deepEqual(names(next).sort(), ['hidden', 'near', 'user']);
});

test('a walk that grows past the files of an earlier answer is a new generation', async t => {
  const { run } = await monorepo(t, {
    'lib/base.ts': 'export function onlyBase() {}\n',
    'app/use.ts': "import { onlyBase } from '../lib/base';\nexport function one() { onlyBase(); }\n",
    'app/far.ts': "import { one } from './use';\nexport function two() { one(); }\n",
  });
  const search = await run({ operation: 'search', text: 'onlyBase' });
  const impact = await run({ operation: 'impact', symbol: { name: 'onlyBase' } });
  assert.notEqual(impact.stats?.files, search.stats?.files);
  assert.ok(impact.index.generation > search.index.generation);
});

test('a Rust walk follows a module re-export and refuses a method name that is not unique', async t => {
  const { root, run } = await monorepo(t, {
    'crates/core/Cargo.toml': '[package]\nname = "acme-core"\n',
    'crates/core/src/lib.rs': 'mod build;\npub mod user;\n',
    'crates/core/src/build/mod.rs': 'mod bound;\npub(crate) use bound::{limit, other};\n',
    'crates/core/src/build/bound.rs': 'pub(crate) fn limit() {}\npub(crate) fn other() {}\npub struct Rows;\nimpl Rows { pub fn next(&self) {} }\n',
    'crates/core/src/user.rs': 'use crate::build::limit;\npub fn caller(rows: crate::build::Rows) { limit(); rows.next(); }\nstruct Near;\nimpl Near { fn new() -> Self { Near } }\n#[cfg(test)]\nmod tests;\n',
    'crates/core/src/user/tests.rs': 'use super::*;\n#[test]\nfn reaches_limit() { limit(); }\n#[test]\nfn builds_near() { Near::new(); }\n',
  });
  const filePath = 'crates/core/src/build/bound.rs';
  assert.deepEqual(names(await run({ operation: 'callers', symbol: { name: 'limit', filePath } })), ['limit', 'caller', 'reaches_limit']);
  assert.deepEqual(names(await run({ operation: 'callers', symbol: { name: 'new', filePath: 'crates/core/src/user.rs' } })), ['new', 'builds_near']);
  const next = { operation: 'callers', symbol: { name: 'next', filePath } };
  const guesses = (answer: Answer) => answer.edges.filter(edge => edge.evidenceGrade === 'heuristic-candidate').length;
  await writeFile(join(root, 'crates/core/src/user.rs'), 'use crate::build::Rows;\npub fn caller(rows: Rows) { rows.next(); }\n');
  assert.equal(guesses(await run(next)), 1);
  // A second method of that name, in a file this walk has no reason to read.
  await writeFile(join(root, 'crates/core/src/cursor.rs'), 'pub struct Cursor;\nimpl Cursor { pub fn next(&self) {} }\n');
  assert.equal(guesses(await run(next)), 0);
});

test('a line that holds a credential supplies its declaration and leaves later call sites in place', async t => {
  const { root, run } = await fixture(t);
  const filePath = 'src/deployment.ts';
  const credential = ['sk', '-test-', '1234567890abcdef'].join('');
  const call = 'export function invoke() { const label = "😀"; return lookup(); }';
  const source = [
    'export function lookup() { return 1; }',
    'export const deploymentKey = "' + credential + '";',
    call,
    '',
  ].join('\n');
  await writeFile(join(root, filePath), source);
  const outline = await run({ operation: 'symbols', filePath });
  assert.deepEqual(names(outline), ['lookup', 'deploymentKey', 'invoke']);
  assert.deepEqual(outline.sourceDigests, [{ path: filePath, verified: true,
    digest: createHash('sha256').update(source).digest('hex') }]);
  const calls = await run({ operation: 'callers', symbol: { name: 'lookup', filePath } });
  assert.deepEqual(names(calls), ['lookup', 'invoke']);
  assert.deepEqual(calls.edges.map(edge => [edge.line, edge.column, edge.referenceName]),
    [[3, call.indexOf('lookup()'), 'lookup']]);
  const refs = await run({ operation: 'references', symbol: { name: 'lookup', filePath } });
  assert.deepEqual(refs.edges.map(edge => edge.kind), ['calls', 'contains']);
  assert.deepEqual(names(refs).filter(name => name !== 'deployment.ts'), ['lookup', 'invoke']);
});

test('world review bypasses a cached map without replacing the agent index', async t => {
  const { root, reader, run } = await fixture(t);
  await writeFile(join(root, 'src/private.ts'), 'function candidate() {}\n');
  const environmentId = 'cached-map';
  const request = { paths: ['src'], environmentId, head: null,
    checkoutId: createHash('sha256').update(JSON.stringify([environmentId, root])).digest('hex') };
  const read = async (reviewUnused = false) => Schema.decodeUnknownSync(RepositoryGraph)(
    await reader.query(null, { worldGraph: { ...request, reviewUnused } }));

  const outline = await run({ operation: 'symbols', filePath: 'lib.rs' });
  assert.equal((await read()).unused, undefined);
  assert.deepEqual((await read(true)).unused?.candidates.map(row => row.name), ['candidate']);
  await writeFile(join(root, 'notes.txt'), 'candidate');
  assert.deepEqual((await read(true)).unused?.candidates, []);
  assert.equal((await read()).unused, undefined);
  assert.equal((await run({ operation: 'freshness' })).index.generation, outline.index.generation);
});

test('world review checks private declarations across files before display limits and rechecks Git-visible text', async t => {
  const { root, reader } = await fixture(t);
  const environmentId = 'world-review';
  const request = { paths: ['src'], environmentId, head: null,
    checkoutId: createHash('sha256').update(JSON.stringify([environmentId, root])).digest('hex') };
  const read = async (change: object = {}) => Schema.decodeUnknownSync(RepositoryGraph)(
    await reader.query(null, { worldGraph: { ...request, ...change } }));
  const padding = Array.from({ length: 220 }, (_, i) => `export function public${i}() { public${(i + 1) % 220}(); }`).join('\n');
  await writeFile(join(root, 'src/a.ts'), padding + '\nfunction lateHelper() {}\nfunction externallyMentioned() {}\n');
  await writeFile(join(root, 'src/b.ts'), 'function active() {}\nactive();\nfunction reviewMe() {}\n');
  await writeFile(join(root, 'unrelated.ts'), 'function unrelated() {}\n');
  await writeFile(join(root, 'notes.txt'), 'externallyMentioned');
  const ordinary = await read();
  assert.equal(ordinary.unused, undefined);
  const graph = await read({ reviewUnused: true });
  assert.equal(graph.coverage.truncated, true);
  assert.equal(graph.generation, ordinary.generation);
  const paths = new Map(ordinary.nodes.map(row => [row.id, row.path]));
  const roads = ordinary.edges.filter(edge => paths.get(edge.source) !== paths.get(edge.target));
  assert.ok(roads.length);
  for (const road of roads) assert.ok(graph.edges.some(edge => edge.id === road.id));
  assert.ok(Buffer.byteLength(JSON.stringify(graph)) <= 65_472);
  assert.deepEqual(graph.unused?.candidates.map(row => [row.path, row.name, row.startLine]).sort(), [
    ['src/a.ts', 'lateHelper', 221], ['src/b.ts', 'reviewMe', 3],
  ]);
  const late = graph.unused?.candidates.find(row => row.name === 'lateHelper');
  assert.ok(!graph.nodes.some(row => row.id === late?.id));
  await writeFile(join(root, 'notes.txt'), 'externallyMentioned reviewMe lateHelper');
  assert.deepEqual((await read({ reviewUnused: true })).unused?.candidates, []);
  assert.equal((await read({ head: '0'.repeat(40), reviewUnused: true })).unused, undefined);
});

test('an impact tool walk leaves no trace on a generation that other questions share', async t => {
  // The checkout of the host comparison: a test reaches greet only through caller.
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tracedecay-walk-scope-')));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'src'));
  await writeFile(join(root, symbol.filePath), definition);
  await writeFile(join(root, 'src/use.ts'), 'import { greet } from "./defs";\nexport function caller() { return greet(); }\n');
  await writeFile(join(root, 'src/reach.test.ts'), 'import { caller } from "./use";\nexport function reaches() { caller(); }\n');
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', ...args],
    { cwd: root, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('commit', '-qm', 'start');
  const open = (projectId: string) => {
    const reader = openReader({ projectId, workspaceRoot: root });
    t.onTestFinished(() => reader.close());
    return reader;
  };
  type Impact = Reply & { generation: string; reused: boolean; tests: { name: string; path: string }[] };
  type Code = Reply & { index: { generation: number; state: string; changedPaths: string[]; indexedAt: unknown } };
  const affected = { projectCode: { operation: 'affected', filePath: symbol.filePath, lineRanges: [{ start: 2, end: 2 }] } };
  const freshness = { projectCode: { operation: 'freshness' } };
  const tool = async (reader: ReturnType<typeof open>) => {
    const answer = await reader.query(null, { path: symbol.filePath, symbol: symbol.name }) as Impact;
    assert.equal(answer.state, 'ready');
    // The impact tool keeps its own scope: its walk reaches the test that calls greet through caller.
    assert.deepEqual(answer.tests.map(row => [row.path, row.name]), [['src/reach.test.ts', 'reaches']]);
    return answer;
  };
  // The same code question in every reader. Two also ask the impact tool: one twice after it, one before it.
  const after = open('tool-after'), only = open('code-only'), first = open('tool-first');
  const baseline = await only.query(null, affected) as Code;
  const asked = await after.query(null, affected) as Code;
  assert.deepEqual(asked.coverage, baseline.coverage);
  // Each walk reuses the generation that the code question indexed, so it must leave that generation as it was.
  for (const answer of [await tool(after), await tool(after)]) assert.equal(answer.reused, true);
  await tool(first);
  assert.deepEqual((await first.query(null, affected) as Code).coverage, baseline.coverage);
  await writeFile(join(root, symbol.filePath), definition.replace('hello', 'goodbye'));
  const [shared, ...others] = await Promise.all([only, after, first].map(reader => reader.query(null, freshness))) as Code[];
  assert.equal(shared!.index.state, 'stale');
  assert.deepEqual(shared!.index.changedPaths, [symbol.filePath]);
  assert.equal(shared!.index.generation, asked.index.generation);
  // Each generation describes the files it holds, whatever the impact tool walked over it.
  for (const answer of others) {
    assert.deepEqual(answer.index, { ...shared!.index, indexedAt: answer.index.indexedAt });
    assert.deepEqual(answer.coverage, shared!.coverage);
  }
  await tool(after);
});
