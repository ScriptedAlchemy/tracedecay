import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, rs, test, type TestContext } from '@rstest/core';
import { EnvironmentId, ProjectId, ThreadId } from '@t3tools/contracts';
import { FeatureInvocation } from '@t3tools/plugin-api/feature-server';
import { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { createReader } from '../../engine.ts';
import { ProjectCodeQueryResult } from '../../src/core/projectCode.ts';
import { graphInput, RepositoryGraph } from '../../src/core/survey.ts';
import { traceDecayRelease } from '../../src/release.ts';
import { featurePlugin } from '../../src/server.ts';
import { nativeAddon } from '../engineResources.mjs';
import type { NativeEngine } from '../nativeFixture.ts';

const require = createRequire(import.meta.url);
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const environmentId = 'world-graph-fixture';
const checkoutId = (path: string) => hash(JSON.stringify([environmentId, resolve(path)]));
const decode = Schema.decodeUnknownSync(RepositoryGraph);
const files = {
  'src/a.ts': 'import { beta } from "./b";\nexport function alpha() { beta(); }\n',
  'src/b.ts': 'export function beta() {}\n',
};

type Engine = NativeEngine & { map(...args: unknown[]): Promise<unknown> };
const { CodeEngine }: { CodeEngine: { readonly prototype: Engine } } = require(nativeAddon);
afterEach(() => { rs.restoreAllMocks(); });

async function checkout(t: TestContext, contents: Record<string, string>) {
  const directory = await mkdtemp(join(tmpdir(), 'tracedecay-world-'));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const root = join(directory, 'main');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: directory,
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).toString().trim();
  git('init', '-q', root);
  for (const [path, source] of Object.entries(contents)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), source);
  }
  git('-C', root, 'add', '.');
  git('-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
  const input = { paths: ['src'], checkoutId: checkoutId(root), head: git('-C', root, 'rev-parse', 'HEAD') };
  return { root, directory, git, input };
}

async function fixture(t: TestContext, contents: Record<string, string> = files) {
  const { root, directory, git, input } = await checkout(t, contents);
  const index = rs.spyOn(CodeEngine.prototype, 'index');
  const reader = createReader({ workspaceRoot: root, projectId: 'fixture-project' }, nativeAddon);
  t.onTestFinished(() => reader.close());
  await reader.ready;
  const query = (change: Partial<typeof graphInput.Type> = {}, path: string | null = null) => reader.query(path, { worldGraph: { ...input, ...change, environmentId } });
  /** Runs once, when the engine has made the next map and before the reader checks its sources. */
  const beforeCheck = (run: () => Promise<void>) => {
    const { map } = CodeEngine.prototype;
    rs.spyOn(CodeEngine.prototype, 'map').mockImplementationOnce(async function (this: Engine, ...args) {
      const answer = await map.apply(this, args);
      await run();
      return answer;
    });
  };
  return { root, directory, index, reader, git, input, query, beforeCheck };
}

