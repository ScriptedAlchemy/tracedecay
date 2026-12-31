import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from '@rstest/core';
import * as Effect from 'effect/Effect';
import { createReader } from '../../engine.ts';
import { codeAnswer } from '../code/replies.ts';
import { checkEvidence, readFileBytes } from '../../src/core/evidenceFreshness.ts';
import type { ProjectCodeQuery } from '../../src/core/projectCode.ts';
import type { ProjectCodeAnswer } from '../nativeFixture.ts';
import { nativeAddon } from '../engineResources.mjs';

const sha256 = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
const definition = 'export function greet() { return 1; }\n';
const caller = 'import { greet } from "./defs";\nexport function start() { return greet(); }\n';
const greet = { name: 'greet', filePath: 'defs.ts' };

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tracedecay-evidence-native-')));
  let reader: ReturnType<typeof createReader> | undefined;
  t.onTestFinished(async () => {
    reader?.close();
    await rm(root, { recursive: true, force: true });
  });
  execFileSync('git', ['init', '-q', root], {
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
  await writeFile(join(root, 'defs.ts'), definition);
  await writeFile(join(root, 'caller.ts'), caller);
  const opened = reader = createReader({ projectId: 'evidence-freshness', workspaceRoot: root }, nativeAddon);
  return {
    root,
    query: (projectCode: typeof ProjectCodeQuery.Type): Promise<ProjectCodeAnswer> => opened.query(null, { projectCode }).then(codeAnswer),
    check: (result: ProjectCodeAnswer) => Effect.runPromise(checkEvidence({ checkoutPath: root, readFile: readFileBytes })(result)),
  };
}

function cites(result: ProjectCodeAnswer, path: string, bytes: Uint8Array | string) {
  const row = result.sourceDigests.find(entry => entry.path === path);
  assert.ok(row, `${result.operation} must cite ${path}`);
  assert.deepEqual(row, { path, digest: sha256(bytes), verified: true });
}

// Edits one cited file after the answer was produced, then restores its bytes.
async function staleThenCurrent(repo: Awaited<ReturnType<typeof fixture>>, result: ProjectCodeAnswer, path: string) {
  const file = join(repo.root, path);
  const original = await readFile(file);
  cites(result, path, original);
  const current = await repo.check(result);
  assert.equal(current.state, 'current');
  assert.equal(current.result, result);

  const edited = Buffer.concat([original, Buffer.from('// saved after indexing\n')]);
  await writeFile(file, edited);
  const stale = await repo.check(result);
  assert.deepEqual(stale, {
    state: 'stale', operation: result.operation, unverified: [],
    changed: [{ path, indexedDigest: sha256(original), currentDigest: sha256(edited) }],
  });
  assert.ok(!('result' in stale) && !('nodes' in stale) && !('edges' in stale));

  await writeFile(file, original);
  assert.equal((await repo.check(result)).state, 'current');
}

test('a callers answer is withheld while a cited caller differs from the indexed bytes', async t => {
  const repo = await fixture(t);
  const result = await repo.query({ operation: 'callers', symbol: greet });
  assert.equal(result.operation, 'callers', JSON.stringify(result).slice(0, 300));
  assert.equal(result.selection.state, 'matched');
  assert.ok(result.edges.length > 0);
  assert.ok(result.nodes.some(node => node.path === 'caller.ts' && node.name === 'start'));
  await staleThenCurrent(repo, result, 'caller.ts');
});

test('a node-depth impact answer is withheld while a cited file differs from the indexed bytes', async t => {
  const repo = await fixture(t);
  const result = await repo.query({ operation: 'impact', symbol: greet, depth: 3 });
  assert.equal(result.operation, 'impact', JSON.stringify(result).slice(0, 300));
  assert.ok(result.nodes.some(node => node.path === 'caller.ts'));
  cites(result, 'defs.ts', definition);
  await staleThenCurrent(repo, result, 'caller.ts');
  await staleThenCurrent(repo, result, 'defs.ts');
});

test('deleting a cited file after a callers answer reports a null current digest', async t => {
  const repo = await fixture(t);
  const result = await repo.query({ operation: 'callers', symbol: greet });
  assert.equal(result.operation, 'callers', JSON.stringify(result).slice(0, 300));
  cites(result, 'caller.ts', caller);
  await unlink(join(repo.root, 'caller.ts'));
  assert.deepEqual(await repo.check(result), {
    state: 'stale', operation: 'callers', unverified: [],
    changed: [{ path: 'caller.ts', indexedDigest: sha256(caller), currentDigest: null }],
  });
});

test('broad native and graph answers cite every file and detect edits beyond the first fifty', async t => {
  const repo = await fixture(t);
  await Promise.all(Array.from({ length: 70 }, (_, i) =>
    writeFile(join(repo.root, 'use' + i + '.ts'), caller.replace('start', 'start' + i))));
  for (const query of [
    { operation: 'callers', symbol: greet, limit: 200 },
    { operation: 'dependencies', filePath: greet.filePath, direction: 'imported-by', limit: 200 },
  ] as const) {
    const result = await repo.query(query);
    assert.ok(result.files.length > 50);
    assert.deepEqual(result.files.map(file => file.path), result.sourceDigests.map(row => row.path));
    const last = result.files.at(-1);
    assert.ok(last);
    await staleThenCurrent(repo, result, last.path);
  }
});
