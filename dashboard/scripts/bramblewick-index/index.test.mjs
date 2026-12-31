import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { nativeAddon } from '../../../plugin/t3/test/engineResources.mjs';
import { directoryFor, programSchema } from '../../src/workspaces/agents/squad/village/program.ts';
import { parseRecording } from '../../src/workspaces/agents/squad/village/recording.ts';
import { createRecorder } from '../bramblewick-record/recorder.ts';
import { scriptProgram } from './scripts.mjs';

const { CodeEngine, catalog } = createRequire(import.meta.url)(nativeAddon);
const engineRevision = catalog().revision;
const cli = fileURLToPath(new URL('./index.mjs', import.meta.url));
const fixture = `import { normalize as keyOf } from './key.js';

export async function acquire<T>(
  id: string,
  resident: Map<string, T>,
  fetchValue: (id: string) => Promise<T>,
  strict: boolean,
): Promise<T> {
  const key = keyOf(id);
  if (resident.has(key)) {
    return resident.get(key)!;
  }
  if (strict) {
    throw new Error('unavailable');
  }
  const stash = (value: T) => {
    resident.set(key, value);
    return value;
  };
  const received = await fetchValue(
    key,
  );
  return stash(received);
}`;

const remote = { path: 'src/key.ts', text: 'export function normalize(value: string) { return value.trim(); }' };

function fixtureGit(repo) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  return (...args) => execFileSync('git', ['-C', repo, '-c', 'core.hooksPath=/dev/null',
    '-c', 'core.fsmonitor=false', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], {
    env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  });
}

async function read(entries, options) {
  const engine = new CodeEngine('fixture', 'index');
  try {
    return programSchema.parse(await scriptProgram(engine, entries, { ...options, engineRevision }));
  } finally {
    engine.close();
  }
}

const program = (...entries) => read(entries);

function findFile(result, path) {
  const file = result.files.find(file => file.path === path);
  assert.ok(file, path);
  return file;
}

function findDefinition(file, name, owner = '') {
  const definition = file.definitions.find(definition => definition.name === name && definition.owner === owner);
  assert.ok(definition, `${owner}.${name}`);
  return definition;
}

function findOperation(definition, kind, text) {
  const op = definition.blocks.flatMap(block => block.operations).find(op => op.kind === kind && op.text === text);
  assert.ok(op, `${definition.name} ${kind} ${JSON.stringify(text)}`);
  return op;
}

function operationBlock(definition, operation) {
  const block = definition.blocks.find(block => block.operations.includes(operation));
  assert.ok(block);
  return block;
}

function reachable(definition, start, predicate) {
  const blocks = new Map(definition.blocks.map(block => [block.id, block]));
  const seen = new Set();
  function visit(id) {
    if (seen.has(id)) return false;
    seen.add(id);
    const block = blocks.get(id);
    assert.ok(block, id);
    return predicate(block) || block.exits.some(exit => visit(exit.to));
  }
  return visit(start);
}

function assertGraph(result) {
  const all = result.files.flatMap(file => file.definitions);
  const ids = new Set(all.map(definition => definition.id));
  assert.equal(ids.size, all.length);
  for (const definition of all) {
    assert.ok(definition.blocks.length);
    const blocks = new Set();
    const operations = new Set();
    for (const block of definition.blocks) {
      assert.ok(!blocks.has(block.id));
      blocks.add(block.id);
      for (const operation of block.operations) {
        assert.ok(!operations.has(operation.id));
        operations.add(operation.id);
        assert.ok(operation.line >= definition.line && operation.endLine <= definition.endLine);
        if (operation.target) assert.ok(ids.has(operation.target), operation.target);
        if (operation.kind === 'call' && operation.binding === 'resolved') assert.ok(operation.target);
      }
    }
    for (const block of definition.blocks) {
      for (const exit of block.exits) assert.ok(blocks.has(exit.to), exit.to);
    }
  }
}