test('world graph preserves native IDs and verified static/import authority with a stable snapshot', async t => {
  const { index, reader, query } = await fixture(t, { ...files, 'src/a.ts': files['src/a.ts'] + "import './none';\nfunction open() { unknown(); }\n" });
  const graph = decode(await query());
  assert.equal(graph.state, 'partial');
  const symbols = Schema.decodeUnknownSync(ProjectCodeQueryResult)(await reader.query(null, { projectCode: { operation: 'symbols', filePath: 'src/b.ts' } }));
  const beta = symbols.nodes.find(node => node.name === 'beta');
  assert.ok(beta && graph.nodes.some(node => node.id === beta.id && node.path === 'src/b.ts' && node.kind === 'function'));
  assert.deepEqual(graph.nodes.filter(node => node.id.startsWith('file:')).map(node => node.id).sort(), ['file:src/a.ts', 'file:src/b.ts']);
  const paths = new Map(graph.nodes.map(node => [node.id, node.path]));
  const links = graph.edges.map(edge => [edge.kind, paths.get(edge.source), edge.target === beta.id ? 'beta' : edge.target]);
  for (const link of [['calls', 'src/a.ts', 'beta'], ['imports', 'src/a.ts', 'beta'], ['imports', 'src/a.ts', 'file:src/b.ts']]) {
    assert.ok(links.some(row => JSON.stringify(row) === JSON.stringify(link)), JSON.stringify(link));
  }
  assert.ok(graph.edges.every(edge => ['syntax_exact', 'name_resolved', 'compiler_or_lsp_resolved', 'module_resolved'].includes(edge.authority)));
  assert.ok(graph.edges.some(edge => edge.authority === 'module_resolved'));
  assert.equal(graph.coverage.filesIndexed, 2);
  assert.equal(graph.coverage.unresolved, 1);
  assert.deepEqual(graph.nodes.filter(node => node.unresolved).map(node => [node.path, node.unresolved]), [['src/a.ts', 1]]);
  assert.throws(() => decode({ ...graph, coverage: { ...graph.coverage, unresolved: 0 } }));
  const indexes = index.mock.calls.length;
  assert.equal(decode(await query({ paths: ['src/b.ts', 'src/a.ts'] })).generation, graph.generation);
  assert.deepEqual(decode(await query()).edges, graph.edges);
  assert.equal(index.mock.calls.length, indexes);
  assert.ok(!JSON.stringify(graph).includes('export function'));
});

test('files outside the requested paths do not mark a fully indexed graph truncated', async t => {
  const { query } = await fixture(t, { ...files, 'README.md': '# Fixture\n', 'lib/c.ts': 'export const c = 1;\n' });
  const graph = decode(await query());
  assert.equal(graph.state, 'partial');
  assert.equal(graph.coverage.filesListed, 4);
  assert.equal(graph.coverage.filesIndexed, 2);
  assert.equal(graph.coverage.truncated, false);
});

test('a street of plain files reports that it holds no code, apart from a failed read', async t => {
  const { index, query } = await fixture(t, { ...files, LICENSE: 'Terms\n', 'docs/guide.md': '# Guide\n' });
  const plain = decode(await query({ paths: ['LICENSE', 'docs'] }));
  assert.deepEqual([plain.state, plain.coverage.noCode, plain.generation], ['unavailable', true, null]);
  assert.equal(index.mock.calls.length, 0);
  assert.equal(decode(await query({ paths: ['LICENSE', 'src'] })).state, 'partial');
  const foreign = decode(await query({ paths: ['LICENSE'], checkoutId: 'f'.repeat(64) }));
  assert.deepEqual([foreign.state, foreign.coverage.noCode], ['unavailable', undefined]);
});

test('a map-only sample cannot publish a project code generation or fabricate changed paths', async t => {
  const { index, reader, query, root } = await fixture(t, { ...files, 'outside.ts': 'export const untouched = 1;' });
  const fresh = async () => Schema.decodeUnknownSync(ProjectCodeQueryResult)(
    await reader.query(null, { projectCode: { operation: 'freshness' } }));
  const cold = await fresh();
  assert.equal(cold.index.state, 'unindexed');
  const first = decode(await query());
  assert.equal(first.coverage.filesIndexed, 2);
  assert.deepEqual(await fresh(), cold);
  await writeFile(join(root, 'src/b.ts'), files['src/b.ts'] + '// edit\n');
  assert.deepEqual(await fresh(), cold);
  assert.equal(index.mock.calls.length, 1);
  assert.notEqual(decode(await query()).generation, first.generation);
});

test('closing a reader interrupts a pending graph and native failures return unavailable evidence', async t => {
  const { reader, query, beforeCheck } = await fixture(t);
  beforeCheck(() => { throw new Error('Native graph is unavailable'); });
  assert.equal(decode(await query()).state, 'unavailable');
  const release = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  beforeCheck(() => {
    started.resolve();
    return release.promise;
  });
  const pending = query();
  await started.promise;
  reader.close();
  release.resolve();
  await assert.rejects(pending, { name: 'AbortError' });
});

