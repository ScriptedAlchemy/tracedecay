import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { test, type TestContext } from '@rstest/core';

const runner = join(import.meta.dirname, '../../tla/checkModels.mjs');
const rule = 'export const next = (n: number) => (n < 3 ? n + 1 : n);\n';
const model = `import { next } from './src/rule.ts';
let n = 0;
export const step = () => { n = next(n); };
export const bounded = () => n <= 3;
`;
const fault = { name: 'the guard is one late', file: 'src/rule.ts', find: 'n < 3', replace: 'n < 4', breaks: 'bounded' };
const modelFault = { name: 'the limit is one less', file: 'count.tla.ts', find: 'n <= 3', replace: 'n <= 2' };
const faults = (...list: (typeof fault & { outside?: string; provenBy?: string })[]) => `export default ${JSON.stringify(list)};\n`;

/** Hands `check` a directory holding these files, and says whether it left them alone. */
async function run<T>(t: TestContext, files: Record<string, string>, check: (directory: string) => T) {
  const directory = await mkdtemp(join(tmpdir(), 'check-models-'));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    await mkdir(dirname(join(directory, name)), { recursive: true });
    await writeFile(join(directory, name), text);
  }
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
  const result = await run(t, { 'src/rule.ts': rule, 'count.tla.ts': model, 'count.faults.mjs': faults(fault) }, command);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /count\.tla\.ts: 4 states, 1\/1 faults caught/);
});

test('a fault in the model passes when it names the other system or an existing test', async t => {
  const result = await run(t, { 'src/rule.ts': rule, 'count.tla.ts': model, 'count.test.ts': '', 'count.faults.mjs': faults(fault,
    { ...fault, ...modelFault, outside: 'T3 sets the limit' }, { ...fault, ...modelFault, provenBy: 'count.test.ts' }) }, verdict);
  assert.equal(result.passed, true, result.output);
  assert.match(result.output, /3\/3 faults caught/);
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
  const result = await run(t, { 'src/rule.ts': rule, 'count.tla.ts': model }, command);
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
    { 'count.faults.mjs': faults({ ...fault, find: 'n < 9' }) }, /`find` occurs 0 times in src\/rule\.ts/],
  'text to replace that occurs twice': [
    { 'count.faults.mjs': faults({ ...fault, find: 'number' }), 'src/rule.ts': `${rule}// number\n` }, /occurs 2 times/],
  'a fault in a file the model does not import': [
    { 'count.faults.mjs': faults({ ...fault, file: 'other.ts' }), 'other.ts': rule }, /neither the model nor a file it imports/],
  'a model whose actions change nothing': [
    { 'count.faults.mjs': faults(fault), 'src/rule.ts': 'export const next = (n: number) => n;\n' }, /explores only 1 state/],
  'a model that only has its starting states': [
    { 'count.faults.mjs': faults(fault), 'count.tla.ts': model.replace('let n = 0;', 'let n: 0 | 1 | 2;'),
      'src/rule.ts': 'export const next = (n: number) => n;\n' }, /explores only 3 state\(s\) at depth 1/],
  'a model that imports no production code': [
    { 'count.tla.ts': 'let n = 0;\nexport const step = () => { n = n < 3 ? n + 1 : n; };\nexport const bounded = () => n <= 3;\n',
      'count.faults.mjs': faults({ ...fault, file: 'count.tla.ts' }) }, /imports no production code/],
  'a rule copied beside the model': [
    { 'rule.ts': rule, 'count.tla.ts': model.replace('./src/rule.ts', './rule.ts'),
      'count.faults.mjs': faults({ ...fault, file: 'rule.ts' }) }, /imports no production code/],
  'a rule kept with the tests': [
    { 'test/rule.ts': rule, 'count.tla.ts': model.replace('./src/rule.ts', './test/rule.ts'),
      'count.faults.mjs': faults({ ...fault, file: 'test/rule.ts' }) }, /imports no production code/],
  'production code that only the model is faulted in': [
    { 'count.faults.mjs': faults({ ...fault, file: 'count.tla.ts', find: 'n <= 3', replace: 'n <= 2' }) },
    /no rule catches a fault in the production code it imports/],
  'a fault in the model that names nobody': [
    { 'count.faults.mjs': faults(fault, { ...fault, ...modelFault }) }, /"the limit is one less": changes no production code, so it needs either/],
  'a fault in the model that names a system and a test': [
    { 'count.faults.mjs': faults(fault, { ...fault, ...modelFault, outside: 'T3', provenBy: 'count.test.ts' }), 'count.test.ts': '' },
    /"the limit is one less": changes no production code, so it needs either/],
  'a fault in the model that names an empty system': [
    { 'count.faults.mjs': faults(fault, { ...fault, ...modelFault, outside: ' ' }) }, /`outside` names no system/],
  'a fault in the model proven by a missing test': [
    { 'count.faults.mjs': faults(fault, { ...fault, ...modelFault, provenBy: 'gone.test.ts' }) }, /`provenBy` names no test file: gone\.test\.ts/],
  'a fault in the model proven by a file that is no test': [
    { 'count.faults.mjs': faults(fault, { ...fault, ...modelFault, provenBy: 'src/rule.ts' }) }, /`provenBy` names no test file: src\/rule\.ts/],
  'production code imported but never used': [
    { 'count.tla.ts': `import { next } from './src/rule.ts';\nconst unused = next;\nlet n = 0;\n` +
        'export const step = () => { n = n < 3 ? n + 1 : n; };\nexport const bounded = () => n <= 3;\n',
      'count.faults.mjs': faults(fault, { ...fault, name: 'the model guard is one late', file: 'count.tla.ts', find: 'n < 3', replace: 'n < 4' }) },
    /not caught, bounded still holds[\s\S]*no rule catches a fault in the production code it imports/],
  'a plain TLA+ module beside the models': [
    { 'count.faults.mjs': faults(fault), 'Count.tla': '---- MODULE Count ----\n====\n', 'Count.cfg': 'INIT Init\n' },
    /Count\.cfg: plain TLA\+ cannot import production code[\s\S]*Count\.tla: plain TLA\+/],
  'a faults file without its model': [
    { 'count.faults.mjs': faults(fault), 'gone.faults.mjs': faults(fault) }, /gone\.faults\.mjs: no model has this name/],
};

