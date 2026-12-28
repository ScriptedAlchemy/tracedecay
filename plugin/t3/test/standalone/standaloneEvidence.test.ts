import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { copyFile, cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { test, type TestContext } from '@rstest/core';
import * as Effect from 'effect/Effect';
import type * as Scope from 'effect/Scope';
import { readFileBytes, type ChangedSource } from '../../src/core/evidenceFreshness.ts';
import { untracedTests } from '../../src/core/projectCode.ts';
import { openStandaloneQueries as openQueries } from '../../standalone.mjs';
import type { ProjectCodeAnswer } from '../nativeFixture.ts';
import { nativeAddon } from '../engineResources.mjs';
import { stageContracts } from '../standaloneFixture.mjs';

// Caller-level checks for the standalone code reader: the CLI and the scoped
// API bind one named Git root and withhold answers whose cited files changed.
const cli = resolve(import.meta.dirname, '../../standalone.mjs');
const sha256 = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const definition = 'export function greet() { return 1; }\n';
const caller = 'import { greet } from "./defs";\nexport function start() { return greet(); }\n';
const greet = { name: 'greet', filePath: 'defs.ts' };
const callers = { operation: 'callers', symbol: greet };
const impact = { operation: 'impact', symbol: greet, depth: 3 };

async function scratch(t: TestContext) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'td-standalone-evidence-')));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const home = join(directory, 'home');
  await mkdir(home);
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home,
    XDG_CONFIG_HOME: home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const repository = async (name: string, files: Record<string, string | Uint8Array>) => {
    const root = join(directory, name);
    execFileSync('git', ['init', '-q', root], { env });
    for (const [path, text] of Object.entries(files)) {
      await mkdir(join(root, path, '..'), { recursive: true });
      await writeFile(join(root, path), text);
    }
    return root;
  };
  const run = (...args: string[]) => {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd: directory, env, encoding: 'utf8', timeout: 30_000 });
    assert.ifError(result.error);
    return { status: result.status, stderr: result.stderr, value: result.stdout ? JSON.parse(result.stdout) : undefined };
  };
  return { directory, repository, run, env };
}

// Simulates a save that lands after the native read but before the answer
// reaches the caller: the first read of `path` applies `change` first.
function saveDuringAnswer(root: string, path: string, change: (file: string) => Promise<void>) {
  let applied = false;
  return (absolutePath: string) => Effect.gen(function* () {
    if (!applied && absolutePath === join(root, path)) {
      applied = true;
      yield* Effect.promise(() => change(join(root, path)));
    }
    return yield* readFileBytes(absolutePath);
  });
}

type CodeAnswer = (ProjectCodeAnswer & { state?: undefined }) | {
  state: 'stale'; checkoutPath: string; operation: ProjectCodeAnswer['operation']; changed: ChangedSource[];
};
const openStandaloneQueries = openQueries as unknown as (options: { root: string; readSource?: typeof readFileBytes }) =>
  Effect.Effect<{ projectCode(input: unknown): Effect.Effect<CodeAnswer, { reason: string; diagnostic: unknown }> }, unknown, Scope.Scope>;

const query = (root: string, input: unknown, readSource?: typeof readFileBytes) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const reader = yield* openStandaloneQueries({ root, ...(readSource && { readSource }) });
  return yield* reader.projectCode(input);
})));

test('the CLI returns a current caller answer unchanged and exits zero', async t => {
  const { repository, run } = await scratch(t);
  const root = await repository('a', { 'defs.ts': definition, 'caller.ts': caller });
  const { status, stderr, value } = run(root, '--project-code', JSON.stringify(callers));
  assert.equal(status, 0, stderr);
  assert.equal(value.state, undefined);
  assert.equal(value.checkoutPath, root);
  assert.deepEqual(value.nodes.map((node: ProjectCodeAnswer['nodes'][number]) => node.name).sort(), ['greet', 'start']);
  assert.deepEqual(value.sourceDigests.find((row: ProjectCodeAnswer['sourceDigests'][number]) => row.path === 'caller.ts'),
    { path: 'caller.ts', digest: sha256(caller), verified: true });
});

