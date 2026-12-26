import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from '@rstest/core';
import { describeOperations } from '../../src/core/cliOperations.ts';

// Caller-level checks for the standalone source operations that replace the
// retired Rust find_exact_symbol and source_body routes, and for discovery.
const cli = resolve(import.meta.dirname, '../../standalone.mjs');
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const declaration = 'export function greet(name: string) {\n  return `hello ${name}`;\n}\n';
const defs = `// Greeting helpers.\n${declaration}`;
const other = 'export function greet() { return 0; }\n';

async function checkout(t: TestContext) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'td-standalone-source-')));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: directory,
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const root = join(directory, 'repo');
  execFileSync('git', ['init', '-q', root], { env });
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src/defs.ts'), defs);
  await writeFile(join(root, 'src/other.ts'), other);
  await writeFile(join(root, '.gitignore'), 'secret.ts\n');
  await writeFile(join(root, 'secret.ts'), 'export const token = 1;\n');
  const run = (...args: string[]) => {
    const result = spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8', timeout: 30_000 });
    assert.ifError(result.error);
    return { status: result.status, stderr: result.stderr, stdout: result.stdout,
      value: result.stdout && !args.includes('--help') ? JSON.parse(result.stdout) : undefined };
  };
  return { root, run };
}

test('--source returns the exact declaration and refuses an ambiguous name until a file is named', async t => {
  const { root, run } = await checkout(t);
  const ambiguous = run(root, '--source', JSON.stringify({ symbol: { name: 'greet' } }));
  assert.equal(ambiguous.status, 0, ambiguous.stderr);
  assert.equal(ambiguous.value.state, 'ambiguous');
  assert.deepEqual(ambiguous.value.candidates.map((row: { path: string }) => row.path).sort(), ['src/defs.ts', 'src/other.ts']);

  const found = run(root, '--source', JSON.stringify({ symbol: { name: 'greet', filePath: 'src/defs.ts' } }));
  assert.equal(found.status, 0, found.stderr);
  assert.equal(found.value.state, 'source');
  assert.equal(found.value.text, declaration);
  assert.equal(found.value.digest, sha256(defs));
  assert.deepEqual([found.value.startLine, found.value.endLine], [2, 4]);

  const missing = run(root, '--source', JSON.stringify({ symbol: { name: 'absent' } }));
  assert.equal(missing.status, 0, missing.stderr);
  assert.deepEqual(missing.value, { state: 'not-found', checkoutPath: root });

  const escape = run(root, '--source', JSON.stringify({ symbol: { name: 'greet', filePath: '../repo/src/defs.ts' } }));
  assert.equal(escape.status, 1, escape.stderr);
  assert.equal(escape.value.state, 'invalid-input');
});

test('--source-range reads tracked lines and refuses ignored files and out-of-range windows', async t => {
  const { root, run } = await checkout(t);
  const range = run(root, '--source-range', JSON.stringify({ path: 'src/defs.ts', startLine: 2, endLine: 3 }));
  assert.equal(range.status, 0, range.stderr);
  assert.equal(range.value.text, 'export function greet(name: string) {\n  return `hello ${name}`;\n');
  assert.equal(range.value.totalLines, 4);
  assert.equal(range.value.digest, sha256(defs));

  const extra = run(root, '--source-range', JSON.stringify({
    path: 'src/defs.ts', startLine: 2, endLine: 3, checkoutPath: 'another-checkout',
  }));
  assert.equal(extra.status, 1, extra.stderr);
  assert.deepEqual(extra.value, { state: 'invalid-input' });

  const ignored = run(root, '--source-range', JSON.stringify({ path: 'secret.ts', startLine: 1, endLine: 1 }));
  assert.equal(ignored.status, 1, ignored.stderr);
  assert.deepEqual(ignored.value, { state: 'invalid-input', policy: 'ignored' });
  const internal = run(root, '--source-range', JSON.stringify({ path: '.git/config', startLine: 1, endLine: 1 }));
  assert.equal(internal.status, 1, internal.stderr);
  assert.equal(internal.value.state, 'invalid-input');

  const beyond = run(root, '--source-range', JSON.stringify({ path: 'src/defs.ts', startLine: 40, endLine: 41 }));
  assert.equal(beyond.status, 1, beyond.stderr);
  assert.deepEqual(beyond.value, { state: 'out-of-range', totalLines: 4 });
});

test('--list-operations and --help describe only operations the CLI serves', async t => {
  const { root, run } = await checkout(t);
  const listed = run('--list-operations');
  const operations: ReturnType<typeof describeOperations> = listed.value;
  assert.equal(listed.status, 0, listed.stderr);
  assert.deepEqual(listed.value, JSON.parse(JSON.stringify(describeOperations())));
  const help = run('--help');
  assert.equal(help.status, 0, help.stderr);
  for (const { flag } of operations.operations) {
    if (flag) assert.ok(help.stdout.includes(flag), flag);
  }

  // Exercise each one-shot code flag. Server and scheduler calls have
  // separate protocol and store fixtures.
  const samples = {
    '--project-code': { operation: 'status' },
    '--source': { symbol: { name: 'greet', filePath: 'src/other.ts' } },
    '--source-range': { path: 'src/other.ts', startLine: 1, endLine: 1 },
    '--survey': { directory: '', offset: 0, branches: false },
  };
  const deadline = operations.options.find(({ name }) => name === 'deadline-ms');
  assert.ok(deadline && deadline.appliesTo !== 'all');
  const codeFlags = deadline.appliesTo.map(name => {
    const operation = operations.operations.find(operation => operation.name === name);
    assert.ok(operation);
    return operation.flag;
  });
  assert.deepEqual(codeFlags.sort(), [null, ...Object.keys(samples), '--automation', '--mcp', '--dashboard', '--lsp'].sort());
  const positional = run(root, 'src/defs.ts', 'greet', '--deadline-ms', '60000');
  assert.equal(positional.status, 0, positional.stderr);
  assert.equal(positional.value.analysis.state, 'ready');
  for (const [flag, input] of Object.entries(samples)) {
    const result = run(root, flag, JSON.stringify(input), '--deadline-ms', '60000');
    assert.equal(result.status, 0, `${flag}: ${result.stdout}${result.stderr}`);
  }
});