test('graph publication refuses stale heads, changed bytes, and another checkout identity', async t => {
  const { index, query, input, root, directory, git, beforeCheck } = await fixture(t);
  assert.equal(decode(await query({ head: '0'.repeat(40) })).state, 'stale');
  assert.equal(decode(await query({ checkoutId: '0'.repeat(64) })).state, 'unavailable');
  assert.equal(index.mock.calls.length, 0);
  const initial = decode(await query());
  beforeCheck(() => writeFile(join(root, 'src/b.ts'), files['src/b.ts'] + '// newer source\n'));
  const stale = decode(await query());
  assert.deepEqual([stale.state, stale.cause, stale.retryable], ['stale', 'stale', true]);
  assert.equal(stale.generation, null);
  assert.deepEqual(stale.edges, []);
  const changed = decode(await query());
  assert.notEqual(changed.generation, initial.generation);
  const linked = join(directory, 'linked');
  git('-C', root, 'worktree', 'add', '-q', '--detach', linked);
  assert.equal(decode(await query({}, linked)).state, 'unavailable');
  assert.equal(decode(await query({ checkoutId: checkoutId(linked) }, linked)).state, 'partial');
  const foreign = join(directory, 'foreign');
  git('init', '-q', foreign);
  const denied = decode(await query({ checkoutId: checkoutId(foreign), head: null }, foreign));
  assert.equal(denied.state, 'unavailable');
  assert.deepEqual(denied.nodes, []);
  assert.equal(input.checkoutId, checkoutId(root));
});

test('visible folders share the source budget and graph rows stay inside the worker frame', async t => {
  const contents: Record<string, string> = {};
  for (const folder of ['a', 'b', 'c', 'd']) {
    for (let index = 0; index < 20; index++) contents[`${folder}/${index}.ts`] =
      Array.from({ length: 4 }, (_, row) => `export function n${row}() { n${(row + 1) % 4}(); }`).join('\n') + '\n';
  }
  contents['a/00-large.ts'] = '// ' + 'x'.repeat(512 * 1024);
  const { index, query } = await fixture(t, contents);
  const graph = decode(await query({ paths: ['a', 'b', 'c', 'd'] }));
  const captured = index.mock.calls[0]![0];
  assert.equal(captured.length, 64);
  assert.ok(!captured.some(file => file.path === 'a/00-large.ts'));
  assert.ok(captured.reduce((size, row) => {
    assert.ok(row.source !== undefined);
    return size + Buffer.byteLength(row.source);
  }, 0) <= 512 * 1024);
  const counts = ['a', 'b', 'c', 'd'].map(folder => captured.filter(row => row.path.startsWith(folder + '/')).length);
  assert.ok(Math.max(...counts) - Math.min(...counts) <= 1);
  assert.ok(graph.nodes.length > 100 && graph.nodes.length <= 200 && graph.edges.length > 0 && graph.edges.length <= 200);
  assert.equal(graph.coverage.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(graph)) <= 65_472);
});

