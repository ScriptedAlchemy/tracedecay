import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test, type TestContext } from '@rstest/core';
import { EnvironmentId, ProjectId, ThreadId } from '@t3tools/contracts';
import { FeatureInvocation } from '@t3tools/plugin-api/feature-server';
import { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { createReader } from '../../engine.mjs';
import { ProjectCodeQueryResult } from '../../src/core/projectCode.ts';
import { graphInput, RepositoryGraph } from '../../src/core/survey.ts';
import { traceDecayRelease } from '../../src/release.ts';
import { featurePlugin } from '../../src/server.ts';
import { nativeAddon } from '../engineResources.mjs';

const require = createRequire(import.meta.url);
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const environmentId = 'world-graph-fixture';
const checkoutId = (path: string) => hash(JSON.stringify([environmentId, resolve(path)]));
const decode = Schema.decodeUnknownSync(RepositoryGraph);
const files = {
  'src/a.ts': 'import { beta } from "./b";\nexport function alpha() { beta(); }\n',
  'src/b.ts': 'export function beta() {}\n',
};

type Source = { path: string; source: string };
function symbol(file: Source, name: string, line = 1, id = 'native:' + name) {
  const lines = file.source.split('\n');
  const startByte = Buffer.byteLength(lines.slice(0, line - 1).join('\n')) + (line > 1 ? 1 : 0);
  return { id, name, qualifiedName: name, path: file.path, kind: 'function', startLine: line, endLine: line,
    startByte, endByte: startByte + Buffer.byteLength(lines[line - 1]!), signature: null, visibility: 'public' };
}
type Facts = {
  files: { path: string; language: string; digest: string }[];
  symbols: ReturnType<typeof symbol>[];
  relations: { source: string; target: string; kind: string; authority: string; startByte: number; endByte: number }[];
  imports: { path: string; specifier?: string; moduleChecked: boolean; targetPath?: string; targetSymbol?: string;
    importedName?: string; statementStart?: number; statementEnd?: number; startByte?: number }[];
  unresolved: { source: string; name: string; kind: string; startByte: number; endByte: number }[];
};
type GraphAddon = {
  owners: { rows: Map<string, Source> }[];
  indexes: number;
  imports?: boolean;
  coverage: { filesPartial?: number; resultLimitReached?: boolean };
  partialPaths?: string[];
  beforeFacts?: () => Promise<void>;
  readFacts: (rows: Source[]) => Facts;
};
function canonicalFacts(rows: Source[]): Facts {
  const byPath = new Map(rows.map(file => [file.path, file]));
  const alpha = symbol(byPath.get('src/a.ts')!, 'alpha', 2);
  const beta = symbol(byPath.get('src/b.ts')!, 'beta');
  return {
    files: rows.map(file => ({ path: file.path, language: 'typescript', digest: 'sha256:' + hash(file.source) })),
    symbols: [alpha, beta],
    relations: ['syntax_exact', 'name_resolved', 'compiler_or_lsp_resolved', 'dynamic_observed',
      'heuristic_candidate', 'unknown_unsupported', 'future_authority'].map(authority => ({
      source: alpha.id, target: beta.id, kind: 'calls', authority, startByte: alpha.startByte + 26,
      endByte: alpha.startByte + 30,
    })),
    imports: [{ path: 'src/a.ts', specifier: './b', moduleChecked: true, targetPath: 'src/b.ts',
      targetSymbol: beta.id, importedName: 'beta', statementStart: 0, statementEnd: 26, startByte: 9 },
    { path: 'src/a.ts', specifier: 'unresolved-package', moduleChecked: false, startByte: 0 }],
    unresolved: [{ source: alpha.id, name: 'unknown', kind: 'calls', startByte: 0, endByte: 1 }],
  };
}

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

// Supply specific facts to exercise the adapter independently of native extraction.
async function fixture(t: TestContext, contents: Record<string, string> = files) {
  const { root, directory, git, input } = await checkout(t, contents);
  const adapter = join(directory, 'addon.cjs');
  await writeFile(adapter, `
    exports.owners = [];
    exports.indexes = 0;
    exports.catalog = () => ({ revision: 'test', languages: [{ name: 'typescript', extensions: ['ts'] }] });
    exports.CodeEngine = class {
      constructor() { this.rows = new Map(); exports.owners.push(this); }
      declarationNames() { throw new Error('Graph reads use canonical facts'); }
      selectProjectCodeV1() { throw new Error('Graph reads use canonical facts'); }
      async index(changed) { this.rows = new Map(changed.map(row => [row.path, row]));
        exports.indexes++; return { coverage: exports.coverage ?? {}, partialPaths: exports.partialPaths }; }
      async indexRetained(changed, unchanged) {
        const rows = [...changed, ...unchanged.map(row => this.rows.get(row.path))];
        return this.index(rows);
      }
      async facts(imports) {
        exports.imports = imports;
        await exports.beforeFacts?.();
        return exports.readFacts([...this.rows.values()]);
      }
      cancel() {}
      close() {}
    };
  `);
  const api: GraphAddon = require(adapter);
  api.readFacts = canonicalFacts;
  const reader = createReader({ workspaceRoot: root, projectId: 'fixture-project' }, adapter);
  t.onTestFinished(() => reader.close());
  await reader.ready;
  const query = (change: Partial<typeof graphInput.Type> = {}, path: string | null = null) => reader.query(path, { worldGraph: { ...input, ...change, environmentId } });
  return { root, directory, api, reader, git, input, query };
}

test('world graph preserves native IDs and verified static/import authority with a stable snapshot', async t => {
  const { api, query } = await fixture(t);
  const graph = decode(await query());
  assert.equal(graph.state, 'partial');
  assert.equal(api.imports, true);
  assert.deepEqual(new Set(graph.nodes.map(node => node.id)), new Set(['native:alpha', 'native:beta', 'file:src/a.ts', 'file:src/b.ts']));
  assert.equal(graph.edges.length, 5);
  assert.deepEqual(new Set(graph.edges.map(edge => edge.authority)), new Set([
    'syntax_exact', 'name_resolved', 'compiler_or_lsp_resolved', 'module_resolved',
  ]));
  assert.equal(graph.coverage.filesIndexed, 2);
  assert.equal(graph.coverage.unresolved, 1);
  assert.deepEqual(graph.nodes.filter(node => node.unresolved).map(node => node.id), ['native:alpha']);
  assert.throws(() => decode({ ...graph, coverage: { ...graph.coverage, unresolved: 0 } }));
  assert.ok(graph.coverage.limitations.some(value => value.includes('heuristic')));
  assert.ok(graph.coverage.limitations.some(value => value.includes('Unresolved imports')));
  assert.equal((await query({ paths: ['src/b.ts', 'src/a.ts'] })).generation, graph.generation);
  assert.deepEqual((await query()).edges, graph.edges);
  assert.equal(api.indexes, 1);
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
  const { api, query } = await fixture(t, { ...files, LICENSE: 'Terms\n', 'docs/guide.md': '# Guide\n' });
  const plain = decode(await query({ paths: ['LICENSE', 'docs'] }));
  assert.deepEqual([plain.state, plain.coverage.noCode, plain.generation], ['unavailable', true, null]);
  assert.equal(api.indexes, 0);
  assert.equal(decode(await query({ paths: ['LICENSE', 'src'] })).state, 'partial');
  const foreign = decode(await query({ paths: ['LICENSE'], checkoutId: 'f'.repeat(64) }));
  assert.deepEqual([foreign.state, foreign.coverage.noCode], ['unavailable', undefined]);
});

test('a map-only sample cannot publish a project code generation or fabricate changed paths', async t => {
  const { api, reader, query, root } = await fixture(t, { ...files, 'outside.ts': 'export const untouched = 1;' });
  const fresh = async () => Schema.decodeUnknownSync(ProjectCodeQueryResult)(
    await reader.query(null, { projectCode: { operation: 'freshness' } }));
  const cold = await fresh();
  assert.equal(cold.index.state, 'unindexed');
  const first = decode(await query());
  assert.equal(first.coverage.filesIndexed, 2);
  assert.deepEqual(await fresh(), cold);
  await writeFile(join(root, 'src/b.ts'), files['src/b.ts'] + '// edit\n');
  assert.deepEqual(await fresh(), cold);
  assert.equal(api.indexes, 1);
  assert.notEqual(decode(await query()).generation, first.generation);
});

test('unverified source ranges and synthetic file identities stay in the sample total only', async t => {
  const { api, query } = await fixture(t);
  api.readFacts = rows => {
    const facts = canonicalFacts(rows);
    const [row] = facts.unresolved;
    assert.ok(row);
    facts.unresolved = [{ ...row, endByte: 0 }, { ...row, endByte: 99999 }, { ...row, source: 'file:src/a.ts' }];
    return facts;
  };
  const graph = decode(await query());
  assert.equal(graph.coverage.unresolved, 3);
  assert.ok(graph.nodes.every(node => node.unresolved === undefined));
});

test('unverified endpoint digests cannot produce world roads', async t => {
  const { api, query } = await fixture(t);
  api.readFacts = rows => {
    const facts = canonicalFacts(rows);
    facts.files[1]!.digest = 'sha256:' + '0'.repeat(64);
    return facts;
  };
  const graph = decode(await query());
  assert.equal(graph.coverage.filesIndexed, 1);
  assert.deepEqual(graph.nodes.map(node => node.id), ['native:alpha']);
  assert.deepEqual(graph.edges, []);
  assert.ok(graph.coverage.limitations.some(value => value.includes('matching native source digest')));
});

test('conflicting native identities cannot redirect a relation or replace canonical file nodes', async t => {
  const { api, query } = await fixture(t);
  api.readFacts = rows => {
    const facts = canonicalFacts(rows);
    facts.symbols.push({ ...facts.symbols[0]!, path: 'outside/unverified.ts' });
    facts.symbols.push({ ...facts.symbols[1]!, id: 'file:src/a.ts' });
    return facts;
  };
  const graph = decode(await query());
  assert.deepEqual(graph.edges, []);
  assert.ok(!graph.nodes.some(node => node.id === 'native:alpha' || node.id === 'file:src/a.ts'));
  assert.ok(graph.coverage.limitations.some(value => value.includes('Conflicting native node identities')));
});

test('closing a reader interrupts a pending graph and native failures return unavailable evidence', async t => {
  const { api, reader, query } = await fixture(t);
  api.readFacts = () => { throw new Error('Native graph is unavailable'); };
  assert.equal(decode(await query()).state, 'unavailable');
  api.readFacts = canonicalFacts;
  const release = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  api.beforeFacts = () => {
    started.resolve();
    return release.promise;
  };
  const pending = query();
  await started.promise;
  reader.close();
  release.resolve();
  await assert.rejects(pending, { name: 'AbortError' });
});

test('graph publication refuses stale heads, changed bytes, and another checkout identity', async t => {
  const { api, query, input, root, directory, git } = await fixture(t);
  assert.equal(decode(await query({ head: '0'.repeat(40) })).state, 'stale');
  assert.equal(decode(await query({ checkoutId: '0'.repeat(64) })).state, 'unavailable');
  assert.equal(api.indexes, 0);
  const initial = decode(await query());
  api.beforeFacts = () => writeFile(join(root, 'src/b.ts'), files['src/b.ts'] + '// newer source\n');
  const stale = decode(await query());
  assert.deepEqual([stale.state, stale.cause, stale.retryable], ['stale', 'stale', true]);
  assert.equal(stale.generation, null);
  assert.deepEqual(stale.edges, []);
  delete api.beforeFacts;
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
      Array.from({ length: 4 }, (_, row) => `export function n${row}() {}`).join('\n') + '\n';
  }
  contents['a/00-large.ts'] = '// ' + 'x'.repeat(512 * 1024);
  const { api, query } = await fixture(t, contents);
  api.readFacts = rows => {
    const symbols = rows.flatMap(file => Array.from({ length: 4 }, (_, index) =>
      symbol(file, 'n' + index, index + 1, file.path + ':' + index + ':' + 's'.repeat(600))));
    return {
      files: rows.map(file => ({ path: file.path, language: 'typescript', digest: 'sha256:' + hash(file.source) })),
      symbols, relations: symbols.map((row, index) => ({ source: row.id,
        target: symbols[(index + 5) % symbols.length]!.id, kind: 'calls', authority: 'syntax_exact',
        startByte: row.startByte, endByte: row.endByte })), imports: [], unresolved: [],
    };
  };
  const graph = decode(await query({ paths: ['a', 'b', 'c', 'd'] }));
  const captured = [...api.owners[0]!.rows.values()];
  assert.equal(captured.length, 64);
  assert.ok(!captured.some(file => file.path === 'a/00-large.ts'));
  assert.ok(captured.reduce((size, row) => size + Buffer.byteLength(row.source), 0) <= 512 * 1024);
  const counts = ['a', 'b', 'c', 'd'].map(folder => captured.filter(row => row.path.startsWith(folder + '/')).length);
  assert.ok(Math.max(...counts) - Math.min(...counts) <= 1);
  assert.ok(graph.nodes.length <= 200 && graph.edges.length <= 200);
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
  async function check(expected: string[], limited: boolean) {
    const graph = await map(true);
    const answer = Schema.decodeUnknownSync(ProjectCodeQueryResult)(
      await reader.query(null, { projectCode: { operation: 'dead-code', filePath } }));
    assert.deepEqual(graph.unused?.candidates.map(row => row.name), expected);
    assert.deepEqual(answer.nodes.map(row => row.name), expected);
    assert.equal(graph.unused?.limited, limited);
    assert.equal(answer.coverage.resultLimitReached, limited);
    for (const { coverage } of [graph, answer]) {
      const notes = coverage.limitations.join(' ');
      assert.match(notes, /200 private functions/);
      assert.match(notes, /128 characters/);
      assert.match(notes, /whole-word match/);
    }
  }
  await check([name], false);
  await writeFile(join(root, 'notes.txt'), name);
  await check([], false);
  // The first 200 names all have a second mention. The last one is outside the scan.
  const repeated = Array.from({ length: 200 }, (_, i) => `function check${i}() {} // check${i}`);
  await writeFile(join(root, filePath), [...repeated, 'function beyondBatch() {}'].join('\n'));
  await check([], true);
});

