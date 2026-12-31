import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { rs, test, type TestContext } from '@rstest/core';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { createReader } from '../../engine.ts';
import { codeAnswer } from './replies.ts';
import { Analysis } from '../../src/core/impact.ts';
import type { ProjectCodeQuery } from '../../src/core/projectCode.ts';
import { sample } from '../../src/core/workerSources.ts';
import { nativeAddon } from '../engineResources.mjs';
import type { ProjectCodeAnswer } from '../nativeFixture.ts';

type Query = typeof ProjectCodeQuery.Type;
const decodeAnalysis = Schema.decodeUnknownSync(Analysis);
type ParseDeclarations = {
  declarationNames(files: { path: string; source: string }[]): Promise<unknown>;
};
const { CodeEngine }: { CodeEngine: { prototype: ParseDeclarations } } = createRequire(import.meta.url)(nativeAddon);

const origin = 'export function greet() { return 1; }\n';
const caller = (module: string, calls: string, name: string) =>
  `import { ${calls} } from '${module}';\nexport function ${name}() { return ${calls}(); }\n`;
const pair = { 'a.ts': origin, 'b.ts': caller('./a', 'greet', 'use') };
const pads = Object.fromEntries(Array.from({ length: sample.context.files }, (_, i) =>
  [`pad/file${i}.ts`, `export const idle${i} = 0;\n`]));

async function checkout(t: TestContext, files: Record<string, string>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'td-retained-walk-')));
  let reader: ReturnType<typeof createReader> | undefined;
  t.onTestFinished(async () => {
    await reader?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10 });
  });
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
    { cwd: root, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  git('init', '-q', '-b', 'main', '--template=');
  // A large commit starts maintenance in the background, which writes to the repository while it is removed.
  git('config', 'maintenance.auto', 'false');
  const write = async (path: string, content: string) => {
    const file = join(root, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content);
  };
  await Promise.all(Object.entries(files).map(([path, content]) => write(path, content)));
  git('add', '.');
  git('commit', '-qm', 'start');
  const opened = reader = createReader({ projectId: 'retained-walk', workspaceRoot: root }, nativeAddon);
  const query = async (projectCode: Query): Promise<ProjectCodeAnswer> => {
    const reply = codeAnswer(await opened.query(null, { projectCode }));
    assert.equal(reply.operation, projectCode.operation, JSON.stringify(reply));
    return reply;
  };
  return { reader: opened, query, write, remove: (path: string) => rm(join(root, path)) };
}

const symbol = { name: 'greet', filePath: 'a.ts' };
const callers = { operation: 'callers', symbol } as const;
const omitted = (reply: ProjectCodeAnswer) => reply.coverage.limitations.filter(
  text => text.includes('source files matching the query were not analyzed'));

test('a path found by bare names in the first sample leaves that sample fresh', async t => {
  const { query } = await checkout(t, { ...pair, ...pads });
  const path = { operation: 'path', from: { name: 'use' }, to: { name: 'greet' } } as const;
  const first = await query(path);
  assert.equal(first.pathSearch?.found, true);
  const freshness = await query({ operation: 'freshness' });
  assert.deepEqual([freshness.index.state, freshness.index.changedPaths], ['partial', []]);
  const repeated = await query(path);
  assert.equal(repeated.pathSearch?.found, true);
  assert.equal(repeated.index.generation, first.index.generation);
});

test('the impact tool goes on from its last walk in a checkout that is larger than one sample', async t => {
  // The test is two calls away, so the first sample does not know that it belongs to the answer.
  const { reader, query, write } = await checkout(t, { ...pair, ...pads, 'c.test.ts': caller('./b', 'use', 'test_use') });
  const impact = async () => {
    const answer = decodeAnalysis(await reader.query(null, { path: symbol.filePath, symbol: symbol.name }));
    if (answer.state !== 'ready') return assert.fail(`impact was ${answer.state}`);
    return { callers: answer.callers.map(row => row.name), tests: answer.tests.map(row => row.path) };
  };
  const generation = async () => (await query({ operation: 'freshness' })).index.generation;
  const first = await impact(), indexed = await generation();
  assert.deepEqual(first, { callers: ['use'], tests: ['c.test.ts'] });
  assert.deepEqual(await impact(), first);
  assert.equal(await generation(), indexed);
  // An edit of a file that the walk read is still seen.
  await write('b.ts', 'export function use() { return 2; }\n');
  assert.deepEqual(await impact(), { callers: [], tests: [] });
});

test('freshness reports a deleted walk origin against the retained generation', async t => {
  const { query, remove } = await checkout(t, { ...pair, ...pads });
  const first = await query(callers);
  assert.ok(first.nodes.some(node => node.name === 'use'));
  await remove('a.ts');
  const freshness = await query({ operation: 'freshness' });
  assert.equal(freshness.index.state, 'stale');
  assert.ok(freshness.index.changedPaths.includes('a.ts'));
  assert.equal(freshness.index.generation, first.index.generation);
  const status = await query({ operation: 'status' });
  assert.equal(status.index.state, 'unindexed');
  assert.deepEqual((await query({ operation: 'freshness' })).index, status.index);
});