test('graph schemas reject path escapes, unbounded requests and edges without admitted endpoints', async () => {
  const request = { paths: ['src'], checkoutId: 'a'.repeat(64), head: null };
  for (const paths of [[], Array(13).fill('src'), ['../escape'], ['/absolute'], ['src\\file.ts']]) {
    assert.throws(() => Schema.decodeUnknownSync(graphInput)({ ...request, paths }));
  }
  assert.throws(() => Schema.decodeUnknownSync(graphInput)({ ...request, reviewUnused: 'yes' }));
  const graph = { ...request, generation: 'b'.repeat(64), observedAt: 1, state: 'partial', nodes: [], edges: [],
    coverage: { filesListed: 0, filesIndexed: 0, unresolved: 0, truncated: false, limitations: [] } };
  const row = { id: 'fn', name: 'helper', path: 'src/a.ts', startLine: 2 };
  const reviewed = { ...graph, coverage: { ...graph.coverage, filesIndexed: 1, filesListed: 1 },
    unused: { limited: false, candidates: [row] } };
  assert.deepEqual(decode(reviewed).unused, reviewed.unused);
  assert.throws(() => decode({ ...reviewed, state: 'stale', generation: null }));
  assert.throws(() => decode({ ...reviewed, nodes: [{ id: 'fn', kind: 'function', path: 'other.ts' }] }));
  for (const candidates of [[row, row], [{ ...row, path: '../foreign' }], [{ ...row, startLine: 0 }]]) {
    assert.throws(() => decode({ ...reviewed, unused: { limited: false, candidates } }));
  }
  assert.throws(() => decode({ ...graph, edges: [{ id: 'edge', source: 'foreign', target: 'missing', kind: 'calls', authority: 'syntax_exact' }] }));
  assert.throws(() => decode({ ...graph, state: 'unavailable', nodes: [{ id: 'node', path: 'src/a.ts', kind: 'function' }] }));
});

test('project and checkout graph handlers route scoped requests and refuse malformed or foreign replies', async () => {
  const handlers = await Effect.runPromise(featurePlugin.activate);
  const input = { paths: ['src'], checkoutId: 'a'.repeat(64), head: null, reviewUnused: true };
  const value = { ...input, generation: 'b'.repeat(64), observedAt: 1, state: 'partial', nodes: [], edges: [],
    coverage: { filesListed: 0, filesIndexed: 0, unresolved: 0, truncated: false, limitations: [] } };
  const release = traceDecayRelease('node.js', 'web.js');
  for (const [id, type] of [['project-graph', 'project'], ['checkout-graph', 'thread']] as const) {
    const handler = handlers.find(row => row.definition.localId === id);
    assert.ok(handler);
    assert.ok(release.operations.some(row => row.localId === id && row.scope === type));
    const call = (reply: typeof Schema.Json.Type, scopeType: 'project' | 'thread' = type) => {
      const graph = handler.handle(input);
      const query = (worker: string, resource: string, request: unknown) => {
        assert.equal(worker, 'project'); assert.equal(resource, 'engine');
        assert.deepEqual(request, { worldGraph: { ...input, environmentId } });
        return Effect.succeed(reply);
      };
      const scope = { environmentId: EnvironmentId.make(environmentId), projectId: ProjectId.make('project') };
      const handled = type === 'project'
        ? graph.pipe(Effect.provideService(FeatureServiceInvocation, {
          scope: scopeType === 'project' ? { type: 'project', ...scope } : { type: 'thread', ...scope, threadId: ThreadId.make('thread') },
          queryProjectRoot: query,
          principal: { taskId: 'world-graph-fixture', commandId: 'world-graph-fixture' },
          pluginId: 'tracedecay', consumerPluginId: 'tracedecay',
        }))
        : graph.pipe(Effect.provideService(FeatureInvocation, {
          scope: { ...scope, threadId: ThreadId.make('thread') },
          queryProjectWorker: query,
          principal: { sessionId: 'world-graph-fixture' },
          readThreadContext: Effect.die('Unexpected thread context read'),
          readDomainSnapshot: () => Effect.die('Unexpected domain snapshot read'),
        }));
      return Effect.runPromise(handled as Effect.Effect<unknown, unknown>);
    };
    assert.deepEqual(await call(value), decode(value));
    for (const invalid of [{ state: 'unavailable' }, { ...value, checkoutId: 'c'.repeat(64) }, { ...value, head: 'd'.repeat(40) }]) {
      const result = decode(await call(invalid));
      assert.equal(result.state, 'unavailable'); assert.deepEqual(result.edges, []);
    }
    if (type === 'project') assert.equal(decode(await call(value, 'thread')).state, 'unavailable');
  }
});