for (const [name, [changed, message]] of Object.entries(refused)) {
  test(`the run fails for ${name}`, async t => {
    const result = await run(t, { 'src/rule.ts': rule, 'count.tla.ts': model, ...changed }, verdict);
    assert.equal(result.passed, false, result.output);
    assert.match(result.output, message);
  });
}

test('an unsettled faults module fails its model and the next model still runs', async t => {
  const result = await run(t, {
    'src/rule.ts': rule,
    'blocked.tla.ts': model,
    'blocked.faults.mjs': 'await new Promise(() => {});',
    'count.tla.ts': model,
    'count.faults.mjs': faults(fault),
  }, verdict);
  assert.equal(result.passed, false, result.output);
  assert.match(result.output, /blocked\.tla\.ts:[\s\S]*checker stopped/);
  assert.match(result.output, /count\.tla\.ts: 4 states, 1\/1 faults caught/);
});

test('a model named by its path is checked alone', async t => {
  const result = await run(t, { 'src/rule.ts': rule, 'count.tla.ts': model, 'count.faults.mjs': faults(fault),
    'Other.tla': '---- MODULE Other ----\n====\n' }, directory => verdict(join(directory, 'count.tla.ts')));
  assert.equal(result.passed, true, result.output);
  assert.doesNotMatch(result.output, /Other\.tla/);
});

test('without arguments every model of the repository is checked, including a new folder', async t => {
  const result = await run(t, {
    'src/rule.ts': rule, 'models/count.tla.ts': model.replace('./src/rule.ts', '../src/rule.ts'),
    'models/count.faults.mjs': faults({ ...fault, file: '../src/rule.ts' }), 'specs/Old.tla': '---- MODULE Old ----\n====\n',
  }, directory => {
    assert.equal(spawnSync('git', ['init', '-q'], { cwd: directory }).status, 0);
    return spawnSync(process.execPath, [runner], { cwd: directory, encoding: 'utf8' });
  });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /models\/count\.tla\.ts: 4 states, 1\/1 faults caught/);
  assert.match(result.stdout, /specs\/Old\.tla: plain TLA\+ cannot import production code/);
});
