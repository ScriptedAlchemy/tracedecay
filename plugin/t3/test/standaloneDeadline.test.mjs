import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

// The standalone code CLI shares one deadline across opening, indexing and
// answering, and reports expiry as a typed state.
const cli = resolve(import.meta.dirname, '../standalone.mjs');
const query = JSON.stringify({ operation: 'symbols', filePath: 'src/defs.ts' });

async function checkout(t) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'td-standalone-deadline-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: directory,
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const root = join(directory, 'repo');
  execFileSync('git', ['init', '-q', root], { env });
  await mkdir(join(root, 'src'));
  for (let index = 0; index < 40; index++)
    await writeFile(join(root, `src/file${index}.ts`), `export function f${index}() { return ${index}; }\n`);
  await writeFile(join(root, 'src/defs.ts'), 'export function greet() { return 1; }\n');
  const run = (...args) => {
    const result = spawnSync(process.execPath, [cli, root, ...args], { env, encoding: 'utf8', timeout: 30_000 });
    assert.ifError(result.error);
    return result;
  };
  return { run };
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
  assert.deepEqual(JSON.parse(stdout).nodes.map(node => node.name), ['greet']);
  const survey = run('--survey', JSON.stringify({ directory: 'src', offset: 0, branches: false }), '--deadline-ms', '60000');
  assert.equal(survey.status, 0, survey.stderr);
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
  const impact = run('src/defs.ts', '--deadline-ms', '1000');
  assert.notEqual(impact.status, 0);
  assert.equal(impact.stdout, '');
  assert.match(impact.stderr, /Usage: --deadline-ms applies to --project-code, --source, --source-range, --survey, --automation, --mcp, --lsp/);
});
