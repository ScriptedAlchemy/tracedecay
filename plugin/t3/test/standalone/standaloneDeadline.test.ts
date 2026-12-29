import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from '@rstest/core';

// The standalone code CLI shares one deadline across opening, indexing and
// answering, and reports expiry as a typed state.
const cli = resolve(import.meta.dirname, '../../standalone.mjs');
const query = JSON.stringify({ operation: 'symbols', filePath: 'src/defs.ts' });

async function checkout(t: TestContext) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'td-standalone-deadline-')));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: directory,
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const root = join(directory, 'repo');
  execFileSync('git', ['init', '-q', root], { env });
  await mkdir(join(root, 'src'));
  for (let index = 0; index < 40; index++)
    await writeFile(join(root, `src/file${index}.ts`), `export function f${index}() { return ${index}; }\n`);
  await writeFile(join(root, 'src/defs.ts'), 'export function greet() { return 1; }\n');
  const run = (...args: string[]) => {
    const result = spawnSync(process.execPath, [cli, root, ...args], { env, encoding: 'utf8', timeout: 30_000 });
    assert.ifError(result.error);
    return result;
  };
  return { run, history: join(directory, 'history.sqlite') };
}

test('an expired budget returns deadline-exceeded and exits 1', async t => {
  const { run } = await checkout(t);
  const { status, stdout, stderr } = run('--project-code', query, '--deadline-ms', '1');
  assert.equal(status, 1, stderr);
  const value = JSON.parse(stdout);
  assert.equal(value.state, 'deadline-exceeded');
  assert.equal(value.stage, 'project-code');
  assert.equal(value.budgetMs, 1);
  assert.ok(Number.isInteger(value.elapsedMs) && value.elapsedMs >= 1);
  assert.equal(stderr, '');
});

test('an ample budget answers the same query', async t => {
  const { run } = await checkout(t);
  const { status, stdout, stderr } = run('--project-code', query, '--deadline-ms', '60000');
  assert.equal(status, 0, stderr);
  const { nodes }: { nodes: { name: string }[] } = JSON.parse(stdout);
  assert.deepEqual(nodes.map(node => node.name), ['greet']);
  const survey = run('--survey', JSON.stringify({ directory: 'src', offset: 0, branches: false }), '--deadline-ms', '60000');
  assert.equal(survey.status, 0, survey.stderr);
});

test('an expired impact read cannot publish a decision and a later reader can save it', async t => {
  const { run, history } = await checkout(t);
  const args = ['src/defs.ts', 'greet', '--history', history, '--remember', 'Keep the greeting'];
  const expired = run(...args, '--deadline-ms', '1');
  assert.equal(expired.status, 1, expired.stderr);
  assert.partialDeepStrictEqual(JSON.parse(expired.stdout), {
    state: 'deadline-exceeded', stage: 'file-impact', budgetMs: 1,
  });
  const retry = run(...args, '--deadline-ms', '60000');
  assert.equal(retry.status, 0, retry.stderr);
  const impact: { analysis: { state: string }; projectRevision: number; decisions: { note: string }[] } = JSON.parse(retry.stdout);
  assert.equal(impact.analysis.state, 'ready');
  assert.equal(impact.projectRevision, 1);
  assert.deepEqual(impact.decisions.map(item => item.note), ['Keep the greeting']);
});

test('a malformed budget or a budget on another command is a usage error', async t => {
  const { run } = await checkout(t);
  for (const value of ['0', '600001', '1.5', 'soon', '-5'])
    for (const flag of ['--project-code', '--survey']) {
      const input = flag === '--survey' ? JSON.stringify({ directory: '', offset: 0, branches: false }) : query;
      const result = run(flag, input, `--deadline-ms=${value}`);
      assert.equal(result.status, 2);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, /Usage: --deadline-ms takes an integer from 1 to 600000/);
    }
  const conversation = run('--conversation', '--history', 'private.sqlite', '--deadline-ms', '1000');
  assert.equal(conversation.status, 2);
  assert.equal(conversation.stdout, '');
  assert.match(conversation.stderr, /Usage: tracedecay <checkout> --history <file> --conversation/);
});
