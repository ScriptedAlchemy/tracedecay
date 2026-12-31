import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from '@rstest/core';
import * as Schema from 'effect/Schema';
import { createReader } from '../../engine.ts';
import { Analysis } from '../../src/core/impact.ts';
import { ProjectCodeQuery, ProjectCodeQueryResult } from '../../src/core/projectCode.ts';
import { nativeAddon } from '../engineResources.mjs';

// The checkout of the T3 self-test: a test file that checks a result at the top
// level, and a module constant that runs its function when the module loads.
const check = 'if (formatArea(2, 3) !== "6 sq") throw new Error("formatArea broke");';
const files = {
  'src/math.ts': 'export function add(a: number, b: number): number {\n  return a + b;\n}\n\n' +
    'export function multiply(a: number, b: number): number {\n  let total = 0;\n  for (let i = 0; i < b; i++) total = add(total, a);\n  return total;\n}\n\n' +
    'export function twice(a: number): number {\n  return add(a, a) + add(a, 1);\n}\n',
  'src/format.ts': 'import { multiply } from "./math";\n\nexport function formatArea(w: number, h: number): string {\n  return `${multiply(w, h)} sq`;\n}\n',
  'src/main.ts': 'import { formatArea } from "./format";\nimport { add } from "./math";\n\n' +
    'export function run(): string {\n  return formatArea(2, add(1, 2));\n}\n\nexport const BOOT = run();\n',
  'test/format.test.ts': 'import { formatArea } from "../src/format";\n\n' + check + '\n',
};

const decode = Schema.decodeUnknownSync(ProjectCodeQueryResult);
const decodeAnalysis = Schema.decodeUnknownSync(Analysis);

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'td-module-tests-')));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), text);
  }
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd: root });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-qm', 'fixture');
  const reader = createReader({ workspaceRoot: root, projectId: 'module-tests' }, nativeAddon);
  t.onTestFinished(() => reader.close());
  const query = async (projectCode: unknown) =>
    decode(await reader.query(null, { projectCode: Schema.decodeUnknownSync(ProjectCodeQuery)(projectCode) }));
  const impact = async (path: string, symbol: string) => {
    const answer = decodeAnalysis(await reader.query(null, { path, symbol }));
    if (answer.state !== 'ready') return assert.fail(`impact was ${answer.state}`);
    return answer;
  };
  return { query, impact };
}

const formatArea = { name: 'formatArea', filePath: 'src/format.ts' };
const multiply = { name: 'multiply', filePath: 'src/math.ts' };
const label = (node: { path: string; name: string }) => `${node.path}:${node.name}`;

test('module-level code of a test file is a test of what it calls, directly or through others', async t => {
  const { query } = await fixture(t);
  for (const symbol of [formatArea, multiply]) {
    const answer = await query({ operation: 'tests', symbol });
    const byId = new Map(answer.nodes.map(node => [node.id, label(node)]));
    assert.deepEqual(answer.symbolGroups?.[0]?.tests.map(id => byId.get(id)), ['test/format.test.ts:<module>'], symbol.name);
  }
  const callers = await query({ operation: 'callers', symbol: formatArea });
  const byId = new Map(callers.nodes.map(node => [node.id, label(node)]));
  assert.deepEqual(callers.edges.map(edge => [byId.get(edge.source), edge.line, edge.column]),
    [['src/main.ts:run', 5, 9], ['test/format.test.ts:<module>', 3, check.indexOf('formatArea')]]);
  // The call is resolved. Only the name inside the error message is left, and its column says so.
  const note = callers.coverage.limitations[0] ?? '';
  assert.ok(note.includes(`test/format.test.ts:3:${check.lastIndexOf('formatArea') + 1} (a string or comment)`), note);
});

test('the impact tool follows uses to the tests that reach a symbol through another one', async t => {
  const { impact } = await fixture(t);
  const answer = await impact('src/math.ts', 'multiply');
  assert.deepEqual(answer.callers.map(row => [row.path, row.name]), [['src/format.ts', 'formatArea']]);
  assert.deepEqual(answer.tests.map(row => [row.path, row.name, row.line]), [['test/format.test.ts', '<module>', 3]]);
  assert.equal(answer.coverage.testAttributionLimited, false);
});

test('repeated questions to the impact tool keep the index of an unchanged checkout', async t => {
  const { query, impact } = await fixture(t);
  const generation = async () => (await query({ operation: 'freshness' })).index.generation;
  await query({ operation: 'callers', symbol: multiply });
  const first = await generation();
  for (const [path, symbol] of [['src/math.ts', 'multiply'], ['src/math.ts', 'multiply'], ['src/format.ts', 'formatArea']] as const) {
    await impact(path, symbol);
    assert.equal(await generation(), first, symbol);
  }
});

test('dependencies link the two files at the import, and repeated calls stay separate sites', async t => {
  const { query } = await fixture(t);
  const edges = (answer: Awaited<ReturnType<typeof query>>) =>
    answer.edges.map(({ source, target, kind, line, column, referenceName }) => [source, target, kind, line, column, referenceName]);
  // Each file is joined at its import statement and, separately, at its first call.
  const formatCall = ['file:src/format.ts', 'file:src/math.ts', 'calls', 4, '  return `${'.length, 'multiply'];
  const imports = await query({ operation: 'dependencies', filePath: 'src/format.ts', direction: 'imports' });
  assert.deepEqual(edges(imports), [['file:src/format.ts', 'file:src/math.ts', 'imports', 1, 0, './math'], formatCall]);
  const importers = await query({ operation: 'dependencies', filePath: 'src/math.ts', direction: 'imported-by' });
  assert.deepEqual(edges(importers).sort(), [
    formatCall,
    ['file:src/format.ts', 'file:src/math.ts', 'imports', 1, 0, './math'],
    ['file:src/main.ts', 'file:src/math.ts', 'calls', 5, '  return formatArea(2, '.length, 'add'],
    ['file:src/main.ts', 'file:src/math.ts', 'imports', 2, 0, './math'],
  ]);
  for (const answer of [imports, importers]) {
    const ids = new Set(answer.nodes.map(node => node.id));
    assert.ok(answer.edges.every(edge => ids.has(edge.source) && ids.has(edge.target)));
  }
  // Each call is its own edge, at its own column.
  const callees = await query({ operation: 'callees', symbol: { name: 'twice', filePath: 'src/math.ts' } });
  const body = '  return add(a, a) + add(a, 1);';
  assert.deepEqual(callees.edges.map(edge => [edge.kind, edge.line, edge.column]),
    [['calls', 12, body.indexOf('add')], ['calls', 12, body.lastIndexOf('add')]]);
});