test('indexes executable file scope and its calls even without a function in the entry file', async () => {
  const entry = {
    path: 'src/start.ts',
    text: `import { normalize } from './key.js';
let value = await load();
if (value) value = normalize(value);
export default publish(value);`,
  };
  const result = await read([entry, remote, { path: 'unrelated.js', text: 'ignore();' }], { entryPath: entry.path });
  assertGraph(result);
  const directory = directoryFor(result);
  assert.ok(!directory.files.has('unrelated.js'));
  const scope = findDefinition(findFile(result, entry.path), '<module>');
  assert.equal(scope.kind, 'module');
  assert.equal(scope.exported, false);
  assert.deepEqual([scope.line, scope.endLine], [2, 4]);
  const suspend = operationBlock(scope, findOperation(scope, 'await', 'await load()'));
  assert.deepEqual(suspend.exits.map(exit => exit.kind), ['resolve', 'reject']);
  const fork = operationBlock(scope, findOperation(scope, 'branch', 'value'));
  const call = findOperation(scope, 'call', 'normalize(value)');
  assert.equal(call.line, 3);
  assert.equal(findOperation(scope, 'write', 'value = normalize(value)').reference, 'module');
  assert.equal(findOperation(scope, 'call', 'publish(value)').binding, 'unresolved');
  const normalize = findDefinition(findFile(result, remote.path), 'normalize');
  assert.equal(call.target, normalize.id);
  assert.equal(directory.callers.get(normalize.id)[0].id, scope.id);
  for (const exit of fork.exits) {
    assert.equal(reachable(scope, exit.to, block => block.operations.includes(call)), exit.kind === 'true');
  }
  assert.ok(!scope.blocks.some(block => block.exits.some(exit => exit.kind === 'return')));
});

test('keeps declarations separate from file evaluation and preserves probe and function addresses', async () => {
  const path = 'src/boot.ts';
  const declarations = `import type { Options } from './options';
declare const mode: Options;
export interface OptionsView { ready: boolean }
export type Mode = typeof mode;
export function start() { return launch(); }
export class Task { stop() { halt(); } }
export { start as default };`;
  const index = async text => findFile(await program({ path, text }), path);
  const original = await index(declarations);
  assert.deepEqual(original.definitions.map(definition => definition.name), ['start', 'stop']);
  const boot = await index(declarations + '\nstart();');
  assert.deepEqual(boot.definitions.slice(0, 2), original.definitions);
  const scope = findDefinition(boot, '<module>');
  const call = findOperation(scope, 'call', 'start()');
  assert.deepEqual(scope.blocks.flatMap(b => b.operations).map(op => op.text), ['start', 'start()']);
  assert.equal(call.target, original.definitions[0].id);
  const edited = await index('configure();\n' + declarations + '\nstart();');
  const moved = findDefinition(edited, '<module>');
  assert.equal(moved.id, scope.id);
  assert.equal(findOperation(moved, 'call', 'start()').id, call.id);
  assert.deepEqual((await index(`'use strict';
    export type Mode = string;
    declare function setup(): void;
    namespace Settings { export type Name = Mode; }
    export default Mode;`)).definitions, []);
  const guarded = await index('class Config { static value = getValue() }\ninitialize?.();');
  assert.equal(guarded.status, 'partial');
  const partial = findDefinition(guarded, '<module>');
  assert.ok(partial.limitations.some(reason => /ClassDeclaration/.test(reason)));
  findOperation(partial, 'unknown', 'initialize?.()');
});

test('omits default exports erased through type-only re-exports', async () => {
  const result = await program(
    { path: 'src/task.ts', text: 'export class Task {}' },
    { path: 'src/types.ts', text: "export type { Task } from './task.js';" },
    { path: 'src/entry.ts', text: "import { Task } from './types.js'; export default Task;" },
  );
  assert.deepEqual(findFile(result, 'src/entry.ts').definitions, []);
});

test('distinguishes erased namespaces from runtime values in default exports', async () => {
  const result = await program(
    { path: 'types.ts', text: 'namespace Options { export type Key = string } export default Options;' },
    { path: 'value.ts', text: 'declare const setting: string; export default setting;' },
  );
  assert.deepEqual(findFile(result, 'types.ts').definitions, []);
  findOperation(findDefinition(findFile(result, 'value.ts'), '<module>'), 'read', 'setting');
});

