import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { createReader } from '../engine.mjs';

const addon = resolve(import.meta.dirname, '../../../bazel-bin/crates/tracedecay-engine-node/tracedecay_engine_node.node');
const filePath = 'worker.ts';
const digest = source => createHash('sha256').update(source).digest('hex');

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tracedecay-source-digest-')));
  let reader;
  t.after(async () => {
    reader?.close();
    await rm(root, { recursive: true, force: true });
  });
  execFileSync('git', ['init', '-q', root], {
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
  reader = createReader({ projectId: 'source-digest', workspaceRoot: root }, addon);
  return {
    write: (source, path = filePath) => writeFile(join(root, path), source),
    query: projectCode => reader.query(null, { projectCode }),
    impact: () => reader.query(null, { path: filePath }),
  };
}

test('project symbols cite unchanged declarations after a redacted Context reference', async t => {
  const repo = await fixture(t);
  const declaration = 'export function readCache() { return ["🧪", CacheRoot]; }';
  const source = [
    'import * as Context from "effect/Context";',
    'const CacheRoot = Context.Reference<string | undefined>(',
    '  "fx/plugins/WorkspaceProjectWorkersV2/CacheRoot",',
    '  { defaultValue: () => undefined },',
    ');',
    declaration,
    '',
  ].join('\n');
  await repo.write(source);

  const outline = await repo.query({ operation: 'symbols', filePath });
  assert.notEqual(outline.state, 'unavailable');
  assert.equal(outline.operation, 'symbols');
  assert.equal(outline.nodes.some(node => node.name === 'CacheRoot'), false);
  const target = outline.nodes.find(node => node.name === 'readCache');
  assert.ok(target);
  assert.deepEqual([target.startLine, target.startColumn, target.endLine, target.endColumn],
    [6, 'export '.length, 6, declaration.length]);
  assert.deepEqual(outline.sourceDigests, [{ path: filePath, verified: true, digest: digest(source) }]);
  const impact = await repo.impact();
  assert.equal(impact.state, 'ready');
  assert.notEqual(impact.sourceDigest, 'sha256:' + digest(source));
});

test('a credential-only edit makes a retained generation stale even when its sanitized digest stays the same', async t => {
  const repo = await fixture(t);
  const first = ['sk', '-test-', '1234567890abcdef'].join('');
  const second = ['sk', '-test-', 'abcdef1234567890'].join('');
  const source = credential => 'export const deploymentKey = "' + credential + '";\n';
  const outline = { operation: 'symbols', filePath };
  await repo.write(source(first));
  const before = await repo.impact();
  assert.equal(before.state, 'ready');
  assert.equal(before.digest, digest(source(first)));
  assert.notEqual(before.sourceDigest, 'sha256:' + before.digest);
  const original = await repo.query(outline);
  const current = await repo.query({ operation: 'freshness' });
  assert.equal(current.index.state, 'partial');

  await repo.write(source(second));
  const stale = await repo.query({ operation: 'freshness' });
  assert.equal(stale.index.state, 'stale');
  assert.deepEqual(stale.index.changedPaths, [filePath]);
  assert.equal(stale.index.generation, current.index.generation);
  const edited = await repo.query(outline);
  const after = await repo.impact();
  assert.equal(after.state, 'ready');
  assert.equal(after.digest, digest(source(second)));
  assert.equal(after.sourceDigest, before.sourceDigest);
  assert.equal(after.reused, true);
  const refreshed = await repo.query({ operation: 'freshness' });
  assert.equal(refreshed.index.state, 'partial');
  assert.equal(refreshed.index.generation, current.index.generation + 1);
  assert.deepEqual(original, { state: 'unavailable' });
  assert.deepEqual(edited, { state: 'unavailable' });
  const results = JSON.stringify([before, original, edited, after]);
  assert.ok(!results.includes(first) && !results.includes(second));
});

test('a save during extraction invalidates unchanged declarations even if the sanitized digest matches', async t => {
  const repo = await fixture(t);
  const source = value => 'export const deploymentKey = "sk-test-' + value + '";\nexport function lookup() {}\n';
  const first = source('1234567890abcdef');
  const second = source('abcdef1234567890');
  await repo.write(first);
  const before = await repo.impact();
  assert.equal(before.state, 'ready');
  const { CodeEngine } = createRequire(import.meta.url)(addon);
  const select = CodeEngine.prototype.selectProjectCodeV1;
  const save = t.mock.method(CodeEngine.prototype, 'selectProjectCodeV1', async function (...args) {
    const result = await select.apply(this, args);
    await repo.write(second);
    return result;
  }, { times: 1 });

  const query = { operation: 'symbols', filePath };
  assert.deepEqual(await repo.query(query), { state: 'unavailable' });
  assert.equal(save.mock.callCount(), 1);
  const stale = await repo.query({ operation: 'freshness' });
  assert.equal(stale.index.state, 'stale');
  assert.deepEqual(stale.index.changedPaths, [filePath]);
  const fresh = await repo.query(query);
  assert.deepEqual(fresh.nodes.map(node => node.name), ['lookup']);
  assert.deepEqual(fresh.sourceDigests, [{ path: filePath, verified: true, digest: digest(second) }]);
  assert.equal((await repo.impact()).sourceDigest, before.sourceDigest);
});

test('impact jumps carry the digest of each destination even when only a caller changes', async t => {
  const repo = await fixture(t);
  const definition = 'export function greet() {}\n';
  const caller = 'import { greet } from "./worker";\nexport function start() { greet(); }\n';
  await repo.write(definition);
  await repo.write(caller, 'caller.ts');
  const first = await repo.impact();
  assert.equal(first.symbols.find(row => row.name === 'greet').sha256, digest(definition));
  assert.equal(first.callers.find(row => row.path === 'caller.ts').sha256, digest(caller));
  const edited = '\n' + caller;
  await repo.write(edited, 'caller.ts');
  const second = await repo.impact();
  assert.equal(second.digest, first.digest);
  const changed = second.callers.find(row => row.path === 'caller.ts');
  assert.equal(changed.sha256, digest(edited));
  assert.equal(changed.line, 3);
});
