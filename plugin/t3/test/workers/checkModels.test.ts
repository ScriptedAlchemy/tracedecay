import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { test, type TestContext } from '@rstest/core';

const runner = join(import.meta.dirname, '../../tla/checkModels.mjs');
const rule = 'export const next = (n: number) => (n < 3 ? n + 1 : n);\n';
const model = `import { next } from './rule.ts';
let n = 0;
export const step = () => { n = next(n); };
export const bounded = () => n <= 3;
`;
const fault = { name: 'the guard is one late', file: 'rule.ts', find: 'n < 3', replace: 'n < 4', breaks: 'bounded' };
const faults = (...list: typeof fault[]) => `export default ${JSON.stringify(list)};\n`;

/** Hands `check` a directory holding these files, and says whether it left them alone. */
async function run<T>(t: TestContext, files: Record<string, string>, check: (directory: string) => T) {
  const directory = await mkdtemp(join(tmpdir(), 'check-models-'));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) await writeFile(join(directory, name), text);
  const result = await check(directory);
  for (const [name, text] of Object.entries(files)) assert.equal(await readFile(join(directory, name), 'utf8'), text, name);
  return result;
}

const command = (directory: string) => spawnSync(process.execPath, [runner, directory], { encoding: 'utf8' });

// Loading the checker takes most of a run, so the refusals share one.
const { checkModels, createChecker } = await import(/* webpackIgnore: true */ pathToFileURL(runner).href);
const checker = createChecker();
async function verdict(directory: string) {
  const lines: string[] = [];
  const passed = await checkModels([directory], [checker], (line: string) => lines.push(line));
  return { passed, output: lines.join('\n') };
}

test('a fault in an imported file is caught without changing that file', async t => {
  const result = await run(t, { 'rule.ts': rule, 'count.tla.ts': model, 'count.faults.mjs': faults(fault) }, command);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /count\.tla\.ts: 4 states, 1\/1 faults caught/);
});

test('a failing model reports the counterexample with arguments and state changes', async t => {
  const result = await run(t, {
    'count.tla.ts': `let n = 0;
let limit = 3;
export function advance(by: 2) { n += by; }
export const bounded = () => n <= limit;`,
    'count.faults.mjs': faults(fault),
  }, verdict);
  assert.equal(result.passed, false);
  assert.match(result.output, /invariant-violation: bounded/);
  assert.match(result.output, /0\. initial .*n=0/);
  assert.match(result.output, /1\. advance\(2\) +n=2\n +2\. advance\(2\) +n=4/);
  assert.equal(result.output.match(/limit=3/g)?.length, 1);
});

test('the command exits with 1 when a model is refused', async t => {
  const result = await run(t, { 'rule.ts': rule, 'count.tla.ts': model }, command);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /has no faults file count\.faults\.mjs/);
});

const refused: Record<string, [Record<string, string>, RegExp]> = {
  'a model without a faults file': [{}, /has no faults file count\.faults\.mjs/],
  'an empty faults file': [{ 'count.faults.mjs': faults() }, /lists no faults/],
  'a fault that no rule catches': [
    { 'count.faults.mjs': faults({ ...fault, replace: 'n < 2' }) }, /not caught, bounded still holds/],
  'a fault that breaks another rule': [
    { 'count.faults.mjs': faults({ ...fault, breaks: 'another' }) }, /expected another to fail, got invariant-violation bounded/],
  'text to replace that is absent': [
    { 'count.faults.mjs': faults({ ...fault, find: 'n < 9' }) }, /`find` occurs 0 times in rule\.ts/],
  'text to replace that occurs twice': [
    { 'count.faults.mjs': faults({ ...fault, find: 'number' }), 'rule.ts': `${rule}// number\n` }, /occurs 2 times/],
  'a fault in a file the model does not import': [
    { 'count.faults.mjs': faults({ ...fault, file: 'other.ts' }), 'other.ts': rule }, /neither the model nor a file it imports/],
  'a model whose actions change nothing': [
    { 'count.faults.mjs': faults(fault), 'rule.ts': 'export const next = (n: number) => n;\n' }, /explores only 1 state/],
  'a model that only has its starting states': [
    { 'count.faults.mjs': faults(fault), 'count.tla.ts': model.replace('let n = 0;', 'let n: 0 | 1 | 2;'),
      'rule.ts': 'export const next = (n: number) => n;\n' }, /explores only 3 state\(s\) at depth 1/],
  'a faults file without its model': [
    { 'count.faults.mjs': faults(fault), 'gone.faults.mjs': faults(fault) }, /gone\.faults\.mjs: no model has this name/],
};

for (const [name, [changed, message]] of Object.entries(refused)) {
  test(`the run fails for ${name}`, async t => {
    const result = await run(t, { 'rule.ts': rule, 'count.tla.ts': model, ...changed }, verdict);
    assert.equal(result.passed, false, result.output);
    assert.match(result.output, message);
  });
}

test('an unsettled faults module fails its model and the next model still runs', async t => {
  const result = await run(t, {
    'rule.ts': rule,
    'blocked.tla.ts': model,
    'blocked.faults.mjs': 'await new Promise(() => {});',
    'count.tla.ts': model,
    'count.faults.mjs': faults(fault),
  }, verdict);
  assert.equal(result.passed, false, result.output);
  assert.match(result.output, /blocked\.tla\.ts:[\s\S]*checker stopped/);
  assert.match(result.output, /count\.tla\.ts: 4 states, 1\/1 faults caught/);
});