test('indexes both cache paths and follows only declarations that can be identified', async () => {
  const result = await program(remote, { path: 'src/acquire.ts', text: fixture });
  assertGraph(result);
  const file = findFile(result, 'src/acquire.ts');
  assert.equal(file.status, 'analyzed');
  const acquire = findDefinition(file, 'acquire');
  const stash = findDefinition(file, 'stash', 'acquire');
  const normalize = findDefinition(findFile(result, 'src/key.ts'), 'normalize');
  assert.ok(acquire.exported);
  assert.equal(acquire.blocks[0].operations.filter(op => op.kind === 'input').length, 4);
  assert.equal(findOperation(acquire, 'call', 'keyOf(id)').target, normalize.id);
  assert.equal(findOperation(acquire, 'call', 'keyOf(id)').binding, 'resolved');
  assert.equal(findOperation(acquire, 'call', 'stash(received)').target, stash.id);
  assert.equal(findOperation(acquire, 'call', 'fetchValue(\n    key,\n  )').binding, 'unresolved');
  assert.equal(findOperation(stash, 'read', 'resident.set').line, 17);
  assert.ok(!acquire.blocks.flatMap(block => block.operations).some(op => op.kind === 'call' && op.text.startsWith('resident.set')));

  const firstTest = findOperation(acquire, 'branch', 'resident.has(key)');
  const decision = operationBlock(acquire, firstTest);
  const hit = decision.exits.find(exit => exit.kind === 'true');
  const miss = decision.exits.find(exit => exit.kind === 'false');
  assert.ok(hit && miss);
  assert.ok(reachable(acquire, hit.to, block => block.operations.some(op => op.text === 'return resident.get(key)!;')));
  assert.ok(reachable(acquire, miss.to, block => block.exits.some(exit => exit.kind === 'throw')));
  assert.ok(!reachable(acquire, hit.to, block => block.exits.some(exit => exit.kind === 'throw')));
  const wait = findOperation(acquire, 'await', 'await fetchValue(\n    key,\n  )');
  assert.deepEqual([wait.line, wait.endLine], [20, 22]);
  const suspended = operationBlock(acquire, wait);
  assert.deepEqual(suspended.exits.map(exit => exit.kind).sort(), ['reject', 'resolve']);
  assert.ok(reachable(acquire, suspended.exits.find(exit => exit.kind === 'resolve').to,
    block => block.operations.some(op => op.text === 'return stash(received);')));
});

test('keeps definition IDs through line and body edits while changing their interiors', async () => {
  const initial = await program(remote, { path: 'src/acquire.ts', text: fixture });
  const edited = await program(remote, {
    path: 'src/acquire.ts',
    text: '\n// moved down\n' + fixture.replace('return resident.get(key)!;', 'return resident.get(key) as T;')
      .replace('resident.set(key, value);', 'if (strict) resident.set(key, value);'),
  });
  const before = findFile(initial, 'src/acquire.ts');
  const after = findFile(edited, 'src/acquire.ts');
  assert.notEqual(before.digest, after.digest);
  assert.deepEqual(before.definitions.map(d => d.id), after.definitions.map(d => d.id));
  const previous = findDefinition(before, 'acquire');
  const changed = findDefinition(after, 'acquire');
  assert.equal(changed.line, previous.line + 2);
  findOperation(changed, 'return', 'return resident.get(key) as T;');
  findOperation(findDefinition(after, 'stash', 'acquire'), 'branch', 'strict');
});