test('a caller answer whose cited file is saved before delivery is withheld as stale', async t => {
  const { repository } = await scratch(t);
  const root = await repository('a', { 'defs.ts': definition, 'caller.ts': caller });
  const edited = caller.replace('greet();', 'greet() + 1;');
  const answer = await query(root, callers,
    saveDuringAnswer(root, 'caller.ts', file => writeFile(file, edited)));
  assert.deepEqual(answer, {
    state: 'stale', checkoutPath: root, operation: 'callers', unverified: [],
    changed: [{ path: 'caller.ts', indexedDigest: sha256(caller), currentDigest: sha256(edited) }],
  });
});

test('a node-depth impact answer whose cited file is deleted before delivery is withheld', async t => {
  const { repository } = await scratch(t);
  const root = await repository('a', { 'defs.ts': definition, 'caller.ts': caller });
  const answer = await query(root, impact, saveDuringAnswer(root, 'caller.ts', unlink));
  assert.equal(answer.state, 'stale');
  assert.equal(answer.operation, 'impact');
  assert.deepEqual(answer.changed, [{ path: 'caller.ts', indexedDigest: sha256(caller), currentDigest: null }]);
  assert.ok(!('nodes' in answer) && !('edges' in answer));

  // The next read indexes the deleted file away and is current again.
  const next = await query(root, impact);
  assert.equal(next.state, undefined);
  assert.deepEqual(next.sourceDigests.map((row: ProjectCodeAnswer['sourceDigests'][number]) => row.path), ['defs.ts']);
});

test('failed Git reads explain why freshness and status are unavailable', async t => {
  const { repository } = await scratch(t);
  const root = await repository('a', { 'defs.ts': definition, 'caller.ts': caller });
  const index = join(root, '.git', 'index');
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const reader = yield* openStandaloneQueries({ root });
    const before = yield* reader.projectCode(callers);
    assert.equal(before.state, undefined);
    yield* Effect.promise(() => writeFile(index, 'invalid Git index'));
    for (const operation of ['freshness', 'status']) {
      const error = yield* Effect.flip(reader.projectCode({ operation }));
      assert.equal(error.reason, 'unavailable');
      assert.deepEqual(error.diagnostic, {
        checkoutPath: root, query: { operation },
        cause: 'unreadable', retryable: false,
        recovery: 'Check that Git can read the checkout and verify file permissions and encoding.',
      });
    }
    yield* Effect.promise(() => unlink(index));
    const freshness = yield* reader.projectCode({ operation: 'freshness' });
    assert.equal(freshness.state, undefined);
    assert.deepEqual(freshness.index, before.index);
    assert.deepEqual(yield* reader.projectCode(callers), before);
  })));
});

test.skipIf(process.platform === 'win32')('a Git timeout gets retry advice instead of path or symbol advice', async t => {
  const { repository, run } = await scratch(t);
  const root = await repository('a', { 'defs.ts': definition, 'caller.ts': caller });
  const missing = { operation: 'callers', symbol: { name: 'greet', filePath: 'missing.ts' } };
  const pathAdvice = `Check that the requested path or symbol exists in "${root}", or run standalone.mjs with the checkout that contains it.`;
  const timeoutAdvice = `Git did not finish reading "${root}" in time, so the request was not checked. ` +
    'Retry the query once other Git work in the checkout has finished.';
  const query = (request: unknown) => run(root, '--project-code', JSON.stringify(request));

  // Controls: an existing symbol answers and a missing path keeps its advice.
  const current = query(callers);
  assert.equal(current.status, 0, current.stderr);
  assert.deepEqual(current.value.nodes.map((node: ProjectCodeAnswer['nodes'][number]) => node.name).sort(), ['greet', 'start']);
  const absent = query(missing);
  assert.equal(absent.status, 1, absent.stderr);
  assert.deepEqual(absent.value.diagnostic, { cause: 'missing', retryable: false, checkoutPath: root, query: missing, recovery: pathAdvice });

  // A FIFO exclude file with no writer blocks every untracked-file listing
  // until the Git deadline kills it. Git still resolves the checkout.
  const exclude = join(root, '.git', 'info', 'exclude');
  await unlink(exclude);
  execFileSync('mkfifo', [exclude]);
  for (const request of [callers, missing, { operation: 'search', text: 'greet' }]) {
    const started = performance.now();
    const timedOut = query(request);
    assert.equal(timedOut.status, 1, JSON.stringify(timedOut.value) + timedOut.stderr);
    assert.deepEqual(timedOut.value, { state: 'unavailable', diagnostic: {
      cause: 'timeout', retryable: true, checkoutPath: root, query: request, recovery: timeoutAdvice,
    } });
    assert.ok(performance.now() - started >= 5000, 'the answer waited for the Git deadline');
  }
  await unlink(exclude);
  const recovered = query(callers);
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.deepEqual(recovered.value.sourceDigests, current.value.sourceDigests);
});

