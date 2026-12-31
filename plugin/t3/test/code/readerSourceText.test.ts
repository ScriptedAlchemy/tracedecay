import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from '@rstest/core';
import * as Effect from 'effect/Effect';
import { createReader, createWorker } from '../../engine.ts';
import { codeAnswer } from './replies.ts';
import { hostReader } from '../../src/core/hostFiles.ts';
import type { ProjectCodeQuery } from '../../src/core/projectCode.ts';
import { nativeAddon } from '../engineResources.mjs';
import { hostReadFrames } from '../hostGitFixture.mjs';
import type { ProjectCodeAnswer } from '../nativeFixture.ts';

const api = createRequire(import.meta.url)(nativeAddon);
const callers = { operation: 'callers', symbol: { name: 'greet' } } as const;
const search = { operation: 'search', text: 'greet' } as const;
const caller = (name: string) => `import { greet } from './a';\nexport function ${name}() { return greet(); }\n`;
type Query = typeof ProjectCodeQuery.Type;

async function fixture(t: TestContext, extra: Record<string, string>) {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'tracedecay-reader-text-')));
  const workspaceRoot = join(scratch, 'project');
  t.onTestFinished(() => rm(scratch, { recursive: true, force: true }));
  await mkdir(workspaceRoot);
  const env = { PATH: process.env.PATH, HOME: scratch, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (cwd: string, ...args: string[]) => execFileSync('git', [
    '-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', ...args,
  ], { cwd, env });
  const commit = (cwd: string) => {
    git(cwd, 'init', '-q', '--template=');
    git(cwd, 'add', '-A');
    git(cwd, 'commit', '-qm', 'Fixture');
  };
  const write = async (path: string, source: string) => {
    const file = join(workspaceRoot, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, source);
  };
  await Promise.all(Object.entries({ 'a.ts': 'export function greet() { return 1; }\n', 'b.ts': caller('before'), ...extra })
    .map(([path, source]) => write(path, source)));
  commit(workspaceRoot);
  return { project: { projectId: 'reader-text', workspaceRoot }, env, write, commit };
}

function standalone(t: TestContext, project: Awaited<ReturnType<typeof fixture>>['project']) {
  const reader = createReader(project, nativeAddon);
  t.onTestFinished(() => reader.close());
  return (projectCode: Query): Promise<ProjectCodeAnswer> => reader.query(null, { projectCode }).then(codeAnswer);
}

for (const hosted of [false, true]) {
  test(`${hosted ? 'hosted' : 'standalone'} callers survive and unused hints wait for an unread file to recover`, async t => {
    const { project, env, write } = await fixture(t, {
      'nested.swift': '/*'.repeat(5000), 'private.ts': 'function orphan() {}\n',
    });
    let query: (projectCode: Query) => Promise<ProjectCodeAnswer>;
    if (hosted) {
      const worker = createWorker(project, api);
      t.onTestFinished(() => worker.close());
      const host = hostReader(({ id, read }) => Effect.sync(() => {
        assert.ok(!read.checkoutExclusions);
        for (const reply of hostReadFrames(read, project.workspaceRoot, env)) host.receive({ id, read: reply });
      }));
      let id = 0;
      query = projectCode => {
        const frame = { id: ++id, worktreePath: null, input: { projectCode } };
        const read = worker.readWithin(frame) as Effect.Effect<ProjectCodeAnswer, unknown>;
        return Effect.runPromise(host.during(frame.id, project.workspaceRoot, read, 1));
      };
    } else {
      query = standalone(t, project);
    }

    const before = await query(callers);
    assert.equal(before.operation, 'callers', JSON.stringify(before));
    assert.ok(before.nodes.some(node => node.path === 'b.ts' && node.name === 'before'));
    assert.ok(before.coverage.limitations.some(line => line.startsWith('nested.swift was not read because ')));

    await write('b.ts', caller('afterEdit'));
    const after = await query(callers);
    assert.equal(after.operation, 'callers', JSON.stringify(after));
    assert.ok(after.nodes.some(node => node.path === 'b.ts' && node.name === 'afterEdit'));
    assert.ok(after.coverage.limitations.some(line => line.startsWith('nested.swift was not read because ')));
    assert.equal((await query({ operation: 'status' })).operation, 'status');
    assert.equal((await query(search)).operation, 'search');

    const review = { operation: 'dead-code', filePath: 'private.ts' } as const;
    const first = await query(review);
    assert.equal(first.operation, 'dead-code', JSON.stringify(first));
    assert.deepEqual(first.nodes.map(node => node.name), ['orphan']);
    assert.deepEqual((await query({ operation: 'dead-code' })).nodes.map(node => node.name), ['orphan']);
    // A file that the engine cannot read can hold a use where it spells the name.
    await write('nested.swift', '/*'.repeat(5000) + ' orphan');
    assert.deepEqual((await query(review)).nodes, []);

    await write('nested.swift', 'func repaired() {}\n');
    const repaired = await query(review);
    assert.deepEqual(repaired.nodes.map(node => node.name), ['orphan']);
    assert.equal(repaired.coverage.filesFailed, 0);
    assert.doesNotMatch(repaired.coverage.limitations.join(' '), /No hints were evaluated/);
  });
}

test('search outlines the outer checkout after a tracked folder becomes its own repository', async t => {
  const { project, commit } = await fixture(t, { 'inner/c.ts': 'export function greetInner() {}\n' });
  commit(join(project.workspaceRoot, 'inner'));
  const query = standalone(t, project);
  const before = await query(callers);
  assert.equal(before.operation, 'callers', JSON.stringify(before));
  assert.ok(before.nodes.some(node => node.path === 'b.ts' && node.name === 'before'));

  const result = await query(search);
  assert.equal(result.operation, 'search', JSON.stringify(result));
  assert.deepEqual(result.matches.map(({ symbol }) => [symbol.path, symbol.name]), [['a.ts', 'greet']]);
});