test('keeps shadowed, mutable, and method calls on their correct lexical boundaries', async () => {
  const result = await program({
    path: 'scope.js',
    text: `function tune(value) { return value; }
function replaced(value) { return value + 1; }
replaced = tune;
export function perform(value) {
  tune(value);
  {
    function tune(inner) { return inner * 2; }
    tune(value + 1);
  }
  const elsewhere = tune;
  elsewhere(value);
  const box = { model() { return value; } };
  box.model();
  replaced(value);
  return [value].map(item => tune(item));
}
export class Cabinet {
  constructor(initial) { this.primary = initial; }
  get item() { return this.primary; }
  set item(value) { this.primary = value; }
  update(value) { this.item = value; return this.item; }
}
export function build() { return new Cabinet(1); }`,
  });
  assertGraph(result);
  const file = findFile(result, 'scope.js');
  const perform = findDefinition(file, 'perform');
  const root = findDefinition(file, 'tune');
  const shadow = findDefinition(file, 'tune', 'perform');
  const callback = findDefinition(file, '<callback map #1>', 'perform');
  const method = findDefinition(file, 'model', 'perform.box');
  assert.equal(findOperation(perform, 'call', 'tune(value)').target, root.id);
  assert.equal(findOperation(perform, 'call', 'tune(value + 1)').target, shadow.id);
  assert.equal(findOperation(callback, 'call', 'tune(item)').target, root.id);
  assert.equal(findOperation(perform, 'call', 'elsewhere(value)').binding, 'unresolved');
  const maybe = findOperation(perform, 'call', 'box.model()');
  assert.equal(maybe.target, method.id);
  assert.equal(maybe.binding, 'candidate');
  const mutable = findOperation(perform, 'call', 'replaced(value)');
  assert.equal(mutable.target, findDefinition(file, 'replaced').id);
  assert.equal(mutable.binding, 'candidate');
  const constructor = findDefinition(file, 'constructor', 'Cabinet');
  assert.equal(constructor.kind, 'constructor');
  findOperation(constructor, 'write', 'this.primary = initial');
  assert.equal(findOperation(findDefinition(file, 'build'), 'call', 'new Cabinet(1)').target, constructor.id);
  assert.deepEqual(file.definitions.filter(def => def.owner === 'Cabinet' && def.name === 'item').map(d => d.kind), ['getter', 'setter']);
});

test('connects loop backedges, conditional writes, and await rejection to the catch body', async () => {
  const result = await program({
    path: 'iterate.ts',
    text: `export async function walk(task: () => Promise<boolean>, state: { step: number }, keys: string[]) {
  try {
    for (const key of keys) {
      if (!key) continue;
      state.step ||= 1;
      if (await task()) state.step++;
      else break;
    }
  } catch (reason) {
    state.step = -1;
    throw reason;
  }
  return state.step;
}`,
  });
  assertGraph(result);
  const walk = findDefinition(findFile(result, 'iterate.ts'), 'walk');
  const loop = operationBlock(walk, findOperation(walk, 'loop', 'for (const key of keys)'));
  assert.deepEqual(loop.exits.map(exit => exit.kind).sort(), ['false', 'true']);
  const next = operationBlock(walk, findOperation(walk, 'operation', 'continue;'));
  assert.ok(next.exits.some(edge => edge.kind === 'repeat' && edge.to === loop.id));
  const assignment = operationBlock(walk, findOperation(walk, 'branch', 'state.step ||= 1'));
  const write = operationBlock(walk, findOperation(walk, 'write', 'state.step ||= 1'));
  assert.ok(assignment.exits.some(edge => edge.kind === 'false' && edge.to === write.id));
  findOperation(walk, 'read', 'state.step');
  findOperation(walk, 'write', 'state.step++');
  const awaited = operationBlock(walk, findOperation(walk, 'await', 'await task()'));
  const rejected = awaited.exits.find(edge => edge.kind === 'reject');
  assert.ok(rejected);
  assert.ok(reachable(walk, rejected.to, block => block.operations.some(op => op.text === 'throw reason;')));
  assert.ok(!reachable(walk, rejected.to, block => block.operations.some(op => op.text === 'return state.step;')));
});