test.skipIf(process.platform === 'win32')('a survey that runs out of time gets retry advice on every page', async t => {
  const { repository, run } = await scratch(t);
  const root = await repository('a', Object.fromEntries(Array.from({ length: 14 }, (_, i) => [`file-${i}.ts`, definition])));
  const survey = (request: unknown) => run(root, '--survey', JSON.stringify(request));
  const first = { directory: '', offset: 0, branches: false };
  const page = survey(first);
  assert.equal(page.status, 0, page.stderr);
  const second = { ...first, ...page.value.next };
  assert.equal(second.offset, 12);
  const exclude = join(root, '.git', 'info', 'exclude');
  await unlink(exclude);
  execFileSync('mkfifo', [exclude]);
  for (const request of [first, second]) {
    const { status, value } = survey(request);
    assert.equal(status, 1);
    assert.deepEqual(value, { state: 'unavailable', diagnostic: { cause: 'timeout', retryable: true, checkoutPath: root, query: request,
      recovery: `Git did not finish reading "${root}" in time, so the request was not checked. ` +
        'Retry the query once other Git work in the checkout has finished.' } });
  }
  await unlink(exclude);
  assert.equal(survey(second).status, 0, 'The same page answers once Git does.');
  // A failure that is not a timeout keeps its own advice.
  await writeFile(join(root, '.git', 'index'), 'invalid Git index');
  assert.doesNotMatch(survey(first).value.diagnostic.recovery, /in time/);
});

test('tests of a function in a dense test file are exactly the ones that reach it', async t => {
  const { repository, run } = await scratch(t);
  // 2,000 tests. One in 100 calls greet directly, one in 100 through a helper, and the rest call something else.
  const reaches = (i: number) => i % 100 === 0 ? 'greet()' : i % 100 === 1 ? 'viaHelper()' : 'other()';
  const root = await repository('a', {
    'defs.ts': definition + 'export function other() { return 2; }\n',
    'defs.test.ts': 'import { greet, other } from "./defs";\nfunction viaHelper() { return greet(); }\n' +
      Array.from({ length: 2000 }, (_, i) => `export function case${i}() { return ${reaches(i)}; }`).join('\n') + '\n',
  });
  const { status, stderr, value } = run(root, '--project-code', JSON.stringify({ operation: 'tests', symbol: greet, limit: 200 }));
  assert.equal(status, 0, stderr);
  assert.deepEqual([value.coverage.filesIndexed, value.coverage.filesFailed], [2, 0]);
  assert.equal(value.coverage.limitations.includes(untracedTests), false);
  assert.equal(value.coverage.resultLimitReached, false);
  const [group] = value.symbolGroups;
  const name = new Map(value.nodes.map((node: ProjectCodeAnswer['nodes'][number]) => [node.id, node.name]));
  const expected = ['viaHelper', ...Array.from({ length: 2000 }, (_, i) => i).filter(i => i % 100 < 2).map(i => 'case' + i)];
  assert.deepEqual(group.tests.map((id: string) => name.get(id)).sort(), expected.sort());
});

