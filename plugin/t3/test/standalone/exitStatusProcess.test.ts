// Process-level contract tests for src/core/exitStatus.ts.
//
// The unit suite (exitStatus.test.ts) drives runCli with in-memory streams
// and a fake signal source. These tests spawn the real fixture entry point,
// which ends in `process.exit(await runCli(...))`, and verify actual exit
// codes, raw stdout/stderr bytes, signal semantics and finalizer markers.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from '@rstest/core';

const pluginRoot = fileURLToPath(new URL('../..', import.meta.url));
const fixture = join(pluginRoot, 'test', 'fixtures', 'exitStatusCli.mjs');
const node = process.execPath;

// Marker files are zero-byte coordination points. The task environment keeps
// all scratch on the large audit volume via TMPDIR; fall back to the OS temp
// directory only when the harness has not exported one.
const scratchBase = process.env.TMPDIR || tmpdir();

const TEST_TIMEOUT_MS = 15_000;
const EXIT_BOUND_MS = 12_000;
const MARKER_TIMEOUT_MS = 10_000;

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function waitForMarker(file: string) {
  const deadline = Date.now() + MARKER_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (existsSync(file)) return file;
    await sleep(25);
  }
  throw new Error(`timed out waiting for marker ${file}`);
}

function jsonLines(text: string) {
  return text.split('\n').filter(line => line.length > 0).map((line): unknown => JSON.parse(line));
}

type ExitResult = { code: number | null; signal: NodeJS.Signals | null };

// Spawns the fixture for one case and owns its cleanup. Every child is killed
// (SIGKILL) and its marker directory removed when the test finishes, including
// on assertion failure.
function spawnCase(t: TestContext, mode: string, { marker = false, destroyStdout = false, stallStdout = false } = {}) {
  const dir = marker ? mkdtempSync(join(scratchBase, 'exit-status-')) : undefined;
  const args = [fixture, mode];
  if (dir) args.push(dir);
  const child = spawn(node, args, { cwd: pluginRoot, stdio: ['ignore', 'pipe', 'pipe'] });

  let stdout = '';
  let stderr = '';
  if (!stallStdout) child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr?.on('data', chunk => { stderr += chunk; });
  child.on('error', error => { stderr += `\nspawn error: ${error.message}\n`; });

  if (destroyStdout) {
    // Close the parent's read end before the child can write its flood, so the
    // child's first large write observes a broken pipe.
    child.stdout?.destroy();
  }

  let exitSettled = false;
  const exit = new Promise<ExitResult>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`fixture ${mode} did not exit within ${EXIT_BOUND_MS}ms`));
    }, EXIT_BOUND_MS);
    timer.unref?.();
    child.once('exit', (code, signal) => {
      if (exitSettled) return;
      exitSettled = true;
      clearTimeout(timer);
      resolve({ code, signal });
    });
    child.once('error', error => {
      if (exitSettled) return;
      exitSettled = true;
      clearTimeout(timer);
      reject(error);
    });
  });

  t.onTestFinished(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const markerFile = (name: string) => {
    assert.ok(dir, `fixture ${mode} has no marker directory`);
    return join(dir, name);
  };
  return {
    child,
    exit,
    markerFile,
    stdout: () => stdout,
    stderr: () => stderr,
    waitForMarker: (name: string) => waitForMarker(markerFile(name)),
  };
}

function assertExitedByCode(result: ExitResult, expectedCode: number) {
  assert.equal(result.signal, null, `child was killed by signal ${result.signal}`);
  assert.equal(typeof result.code, 'number', 'child has no exit code');
  assert.equal(result.code, expectedCode);
}

test('success exits 0 with exactly one JSON result line and empty stderr', { timeout: TEST_TIMEOUT_MS }, async t => {
  const run = spawnCase(t, 'success');
  const result = await run.exit;
  assertExitedByCode(result, 0);
  assert.equal(run.stdout(), `${JSON.stringify({ ok: true, n: 1 })}\n`);
  assert.deepEqual(jsonLines(run.stdout()), [{ ok: true, n: 1 }]);
  assert.equal(run.stderr(), '');
});

test('a typed storage failure exits 1 with the reason as state', { timeout: TEST_TIMEOUT_MS }, async t => {
  const run = spawnCase(t, 'typed');
  const result = await run.exit;
  assertExitedByCode(result, 1);
  assert.equal(run.stdout(), '{"state":"conflict"}\n');
  assert.deepEqual(jsonLines(run.stdout()), [{ state: 'conflict' }]);
  assert.equal(run.stderr(), '');
});

test('a deadline failure exits 1 with the four deadline fields', { timeout: TEST_TIMEOUT_MS }, async t => {
  const run = spawnCase(t, 'deadline');
  const result = await run.exit;
  assertExitedByCode(result, 1);
  assert.equal(run.stdout(), '{"state":"deadline-exceeded","stage":"index","budgetMs":50,"elapsedMs":75}\n');
  assert.deepEqual(jsonLines(run.stdout()), [{
    state: 'deadline-exceeded',
    stage: 'index',
    budgetMs: 50,
    elapsedMs: 75,
  }]);
});

