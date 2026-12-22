import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import * as Effect from 'effect/Effect';
import { readFileBytes } from '../src/core/evidenceFreshness.ts';
import { openStandaloneQueries } from '../standalone.mjs';

// Caller-level checks for the standalone code reader: the CLI and the scoped
// API bind one named Git root and withhold answers whose cited files changed.
const cli = resolve(import.meta.dirname, '../standalone.mjs');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const definition = 'export function greet() { return 1; }\n';
const caller = 'import { greet } from "./defs";\nexport function start() { return greet(); }\n';
const greet = { name: 'greet', filePath: 'defs.ts' };
const callers = { operation: 'callers', symbol: greet };
const impact = { operation: 'impact', symbol: greet, depth: 3 };

async function scratch(t) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'td-standalone-evidence-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const home = join(directory, 'home');
  await mkdir(home);
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home,
    XDG_CONFIG_HOME: home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const repository = async (name, files) => {
    const root = join(directory, name);
    execFileSync('git', ['init', '-q', root], { env });
    for (const [path, text] of Object.entries(files)) {
      await mkdir(join(root, path, '..'), { recursive: true });
      await writeFile(join(root, path), text);
    }
    return root;
  };
  const run = (...args) => {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd: directory, env, encoding: 'utf8', timeout: 30_000 });
    assert.ifError(result.error);
    return { status: result.status, stderr: result.stderr, value: result.stdout ? JSON.parse(result.stdout) : undefined };
  };
  return { directory, repository, run };
}

// Simulates a save that lands after the native read but before the answer
// reaches the caller: the first read of `path` applies `change` first.
function saveDuringAnswer(root, path, change) {
  let applied = false;
  return absolutePath => Effect.gen(function* () {
    if (!applied && absolutePath === join(root, path)) {
      applied = true;
      yield* Effect.promise(() => change(join(root, path)));
    }
    return yield* readFileBytes(absolutePath);
  });
}

const query = (root, input, readSource) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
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
  assert.deepEqual(value.nodes.map(node => node.name).sort(), ['greet', 'start']);
  assert.deepEqual(value.sourceDigests.find(row => row.path === 'caller.ts'),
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
  assert.deepEqual(next.sourceDigests.map(row => row.path), ['defs.ts']);
});

test('failed Git reads suggest retrying freshness and status in the same checkout', async t => {
  const { repository } = await scratch(t);
  const root = await repository('a', { 'defs.ts': definition, 'caller.ts': caller });
  const index = join(root, '.git', 'index');
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const reader = yield* openStandaloneQueries({ root });
    const before = yield* reader.projectCode(callers);
    yield* Effect.promise(() => writeFile(index, 'invalid Git index'));
    for (const operation of ['freshness', 'status']) {
      const error = yield* Effect.flip(reader.projectCode({ operation }));
      assert.equal(error.reason, 'unavailable');
      assert.deepEqual(error.diagnostic, {
        checkoutPath: root, query: { operation },
        recovery: `Retry the ${operation} query in ${JSON.stringify(root)}. If it fails again, verify that Git can read the checkout.`,
      });
    }
    yield* Effect.promise(() => unlink(index));
    assert.deepEqual((yield* reader.projectCode({ operation: 'freshness' })).index, before.index);
    assert.deepEqual(yield* reader.projectCode(callers), before);
  })));
});

