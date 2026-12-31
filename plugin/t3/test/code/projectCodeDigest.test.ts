import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test, rs, type TestContext } from '@rstest/core';
import { createReader } from '../../engine.ts';
import { codeAnswer, readyAnalysis } from './replies.ts';
import type { Analysis } from '../../src/core/impact.ts';
import type { ProjectCodeQuery } from '../../src/core/projectCode.ts';
import { loadNativeEngine, type NativeEngine, type ProjectCodeAnswer } from '../nativeFixture.ts';
import { nativeAddon } from '../engineResources.mjs';

afterEach(() => { rs.restoreAllMocks(); });

const filePath = 'worker.ts';
const digest = (source: string) => createHash('sha256').update(source).digest('hex');

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tracedecay-source-digest-')));
  let reader: ReturnType<typeof createReader> | undefined;
  t.onTestFinished(async () => {
    reader?.close();
    await rm(root, { recursive: true, force: true });
  });
  execFileSync('git', ['init', '-q', root], {
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
  const opened = reader = createReader({ projectId: 'source-digest', workspaceRoot: root }, nativeAddon);
  return {
    reader: opened,
    write: (source: string, path = filePath) => writeFile(join(root, path), source),
    query: (projectCode: typeof ProjectCodeQuery.Type): Promise<ProjectCodeAnswer> => opened.query(null, { projectCode }).then(codeAnswer),
    impact: (): Promise<Extract<typeof Analysis.Type, { state: 'ready' }>> => opened.query(null, { path: filePath }).then(readyAnalysis),
  };
}

test('project symbols cite unchanged declarations after a Context reference with a long key', async t => {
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
  assert.ok(!('state' in outline) || outline.state !== 'unavailable');
  assert.equal(outline.operation, 'symbols');
  assert.ok(outline.nodes.some(node => node.name === 'CacheRoot'));
  const target = outline.nodes.find(node => node.name === 'readCache');
  assert.ok(target);
  assert.deepEqual([target.startLine, target.startColumn, target.endLine, target.endColumn],
    [6, 'export '.length, 6, declaration.length]);
  assert.deepEqual(outline.sourceDigests, [{ path: filePath, verified: true, digest: digest(source) }]);
  const impact = await repo.impact();
  assert.equal(impact.state, 'ready');
  assert.equal(impact.sourceDigest, 'sha256:' + digest(source));
});

test('an edit to a credential line makes a retained generation stale and is answered from the new bytes', async t => {
  const repo = await fixture(t);
  const source = (value: string) => 'export const deploymentKey = "' + ['sk', '-test-', value].join('') + '";\n';
  const first = source('1234567890abcdef'), second = source('abcdef1234567890');
  const outline = { operation: 'symbols', filePath } as const;
  for (const text of [first, second]) {
    await repo.write(text);
    if (text === second) {
      const stale = await repo.query({ operation: 'freshness' });
      assert.equal(stale.index.state, 'stale');
      assert.deepEqual(stale.index.changedPaths, [filePath]);
    }
    const impact = await repo.impact();
    assert.equal(impact.state, 'ready');
    assert.deepEqual([impact.digest, impact.sourceDigest], [digest(text), 'sha256:' + digest(text)]);
    const { nodes, sourceDigests } = await repo.query(outline);
    assert.deepEqual(nodes.map(node => node.name), ['deploymentKey']);
    assert.deepEqual(sourceDigests, [{ path: filePath, verified: true, digest: digest(text) }]);
  }
});

test('a save during extraction invalidates unchanged declarations', async t => {
  const repo = await fixture(t);
  const source = (value: string) => 'export const deploymentKey = "sk-test-' + value + '";\nexport function lookup() {}\n';
  const first = source('1234567890abcdef');
  const second = source('abcdef1234567890');
  await repo.write(first);
  const CodeEngine = loadNativeEngine(nativeAddon);
  const select = CodeEngine.prototype.selectProjectCodeV1;
  const save = rs.spyOn(CodeEngine.prototype, 'selectProjectCodeV1').mockImplementationOnce(async function (this: NativeEngine, ...args) {
    const result = await select.apply(this, args);
    await repo.write(second);
    return result;
  });

  const query = { operation: 'symbols', filePath } as const;
  assert.deepEqual(await repo.reader.query(null, { projectCode: query }), { state: 'unavailable', cause: 'stale', retryable: true });
  assert.equal(save.mock.calls.length, 1);
  const stale = await repo.query({ operation: 'freshness' });
  assert.equal(stale.index.state, 'stale');
  assert.deepEqual(stale.index.changedPaths, [filePath]);
  const fresh = await repo.query(query);
  assert.deepEqual(fresh.nodes.map(node => node.name), ['deploymentKey', 'lookup']);
  assert.deepEqual(fresh.sourceDigests, [{ path: filePath, verified: true, digest: digest(second) }]);
  assert.equal((await repo.impact()).sourceDigest, 'sha256:' + digest(second));
});

test('impact jumps carry the digest of each destination even when only a caller changes', async t => {
  const repo = await fixture(t);
  const definition = 'export function greet() {}\n';
  const caller = 'import { greet } from "./worker";\nexport function start() { greet(); }\n';
  await repo.write(definition);
  await repo.write(caller, 'caller.ts');
  const first = await repo.impact();
  assert.equal(first.symbols.find(row => row.name === 'greet')?.sha256, digest(definition));
  assert.equal(first.callers.find(row => row.path === 'caller.ts')?.sha256, digest(caller));
  const edited = '\n' + caller;
  await repo.write(edited, 'caller.ts');
  const second = await repo.impact();
  assert.equal(second.digest, first.digest);
  const changed = second.callers.find(row => row.path === 'caller.ts');
  assert.ok(changed);
  assert.equal(changed.sha256, digest(edited));
  assert.equal(changed.line, 3);
});