test('file and map reviews explain the identifier and batch limits even with no candidates', async t => {
  const filePath = 'src/limits.ts';
  const name = 'a'.repeat(128);
  const { root, input } = await checkout(t, {
    [filePath]: `function ${name}() {}\nfunction ${name}b() {}\n`,
  });
  const reader = createReader({ workspaceRoot: root, projectId: 'review-limits' }, nativeAddon);
  t.onTestFinished(() => reader.close());
  await reader.ready;
  const map = async (reviewUnused: boolean) => decode(await reader.query(null, {
    worldGraph: { ...input, environmentId, reviewUnused },
  }));
  assert.doesNotMatch((await map(false)).coverage.limitations.join(' '), /whole-word match/);
  async function check(expected: string[], limited: boolean, unlimited = expected) {
    const graph = await map(true);
    const answer = Schema.decodeUnknownSync(ProjectCodeQueryResult)(
      await reader.query(null, { projectCode: { operation: 'dead-code', filePath } }));
    assert.deepEqual(graph.unused?.candidates.map(row => row.name), expected);
    assert.deepEqual(answer.nodes.map(row => row.name), unlimited);
    assert.equal(graph.unused?.limited, limited);
    assert.equal(answer.coverage.resultLimitReached, false);
    assert.match(graph.coverage.limitations.join(' '), /200 private functions/);
    for (const { coverage } of [graph, answer]) {
      const notes = coverage.limitations.join(' ');
      assert.match(notes, /128 characters/);
      assert.match(notes, /whole-word match/);
    }
  }
  await check([name], false);
  await writeFile(join(root, 'notes.txt'), name);
  await check([], false);
  // The first 200 names all have a second mention. The last one is outside the scan of a map, and a request has no such limit.
  const repeated = Array.from({ length: 200 }, (_, i) => `function check${i}() {} // check${i}`);
  await writeFile(join(root, filePath), [...repeated, 'function beyondBatch() {}'].join('\n'));
  await check([], true, ['beyondBatch']);
});

test('review withholds unverifiable declarations and excludes incoming and pending uses before projection', async t => {
  const { query, root, beforeCheck } = await fixture(t, {
    'src/a.ts': files['src/a.ts'] + 'function orphan() {}\nfunction unknown() {}\nfunction called() {}\nfunction top() { box.unknown(); called(); top(); }\n',
    'src/b.ts': files['src/b.ts'] + 'function damaged() {}\nexport function broken( { class',
  });
  const read = async () => decode(await query({ reviewUnused: true }));
  const graph = await read();
  assert.equal(graph.unused?.limited, true);
  assert.deepEqual(graph.unused?.candidates.map(({ id: _, ...row }) => row), [{ path: 'src/a.ts', name: 'orphan', startLine: 3 }]);
  beforeCheck(() => writeFile(join(root, 'src/a.ts'), 'function replaced() {}'));
  const stale = await read();
  assert.deepEqual([stale.state, stale.cause, stale.retryable], ['stale', 'stale', true]);
  assert.equal(stale.unused, undefined);
  // An unread file can hold a use of anything. The map stays without the review.
  await writeFile(join(root, 'src/deep.swift'), '/*'.repeat(5000));
  const incomplete = await read();
  assert.equal(incomplete.state, 'partial');
  assert.equal(incomplete.unused, undefined);
});