test('runs cleanup on return and rejected await paths, and lets a finalizer override completion', async () => {
  const result = await program({
    path: 'release.ts',
    text: `export async function finish(resolve: () => Promise<number>, release: () => void) {
  try { return await resolve(); }
  finally { release(); }
}
export function override(flag: boolean) {
  try { if (flag) throw new Error(); return 1; }
  finally { return 2; }
}`,
  });
  assertGraph(result);
  const file = findFile(result, 'release.ts');
  const finish = findDefinition(file, 'finish');
  const awaited = operationBlock(finish, findOperation(finish, 'await', 'await resolve()'));
  for (const kind of ['resolve', 'reject']) {
    const continuation = awaited.exits.find(exit => exit.kind === kind);
    assert.ok(continuation);
    assert.ok(reachable(finish, continuation.to, block => block.operations.some(op => op.text === 'release()') &&
      block.exits.some(exit => exit.kind === (kind === 'resolve' ? 'return' : 'throw'))));
  }
  const override = findDefinition(file, 'override');
  const attempted = operationBlock(override, findOperation(override, 'throw', 'throw new Error();'));
  assert.ok(reachable(override, attempted.exits[0].to, block =>
    block.operations.some(op => op.text === 'return 2;') && block.exits.every(exit => exit.kind === 'return')));
});

test('keeps type-only imports and absolute virtual paths outside proven call bindings', async () => {
  const result = await program(remote, {
    path: 'src/types.ts',
    text: `import type { normalize } from './key.js';
import type * as Keys from './key.js';
import { normalize as absolute } from '/bramblewick/src/key';
export const make = (function named() {
  normalize('a');
  Keys.normalize('b');
  absolute('c');
});`,
  });
  const make = findDefinition(findFile(result, 'src/types.ts'), 'named');
  assert.ok(make.exported);
  for (const syntax of ["normalize('a')", "Keys.normalize('b')", "absolute('c')"]) {
    const operation = findOperation(make, 'call', syntax);
    assert.equal(operation.binding, 'unresolved');
    assert.equal(operation.target, undefined);
  }
});

