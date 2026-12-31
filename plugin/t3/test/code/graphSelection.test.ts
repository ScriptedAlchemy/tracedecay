import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, test, rs, type TestContext } from '@rstest/core';
import * as Schema from 'effect/Schema';
import { createReader } from '../../engine.ts';
import { readyAnalysis } from './replies.ts';
import { ProjectCodeQuery, ProjectCodeQueryResult } from '../../src/core/projectCode.ts';
import { untracedTests } from '../../src/core/projectCode.ts';
import type { Analysis } from '../../src/core/impact.ts';
import { loadNativeEngine, type ProjectCodeAnswer } from '../nativeFixture.ts';
import { nativeAddon } from '../engineResources.mjs';

afterEach(() => { rs.restoreAllMocks(); });

const CodeEngine = loadNativeEngine(nativeAddon);
const decodeQuery = Schema.decodeUnknownSync(ProjectCodeQuery);
const decodeResult = Schema.decodeUnknownSync(ProjectCodeQueryResult);
const names = (result: ProjectCodeAnswer) => result.nodes.map(node => node.name);

async function fixture(t: TestContext, sources: Record<string, string>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tracedecay-graph-selection-')));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', root], {
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
  for (const [path, source] of Object.entries(sources)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), source);
  }
  const reader = createReader({ projectId: 'graph-selection', workspaceRoot: root }, nativeAddon);
  t.onTestFinished(() => reader.close());
  async function run(query: unknown) {
    const result = await reader.query(null, { projectCode: decodeQuery(query) });
    const decoded = decodeResult(result);
    assert.deepEqual(decoded, result);
    const ids = new Set(decoded.nodes.map(node => node.id));
    for (const edge of decoded.edges) assert.ok(ids.has(edge.source) && ids.has(edge.target));
    return decoded;
  }
  return { run, impact: (path: string, symbol?: string): Promise<Extract<typeof Analysis.Type, { state: 'ready' }>> => reader.query(null, { path, symbol }).then(readyAnalysis) };
}

const labels = (result: ProjectCodeAnswer) => {
  const byId = new Map(result.nodes.map(node => [node.id, node.name]));
  return {
    edges: result.edges.map(edge => [byId.get(edge.source), edge.kind, byId.get(edge.target), edge.line]),
    groups: result.symbolGroups?.map(({ symbol, callers, tests }) =>
      [byId.get(symbol), callers.map(id => byId.get(id)), tests.map(id => byId.get(id))] as const),
  };
};

test('overlapping routes and call cycles share one copy of each edge', async t => {
  const { run } = await fixture(t, {
    'lib.rs': 'pub fn base() { left(); }\npub fn left() { base(); }\npub fn right() { base(); }\n' +
      'pub fn top() { left(); right(); }\n#[test]\nfn checks() { top(); }\n',
  });
  const impact = await run({ operation: 'impact', symbol: { name: 'base' } });
  assert.deepEqual(names(impact).toSorted(), ['base', 'checks', 'left', 'right', 'top']);
  assert.deepEqual(labels(impact).edges.toSorted(), [
    ['base', 'calls', 'left', 1], ['checks', 'calls', 'top', 6], ['left', 'calls', 'base', 2],
    ['right', 'calls', 'base', 3], ['top', 'calls', 'left', 4], ['top', 'calls', 'right', 4],
  ]);
  const affected = await run({ operation: 'affected', filePath: 'lib.rs', lineRanges: [{ start: 1, end: 3 }] });
  assert.equal(new Set(affected.edges.map(edge => JSON.stringify(edge))).size, affected.edges.length);
  assert.deepEqual(labels(affected).groups?.map(([symbol, callers, tests]) => [symbol, callers.toSorted(), tests]), [
    ['base', ['left', 'right'], ['checks']], ['left', ['base', 'top'], ['checks']], ['right', ['top'], ['checks']],
  ]);
  const self = await run({ operation: 'path', from: { name: 'base' }, to: { name: 'base' } });
  assert.deepEqual([self.pathSearch?.found, self.pathSearch?.visitedSymbols, names(self), self.edges],
    [true, 1, ['base'], []]);
});