test('visible file shapes follow working syntax at the same address without exporting source', async t => {
  const { root, query } = await fixture(t);
  const view = () => query({ paths: Object.keys(files) }).then(decode);
  const initial = await view();
  assert.equal(initial.buildings?.length, 2);
  assert.ok(initial.buildings);
  const [alpha, beta] = initial.buildings;
  assert.ok(alpha && beta);
  assert.deepEqual([alpha.functions, alpha.imports, alpha.calls, beta.functions, beta.imports, beta.calls], [1, 1, 1, 1, 0, 0]);
  assert.notEqual(alpha.shape, beta.shape);
  const edit = (source: string) => writeFile(join(root, beta.path), source);
  assert.ok(beta.path === 'src/b.ts');
  await edit(files[beta.path] + '// non-structural change\n');
  assert.deepEqual((await view()).buildings, initial.buildings);
  await edit('export class HiddenLedger { n = 0; async fill() { for (const v of values) if (v) this.n += await lookup(v) } }');
  const changed = await view();
  assert.notEqual(initial.generation, changed.generation);
  assert.ok(changed.buildings?.[1]);
  assert.deepEqual(changed.buildings[0], alpha);
  const { shape, ...structure } = changed.buildings[1];
  assert.notEqual(shape, beta.shape);
  assert.deepEqual(structure, { path: beta.path, declarations: 4, functions: 0, classes: 1, methods: 1,
    fields: 1, types: 0, loops: 1, awaits: 1, calls: 1, branches: 1, writes: 1, imports: 0, exports: 1 });
  assert.ok(!JSON.stringify(changed).includes('HiddenLedger'));
  assert.equal(decode(await query()).buildings, undefined, 'folder queries do not leak child file profiles');
  await edit('export class Unfinished {');
  assert.deepEqual((await view()).buildings, [alpha]);
});

test('native buildings retain verified structure beyond the map limit and count each link once', async t => {
  const code = 'from b import shared, shared as again\n' + Array.from({ length: 215 }, (_, i) => 'def run' + i + '(): ' + (i === 214 ? 'shared(); shared()' : 'pass')).join('\n');
  const contents = { 'src/a.py': code, 'src/b.py': 'def shared(): pass\n', 'src/empty.py': '# No declaration stands here.\n' };
  const { root, query } = await fixture(t, contents);
  const view = () => query({ paths: Object.keys(contents) }).then(decode);
  const graph = await view();
  assert.equal(graph.nodes.length, 200);
  assert.equal(graph.coverage.truncated, true);
  assert.ok(graph.buildings);
  const [a, b, empty] = graph.buildings;
  assert.ok(a && b && empty);
  assert.equal(a.basis, 'graph');
  assert.deepEqual([a.functions, a.calls, a.imports], [215, 1, 1]);
  assert.ok(a.declarations >= 215);
  assert.equal(b.functions, 1);
  assert.equal(empty.functions, 0);
  assert.notEqual(empty.shape, b.shape);
  assert.equal(decode(await query()).buildings, undefined);
  assert.ok(!JSON.stringify(graph.buildings).includes('shared'));
  // The import still leads to the module, and the call to nothing.
  await writeFile(join(root, 'src/b.py'), 'def other(): pass\n');
  const after = await view();
  assert.deepEqual(after.buildings?.map(row => row.path), Object.keys(contents));
  assert.equal(after.buildings?.[0]?.calls, 0);
  assert.equal(after.buildings?.[0]?.imports, 1);
});

test('file shapes come only from files that the engine could read', async t => {
  const file = 'src/b.ts';
  const contents = { ...files, [file]: '/* license */\nexport type Value = string;\n', 'src/deep.swift': '/*'.repeat(5000) };
  const { query } = await fixture(t, contents);
  const valid = decode(await query({ paths: Object.keys(contents) }));
  assert.deepEqual(valid.buildings?.map(row => row.path), Object.keys(files));
  assert.equal(valid.coverage.filesIndexed, 2);
  assert.ok(valid.coverage.limitations.some(value => value.includes('matching native source digest')));
  const profile = valid.buildings?.find(row => row.path === file);
  assert.ok(profile);
  assert.deepEqual([profile.functions, profile.types, profile.exports], [0, 1, 1]);
  for (const bad of [{ ...profile, calls: -1 }, { ...profile, loops: 1.1 }, { ...profile, shape: 2**32 }]) {
    assert.throws(() => decode({ ...valid, buildings: [bad] }));
  }
  assert.throws(() => decode({ ...valid, buildings: [profile, profile] }));
  assert.throws(() => decode({ ...valid, state: 'stale', nodes: [], edges: [] }));
});
