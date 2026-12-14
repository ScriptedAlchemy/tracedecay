import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openImpactSource } from '../src/impactSource.ts';

const scope = { environmentId: 'env', projectId: 'project', threadId: 'thread' };
const path = 'src/lib.rs';
const symbol = { path, name: 'Module::load', line: 17 };
const analysis = {
  path, worktree: 'a'.repeat(64), digest: 'b'.repeat(64), sourceDigest: 'sanitized',
  symbols: [symbol],
  callers: [
    { path, name: 'Module::reload', line: 28 },
    { path: 'src/main.rs', name: 'main', line: 9 },
  ],
  tests: [
    { path, name: 'tests::loads', line: 52 },
    { path: 'tests/load.rs', name: 'loads_from_disk', line: 13 },
  ],
};
const file = { kind: 'workspace', ...scope, checkoutDigest: analysis.worktree, path };
const completed = { status: 'completed' };

test('definitions, callers and tests use the inspected hash and line only for the exact path', async () => {
  const opened = [];
  const actions = { async openSource(source) { opened.push(source); return completed; } };
  const caseVariant = { path: 'src/Lib.rs', name: 'load', line: 3 };
  for (const target of [{ path }, ...analysis.symbols, ...analysis.callers, ...analysis.tests, caseVariant])
    assert.deepEqual(await openImpactSource(actions, scope, analysis, target), completed);
  assert.deepEqual(opened, [
    { ...file, sha256: analysis.digest },
    { ...file, line: 17, sha256: analysis.digest },
    { ...file, line: 28, sha256: analysis.digest },
    { ...file, path: 'src/main.rs' },
    { ...file, line: 52, sha256: analysis.digest },
    { ...file, path: 'tests/load.rs' },
    { ...file, path: 'src/Lib.rs' },
  ]);
});

test('the same path in another checkout stays bound to its own thread and analysis', async () => {
  const opened = [];
  const actions = { async openSource(source) { opened.push(source); return completed; } };
  const other = { ...analysis, worktree: 'c'.repeat(64), digest: 'd'.repeat(64) };
  await openImpactSource(actions, scope, analysis, symbol);
  await openImpactSource(actions, { ...scope, threadId: 'other' }, other, symbol);
  assert.deepEqual(opened, [
    { ...file, sha256: analysis.digest, line: 17 },
    { ...file, threadId: 'other', checkoutDigest: other.worktree, sha256: other.digest, line: 17 },
  ]);
});

test('after a source change only an explicit request opens the current file without a line or hash', async () => {
  const opened = [];
  const changed = { status: 'refused', reason: 'source-changed' };
  const actions = { async openSource(source) { opened.push(source); return opened.length === 1 ? changed : completed; } };
  assert.deepEqual(await openImpactSource(actions, scope, analysis, symbol), changed);
  assert.deepEqual(opened, [{ ...file, line: 17, sha256: analysis.digest }]);
  assert.deepEqual(await openImpactSource(actions, scope, analysis, 'current'), completed);
  assert.deepEqual(opened, [{ ...file, line: 17, sha256: analysis.digest }, file]);
});

test('a refusal or connection failure never falls back to an unbound file', async () => {
  const legacy = [];
  const openResource = source => { legacy.push(source); return completed; };
  for (const reason of ['scope-mismatch', 'permission-denied', 'inactive', 'unavailable']) {
    const refusal = { status: 'refused', reason };
    const actions = { openResource, openSource: async () => refusal };
    assert.deepEqual(await openImpactSource(actions, scope, analysis, symbol), refusal);
  }
  const rejected = { openResource, async openSource() { throw new Error('disconnected'); } };
  assert.deepEqual(await openImpactSource(rejected, scope, analysis, symbol), { status: 'failed' });
  assert.deepEqual(await openImpactSource({ openResource }, scope, analysis, 'current'), { status: 'failed' });
  assert.deepEqual(legacy, []);
});

test('hosts without openSource open current thread files without forwarding any lines', async () => {
  const opened = [];
  const actions = { openResource(source) { opened.push(source); return completed; } };
  const targets = [{ path }, ...analysis.symbols, ...analysis.callers, ...analysis.tests];
  for (const target of targets)
    assert.deepEqual(await openImpactSource(actions, scope, analysis, target), completed);
  assert.deepEqual(opened, targets.map(({ path }) => ({
    kind: 'file', environmentId: 'env', threadId: 'thread', path,
  })));
});

test('pending file actions report their final result', async () => {
  const failed = { status: 'refused', reason: 'unavailable' };
  const pending = { openResource: () => ({ status: 'pending', result: Promise.resolve(failed) }) };
  assert.deepEqual(await openImpactSource(pending, scope, analysis, symbol), failed);
});
