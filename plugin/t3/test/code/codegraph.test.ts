import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from '@rstest/core';
import * as Schema from 'effect/Schema';
import { createReader } from '../../engine.mjs';
import { ProjectCodeQuery, ProjectCodeQueryResult } from '../../src/core/projectCode.ts';
import { nativeAddon } from '../engineResources.mjs';

const sha256 = (bytes: string) => createHash('sha256').update(bytes).digest('hex');

const definition = 'export function greet() {\n  return "hello";\n}\nexport function separate() {}\n';
const altDefinition = 'export function greet() { return "other"; }\n';
const callerLine = 'export function invoke() { const label = "😀"; greet(); unknown(); }';
const callerSource = 'import { greet } from "./defs";\n' + callerLine + '\n';
const editedCallerSource = callerSource.replace('greet();', '    42 ;');
const testSource = 'import { invoke } from "./use";\nexport function reaches() { invoke(); }\n';
const unsupportedSource = '(ns unsupported)\n';

const symbol = { name: 'greet', filePath: 'src/defs.ts' } as const;
const defs = symbol.filePath, use = 'src/use.ts', reach = 'src/reach.test.ts', alt = 'src/alt.ts';
const greet = `${defs}:greet`, invoke = `${use}:invoke`, reaches = `${reach}:reaches`;
const defsFile = `${defs}:defs.ts`, useFile = `${use}:use.ts`, testFile = `${reach}:reach.test.ts`;
const alternatives = [`${alt}:greet`, greet];
type CodeResult = typeof ProjectCodeQueryResult.Type;
type Node = CodeResult['nodes'][number];
const decodeCode = Schema.decodeUnknownSync(ProjectCodeQueryResult);
const label = (node: Node) => `${node.path}:${node.name}`;
const span = (node: Node | undefined) => {
  assert.ok(node);
  return [node.startLine, node.startColumn, node.endLine, node.endColumn];
};

const queries = {
  search: { operation: 'search', text: 'greet' },
  symbols: { operation: 'symbols', filePath: symbol.filePath },
  references: { operation: 'references', symbol },
  callers: { operation: 'callers', symbol },
  ambiguous: { operation: 'callers', symbol: { name: 'greet' } },
  callees: { operation: 'callees', symbol: { name: 'invoke', filePath: 'src/use.ts' } },
  imports: { operation: 'dependencies', filePath: 'src/use.ts', direction: 'imports' },
  'imported-by': { operation: 'dependencies', filePath: symbol.filePath, direction: 'imported-by' },
  impact: { operation: 'impact', symbol },
  tests: { operation: 'tests', symbol },
  affected: { operation: 'affected', filePath: symbol.filePath, lineRanges: [{ start: 2, end: 2 }] },
  path: { operation: 'path', from: { name: 'reaches', filePath: 'src/reach.test.ts' }, to: symbol },
  status: { operation: 'status' },
  freshness: { operation: 'freshness' },
};

const contains = [defsFile, greet, 'contains', null, null, null];
const greetImport = [useFile, greet, 'imports', 1, 9, 'greet'];
const fileImport = [testFile, useFile, 'imports', 1, 0, './use'];
const invokeImport = [testFile, invoke, 'imports', 1, 9, 'invoke'];
const greetCall = [invoke, greet, 'calls', 2, callerLine.indexOf('greet()'), 'greet'];
const invokeCall = [reaches, invoke, 'calls', 2, testSource.split('\n')[1]!.indexOf('invoke()'), 'invoke'];

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'td-codegraph-')));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'src'));
  // An unborn checkout keeps HEAD fixed while the reader observes the byte edit.
  await mkdir(join(root, '.git/objects'), { recursive: true });
  await mkdir(join(root, '.git/refs/heads'), { recursive: true });
  await writeFile(join(root, '.git/HEAD'), 'ref: refs/heads/main\n');

  const sources = { [defs]: definition, [alt]: altDefinition, [use]: callerSource,
    [reach]: testSource, 'src/unsupported.clj': unsupportedSource };
  for (const [path, source] of Object.entries(sources)) await writeFile(join(root, path), source);
  const reader = createReader({ workspaceRoot: root, projectId: 'codegraph-regression' }, nativeAddon);
  t.onTestFinished(() => reader.close());
  const raw = (projectCode: unknown): Promise<unknown> => reader.query(null, { projectCode: Schema.decodeUnknownSync(ProjectCodeQuery)(projectCode) });
  const query = async (projectCode: unknown) => decodeCode(await raw(projectCode));
  return { root, sources, query, raw };
}

