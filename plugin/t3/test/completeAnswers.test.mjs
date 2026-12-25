// Someone who did not know how an answer is proven wrote these cases, and the
// truth of each, before any engine saw them. A complete answer has to show every use.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { cases } from './fixtures/completeAnswerCases.mjs';
import { createReader } from '../engine.mjs';
import { nativeAddon } from './engineResources.mjs';

test('no answer is called complete that lacks a use', { concurrency: 8 }, async t => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'tracedecay-complete-')));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const git = (root, ...args) => promisify(execFile)('git', args, { cwd: root,
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  let complete = 0;
  await Promise.all(cases.filter(row => row.op !== 'dead-code').map(row => t.test(row.id, async () => {
    const root = join(temp, row.id);
    const put = async (path, text) => {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), text);
    };
    for (const [path, text] of Object.entries(row.files)) await put(path, text);
    // More files than one sample holds, so every use has to be found.
    for (let i = 0; i < 70; i++) await put(`pad/p${i}.ts`, `export function pad${i}() {}\n`);
    await git(root, 'init', '-q');
    await git(root, 'add', '-A', '-f');
    const reader = createReader({ workspaceRoot: root, projectId: row.id }, nativeAddon);
    try {
      const { nodes, edges, coverage } = await reader.query(null, { projectCode:
        { operation: row.op, symbol: { name: row.name, filePath: row.at, ...(row.line && { line: row.line }) } } });
      const paths = new Map(nodes.map(node => [node.id, node.path]));
      const shown = new Set(nodes.filter(node => node.name !== row.name || node.path !== row.at).map(node => node.path));
      if (row.op === 'references') for (const edge of edges) shown.add(paths.get(edge.source));
      const missing = row.uses.filter(path => !shown.has(path));
      if (row.wrongRow) assert.ok(!nodes.some(node => node.name === row.wrongRow), `${row.wrongRow} is no user`);
      if (coverage.state !== 'complete') return;
      complete++;
      assert.deepEqual(missing, [], 'a complete answer lacks these files');
      assert.ok(!row.hiddenOnly, 'only a framework uses it');
    } finally {
      await reader.close();
    }
  })));
  // A rule that never calls an answer complete would pass too.
  assert.ok(complete >= 5, `${complete} answers are complete`);
});