test('a usage error exits 2, writes the message to stderr and nothing to stdout', { timeout: TEST_TIMEOUT_MS }, async t => {
  const run = spawnCase(t, 'usage');
  const result = await run.exit;
  assertExitedByCode(result, 2);
  assert.equal(run.stdout(), '');
  assert.match(run.stderr(), /Usage: exitStatusCli <mode>/);
});

test('a defect exits 70 with the internal-error line; stack stays on stderr', { timeout: TEST_TIMEOUT_MS }, async t => {
  const run = spawnCase(t, 'defect');
  const result = await run.exit;
  assertExitedByCode(result, 70);
  assert.equal(run.stdout(), '{"state":"internal-error"}\n');
  assert.match(run.stderr(), /boom/);
  assert.match(run.stderr(), /\n\s+at /);
  assert.doesNotMatch(run.stdout(), /boom/);
});

test('SIGINT during the slow finalizer path exits 130 after the finalizer runs', { timeout: TEST_TIMEOUT_MS }, async t => {
  const run = spawnCase(t, 'slow', { marker: true });
  await run.waitForMarker('acquired');
  run.child.kill('SIGINT');
  const result = await run.exit;
  assertExitedByCode(result, 130);
  assert.equal(run.stdout(), '{"state":"cancelled"}\n');
  assert.deepEqual(jsonLines(run.stdout()), [{ state: 'cancelled' }]);
  // The release marker is written before runCli reports and process.exit runs.
  assert.ok(existsSync(run.markerFile('released')), 'release finalizer must complete before exit');
  assert.equal(run.stderr(), '');
});

test('SIGTERM during the slow finalizer path exits 143 after the finalizer runs', { timeout: TEST_TIMEOUT_MS }, async t => {
  const run = spawnCase(t, 'slow', { marker: true });
  await run.waitForMarker('acquired');
  run.child.kill('SIGTERM');
  const result = await run.exit;
  assertExitedByCode(result, 143);
  assert.equal(run.stdout(), '{"state":"cancelled"}\n');
  assert.deepEqual(jsonLines(run.stdout()), [{ state: 'cancelled' }]);
  assert.ok(existsSync(run.markerFile('released')), 'release finalizer must complete before exit');
  assert.equal(run.stderr(), '');
});

test('a second SIGINT while a finalizer is stuck exits immediately with one cancelled line', { timeout: TEST_TIMEOUT_MS }, async t => {
  const run = spawnCase(t, 'stuck', { marker: true });
  await run.waitForMarker('acquired');
  run.child.kill('SIGINT');
  await run.waitForMarker('releasing');

  const started = Date.now();
  run.child.kill('SIGINT');
  const result = await run.exit;
  const elapsedMs = Date.now() - started;

  assertExitedByCode(result, 130);
  assert.ok(elapsedMs < 10_000, `double-SIGINT exit took ${elapsedMs}ms, expected under 10s`);
  assert.equal(run.stdout(), '{"state":"cancelled"}\n');
  assert.equal(jsonLines(run.stdout()).length, 1);
  assert.deepEqual(jsonLines(run.stdout()), [{ state: 'cancelled' }]);
  assert.ok(!existsSync(run.markerFile('released')), 'the stuck finalizer must not finish');
});

test('a closed stdout pipe on a flood result exits 0 quietly', { timeout: TEST_TIMEOUT_MS }, async t => {
  const run = spawnCase(t, 'flood', { destroyStdout: true });
  const result = await run.exit;
  assertExitedByCode(result, 0);
  assert.equal(run.stderr(), '', `stderr was: ${run.stderr()}`);
});

test('a flood result reaches an open stdout completely before the process exits', { timeout: TEST_TIMEOUT_MS }, async t => {
  const run = spawnCase(t, 'flood');
  const result = await run.exit;
  assertExitedByCode(result, 0);
  assert.equal(run.stdout(), `${JSON.stringify({ payload: 'x'.repeat(1024 * 1024) })}\n`);
  assert.equal(run.stderr(), '');
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  if (process.platform === 'win32') continue;
  test(`${signal} terminates the CLI while stdout is stalled`, { timeout: TEST_TIMEOUT_MS }, async t => {
    const run = spawnCase(t, 'flood', { stallStdout: true });
    // The first readable bytes prove reporting has begun. Leave them in the
    // pipe so the result cannot finish writing.
    await Promise.race([
      once(run.child.stdout, 'readable'),
      run.exit.then(result => assert.fail(`the CLI exited before reporting: ${JSON.stringify(result)}`)),
    ]);
    assert.equal(run.child.kill(signal), true);
    await assert.doesNotReject(run.exit);
    assert.deepEqual(await run.exit, { code: null, signal });
  });
}