test('removing a call preserves dependency citations and invalidates routes through the call', async t => {
  const { root, sources, query } = await fixture(t);
  assert.equal(Buffer.byteLength(editedCallerSource), Buffer.byteLength(callerSource));

  async function checkGeneration(generation: number, live: boolean) {
    async function check(key: keyof typeof queries, nodes: string[], files: readonly (keyof typeof sources)[], edges: (string | number | null)[][] = [], unresolved = false) {
      const result = await query(queries[key]);
      const context = `generation ${generation}, ${key}`;
      assert.equal(result.operation, queries[key].operation, context + ' returned ' + result.operation);
      assert.ok(Buffer.byteLength(JSON.stringify({ id: 1, value: result })) <= 65_536, context);
      assert.equal(result.checkoutPath, root, context);
      assert.equal(result.index.generation, generation, context);
      assert.equal(result.index.state, 'partial', context);
      assert.deepEqual(result.index.changedPaths, [], context);
      assert.equal(result.coverage.resultLimitReached, false, context);
      assert.equal(result.coverage.filesIndexed, 4, context);
      assert.deepEqual(result.nodes.map(label).sort(), nodes.toSorted(), context);
      assert.deepEqual(result.files.map(file => file.path).sort(), files.toSorted(), context);
      assert.deepEqual(result.sourceDigests.map(row => [row.path, row.verified, row.digest]).sort(),
        files.toSorted().map(path => [path, true, sha256(sources[path])]), context);
      if ('symbol' in queries[key] && key !== 'ambiguous') {
        assert.equal(result.selection.state, 'matched', context);
        assert.deepEqual(result.selection.candidates.map(label), [key === 'callees' ? invoke : greet], context);
      }

      const byId = new Map(result.nodes.map(node => [node.id, label(node)]));
      assert.deepEqual(result.edges.map(edge => {
        assert.equal(edge.evidenceGrade, 'static-candidate', context);
        assert.deepEqual(edge.candidateTargets ?? [], [], context);
        return [byId.get(edge.source), byId.get(edge.target), edge.kind, edge.line, edge.column, edge.referenceName];
      }).sort(), edges.toSorted(), context);
      assert.deepEqual(result.unresolvedReferences.map(row => ({ ...row, from: byId.get(row.from) })),
        unresolved ? [{ from: invoke, name: 'unknown', kind: 'calls', filePath: use, language: 'typescript',
          line: 2, column: callerLine.indexOf('unknown()'), candidates: [] }] : [], context);
      if (key === 'tests' || key === 'affected') {
        assert.deepEqual(result.symbolGroups?.map(group => ({
          symbol: byId.get(group.symbol), callers: group.callers.map(id => byId.get(id)),
          tests: group.tests.map(id => byId.get(id)),
        })), [{ symbol: greet, callers: live && key === 'affected' ? [invoke] : [], tests: live ? [reaches] : [] }], context);
      }
      return result;
    }

    const search = await check('search', alternatives, [alt, defs]);
    assert.deepEqual(search.matches.map(match => label(match.symbol)), alternatives);
    const declarations = [greet, `${defs}:separate`];
    const outline = await check('symbols', declarations, [defs]);
    assert.deepEqual(outline.nodes.map(span), [[1, 7, 3, 1], [4, 7, 4, 29]]);

    const calls = live ? [greetCall] : [];
    const chain = live ? [invokeCall, greetCall] : [];
    const direct = live ? [greet, invoke] : [greet];
    const route = live ? [reaches, invoke, greet] : [];
    const references = await check('references', [...direct, defsFile, useFile], [defs, use],
      [contains, greetImport, ...calls], live);
    assert.deepEqual(span(references.nodes.find(node => node.kind === 'file' && node.path === defs)), [1, 0, 5, 0]);
    await check('callers', direct, live ? [defs, use] : [defs], calls, live);
    const ambiguous = await check('ambiguous', [], [alt, defs]);
    assert.equal(ambiguous.selection.state, 'ambiguous');
    assert.deepEqual(ambiguous.selection.candidates.map(label).sort(), alternatives);
    await check('callees', live ? direct : [invoke], live ? [defs, use] : [use], calls, true);

    await check('imports', [...declarations, defsFile], [defs, use]);
    const importedBy = await check('imported-by', [invoke, useFile, `${use}:./defs`], [defs, use]);
    assert.deepEqual(span(importedBy.nodes.find(node => node.kind === 'import')), [1, 0, 1, 31]);

    const allFiles = [defs, use, reach] as const;
    const reaching = live ? route : [greet];
    await check('impact', [...reaching, useFile, testFile], allFiles,
      // The test names `invoke`, so its import of the whole file adds nothing.
      [greetImport, ...chain, live ? invokeImport : fileImport], live);
    await check('tests', reaching, live ? allFiles : [defs], chain, live);
    await check('affected', [...reaching, useFile], live ? allFiles : [defs, use], [...chain, greetImport]);

    const path = await check('path', route, live ? allFiles : [defs, reach], chain);
    assert.deepEqual(path.nodes.map(label), route);
    assert.equal(path.pathSearch?.found, live);
    assert.equal(path.pathSearch?.unresolvedEndpoint, null);
    assert.deepEqual(path.selection.candidates.map(label), [reaches, greet]);
    await check('status', [], []);
    const fresh = await check('freshness', [], []);
    assert.equal(fresh.coverage.filesListed, 5);
    assert.equal(fresh.coverage.filesSkipped, 1);
  }

  await checkGeneration(1, true);
  sources[use] = editedCallerSource;
  await writeFile(join(root, use), editedCallerSource);
  const stale = await query(queries.freshness);
  assert.equal(stale.operation, 'freshness', 'freshness after same-size edit returned ' + stale.operation);
  assert.equal(stale.index.generation, 1);
  assert.equal(stale.index.state, 'stale');
  assert.equal(stale.coverage.state, 'stale');
  assert.deepEqual(stale.index.changedPaths, [use]);
  await checkGeneration(2, false);
});

