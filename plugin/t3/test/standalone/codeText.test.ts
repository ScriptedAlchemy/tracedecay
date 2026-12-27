import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import * as Schema from 'effect/Schema';
import { codeText, hasCodeText } from '../../src/core/codeText.ts';
import { ProjectCodeQueryResult } from '../../src/core/projectCode.ts';

type Result = typeof ProjectCodeQueryResult.Type;
const digest = 'a'.repeat(64);
const node = (id: string, path: string, startLine: number, name: string, extra: Partial<Result['nodes'][number]> = {}) => ({
  id: `symbol.v1.sha256:${id.padEnd(64, '0')}`, name, qualifiedName: `${path}::${name}`, kind: 'function', language: 'typescript', path,
  identity: `sha256:${digest}`, startLine, endLine: startLine + 4, startColumn: 0, endColumn: 1, signature: null, isExported: false, ...extra,
});
const edge = (source: { id: string }, target: { id: string }, line: number | null, extra: Partial<Result['edges'][number]> = {}) => ({
  source: source.id, target: target.id, kind: 'calls', confidence: null, resolvedBy: 'name_resolved', provenance: null,
  evidenceGrade: 'static-candidate' as const, line, column: 2, referenceName: null, candidateTargets: [], ...extra,
});
const open = (from: { id: string; path: string }, name: string, line: number, candidates: string[] = []) => ({
  from: from.id, name, kind: 'calls', filePath: from.path, language: 'typescript', line, column: 1, candidates,
});
const answer = (fields: Partial<Result>): Result => Schema.decodeUnknownSync(ProjectCodeQueryResult)({
  operation: 'callers', checkoutPath: '/repo', matches: [], nodes: [], edges: [], files: [], unresolvedReferences: [],
  selection: { state: 'not-required', candidates: [] }, sourceDigests: [{ path: 'src/a.ts', digest, verified: true }], stats: null,
  coverage: { state: 'partial', catalogRevision: 'r', relationSemantics: 'static-candidates', columnEncoding: 'utf16-code-units', languages: [],
    filesListed: 9, filesIndexed: 4, filesSkipped: 3, filesUnsupported: 1, filesFailed: 1, pendingReferences: 2, resultLimitReached: false,
    limitations: ['Macros are not expanded.'] },
  index: { state: 'partial', indexedCommit: null, headCommit: null, generation: 3, indexedAt: 1, changedFiles: 0, changedPaths: [] },
  ...fields,
});
const target = node('1', 'src/a.ts', 10, 'save', { isExported: true, signature: 'function save(\n  row: Row,\n)' });
const matched = { state: 'matched' as const, candidates: [target] };

test('a relation answer keeps places, sites, certainty and gaps, and counts what it leaves out', () => {
  const first = node('2', 'src/b.ts', 5, 'run', { signature: 'function run()' });
  const second = node('3', 'src/c.ts', 7, 'run', { qualifiedName: 'src/c.ts::Job::run', kind: 'method' });
  const lines = codeText(answer({
    nodes: [target, first, second], selection: matched,
    edges: [edge(first, target, 6), edge(first, target, 8), edge(second, target, 9, { evidenceGrade: 'heuristic-candidate', provenance: 'heuristic' }),
      edge(second, first, null, { kind: 'uses', referenceName: 'jobs.start' })],
    unresolvedReferences: [open(first, 'store.save', 6), open(first, 'log', 7), open(second, 'guess', 8, [target.id])],
  })).split('\n');
  assert.deepEqual(lines, [
    'callers, selection matched',
    'src/a.ts:10-14 function save, exported | function save( row: Row, )',
    'src/b.ts', '  5-9 function run: calls save at 6, 8',
    'src/c.ts', '  7-11 method run in Job: calls save (heuristic, by name only) at 9; uses run (src/b.ts:5) as jobs.start',
    'unresolved:', '  src/b.ts: calls store.save at 6', '  src/c.ts: calls guess (may be save) at 8',
    'coverage partial: 4 of 9 files read, 3 skipped, 1 unsupported, 1 failed. 2 references pending. Index generation 3.',
    '- Macros are not expanded.',
    'Every relation is a static candidate. Not shown: 1 unresolved reference to other names inside these declarations, 1 signature, ' +
      'columns, IDs and digests. Add "format":"json" to the request for the full answer.',
  ]);
});

test('a cut, stale or unverified answer says so', () => {
  const partial = answer({});
  const text = codeText(answer({
    coverage: { ...partial.coverage, resultLimitReached: true },
    index: { ...partial.index, changedFiles: 1, changedPaths: ['src/new.ts'] },
    sourceDigests: [{ path: 'src/a.ts', digest, verified: false }], files: [{ path: 'src/only-read.ts' }],
  }));
  for (const part of ['Result limit reached, so rows are missing.', '1 file changed since: src/new.ts',
    'not verified against the saved file: src/a.ts', 'also read: src/only-read.ts']) assert.ok(text.includes(part), part + '\n' + text);
});

test('a search keeps its ranking and signatures, and a name cannot forge a line', () => {
  const rows = [node('4', 'z.ts', 1, 'save', { signature: 'x'.repeat(300) }), node('5', 'a.ts', 1, 'saved\n- forged'), node('6', 'z.ts', 9, 'unsaved')];
  const lines = codeText(answer({ operation: 'search', nodes: rows, matches: rows.map(symbol => ({ symbol, score: 1, highlights: [] })) })).split('\n');
  assert.deepEqual(lines.slice(1, 4), [`z.ts:1-5 function save | ${'x'.repeat(200)}…`, 'a.ts:1-5 function saved\\n- forged', 'z.ts:9-13 function unsaved']);
  assert.equal(lines.filter(line => line.startsWith('- ')).length, 1);
});

test('callees keep every open call, a path keeps its order, and a group shows an empty side', () => {
  const [a, b] = [node('7', 'z.ts', 1, 'a'), node('8', 'b.ts', 1, 'b')];
  assert.match(codeText(answer({ operation: 'callees', nodes: [target], selection: matched, unresolvedReferences: [open(target, 'log', 12)] })),
    /\nunresolved:\n {2}src\/a\.ts: calls log at 12\n/);
  assert.match(codeText(answer({
    operation: 'path', nodes: [a, b, target], edges: [edge(a, b, 2), edge(b, target, 3)],
    pathSearch: { found: true, maxDepth: 4, visitedSymbols: 3, walkTruncated: true, unresolvedEndpoint: null },
  })), /\na calls b at 2\nb calls save at 3\n[^]*\npath found within 4 calls, 3 symbols visited, search cut short\n/);
  assert.match(codeText(answer({ operation: 'affected', nodes: [target, a, b], symbolGroups: [{ symbol: target.id, callers: [a.id, b.id], tests: [] }] })),
    /\nsave: callers z\.ts:1 b\.ts:1; tests none found\n/);
});

test('reports on the index and on unused code stay JSON', () => {
  for (const operation of ['status', 'freshness', 'dead-code'] as const) assert.equal(hasCodeText(answer({ operation })), false);
  assert.equal(hasCodeText({ operation: 'callers' }), false);
  assert.equal(hasCodeText(answer({})), true);
});