test('tests that reach too much to trace are refused quickly and still name the symbol', async t => {
  const { repository, run } = await scratch(t);
  // Each of 8,000 tests also reaches every later one: 32 million in total, or about 14 GB if retained.
  // Eight files of 1,000 cases each keep every file inside the engine's per-file facts budget.
  const chain = Object.fromEntries(Array.from({ length: 8 }, (_, part) => {
    const first = part * 1000, end = first + 1000;
    const [next, from] = part < 7 ? [`case${end}`, `./part${part + 1}.test`] : ['greet', './defs'];
    return [`part${part}.test.ts`, `import { ${next} } from "${from}";\n` + Array.from({ length: 1000 }, (_, i) =>
      `export function case${first + i}() { return ${i < 999 ? `case${first + i + 1}` : next}(); }`).join('\n') + '\n'];
  }));
  const root = await repository('a', { 'defs.ts': definition, ...chain });
  const tests = (symbol: { name: string; filePath: string }) => run(root, '--project-code', JSON.stringify({ operation: 'tests', symbol }));
  const { status, stderr, value } = tests(greet);
  assert.equal(status, 0, stderr + JSON.stringify(value));
  assert.deepEqual([value.coverage.filesIndexed, value.coverage.filesFailed], [9, 0]);
  assert.equal(value.selection.state, 'matched');
  assert.deepEqual(value.nodes.map((node: ProjectCodeAnswer['nodes'][number]) => node.name), ['greet']);
  assert.deepEqual([value.edges, value.symbolGroups, value.coverage.resultLimitReached], [[], undefined, true]);
  assert.ok(value.coverage.limitations.includes(untracedTests));
  assert.deepEqual(value.sourceDigests.map((row: ProjectCodeAnswer['sourceDigests'][number]) => row.path), ['defs.ts']);

  assert.equal(tests({ name: 'absent', filePath: 'defs.ts' }).value.selection.state, 'not-found');
  const missing = tests({ name: 'greet', filePath: 'missing.ts' });
  assert.equal(missing.status, 1);
  assert.match(missing.value.diagnostic.recovery, /^Check that the requested path or symbol exists/);
});

test('a missing or broken code engine says how to get it, not to check the path or symbol', async t => {
  const { directory, repository, env } = await scratch(t);
  const root = await repository('a', { 'defs.ts': definition, 'caller.ts': caller });
  // The packed application and a source checkout keep the engine at the same relative path.
  const application = join(directory, 'application');
  const source = resolve(import.meta.dirname, '../../../..');
  const omit = new Set(['node_modules', 'test', 'dist'].map(name => join(source, 'plugin/t3', name)));
  await cp(join(source, 'plugin/t3'), join(application, 'plugin/t3'), { recursive: true, filter: file => !omit.has(file) });
  const effect = dirname(createRequire(import.meta.url).resolve('effect/package.json'));
  await mkdir(join(application, 'node_modules'));
  await symlink(effect, join(application, 'node_modules/effect'), 'junction');
  await stageContracts(join(application, 'plugin/t3'));
  await symlink(join(source, 'dashboard'), join(application, 'dashboard'), 'junction');
  const engine = join(application, 'bazel-bin/crates/tracedecay-engine-node');
  await mkdir(engine, { recursive: true });
  const run = (...args: string[]) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [join(application, 'plugin/t3/standalone.mjs'), root, ...args],
      { cwd: directory, env, encoding: 'utf8', timeout: 30_000 });
    assert.ok(stdout, stderr);
    return { status, value: JSON.parse(stdout) };
  };
  const survey = { directory: '', offset: 0, branches: false };
  const check = () => {
    for (const [option, request] of [['--project-code', callers], ['--project-code', { operation: 'status' }], ['--survey', survey]] as const) {
      const { status, value } = run(option, JSON.stringify(request));
      assert.equal(status, 1);
      assert.deepEqual(value, { state: 'unavailable', diagnostic: { checkoutPath: root, query: request,
        recovery: 'The code engine could not be loaded, so the request was not checked. If you installed TraceDecay, reinstall it on ' +
          'this machine. In a source checkout, run `bazel build //crates/tracedecay-engine-node:addon`, which writes ' +
          'bazel-bin/crates/tracedecay-engine-node/tracedecay_engine_node.node.' } });
    }
  };
  check();
  await writeFile(join(engine, 'tracedecay-engine-node.node'), 'misnamed');
  check();
  const addon = join(engine, 'tracedecay_engine_node.node');
  await writeFile(addon, 'not a native library');
  check();
  await rm(addon);
  await copyFile(nativeAddon, addon);
  assert.equal(run('--project-code', JSON.stringify(callers)).status, 0);
});