test('status reports a deleted focus in a checkout that fits in one sample', async t => {
  const { query, remove, reader } = await checkout(t, pair);
  const first = await query(callers);
  assert.ok(first.nodes.some(node => node.name === 'use'));
  await remove('a.ts');
  const status = await query({ operation: 'status' });
  assert.equal(status.index.state, 'partial');
  assert.equal(status.coverage.filesIndexed, 1);
  assert.ok(status.index.generation > first.index.generation);
  assert.deepEqual(await reader.query(null, { projectCode: callers }),
    { state: 'unavailable', cause: 'missing', retryable: false });
  await remove('b.ts');
  assert.equal((await query({ operation: 'status' })).index.state, 'unindexed');
  assert.equal((await query({ operation: 'freshness' })).index.state, 'unindexed');
});

test('a deleted caller in a single sample is absent without a read failure', async t => {
  const { query, remove, write } = await checkout(t, pair);
  await remove('b.ts');
  const answer = await query(callers);
  assert.equal(answer.coverage.filesFailed, 0);
  assert.ok(!answer.nodes.some(node => node.name === 'use'));
  await write('b.ts', pair['b.ts']);
  assert.ok((await query(callers)).nodes.some(node => node.name === 'use'));
});

test('a deleted caller is not counted as omitted and other mentions are still searched', async t => {
  const { query, remove } = await checkout(t, {
    ...pair, ...pads, 'c.ts': caller('./a', 'greet', 'keep'), 'notes.md': 'Remember to call greet from scripts.\n',
  });
  const impact = { operation: 'impact', symbol } as const;
  const first = await query(impact);
  assert.ok(first.nodes.some(node => node.name === 'use'));
  const mention = first.coverage.limitations.find(text => text.includes('notes.md'));
  assert.ok(mention);
  await remove('b.ts');
  for (let i = 0; i < 2; i++) {
    const result = await query(impact);
    assert.ok(result.nodes.some(node => node.name === 'keep'));
    assert.ok(!result.nodes.some(node => node.name === 'use'));
    assert.deepEqual(omitted(result), []);
    assert.ok(result.coverage.limitations.includes(mention));
  }
});

test('an added caller can leave files out within the depth of a resumed walk', async t => {
  const crowd = Object.fromEntries(Array.from({ length: sample.walk.files + 50 }, (_, i) =>
    [`many/file${i}.ts`, caller('../n', 'busy', `crowd${i}`)]));
  const { query, write } = await checkout(t, {
    ...pair, ...crowd, 'c.ts': caller('./b', 'use', 'top'), 'd.ts': caller('./c', 'top', 'over'),
    'n.ts': 'export function busy() { return 0; }\n',
  });
  const impact = { operation: 'impact', symbol, limit: 200 } as const;
  const first = await query(impact);
  assert.ok(first.nodes.some(node => node.name === 'over'));
  assert.deepEqual(omitted(first), []);
  await write('n.ts', caller('./a', 'greet', 'busy'));
  const result = await query(impact);
  assert.ok(result.nodes.some(node => node.name === 'busy'));
  assert.deepEqual(result.coverage.filesIndexed, sample.walk.files);
  assert.match(omitted(result).join('\n'), /^\d+ of \d+ source files matching the query were not analyzed/);
  const shallow = await query({ ...impact, depth: 1 });
  assert.ok(shallow.nodes.some(node => node.name === 'busy'));
  assert.deepEqual(omitted(shallow), []);
});

test('a file outline between an interrupted declaration scan and its retry preserves parsed names', async t => {
  const count = sample.declarations.batch.files * 2 + 1;
  const files = Object.fromEntries(Array.from({ length: count }, (_, i) =>
    [`file${i}.ts`, `export function target() { return ${i}; }\n`]));
  const { reader, query } = await checkout(t, { ...files, 'other.ts': 'export function unrelated() {}\n' });
  const controller = new AbortController();
  const parse = CodeEngine.prototype.declarationNames;
  const batches: string[][] = [];
  let interrupt = true;
  rs.spyOn(CodeEngine.prototype, 'declarationNames').mockImplementation(function (this: ParseDeclarations, rows) {
    batches.push(rows.map(row => row.path));
    const reading = parse.call(this, rows);
    // The first batch has been recorded by discovery before it asks for the second.
    if (interrupt && batches.length === 2) controller.abort();
    return reading;
  });
  const symbols = { operation: 'symbols', name: 'target', limit: 1 } as const;
  const scan = reader.read(null, { projectCode: symbols }) as Effect.Effect<unknown, unknown>;
  await assert.rejects(Effect.runPromise(scan, { signal: controller.signal }),
    () => controller.signal.aborted);
  const [parsed] = batches;
  assert.equal(parsed?.length, sample.declarations.batch.files);
  interrupt = false;
  batches.length = 0;
  const between = await query({ operation: 'symbols', filePath: 'other.ts' });
  assert.deepEqual(between.nodes.map(node => node.name), ['unrelated']);
  assert.equal(batches.length, 0);
  const retried = await query(symbols);
  assert.deepEqual(retried.nodes.map(node => node.name), ['target']);
  assert.ok(batches.length > 0);
  const reparsed = new Set(batches.flat());
  assert.equal(parsed.filter(path => reparsed.has(path)).length, 0);
});
