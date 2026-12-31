import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import { statSync, utimesSync, writeFileSync } from 'node:fs';
import fsp from 'node:fs/promises';
import { mkdir, mkdtemp, realpath, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, test, rs, type TestContext } from '@rstest/core';
import * as Schema from 'effect/Schema';
import { createReader } from '../../engine.ts';
import { ProjectCodeQueryResult, type ProjectCodeQuery } from '../../src/core/projectCode.ts';
import { isQueryFailure } from '../../src/core/queryFailure.ts';
import { nativeAddon } from '../engineResources.mjs';

const opened: string[] = [];
const openFile = fsp.open;
const execute = childProcess.execFile;
let afterOpen: ((path: string, handle: Awaited<ReturnType<typeof openFile>>) => void) | undefined;
let duringCheckout: (() => void) | undefined;

beforeEach(() => {
  rs.spyOn(fsp, 'open').mockImplementation(async (path, ...args) => {
    opened.push(String(path));
    const handle = await openFile(path, ...args);
    afterOpen?.(String(path), handle);
    return handle;
  });
  rs.spyOn(childProcess, 'execFile').mockImplementation((...args) => {
    const child = execute(...args);
    if (['git', 'git.exe'].includes(basename(args[0]).toLowerCase()) &&
      Array.isArray(args[1]) && args[1].includes('--show-toplevel')) duringCheckout?.();
    return child;
  });
  syncBuiltinESMExports();
});

afterEach(() => {
  rs.restoreAllMocks();
  syncBuiltinESMExports();
});