test('the CLI binds one repository: another repository\'s file is not found and its subdirectory is refused', async t => {
  const { directory, repository, run } = await scratch(t);
  const a = await repository('a', { 'defs.ts': definition, 'caller.ts': caller });
  const b = await repository('b', { 'lib/only-b.ts': 'export function onlyB() { return 2; }\n' });

  // Bound to A, B's path is unavailable and the diagnostic names A, the
  // request and a rerun step; B is never searched.
  const request = { operation: 'callers', symbol: { name: 'onlyB', filePath: 'lib/only-b.ts' } };
  const missing = run(a, '--project-code', JSON.stringify(request));
  assert.equal(missing.status, 1, missing.stderr);
  assert.deepEqual(missing.value, { state: 'unavailable', diagnostic: {
    cause: 'missing', retryable: false, checkoutPath: a, query: request,
    recovery: `Check that the requested path or symbol exists in "${a}", or run standalone.mjs with the checkout that contains it.`,
  } });
  // Without a path, B's symbol is simply not found in A.
  const unnamed = run(a, '--project-code', JSON.stringify({ operation: 'callers', symbol: { name: 'onlyB' } }));
  assert.equal(unnamed.status, 0, unnamed.stderr);
  assert.equal(unnamed.value.checkoutPath, a);
  assert.equal(unnamed.value.selection.state, 'not-found');
  assert.equal(JSON.stringify(unnamed.value).includes(b), false);

  // A path inside B names B's root and a rerun command instead of widening.
  const inside = join(b, 'lib');
  const refused = run(inside, '--project-code', JSON.stringify({ operation: 'status' }));
  assert.equal(refused.status, 1, refused.stderr);
  assert.deepEqual(refused.value, { state: 'invalid-input', diagnostic: {
    searched: inside, problem: 'inside-checkout', root: b,
    recovery: `Run standalone.mjs "${b}" with the same arguments; "${inside}" is inside that checkout.`,
  } });

  // A plain directory is not a checkout.
  const plain = join(directory, 'plain');
  await mkdir(plain);
  const notGit = run(plain, '--survey', JSON.stringify({ directory: '', offset: 0, branches: false }));
  assert.equal(notGit.status, 1, notGit.stderr);
  assert.equal(notGit.value.state, 'invalid-input');
  assert.equal(notGit.value.diagnostic.problem, 'not-git');
  assert.equal(notGit.value.diagnostic.searched, plain);

  // The same query bound to B succeeds there.
  const found = run(b, '--project-code', JSON.stringify({ operation: 'symbols', filePath: 'lib/only-b.ts' }));
  assert.equal(found.status, 0, found.stderr);
  assert.deepEqual(found.value.nodes.map((node: ProjectCodeAnswer['nodes'][number]) => node.name), ['onlyB']);
  assert.equal(await readFile(join(a, 'caller.ts'), 'utf8'), caller);
});

test('SIGINT during a code query closes the reader and exits 130 with a cancelled state', async t => {
  const { repository } = await scratch(t);
  const root = await repository('a', Object.fromEntries(Array.from({ length: 1500 }, (_, index) =>
    [`src/file${index}.ts`, `export function f${index}() { return f${(index + 1) % 1500}(); }\n`])));
  const child = spawn(process.execPath, [
    '--import', new URL('../standaloneQuerySignal.mjs', import.meta.url).href,
    cli, root, '--project-code', JSON.stringify({ operation: 'callers', symbol: { name: 'f1', filePath: 'src/file1.ts' } }),
  ], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  const exited = once(child, 'exit');
  let stdout = '';
  assert.ok(child.stdout);
  child.stdout.on('data', chunk => { stdout += chunk; });
  const [stage] = await Promise.race([once(child, 'message'), exited]);
  assert.equal(stage, 'indexing', 'the CLI started native indexing before interruption');
  child.kill('SIGINT');
  const [code, signal] = await exited;
  assert.equal(signal, null, 'the CLI handles SIGINT instead of dying from it');
  // A run that finished before the signal is a valid success; otherwise it is cancelled.
  if (code === 0) assert.equal(JSON.parse(stdout).operation, 'callers');
  else {
    assert.equal(code, 130);
    assert.deepEqual(JSON.parse(stdout), { state: 'cancelled' });
  }
});