test('a Git timeout gets retry advice instead of path or symbol advice', { skip: process.platform === 'win32' }, async t => {
  const { repository, run } = await scratch(t);
  const root = await repository('a', { 'defs.ts': definition, 'caller.ts': caller });
  const missing = { operation: 'callers', symbol: { name: 'greet', filePath: 'missing.ts' } };
  const pathAdvice = `Check that the requested path or symbol exists in "${root}", or run standalone.mjs with the checkout that contains it.`;
  const timeoutAdvice = `Git did not finish reading "${root}" in time, so the request was not checked. ` +
    'Retry the query once other Git work in the checkout has finished.';
  const query = request => run(root, '--project-code', JSON.stringify(request));

  // Controls: an existing symbol answers and a missing path keeps its advice.
  const current = query(callers);
  assert.equal(current.status, 0, current.stderr);
  assert.deepEqual(current.value.nodes.map(node => node.name).sort(), ['greet', 'start']);
  const absent = query(missing);
  assert.equal(absent.status, 1, absent.stderr);
  assert.deepEqual(absent.value.diagnostic, { checkoutPath: root, query: missing, recovery: pathAdvice });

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
      checkoutPath: root, query: request, recovery: timeoutAdvice,
    } });
    assert.ok(performance.now() - started >= 5000, 'the answer waited for the Git deadline');
  }
  await unlink(exclude);
  const recovered = query(callers);
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.deepEqual(recovered.value.sourceDigests, current.value.sourceDigests);
});

test('tests in a sample too dense to trace names the symbol and says no test was looked for', async t => {
  const { repository, run } = await scratch(t);
  // Every declaration in a test file is a possible test. 520 of them times 521 symbols passes the engine's limit of 262,144.
  const dense = 'import { greet } from "./defs";\n' +
    Array.from({ length: 520 }, (_, i) => `export function case${i}() { return greet(); }`).join('\n') + '\n';
  const root = await repository('a', { 'defs.ts': definition, 'defs.test.ts': dense });
  const tests = symbol => run(root, '--project-code', JSON.stringify({ operation: 'tests', symbol }));
  const { status, stderr, value } = tests(greet);
  assert.equal(status, 0, stderr + JSON.stringify(value));
  assert.equal(value.operation, 'tests');
  assert.equal(value.selection.state, 'matched');
  assert.deepEqual(value.nodes.map(node => node.name), ['greet']);
  assert.deepEqual(value.edges, []);
  assert.equal(value.coverage.resultLimitReached, true);
  assert.ok(value.coverage.limitations.includes(
    'Tests were not looked up. The files read for this query declare too much in test files to trace. ' +
    'This does not mean the symbol has no tests. Use callers or impact for this symbol, or search the test files by name.'));
  assert.deepEqual(value.sourceDigests.map(row => row.path), ['defs.ts']);

  const absent = tests({ name: 'absent', filePath: 'defs.ts' });
  assert.equal(absent.value.selection.state, 'not-found');
  const missing = tests({ name: 'greet', filePath: 'missing.ts' });
  assert.equal(missing.status, 1);
  assert.match(missing.value.diagnostic.recovery, /^Check that the requested path or symbol exists/);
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
    checkoutPath: a, query: request,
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
  assert.deepEqual(found.value.nodes.map(node => node.name), ['onlyB']);
  assert.equal(await readFile(join(a, 'caller.ts'), 'utf8'), caller);
});

test('SIGINT during a code query closes the reader and exits 130 with a cancelled state', async t => {
  const { repository } = await scratch(t);
  const root = await repository('a', Object.fromEntries(Array.from({ length: 1500 }, (_, index) =>
    [`src/file${index}.ts`, `export function f${index}() { return f${(index + 1) % 1500}(); }\n`])));
  const child = spawn(process.execPath, [
    '--import', new URL('./standaloneQuerySignal.mjs', import.meta.url).href,
    cli, root, '--project-code', JSON.stringify({ operation: 'status' }),
  ], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  const exited = once(child, 'exit');
  let stdout = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  const [stage] = await Promise.race([once(child, 'message'), exited]);
  assert.equal(stage, 'indexing', 'the CLI started native indexing before interruption');
  child.kill('SIGINT');
  const [code, signal] = await exited;
  assert.equal(signal, null, 'the CLI handles SIGINT instead of dying from it');
  // A run that finished before the signal is a valid success; otherwise it is cancelled.
  if (code === 0) assert.equal(JSON.parse(stdout).operation, 'status');
  else {
    assert.equal(code, 130);
    assert.deepEqual(JSON.parse(stdout), { state: 'cancelled' });
  }
});
