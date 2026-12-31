import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ProjectCodeQuery, ProjectCodeQueryResult } from '../src/core/projectCode.ts';

export const sha256 = (bytes: string) => createHash('sha256').update(bytes).digest('hex');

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
export const label = (node: Node) => `${node.path}:${node.name}`;
const span = (node: Node | undefined) => {
  assert.ok(node);
  return [node.startLine, node.startColumn, node.endLine, node.endColumn];
};

export const queries = {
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
} as const;

const contains = [defsFile, greet, 'contains', null, null, null];
const greetImport = [useFile, greet, 'imports', 1, 9, 'greet'];
const fileImport = [testFile, useFile, 'imports', 1, 0, './use'];
const invokeImport = [testFile, invoke, 'imports', 1, 9, 'invoke'];
const greetCall = [invoke, greet, 'calls', 2, callerLine.indexOf('greet()'), 'greet'];
const invokeCall = [reaches, invoke, 'calls', 2, testSource.split('\n')[1]!.indexOf('invoke()'), 'invoke'];

export async function writeCallGraph(root: string) {
  await mkdir(join(root, 'src'), { recursive: true });
  const sources = { [defs]: definition, [alt]: altDefinition, [use]: callerSource,
    [reach]: testSource, 'src/unsupported.clj': unsupportedSource };
  for (const [path, source] of Object.entries(sources)) await writeFile(join(root, path), source);
  return sources;
}

type ReadGraph = (input: typeof ProjectCodeQuery.Type) => Promise<CodeResult>;

export async function checkCallRemoval(root: string, sources: Awaited<ReturnType<typeof writeCallGraph>>, ...readers: [ReadGraph, ...ReadGraph[]]) {
  assert.equal(Buffer.byteLength(editedCallerSource), Buffer.byteLength(callerSource));

  async function checkGeneration(generation: number, live: boolean, query: ReadGraph) {
    async function check(key: keyof typeof queries, nodes: string[], files: readonly (keyof typeof sources)[], edges: (string | number | null)[][] = [], unresolved = false) {
      const result = await query(queries[key]);
      const context = `generation ${generation}, ${key}`;
      assert.equal(result.operation, queries[key].operation, context + ' returned ' + result.operation);
      assert.ok(Buffer.byteLength(JSON.stringify({ id: 1, value: result })) <= 65_536, context);
      assert.equal(result.checkoutPath, root, context);
      assert.equal(result.index.generation, generation, context);
      assert.equal(result.index.state, 'partial', context);
      assert.deepEqual(result.index.changedPaths, [], context);
      assert.equal(result.coverage.state, 'partial', context);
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

    // Both directions show the same relations between the two files: the import statement, and the call while it remains.
    const joined = [[useFile, defsFile, 'imports', 1, 0, './defs'],
      ...live ? [[useFile, defsFile, 'calls', 2, callerLine.indexOf('greet()'), 'greet']] : []];
    await check('imports', [...declarations, defsFile, useFile], [defs, use], joined);
    const importedBy = await check('imported-by', [invoke, useFile, `${use}:./defs`, defsFile], [defs, use], joined);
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

  for (const read of readers) await checkGeneration(1, true, read);
  sources[use] = editedCallerSource;
  await writeFile(join(root, use), editedCallerSource);
  for (const query of readers) {
    const stale = await query(queries.freshness);
    assert.equal(stale.operation, 'freshness', 'freshness after same-size edit returned ' + stale.operation);
    assert.equal(stale.index.generation, 1);
    assert.equal(stale.index.state, 'stale');
    assert.equal(stale.coverage.state, 'stale');
    assert.deepEqual(stale.index.changedPaths, [use]);
    await checkGeneration(2, false, query);
  }
  for (const [path, expected] of Object.entries(sources))
    assert.equal(await readFile(join(root, path), 'utf8'), expected, path);
}
