import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openImpactSource } from '../src/impactSource.ts';

const scope = { environmentId: 'env', projectId: 'project', threadId: 'thread' };
const path = 'src/lib.rs';
const analysis = { path, worktree: 'a'.repeat(64), digest: 'b'.repeat(64), sourceDigest: 'sanitized' };
const file = { kind: 'workspace', ...scope, checkoutDigest: analysis.worktree, path };
const symbol = { path, name: 'Module::load', line: 17 };
const completed = { status: 'completed' };

test('the inspected file and its symbols use the file hash in the owning checkout', async () => {
  const opened = [];
  const actions = { async openSource(source) { opened.push(source); return completed; } };
  for (const target of [{ path }, symbol, { path: 'src/Lib.rs', line: 3 },
    { path: 'src/caller.rs', line: 5, sha256: 'c'.repeat(64) }])
    assert.deepEqual(await openImpactSource(actions, scope, analysis, target), completed);
  assert.deepEqual(opened, [
    { ...file, sha256: analysis.digest },
    { ...file, line: 17, sha256: analysis.digest },
    { ...file, path: 'src/Lib.rs' },
    { ...file, path: 'src/caller.rs', line: 5, sha256: 'c'.repeat(64) },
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

test('only an explicit current file request drops both stale coordinates and content hash', async () => {
  const opened = [];
  const changed = { status: 'refused', reason: 'source-changed' };
  const actions = { async openSource(source) { opened.push(source); return opened.length === 1 ? changed : completed; } };
  assert.deepEqual(await openImpactSource(actions, scope, analysis, symbol), changed);
  assert.deepEqual(opened, [{ ...file, line: 17, sha256: analysis.digest }]);
  assert.deepEqual(await openImpactSource(actions, scope, analysis, { path, current: true }), completed);
  assert.deepEqual(opened.at(-1), file);
  assert.deepEqual(await openImpactSource(actions, scope, analysis, {
    path: 'src/caller.rs', line: 8, sha256: 'c'.repeat(64), current: true,
  }), completed);
  assert.deepEqual(opened.at(-1), { ...file, path: 'src/caller.rs' });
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
  assert.deepEqual(await openImpactSource({ openResource }, scope, analysis, { path, current: true }), { status: 'failed' });
  assert.deepEqual(legacy, []);
});

test('older panels open a thread file and pending file actions report their final result', async () => {
  const opened = [];
  const actions = { openResource(source) { opened.push(source); return completed; } };
  assert.deepEqual(await openImpactSource(actions, scope, analysis, symbol), completed);
  assert.deepEqual(opened, [{ kind: 'file', environmentId: 'env', threadId: 'thread', path }]);
  const failed = { status: 'refused', reason: 'unavailable' };
  const pending = { openResource: () => ({ status: 'pending', result: Promise.resolve(failed) }) };
  assert.deepEqual(await openImpactSource(pending, scope, analysis, symbol), failed);
});