test('review withholds unverifiable declarations and excludes incoming and pending uses before projection', async t => {
  const { api, query, root } = await fixture(t, {
    'src/a.ts': files['src/a.ts'] + 'function orphan() {}\nfunction unknown() {}\nfunction called() {}\n',
    'src/b.ts': files['src/b.ts'] + 'function damaged() {}\n',
  });
  let invalidDigest = false;
  api.coverage = { filesPartial: 1 };
  api.partialPaths = ['src/b.ts'];
  api.readFacts = rows => {
    const facts = canonicalFacts(rows);
    const file = rows.find(row => row.path === 'src/a.ts');
    const other = rows.find(row => row.path === 'src/b.ts');
    assert.ok(file && other);
    const called = symbol(file, 'called', 5);
    facts.symbols.push(...[symbol(file, 'orphan', 3), symbol(file, 'unknown', 4), called, symbol(other, 'damaged', 2)]
      .map(row => ({ ...row, visibility: 'private' })));
    facts.relations.push({ ...facts.relations[0]!, target: called.id, authority: 'heuristic_candidate' });
    if (invalidDigest) facts.files.find(row => row.path === file.path)!.digest = 'sha256:' + '0'.repeat(64);
    return facts;
  };
  const read = async () => decode(await query({ reviewUnused: true }));
  const graph = await read();
  assert.equal(graph.unused?.limited, true);
  assert.deepEqual(graph.unused?.candidates, [{ id: 'native:orphan', path: 'src/a.ts', name: 'orphan', startLine: 3 }]);
  invalidDigest = true;
  assert.deepEqual((await read()).unused?.candidates, []);
  invalidDigest = false;
  api.coverage.resultLimitReached = true;
  const incomplete = await read();
  assert.equal(incomplete.unused, undefined);
  assert.deepEqual(incomplete.edges, graph.edges);
  api.coverage.resultLimitReached = false;
  api.beforeFacts = () => writeFile(join(root, 'src/a.ts'), 'function replaced() {}');
  const stale = await read();
  assert.deepEqual([stale.state, stale.cause, stale.retryable], ['stale', 'stale', true]);
  assert.equal(stale.unused, undefined);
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
  const code = Array.from({ length: 215 }, (_, i) => 'fn run' + i + '() { shared(); }').join('\n');
  const contents = { 'src/a.rs': code, 'src/b.rs': 'fn shared() {}', 'src/mod.rs': 'mod other;' };
  const { api, query } = await fixture(t, contents);
  const view = () => query({ paths: Object.keys(contents) }).then(decode);
  let stale = false;
  api.readFacts = rows => {
    const [a, b] = ['src/a.rs', 'src/b.rs'].map(path => rows.find(row => row.path === path));
    assert.ok(a && b);
    const methods = Array.from({ length: 215 }, (_, i) => symbol(a, 'run' + i, i + 1));
    const target = symbol(b, 'shared');
    const call = { source: methods[214]!.id, target: target.id, kind: 'calls',
      startByte: methods[214]!.startByte, endByte: methods[214]!.endByte };
    return {
      files: rows.map(file => ({ path: file.path, language: 'rust',
        digest: 'sha256:' + hash(stale && file === b ? 'changed' : file.source) })),
      symbols: [...methods, target, { ...target, id: 'invalid', endByte: 99999 }],
      relations: [{ ...call, authority: 'name_resolved' }, { ...call, authority: 'syntax_exact' },
        { ...call, source: methods[0]!.id, authority: 'heuristic_candidate' }],
      imports: [{ path: a.path, moduleChecked: true, targetPath: b.path, targetSymbol: target.id,
        statementStart: 0, statementEnd: 2 }], unresolved: [],
    };
  };
  const graph = await view();
  assert.equal(graph.nodes.length, 200);
  assert.equal(graph.coverage.truncated, true);
  assert.ok(graph.buildings);
  const [a, b, empty] = graph.buildings;
  assert.ok(a && b && empty);
  assert.equal(a.basis, 'graph');
  assert.deepEqual([a.declarations, a.functions, a.calls, a.imports], [215, 215, 1, 1]);
  assert.equal(b.declarations, 1);
  assert.equal(empty.declarations, 0);
  assert.notEqual(empty.shape, b.shape);
  assert.equal(decode(await query()).buildings, undefined);
  assert.ok(!JSON.stringify(graph.buildings).includes('shared'));
  stale = true;
  const after = await view();
  assert.deepEqual(after.buildings?.map(row => row.path), ['src/a.rs', 'src/mod.rs']);
  assert.equal(after.buildings?.[0]?.calls, 0);
  assert.equal(after.buildings?.[0]?.imports, 0);
});

test('file shapes come only from files whose native digest matches the checkout', async t => {
  const file = 'src/b.ts';
  const contents = { ...files, [file]: '/* license */\nexport type Value = string;\n' };
  const { api, query } = await fixture(t, contents);
  const view = () => query({ paths: Object.keys(files) }).then(decode);
  const valid = await view();
  const profile = valid.buildings?.find(row => row.path === file);
  assert.ok(profile);
  assert.deepEqual([profile.functions, profile.types, profile.exports], [0, 1, 1]);
  for (const bad of [{ ...profile, calls: -1 }, { ...profile, loops: 1.1 }, { ...profile, shape: 2**32 }]) {
    assert.throws(() => decode({ ...valid, buildings: [bad] }));
  }
  assert.throws(() => decode({ ...valid, buildings: [profile, profile] }));
  assert.throws(() => decode({ ...valid, state: 'stale', nodes: [], edges: [] }));
  api.readFacts = rows => {
    const facts = canonicalFacts(rows);
    facts.files[1]!.digest = 'sha256:' + '0'.repeat(64);
    return facts;
  };
  assert.deepEqual((await view()).buildings?.map(row => row.path), ['src/a.ts']);
});