test('a walk past its visit budget reports the cut instead of a missing route', async t => {
  // Two files of 1,025 steps each keep every file inside the engine's per-file facts budget.
  const branch = (name: string, first: number) => {
    const steps = Array.from({ length: 1025 }, (_, i) => 'step' + (first + i));
    return 'use crate::goal;\npub fn ' + name + '() {\n' + steps.map(step => step + '();').join('\n') + '\n}\n' +
      steps.map(step => 'fn ' + step + '() { goal(); }').join('\n') + '\n';
  };
  const { run } = await fixture(t, {
    'src/lib.rs': 'mod left;\nmod right;\nuse crate::left::left;\nuse crate::right::right;\n' +
      'pub fn goal() {}\npub fn start() { left(); right(); }\n',
    'src/left.rs': branch('left', 0),
    'src/right.rs': branch('right', 1025),
  });
  // Both branches reach the goal, so only the visit budget can hide the route from start.
  for (const [name, step] of [['left', 'step0'], ['right', 'step1025']] as const) {
    const reached = await run({ operation: 'path', from: { name: step }, to: { name: 'goal' } });
    assert.deepEqual([reached.pathSearch?.found, names(reached)], [true, [step, 'goal']], name);
  }
  const route = await run({ operation: 'path', from: { name: 'start' }, to: { name: 'goal' } });
  assert.deepEqual(route.pathSearch,
    { found: false, maxDepth: 6, visitedSymbols: 2000, walkTruncated: true, unresolvedEndpoint: null });
  assert.deepEqual([route.coverage.filesIndexed, route.coverage.filesFailed], [3, 0]);
  assert.equal(route.coverage.resultLimitReached, true);
  assert.deepEqual([route.nodes, route.edges], [[], []]);
});

test('bounded traversal keeps the first edges in source order and copies no graph', async t => {
  const { run, impact } = await fixture(t, {
    'z.ts': 'import { hub } from "./hub";\nexport function late() { hub(); }\n',
    'a.ts': 'import { hub } from "./hub";\nexport function second() { hub(); }\nexport function third() { hub(); }\n',
    'hub.ts': 'import { late } from "./z";\nimport { second } from "./a";\n' +
      'export function hub() { late(); second(); late(); }\n',
  });
  const facts = rs.spyOn(CodeEngine.prototype, 'facts');
  const callees = await run({ operation: 'callees', symbol: { name: 'hub' } });
  assert.deepEqual(names(callees), ['hub', 'late', 'second']);
  assert.deepEqual(callees.edges.map(edge => [edge.referenceName, edge.column]),
    [['late', 24], ['second', 32], ['late', 42]]);
  const limited = await run({ operation: 'impact', symbol: { name: 'hub' }, limit: 2 });
  assert.deepEqual(names(limited), ['hub', 'second']);
  assert.equal(limited.coverage.resultLimitReached, true);
  const group = (await run({ operation: 'affected', filePath: 'hub.ts' })).symbolGroups?.[0];
  assert.ok(group);
  assert.equal(group.callers.length, 3);
  assert.deepEqual((await impact('hub.ts', 'hub')).callers.map(row => row.name), ['second', 'third', 'late']);
  for (const operation of ['references', 'tests', 'callers']) await run({ operation, symbol: { name: 'hub' } });
  await run({ operation: 'path', from: { name: 'late' }, to: { name: 'second' } });
  assert.equal(facts.mock.calls.length, 0);
});

test('file impact and project queries agree that only calls make a test reach a symbol', async t => {
  const { run, impact } = await fixture(t, {
    'src/lib.rs': 'mod consumer;\npub struct Item;\nimpl Item { pub fn refresh(&self) {} }\npub fn prepare() {}\npub fn entry() { prepare(); }\n',
    'src/consumer.rs': 'use crate::{entry, Item};\n#[test]\nfn mentions_type() -> Option<Item> { None }\n' +
      '#[test]\nfn calls_entry() { entry(); }\n',
  });
  const reaching = async (name: string) => {
    const file = await impact('src/lib.rs', name);
    const project = await run({ operation: 'tests', symbol: { name, filePath: 'src/lib.rs' } });
    return [file.tests.map(row => row.name), labels(project).groups?.[0]?.[2]];
  };
  assert.deepEqual(await reaching('prepare'), [['calls_entry'], ['calls_entry']]);
  assert.deepEqual(await reaching('refresh'), [[], []]);
  assert.deepEqual((await impact('src/lib.rs')).tests.map(row => row.name), ['calls_entry']);
});

test('skipped test attribution withholds reachability without hiding callers', async t => {
  const { run, impact } = await fixture(t, {
    'tests/dense.rs': 'pub fn target() {}\n' + Array.from({ length: 600 }, (_, i) =>
      'fn candidate_' + i + '() { target(); ' + (i < 599 ? 'candidate_' + (i + 1) + '(); ' : '') + '}').join('\n'),
  });
  const tests = await run({ operation: 'tests', symbol: { name: 'target' } });
  assert.deepEqual([tests.coverage.filesIndexed, tests.coverage.filesFailed], [1, 0]);
  assert.deepEqual(tests.nodes.map(node => node.name), ['target']);
  assert.deepEqual([tests.edges, tests.symbolGroups, tests.coverage.resultLimitReached], [[], undefined, true]);
  assert.ok(tests.coverage.limitations.includes(untracedTests));
  const affected = await run({ operation: 'affected', filePath: 'tests/dense.rs', lineRanges: [{ start: 1, end: 1 }] });
  const group = affected.symbolGroups?.[0];
  assert.ok(group && group.callers.length > 0);
  assert.deepEqual(group.tests, []);
  assert.ok(affected.coverage.limitations.includes('Native test attribution exceeded its work budget.'));
  assert.deepEqual((await impact('tests/dense.rs', 'target')).tests, []);
});