test('runs the CLI on tracked worktree source and reports skipped files and syntax gaps', async t => {
  const temporary = await mkdtemp(join(tmpdir(), 'bramblewick-index-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const repo = join(temporary, 'repository with spaces');
  const outside = join(temporary, 'outside');
  const output = join(temporary, 'program.json');
  const marker = join(temporary, 'executed');
  await mkdir(repo);
  await mkdir(outside);
  const write = async (name, text) => {
    const absolute = join(repo, name);
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, text);
  };
  const poison = `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'ran');`;
  const git = fixtureGit(repo);

  git('init', '--quiet');
  await write('src/acquire.ts', fixture.replace("'unavailable'", "'staged version'"));
  await write('src/key.ts', remote.text);
  await write('src/build/compile.ts', 'export function compile() {}');
  await write('out/format.ts', 'export function format() {}');
  await write('src/invalid.ts', 'export function corrupt(\n');
  await write('src/boundary.ts', 'export function guarded(get: () => unknown) { return get?.(); }');
  await write('src/missing.ts', 'export const missing = () => 3;');
  await write('src/replaced.ts', 'export const replaced = () => 2;');
  await write('linked-dir/source.js', 'export const original = 2;');
  await write('generated/embedded.ts', 'export function shouldSkip() {}');
  await write('bundle.min.js', 'export function shouldSkip() {}');
  await write('native.rs', 'fn other_language() {}');
  await write('native.d.ts', 'declare function declaredOnly(): void;');
  await write('tsconfig.json', JSON.stringify({ compilerOptions: { plugins: [{ name: './plugin.mjs' }] } }));
  await write('plugin.mjs', poison);
  await writeFile(join(outside, 'source.js'), `${poison}\nexport const forbidden = () => 42;`);
  await symlink(join(outside, 'source.js'), join(repo, 'tracked-link.js'));
  git('add', '--all');

  await write('src/acquire.ts', fixture);
  await write('src/untracked.ts', poison);
  await rm(join(repo, 'src/missing.ts'));
  await rm(join(repo, 'src/replaced.ts'));
  await symlink(join(outside, 'source.js'), join(repo, 'src/replaced.ts'));
  await rename(join(repo, 'linked-dir'), join(temporary, 'original-tracked-directory'));
  await symlink(outside, join(repo, 'linked-dir'));

  execFileSync(process.execPath, [cli, join(repo, 'src'), output, '--addon', nativeAddon], { stdio: 'pipe' });
  const result = programSchema.parse(JSON.parse(await readFile(output, 'utf8')));
  assertGraph(result);
  assert.equal(result.revision, null);
  assert.equal(result.dirty, null);
  assert.ok(result.limitations.some(reason => /untracked/i.test(reason)));
  findDefinition(findFile(result, 'src/build/compile.ts'), 'compile');
  findDefinition(findFile(result, 'out/format.ts'), 'format');
  assert.equal(result.analyzer, 'TraceDecay ' + engineRevision);
  assert.match(result.configuration, /plugins are excluded/);
  const plugin = findDefinition(findFile(result, 'plugin.mjs'), '<module>');
  const writeCall = findOperation(plugin, 'call', `writeFileSync(${JSON.stringify(marker)}, 'ran')`);
  assert.equal(writeCall.externalModule, 'node:fs');
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
  assert.ok(!result.files.some(file => file.path === 'src/untracked.ts'));
  const acquire = findDefinition(findFile(result, 'src/acquire.ts'), 'acquire');
  findOperation(acquire, 'throw', "throw new Error('unavailable');");
  for (const path of ['tracked-link.js', 'src/replaced.ts', 'linked-dir/source.js', 'generated/embedded.ts',
    'bundle.min.js', 'native.rs', 'native.d.ts', 'tsconfig.json']) {
    const file = findFile(result, path);
    assert.equal(file.status, 'unsupported', path);
    assert.ok(file.limitations.length, path);
    assert.equal(file.definitions.length, 0, path);
  }
  const missing = findFile(result, 'src/missing.ts');
  assert.equal(missing.status, 'failed');
  assert.match(missing.limitations[0], /ENOENT/);
  const invalid = findFile(result, 'src/invalid.ts');
  assert.equal(invalid.status, 'failed');
  assert.equal(invalid.diagnostics[0].source, 'TraceDecay');
  assert.ok(invalid.diagnostics[0].line >= 1);
  const boundary = findFile(result, 'src/boundary.ts');
  assert.equal(boundary.status, 'partial');
  const guarded = findDefinition(boundary, 'guarded');
  assert.ok(guarded.blocks.some(block => block.exits.some(exit => exit.kind === 'unknown')));
  assert.match(guarded.limitations[0], /Optional-chain/);
  const invalidCheckout = spawnSync(process.execPath, [cli, outside, output, '--addon', nativeAddon], { encoding: 'utf8' });
  assert.equal(invalidCheckout.status, 1);
  assert.match(invalidCheckout.stderr, /not a git repository/);
});

test('anchors operation identities to source, kind, binding and same-site occurrence', async () => {
  async function operations(body, target = 'a') {
    const result = await program(
      ...['a', 'b'].map(name => ({ path: name + '.ts', text: 'export function act(x: number) { return x; }' })),
      { path: 'work.ts', text: `import { act } from './${target}'; export function work() { ${body} }` },
    );
    assertGraph(result);
    return findDefinition(findFile(result, 'work.ts'), 'work').blocks.flatMap(block => block.operations);
  }
  function calls(ops) {
    return ops.filter(op => op.kind === 'call' && op.text === 'act(1)').map(op => op.id);
  }
  const initial = await operations('act(1); act(1);');
  assert.equal(calls(initial).length, 2);
  assert.notEqual(...calls(initial));
  assert.deepEqual(calls(await operations('const extra = 0;\nact(1); act(1);')), calls(initial));
  assert.notEqual((await operations('act(2);')).find(op => op.kind === 'call').id, calls(initial)[0]);
  assert.notEqual(calls(await operations('act(1);', 'b'))[0], calls(initial)[0]);
  const conditional = await operations('if (act(1)) return;');
  assert.notEqual(conditional.find(op => op.kind === 'branch').id, calls(conditional)[0]);
});

test('lets a call or constructor throw before subsequent work in a protected block', async () => {
  const result = await program({
    path: 'try.js',
    text: `export function run(make, Box, save, handle) {
      try { const item = new Box(make()); return save(item); }
      catch (error) { return handle(error); }
    }`,
  });
  assertGraph(result);
  const run = findDefinition(findFile(result, 'try.js'), 'run');
  const handler = operationBlock(run, findOperation(run, 'call', 'handle(error)'));
  for (const text of ['make()', 'new Box(make())', 'save(item)']) {
    const call = findOperation(run, 'call', text);
    const block = operationBlock(run, call);
    assert.equal(block.operations.at(-1), call);
    assert.ok(block.exits.some(exit => exit.kind === 'throw' && exit.to === handler.id));
    assert.ok(block.exits.some(exit => exit.kind === 'next' && exit.to !== handler.id));
  }
  assert.ok(!handler.exits.some(exit => exit.to === handler.id));
});

test('distinguishes captured, local, member, module and unknown references and external calls', async () => {
  const result = await program({
    path: 'bindings.ts',
    text: `import { save } from '@outside/store';
      import * as log from 'log';
      const limit = 3;
      export function outer(host) {
        let total = 0;
        return function inner(value) {
          total += value;
          host.count = total;
          log.info(missing);
          return save({ total, limit });
        };
      }`,
  });
  const file = findFile(result, 'bindings.ts');
  const inner = findDefinition(file, 'inner', 'outer');
  for (const [kind, text, reference] of [
    ['read', 'total', 'captured'], ['write', 'total += value', 'captured'], ['read', 'value', 'local'],
    ['read', 'host', 'captured'], ['write', 'host.count = total', 'member'],
    ['read', 'limit', 'module'], ['read', 'missing', 'unknown'],
  ]) assert.equal(findOperation(inner, kind, text).reference, reference);
  for (const [text, external] of [['log.info(missing)', 'log'], ['save({ total, limit })', '@outside/store']]) {
    const op = findOperation(inner, 'call', text);
    assert.equal(op.binding, 'unresolved');
    assert.equal(op.externalModule, external);
    assert.ok(file.limitations.some(reason => reason.includes(external)));
  }
  assert.ok(result.limitations.some(reason => /overrides.*unknown/.test(reason)));
});

test('keeps member visibility separate from direct and owner exports', async () => {
  const result = await program({
    path: 'members.ts',
    text: `export class Box {
      #internal() {}
      private persist() {}
      protected refresh() {}
      run = () => this.refresh();
    }
    class Local { run() {} }
    const helper = { run() {} };
    export { helper };`,
  });
  const file = findFile(result, 'members.ts');
  for (const [owner, name, visibility, exported] of [
    ['Box', '#internal', 'private', true], ['Box', 'persist', 'private', true],
    ['Box', 'refresh', 'protected', true], ['Box', 'run', 'public', true],
    ['Local', 'run', 'public', false], ['helper', 'run', 'public', true],
  ]) {
    const member = findDefinition(file, name, owner);
    assert.equal(member.visibility, visibility);
    assert.equal(member.ownerExported, exported);
    assert.equal(member.exported, false);
  }
});

test('verifies the actual Node module against the CLI snapshot and exposes tracked edits', async t => {
  const repo = await mkdtemp(join(tmpdir(), 'bramblewick-node-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const git = fixtureGit(repo);
  const world = join(repo, 'program.json');
  const source = join(repo, 'memo.mjs');
  const trace = join(repo, 'trace.json');
  const index = async () => {
    execFileSync(process.execPath, [cli, repo, world, '--addon', nativeAddon]);
    return programSchema.parse(JSON.parse(await readFile(world, 'utf8')));
  };
  git('init', '--quiet');
  const original = '\uFEFFexport function refresh(value) { return value + 1; }\r\n';
  await writeFile(source, original);
  git('add', 'memo.mjs');
  git('commit', '--quiet', '-m', 'Initialize fixture');
  const clean = await index();
  assert.equal(clean.dirty, false);
  assert.equal(clean.revision, git('rev-parse', 'HEAD').toString().trim());
  const refresh = findDefinition(findFile(clean, 'memo.mjs'), 'refresh');
  const site = { definition: refresh.id, operation: findOperation(refresh, 'return', 'return value + 1;').id };
  const plan = { probes: [site], readSource: path => readFileSync(join(repo, path)) };
  const recorder = createRecorder(clean, plan);
  const host = await import(pathToFileURL(source).href);
  const token = recorder.begin(host, site.definition);
  assert.equal(host.refresh(41), 42);
  recorder.observe(token, site.operation, { outcome: 'return' });
  await recorder.write(trace);
  const recording = JSON.parse(await readFile(trace, 'utf8'));
  assert.deepEqual(parseRecording(recording, clean).probes, [site]);

  await writeFile(source, original.replace('+ 1', '+ 2'));
  assert.throws(() => createRecorder(clean, plan), /digest/);
  const edited = await index();
  assert.equal(edited.revision, clean.revision);
  assert.equal(edited.dirty, true);
  assert.throws(() => parseRecording(recording, edited), /digest/);
  assert.throws(() => createRecorder(edited, plan), /unknown definition or operation/);
  git('add', 'memo.mjs');
  assert.equal((await index()).dirty, true);
});

test('names state holders from their imports, with the values that rerun them', async () => {
  const { files } = await program(
    { path: 'panel.jsx', text: `import React, { useState as hold, useEffect, useMemo, useCallback } from 'react';
import { watch } from 'vue';
import { useQuery } from 'some-query-library';
import { useStore, useless } from './store.js';
function useState() { return []; }
export function Panel({ id }) {
  const [n, set] = hold(0);
  useState();
  useEffect(() => set(id), [id, n]);
  useEffect(() => set(1));
  useMemo(() => n, []);
  useCallback(() => n, listed);
  React.useContext(Theme);
  watch([id], () => {});
  useQuery();
  useless();
  return useStore(id);
}` },
    { path: 'store.js', text: `import { useSyncExternalStore } from 'react';
export function useStore(id) { return useShared(id); }
function useShared(id) { return useSyncExternalStore(id, id); }
export function useless() { return 1; }
export function read() { return useShared(1); }
export function caller() { return read(); }` },
  );
  const calls = name => files.flatMap(file => file.definitions).find(row => row.name === name).blocks
    .flatMap(block => block.operations).filter(operation => operation.kind === 'call')
    .map(({ text, role, dependencies }) => [text.split('(')[0], role, dependencies]);
  assert.deepEqual(calls('Panel'), [
    ['hold', 'state', undefined], ['useState', undefined, undefined],
    ['useEffect', 'effect', ['id', 'n']], ['useEffect', 'effect', 'always'],
    ['useMemo', 'memo', []], ['useCallback', 'memo', 'dynamic'], ['React.useContext', 'context', undefined],
    ['watch', 'effect', ['id']], ['useQuery', undefined, undefined], ['useless', undefined, undefined],
    ['useStore', 'custom', undefined],
  ]);
  assert.deepEqual(calls('useStore'), [['useShared', 'custom', undefined]]);
  assert.deepEqual(calls('read'), [['useShared', 'custom', undefined]]);
  // `read` reaches a hook, but nothing says it is one.
  assert.deepEqual(calls('caller'), [['read', undefined, undefined]]);
});

test('draws the largest TypeScript body whole', async () => {
  const { files } = await program({ path: 'large.ts', text: `export function large(a: number) {\n${'  a = a + 1;\n'.repeat(12_000)}}` });
  const [large] = files[0].definitions;
  const operations = large.blocks.flatMap(block => block.operations);
  assert.ok(operations.length > 20_000);
  assert.equal(operations.at(-1).line, 12_001);
});

// The dashboard's tests run without the engine, so they read what it answered.
for (const name of ['recording', 'booking']) test(`answers the ${name} program that the dashboard's tests use`, async () => {
  const kept = new URL(`../../src/workspaces/agents/squad/village/fixtures/${name}.json`, import.meta.url);
  const { sources, files } = JSON.parse(await readFile(kept, 'utf8'));
  assert.deepEqual((await program(...Object.entries(sources).map(([path, text]) => ({ path, text })))).files, files);
});
