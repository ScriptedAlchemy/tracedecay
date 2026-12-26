// Someone who did not know the engine wrote these cases, and the truth of each. An
// answer shows each file with a use, or lists it among the places to look at.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from '@rstest/core';
import { promisify } from 'node:util';
import * as Effect from 'effect/Effect';
import { cases } from '../fixtures/useCases.mjs';
import { createReader } from '../../engine.mjs';
import type { ProjectCodeAnswer } from '../nativeFixture.ts';
import { nativeAddon } from '../engineResources.mjs';

// Here the use has another name, stands behind a type or a macro, or the declaration cannot be selected.
const unseen = ['cPaste', 'defaultWrapped', 'exportAsString', 'exportEquals', 'goExportTest', 'goVarAlias',
  'jsxCompound', 'mergedInterface', 'nodeScriptNoExt', 'packageJsonScript', 'pyAssignAlias', 'pyConditionalDef',
  'pyNfkc', 'requireMember', 'rsMacroExport', 'sideEffectImport', 'testReachDeep', 'unicodeEscape'];

type UseCase = { id: string; op: string; files: Record<string, string>; name: string; at: string; line?: number; uses: string[]; wrongRow?: string };
const useCases: readonly UseCase[] = cases;

test('every use is shown or its place is listed', async t => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'tracedecay-uses-')));
  t.onTestFinished(() => rm(temp, { recursive: true, force: true }));
  const git = (root: string, ...args: string[]) => promisify(execFile)('git', args, { cwd: root,
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  const neither: string[] = [];
  await Effect.runPromise(Effect.forEach(useCases.filter(row => row.op !== 'dead-code'), row => Effect.promise(async () => {
    const root = join(temp, row.id);
    const put = async (path: string, text: string) => {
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
        { operation: row.op, symbol: { name: row.name, filePath: row.at, ...(row.line && { line: row.line }) } } }) as ProjectCodeAnswer;
      const paths = new Map(nodes.map(node => [node.id, node.path]));
      const shown = new Set(nodes.filter(node => node.name !== row.name || node.path !== row.at).map(node => node.path));
      if (row.op === 'references') for (const edge of edges) {
        const source = paths.get(edge.source);
        assert.ok(source);
        shown.add(source);
      }
      const missing = row.uses.filter(path => !shown.has(path));
      if (row.wrongRow) assert.ok(!nodes.some(node => node.name === row.wrongRow), `${row.wrongRow} is no user`);
      assert.equal(coverage.state, 'partial');
      if (!missing.every(path => coverage.limitations.some(note => note.includes(path)))) neither.push(row.id);
    } finally {
      await reader.close();
    }
  }), { concurrency: 8, discard: true }));
  assert.deepEqual(neither.sort(), unseen);
});