const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args],
  { env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
const definition = 'export function greet() { return 1; }\n';
const caller = 'import { greet } from "./defs";\nexport function caller() { return greet(); }\n';
const symbol = { name: 'greet', filePath: 'defs.ts' };
const query = { operation: 'callers', symbol, limit: 2 } as const;
const isCodeResult = Schema.is(ProjectCodeQueryResult);

async function fixture(t: TestContext, extra: Record<string, string> = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tracedecay-warm-read-')));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  git(root, 'init', '-q');
  await mkdir(join(root, 'pkg'));
  const files: Record<string, string> = { 'defs.ts': definition, 'use.ts': caller, ...extra };
  for (let i = 0; i < 6; i++) files['pkg/unrelated' + i + '.ts'] = 'export function idle' + i + '() { return ' + i + '; }\n';
  await Promise.all(Object.entries(files).map(([path, source]) => writeFile(join(root, path), source)));
  const reader = createReader({ projectId: 'warm-read', workspaceRoot: root }, nativeAddon);
  t.onTestFinished(() => reader.close());
  const read = (projectCode: typeof ProjectCodeQuery.Type = query) => reader.query(null, { projectCode });
  const run = async (projectCode?: typeof ProjectCodeQuery.Type) => {
    const answer = await read(projectCode);
    assert.ok(isCodeResult(answer), 'Expected a project code result');
    return answer;
  };
  const opens = async <A>(work: () => Promise<A>) => {
    opened.length = 0;
    const result = await work();
    const paths = opened.filter(path => path.startsWith(root));
    return { result, paths, byPath: paths.reduce((all, path) => all.set(path, (all.get(path) ?? 0) + 1), new Map<string, number>()) };
  };
  return { root, read, run, opens, files: Object.keys(files) };
}

test('a warm unchanged query opens each admitted source once, for the final verified read', async t => {
  const { root, run, opens, files } = await fixture(t);
  const decode = rs.spyOn(TextDecoder.prototype, 'decode');
  const cold = await opens(run);
  assert.equal(cold.result.coverage.filesIndexed, files.length);
  // Cold capture validates the text. Publication hashes bytes without decoding it again.
  assert.deepEqual([...cold.byPath.keys()].sort(), files.map(path => join(root, path)).sort());
  assert.ok([...cold.byPath.values()].every(count => count === 2));
  assert.equal(decode.mock.calls.length, files.length);
  for (let repeat = 0; repeat < 3; repeat++) {
    decode.mockClear();
    const warm = await opens(run);
    assert.deepEqual(warm.result, cold.result);
    // Unselected rows (pkg/unrelated*) are verified as well as the selected ones.
    assert.deepEqual([...warm.byPath.keys()].sort(), files.map(path => join(root, path)).sort());
    assert.ok([...warm.byPath.values()].every(count => count === 1));
    assert.equal(decode.mock.calls.length, 0);
  }
});

test('a different question about an unchanged checkout opens each source once', async t => {
  const { root, run, opens, files } = await fixture(t);
  const { index } = await run();
  for (const question of [{ ...query, limit: 1 }, { operation: 'tests', symbol }, { operation: 'search', text: 'greet' },
    { operation: 'status' }, query, { operation: 'search', text: 'idle3' }] as const) {
    const { result, byPath } = await opens(() => run(question));
    assert.equal(result.index.generation, index.generation, question.operation);
    assert.deepEqual([...byPath].sort(), files.map(path => [join(root, path), 1]).sort(), question.operation);
  }
  // A search that cannot read every file lists what it can, and needs their text for that.
  await writeFile(join(root, 'use.ts'), Buffer.from([0xff, 0xfe, 0xff]));
  const partial = await run({ operation: 'search', text: 'greet' });
  assert.deepEqual(partial.matches.map(match => match.symbol.name), ['greet']);
  assert.equal(partial.coverage.filesIndexed, files.length - 1);
});

test('warm sampling still notices an equal-size edit with restored mtime and a swapped symlink', async t => {
  const { root, read, run } = await fixture(t);
  const baseline = await run();
  const use = join(root, 'use.ts');
  const edit = caller.replace('greet();', '    42 ;');
  assert.equal(edit.length, caller.length);
  const before = (await fsp.stat(use)).mtime;
  await writeFile(use, edit);
  await utimes(use, before, before);
  const changed = await run();
  assert.equal(changed.index.generation, baseline.index.generation + 1);
  assert.equal(changed.edges.length, 0);

  // A symlink in place of a sampled file never supplies evidence.
  await run();
  await writeFile(join(root, 'target.txt'), edit);
  await rm(use);
  await symlink(join(root, 'target.txt'), use);
  const linked = await read();
  assert.ok(isQueryFailure(linked) || (isCodeResult(linked) && !linked.sourceDigests.some(row => row.path === 'use.ts')));
  assert.deepEqual('edges' in linked ? linked.edges : [], []);
});

test.for([query, { operation: 'freshness' }] as const)('a save after an earlier file was read invalidates a warm response ($operation)', async (input, t) => {
  const { root, read, run } = await fixture(t);
  const baseline = await run();
  assert.equal(baseline.edges.length, 1);
  const use = join(root, 'use.ts');
  const mtime = (await fsp.stat(use)).mtime;
  const edit = caller.replace('greet();', '    42 ;');
  let saved = false;
  afterOpen = (path, handle) => {
    if (path === use && !saved) {
      // The verifier reads files concurrently. Save after the caller's own
      // read completes, regardless of the order other files are opened.
      const close = handle.close.bind(handle);
      handle.close = async () => {
        await close();
        await writeFile(use, edit);
        await utimes(use, mtime, mtime);
        saved = true;
      };
    }
  };
  opened.length = 0;
  let result;
  try {
    result = await read(input);
  } finally {
    afterOpen = undefined;
  }
  assert.equal(saved, true);
  assert.deepEqual(result, { state: 'unavailable', cause: 'stale', retryable: true });
  const stale = await run({ operation: 'freshness' });
  assert.deepEqual(stale.index.changedPaths, ['use.ts']);
  const next = await run();
  assert.equal(next.edges.length, 0);
  assert.equal(next.index.generation, baseline.index.generation + 1);
});

test.for([query, { operation: 'freshness' }] as const)('a dirty save during checkout confirmation cannot publish an old graph or clean freshness ($operation)', async (input, t) => {
  const { root, read, run } = await fixture(t);
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'before');
  const baseline = await run();
  assert.equal(baseline.edges.length, 1);
  const use = join(root, 'use.ts');
  const { atime, mtime } = statSync(use);
  let saved = false;
  opened.length = 0;
  duringCheckout = () => {
    if (saved || !opened.includes(use)) return;
    writeFileSync(use, caller.replace('greet();', '    42 ;'));
    utimesSync(use, atime, mtime);
    saved = true;
  };
  try {
    assert.deepEqual(await read(input), { state: 'unavailable', cause: 'stale', retryable: true });
  } finally {
    duringCheckout = undefined;
  }
  assert.equal(saved, true);
  assert.deepEqual((await run({ operation: 'freshness' })).index.changedPaths, ['use.ts']);
  const current = await run();
  assert.equal(current.index.headCommit, baseline.index.headCommit);
  assert.equal(current.index.generation, baseline.index.generation + 1);
  assert.deepEqual(current.edges, []);
});

test('warm sampling rejects a sampled directory swapped for a symlink to the same inodes', async t => {
  const { root, read } = await fixture(t);
  const baseline = await read();
  await rename(join(root, 'pkg'), join(root, 'real'));
  await symlink(join(root, 'real'), join(root, 'pkg'));
  const swapped = await read();
  // The directory is no longer a canonical source path, so no row may cite it.
  assert.ok(isQueryFailure(swapped) ||
    (isCodeResult(swapped) && swapped.sourceDigests.length > 0 &&
      !swapped.sourceDigests.some(row => row.path.startsWith('pkg/'))));
  assert.ok(!JSON.stringify('nodes' in swapped ? swapped.nodes : []).includes('idle'));
  assert.ok(isCodeResult(baseline));
});

test('a checkout HEAD change invalidates the warm generation', async t => {
  const { root, run } = await fixture(t);
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'one');
  const baseline = await run();
  assert.deepEqual(await run(), baseline);
  git(root, 'commit', '-q', '--allow-empty', '-m', 'two');
  const next = await run();
  assert.equal(next.index.generation, baseline.index.generation + 1);
});