test('a missing endpoint is distinct from a matched pair with no route', async t => {
  const { query, raw } = await fixture(t);
  for (const endpoint of ['from', 'to']) {
    const missing = { ...queries.path, [endpoint]: { name: 'doesNotExist' } };
    const result = await query(missing);
    assert.equal(result.pathSearch?.found, false);
    assert.equal(result.pathSearch?.unresolvedEndpoint, endpoint);
    assert.equal(result.selection.state, 'not-found');
    assert.deepEqual(result.nodes, []);
    assert.deepEqual(result.edges, []);
    assert.deepEqual(await raw({ ...missing, [endpoint]: { name: 'greet', filePath: 'src/missing.ts' } }),
      { state: 'unavailable', cause: 'missing', retryable: false });
  }
});

test('Python calls keep UTF-16 evidence and abstain on ambiguous or truncated routes', async t => {
  const { root, query } = await fixture(t);
  const target = { name: 'welcome', filePath: 'src/defs.py' };
  const line = '    label = "😀"; welcome(); unknown()';
  const source = 'from defs import welcome\nimport external_package\ndef invoke():\n' + line + '\n';
  await writeFile(join(root, target.filePath), 'def welcome():\n    pass\n');
  await writeFile(join(root, 'src/alt.py'), 'def welcome():\n    pass\n');
  await writeFile(join(root, 'src/use.py'), source);
  await writeFile(join(root, 'src/test_reach.py'), 'from use import invoke\n\ndef reaches():\n    invoke()\n');

  for (const operation of ['callers', 'references']) {
    const ambiguous = await query({ operation, symbol: { name: target.name }, limit: 1 });
    assert.equal(ambiguous.selection.state, 'ambiguous');
    assert.equal(ambiguous.selection.candidates.length, 1);
    assert.equal(ambiguous.coverage.resultLimitReached, true);
    assert.deepEqual(ambiguous.edges, []);
    const answer = await query({ operation, symbol: target });
    assert.deepEqual(answer.edges.filter(row => row.kind === 'calls').map(row =>
      [row.line, row.column, row.referenceName, row.evidenceGrade]),
      [[4, line.indexOf('welcome'), 'welcome', 'static-candidate']]);
    assert.deepEqual(answer.unresolvedReferences.map(row => [row.line, row.column, row.name, row.candidates]),
      [[4, line.indexOf('unknown'), 'unknown', []]]);
    assert.deepEqual(answer.sourceDigests.find(row => row.path === 'src/use.py'),
      { path: 'src/use.py', digest: sha256(source), verified: true });
  }

  const tests = { operation: 'tests', symbol: target };
  const limited = await query({ ...tests, limit: 2 });
  assert.equal(limited.coverage.resultLimitReached, true);
  assert.deepEqual(limited.symbolGroups?.[0]?.tests, []);
  const full = await query(tests);
  assert.deepEqual(full.nodes.map(label), ['src/defs.py:welcome', 'src/use.py:invoke', 'src/test_reach.py:reaches']);
  assert.deepEqual(full.symbolGroups?.[0]?.tests, [full.nodes[2]?.id]);
  await writeFile(join(root, 'src/use.py'), source.replace('welcome()', '       42'));
  assert.deepEqual((await query(queries.freshness)).index.changedPaths, ['src/use.py']);
  assert.deepEqual((await query(tests)).symbolGroups?.[0]?.tests, []);
  const dependencies = await query({ operation: 'dependencies', filePath: 'src/use.py', direction: 'imports' });
  assert.equal(dependencies.coverage.state, 'partial');
  assert.ok(dependencies.coverage.limitations.some(text => text.includes('unresolved imports')));
  assert.deepEqual(dependencies.files.map(row => row.path).sort(), [target.filePath, 'src/use.py']);
  const inbound = await query({ operation: 'dependencies', filePath: target.filePath, direction: 'imported-by' });
  assert.deepEqual(inbound.files.map(row => row.path).sort(), [target.filePath, 'src/use.py']);
  const references = await query({ operation: 'references', symbol: target });
  assert.deepEqual(references.edges.filter(edge => edge.kind !== 'contains').map(edge =>
    [edge.kind, edge.referenceName, edge.line, edge.column]), [['imports', 'welcome', 1, 17]]);
  assert.deepEqual((await query({ operation: 'callers', symbol: target })).edges, []);
});
