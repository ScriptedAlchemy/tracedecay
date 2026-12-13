import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { FeatureEvidence } from '@t3tools/plugin-api/feature-evidence';
import { FeatureInvocation } from '@t3tools/plugin-api/feature-server';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { createReader } from '../engine.mjs';
import { codeQuery, readCode } from '../src/codeQuery.ts';

const addon = resolve(import.meta.dirname, '../../../bazel-bin/crates/tracedecay-engine-node/tracedecay_engine_node.node');
const scope = { environmentId: 'local', projectId: 'test', threadId: 'thread' };
const symbol = { name: 'load', filePath: 'file.ts' };
const decode = Schema.decodeUnknownSync(readCode.input);

test('the code operation bounds selectors, traversal and ranges before dispatch', () => {
  const range = { start: 1, end: 2 };
  for (const query of [
    { operation: 'status', workspaceRoot: '/other' },
    { operation: 'freshness', projectId: 'other' },
    { operation: 'refresh' },
    { operation: 'symbols' },
    { operation: 'symbols', filePath: '界'.repeat(121) },
    { operation: 'search', text: 'x'.repeat(2049) },
    { operation: 'search', text: 'a', limit: 201 },
    { operation: 'callers', symbol: { ...symbol, worktreePath: '/other' } },
    { operation: 'references', symbol: { name: 'x'.repeat(513) } },
    { operation: 'tests', symbol, depth: 5 },
    { operation: 'dependencies', direction: 'both', filePath: 'file.ts' },
    { operation: 'path', from: symbol, to: symbol, depth: 9 },
    { operation: 'affected', filePath: 'file.ts', lineRanges: [{ start: 3, end: 2 }] },
    { operation: 'affected', filePath: 'file.ts', lineRanges: Array(201).fill(range) },
  ]) assert.throws(() => decode(query), Schema.isSchemaError);
  for (const filePath of ['/other.ts', '../file.ts', 'a\\b.ts', '.Git/config', 'a//b', 'path\0.ts']) {
    assert.throws(() => decode({ operation: 'symbols', filePath }), Schema.isSchemaError);
    assert.throws(() => decode({ operation: 'path', from: symbol, to: { ...symbol, filePath } }), Schema.isSchemaError);
  }
  const query = { operation: 'affected', filePath: 'file.ts', lineRanges: Array(200).fill(range), limit: 200 };
  assert.deepEqual(decode(query), query);
});

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tracedecay-code-query-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', '--template=', root], {
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
  await writeFile(join(root, symbol.filePath), 'export function load() {}\nexport function run() { load(); }\n');
  await writeFile(join(root, 'other.ts'), 'export function load() {}\n');
  const reader = createReader({ projectId: scope.projectId, workspaceRoot: root }, addon);
  t.after(() => reader.close());
  const workspace = { scope, workspaceRoot: root, cwd: root, worktreePath: null,
    threadArchived: false, threadDeleted: false, projectArchived: false, projectDeleted: false };
  const invoke = (input, queryProjectWorker, readWorkspace = Effect.succeed(workspace)) =>
    Effect.runPromise(codeQuery.handle(decode(input)).pipe(
      Effect.provideService(FeatureInvocation, { scope, queryProjectWorker }),
      Effect.provideService(FeatureEvidence, { readWorkspace }),
    ));
  const read = input => invoke(input, (worker, resource, request) => {
    assert.deepEqual([worker, resource, request], ['project', 'engine', { projectCode: input }]);
    return Effect.promise(() => reader.query(null, request));
  });
  return { workspace, invoke, read };
}

test('the read preserves uncertain selection, limits, and unresolved path endpoints from the engine', async t => {
  const { read } = await fixture(t);
  const fresh = await read({ operation: 'freshness' });
  assert.equal(fresh.coverage.state, 'unavailable');
  assert.equal(fresh.index.state, 'unindexed');
  const callers = await read({ operation: 'callers', symbol: { name: 'load' }, limit: 1 });
  assert.equal(callers.selection.state, 'ambiguous');
  assert.equal(callers.selection.candidates.length, 1);
  assert.equal(callers.coverage.resultLimitReached, true);
  assert.deepEqual(callers.edges, []);
  const route = await read({ operation: 'path', from: { name: 'run' }, to: { name: 'missing' }, depth: 8 });
  assert.equal(route.selection.state, 'not-found');
  assert.equal(route.pathSearch.unresolvedEndpoint, 'to');
  assert.equal(route.pathSearch.found, false);
  assert.equal(route.pathSearch.maxDepth, 8);
  assert.equal(route.coverage.relationSemantics, 'static-candidates');
});

test('a worker cannot return evidence from another checkout, operation or invalid frame', async t => {
  const { invoke, read } = await fixture(t);
  const query = { operation: 'symbols', filePath: symbol.filePath };
  const result = await read(query);
  assert.deepEqual(result.nodes.map(row => row.name), ['load', 'run']);
  const denied = { _tag: 'FeatureDomainReadError', reason: 'unavailable' };
  await assert.rejects(invoke(query), denied);
  for (const reply of [
    { state: 'unavailable' },
    { ...result, checkoutPath: '/private' },
    { ...result, operation: 'search' },
    { ...result, nodes: [{ ...result.nodes[0], path: '../private.ts' }] },
    { ...result, files: [{ path: '/private.ts' }] },
    { ...result, sourceDigests: [{ ...result.sourceDigests[0], digest: 'invalid' }] },
    { ...result, coverage: { ...result.coverage, state: 'complete' } },
    { ...result, nodes: Array(200).fill({ ...result.nodes[0], signature: 'a'.repeat(512) }) },
  ]) await assert.rejects(invoke(query, () => Effect.succeed(reply)), denied);
});

test('a thread must still own the same live checkout when the worker returns', async t => {
  const { workspace, read, invoke } = await fixture(t);
  const query = { operation: 'status' };
  const result = await read(query);
  for (const change of [
    { projectArchived: true }, { threadDeleted: true }, { scope: { ...scope, threadId: 'other' } },
    { worktreePath: '/other', cwd: '/other' },
  ]) {
    let latest = workspace;
    const readWorkspace = Effect.sync(() => latest);
    const move = () => Effect.sync(() => {
      latest = { ...workspace, ...change };
      return result;
    });
    await assert.rejects(invoke(query, move, readWorkspace), { _tag: 'FeatureEvidenceError', reason: 'stale' });
  }
  await assert.rejects(invoke(query, () => assert.fail('archived project reached the worker'),
    Effect.succeed({ ...workspace, projectArchived: true })), { _tag: 'FeatureEvidenceError', reason: 'invalid-scope' });
});
