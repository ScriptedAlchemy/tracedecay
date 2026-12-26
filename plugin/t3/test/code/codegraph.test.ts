import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from '@rstest/core';
import * as Schema from 'effect/Schema';
import { createReader } from '../../engine.mjs';
import { ProjectCodeQuery, ProjectCodeQueryResult } from '../../src/core/projectCode.ts';
import { nativeAddon } from '../engineResources.mjs';
import { checkCallRemoval, label, queries, sha256, writeCallGraph } from '../callRemoval.ts';

const decodeCode = Schema.decodeUnknownSync(ProjectCodeQueryResult);

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'td-codegraph-')));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  // An unborn checkout keeps HEAD fixed while the reader observes the byte edit.
  await mkdir(join(root, '.git/objects'), { recursive: true });
  await mkdir(join(root, '.git/refs/heads'), { recursive: true });
  await writeFile(join(root, '.git/HEAD'), 'ref: refs/heads/main\n');

  const sources = await writeCallGraph(root);
  const reader = createReader({ workspaceRoot: root, projectId: 'codegraph-regression' }, nativeAddon);
  t.onTestFinished(() => reader.close());
  const raw = (projectCode: unknown): Promise<unknown> => reader.query(null, { projectCode: Schema.decodeUnknownSync(ProjectCodeQuery)(projectCode) });
  const query = async (projectCode: unknown) => decodeCode(await raw(projectCode));
  return { root, sources, query, raw };
}

test('removing a call preserves dependency citations and invalidates routes through the call', async t => {
  const { root, sources, query } = await fixture(t);
  await checkCallRemoval(root, sources, query);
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
