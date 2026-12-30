// A retained build must publish exactly what a build from nothing publishes.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readdirSync, readFileSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { test } = require('node:test');

const addon = process.env.TRACEDECAY_ENGINE_ADDON;
assert.ok(addon, 'Set TRACEDECAY_ENGINE_ADDON to the Bazel-built .node file');
const { CodeEngine } = require(resolve(addon));

const digest = source => 'sha256:' + createHash('sha256').update(source).digest('hex');
const retain = ({ path, source }) => ({ path, digest: digest(source) });

function open(t) {
  const engine = new CodeEngine('fixture.generations', 'fixture.worktree');
  t.after(() => engine.close());
  return engine;
}

/** Supply only what differs from `before`, and compare with a full build of `after`. */
async function edit(engine, cold, before, after) {
  const held = new Map(before.map(file => [file.path, file.source]));
  const kept = after.filter(file => held.get(file.path) === file.source);
  const changed = after.filter(file => held.get(file.path) !== file.source);
  await engine.indexRetained(changed, kept.map(retain));
  await cold.index(after);
  const facts = await engine.facts(true);
  assert.deepEqual(facts, await cold.facts(true));
  return facts;
}

/** Build `before` from nothing, then `after` on top of it. */
async function increment(t, before, after) {
  const engine = open(t);
  await engine.index(before);
  return edit(engine, open(t), before, after);
}

const symbol = (facts, qualified) => {
  const rows = facts.symbols.filter(row => row.qualifiedName === qualified);
  assert.equal(rows.length, 1, qualified);
  return rows[0];
};

/** The qualified names that `caller` calls, once for each call. */
const calls = (facts, caller) => {
  const { id } = symbol(facts, caller);
  const names = new Map(facts.symbols.map(row => [row.id, row.qualifiedName]));
  return facts.relations.filter(row => row.kind === 'calls' && row.source === id)
    .map(row => names.get(row.target)).sort();
};

const unbound = (facts, caller, name) => {
  const { id } = symbol(facts, caller);
  return facts.unresolved.some(row => row.kind === 'calls' && row.source === id && row.name === name);
};

const files = rows => Object.entries(rows).map(([path, source]) => ({ path, source }));
const units = (count, path, source) => files(Object.fromEntries(
  Array.from({ length: count }, (_, i) => [path(i), source(i)])));

const UTIL = 'pub fn helper() -> u32 { 1 }\npub fn other() -> u32 { 2 }\n';
const CALLER = 'pub fn run() -> u32 { crate::util::helper() + crate::util::other() }\n';
const rust = (util, caller) => [
  ...files({
    'src/lib.rs': 'pub mod caller;\npub mod sibling;\npub mod util;\n',
    'src/caller.rs': caller,
    'src/sibling.rs': 'pub fn sibling() -> u32 { crate::util::helper() }\n',
    'src/util.rs': util,
  }),
  ...units(5, i => `src/unit${i}.rs`, i => `pub fn unit${i}() {}\n`),
];

test('a comment on a called module repoints every retained caller', async t => {
  const engine = open(t);
  const before = rust(UTIL, CALLER);
  await engine.index(before);
  const first = await engine.facts(true);
  const next = await edit(engine, open(t), before, rust(UTIL + '// probe line\n', CALLER));
  const helper = symbol(first, 'src/util.rs::helper').id;
  assert.notEqual(symbol(next, 'src/util.rs::helper').id, helper);
  assert.equal(symbol(next, 'src/caller.rs::run').id, symbol(first, 'src/caller.rs::run').id);
  assert.ok(next.relations.every(row => row.source !== helper && row.target !== helper));
  assert.deepEqual(calls(next, 'src/caller.rs::run'), ['src/util.rs::helper', 'src/util.rs::other']);
  assert.deepEqual(calls(next, 'src/sibling.rs::sibling'), ['src/util.rs::helper']);
});

test('a new cross-file call binds in the successor', async t => {
  const caller = CALLER.replace(' }', ' + crate::sibling::sibling() }');
  const facts = await increment(t, rust(UTIL, CALLER), rust(UTIL, caller));
  assert.deepEqual(calls(facts, 'src/caller.rs::run'),
    ['src/sibling.rs::sibling', 'src/util.rs::helper', 'src/util.rs::other']);
});

test('removing a called function drops the relations of its callers', async t => {
  const facts = await increment(t, rust(UTIL, CALLER), rust('pub fn other() -> u32 { 2 }\n', CALLER));
  assert.deepEqual(calls(facts, 'src/caller.rs::run'), ['src/util.rs::other']);
  assert.deepEqual(calls(facts, 'src/sibling.rs::sibling'), []);
  assert.ok(unbound(facts, 'src/sibling.rs::sibling', 'crate::util::helper'));
});

test('a module signature edit repoints calls through the module', async t => {
  const tree = signature => [
    ...files({
      'lib/a.rb': 'require_relative "b"\ndef run\n  Inner.bar\nend\n',
      'lib/b.rb': `${signature}\n  def self.bar\n    3\n  end\nend\n`,
    }),
    ...units(7, i => `lib/unit${i}.rb`, i => `UNIT${i} = 1\n`),
  ];
  const facts = await increment(t, tree('module Inner'), tree('module Inner # moved'));
  assert.equal(calls(facts, 'lib/a.rb::run').length, 1);
});

test('TypeScript imports and Python modules resolve over the parent', async t => {
  const web = value => [
    ...files({
      'web/a.ts': `export function helper(): number { return ${value}; }\n`,
      'web/b.ts': "import { helper } from './a';\nexport function run(): number { return helper(); }\n",
    }),
    ...units(7, i => `web/unit${i}.ts`, i => `export const unit${i} = 1;\n`),
  ];
  assert.deepEqual(calls(await increment(t, web(1), web(2)), 'web/b.ts::run'), ['web/a.ts::helper']);
  const python = value => [
    ...files({
      'pkg/__init__.py': '',
      'pkg/a.py': `def helper():\n    return ${value}\n`,
      'pkg/b.py': 'from pkg.a import helper\n\ndef run():\n    return helper()\n',
    }),
    ...units(6, i => `pkg/unit${i}.py`, i => `UNIT${i} = 1\n`),
  ];
  assert.deepEqual(calls(await increment(t, python(1), python(2)), 'pkg/b.py::run'), ['pkg/a.py::helper']);
});

test('an ambiguous target unbinds edited and retained calls', async t => {
  const tree = (main, second) => [
    ...rust(UTIL, CALLER).filter(file => file.path !== 'src/lib.rs' && file.path !== 'src/caller.rs'),
    ...files({
      'src/lib.rs': 'pub mod main; pub mod util; pub mod a;',
      'src/main.rs': main,
      'src/a.rs': 'pub fn choice() -> u32 { 1 }',
      'src/a/mod.rs': second,
    }),
  ];
  const calling = 'mod a; pub fn run() -> u32 { crate::a::choice() }';
  const absent = tree('mod a; pub fn run() -> u32 { 0 }', 'pub fn choice() -> u32 { 1 }');
  const unique = tree(calling, 'pub fn different() -> u32 { 2 }');
  const ambiguous = tree(calling, 'pub fn choice() -> u32 { 1 }');
  for (const [before, after, bound, open] of [
    [absent, ambiguous, 0, true],
    [ambiguous, absent, 0, false],
    [unique, ambiguous, 0, true],
    [ambiguous, unique, 1, false],
  ]) {
    const facts = await increment(t, before, after);
    assert.equal(calls(facts, 'src/main.rs::run').length, bound);
    assert.equal(unbound(facts, 'src/main.rs::run', 'crate::a::choice'), open);
  }
});

test('a write to a shadowing local keeps the receiver of the module', async t => {
  const engine = open(t);
  const source = `import { Worker } from './workers';
const worker = new Worker();
function shadow() {
  let worker: Worker = new Worker();
  worker = new Worker();
}
export function stable() { worker.execute(); }
let captured: Worker = new Worker();
function replace() { captured = new Worker(); }
export function reassigned() { captured.execute(); }
`;
  await engine.index(files({
    'main.ts': source,
    'workers.ts': 'export class Worker { execute() {} }\nexport class Alternate { execute() {} }\n',
  }));
  const facts = await engine.facts(true);
  assert.deepEqual(calls(facts, 'main.ts::stable'), ['workers.ts::Worker::execute']);
  const { id } = symbol(facts, 'main.ts::stable');
  const call = facts.relations.find(row => row.kind === 'calls' && row.source === id);
  assert.equal(call.authority, 'name_resolved');
  assert.equal(source.slice(call.startByte, call.endByte), 'worker.execute');
  assert.equal(unbound(facts, 'main.ts::stable', 'worker.execute'), false);
  assert.deepEqual(calls(facts, 'main.ts::reassigned'), []);
  assert.equal(unbound(facts, 'main.ts::reassigned', 'captured.execute'), true);
});

test('an edit of a factory return type rebinds receivers in unchanged files', async t => {
  const factory = 'import { Worker as Created, Alternate as Changed } from \'./workers\';\n' +
    'export async function makeWorker(): Promise<Created> { return new Created(); }\n';
  const tree = source => [
    ...files({
      'main.ts': "import { makeWorker as acquire } from './factory';\nclass Created { execute() {} }\n" +
        'export async function run() { const worker = await acquire(); const alias = worker; alias.execute(); }\n',
      'factory.ts': source,
      'workers.ts': 'export class Worker { execute() {} }\nexport class Alternate { execute() {} }\n',
    }),
    ...units(6, i => `unit${i}.ts`, i => `export const unit${i} = 1;`),
  ];
  const engine = open(t);
  const cold = open(t);
  const executes = facts => calls(facts, 'main.ts::run').filter(name => name.endsWith('::execute'));
  await engine.index(tree(factory));
  const first = await engine.facts(true);
  assert.deepEqual(executes(first), ['workers.ts::Worker::execute']);
  assert.equal(unbound(first, 'main.ts::run', 'alias.execute'), false);

  const changed = factory.replace('Promise<Created>', 'Promise<Changed>').replace('new Created()', 'new Changed()');
  const second = await edit(engine, cold, tree(factory), tree(changed));
  assert.deepEqual(executes(second), ['workers.ts::Alternate::execute']);
  assert.equal(symbol(second, 'main.ts::run').id, symbol(first, 'main.ts::run').id);

  const unsupported = changed.replace('Promise<Changed>', 'Promise<Created | Changed>');
  const third = await edit(engine, cold, tree(changed), tree(unsupported));
  assert.deepEqual(executes(third), []);
  assert.equal(unbound(third, 'main.ts::run', 'alias.execute'), true);
});

test('a reference that a local scope makes ambiguous stays open across edits', async t => {
  const clear = "import { scale } from './lib';\nexport function clear(): number { return scale(1); }\n";
  const shadowed = "import { scale } from './lib';\ndescribe('scope', () => {\n" +
    '  function scale(x: number) { return x; }\n  function scale(x: number) { return x + 1; }\n' +
    "  it('shadowed', () => { scale(1); });\n});\nexport function clear(): number { return scale(1); }\n";
  const tree = app => [
    ...files({ 'web/app.ts': app, 'web/lib.ts': 'export function scale(x: number) { return x * 2; }\n' }),
    ...units(7, i => `web/unit${i}.ts`, i => `export const unit${i} = 1;\n`),
  ];
  for (const [before, after, open] of [[clear, shadowed, 1], [shadowed, clear, 0]]) {
    const facts = await increment(t, tree(before), tree(after));
    assert.equal(facts.unresolved.filter(row => row.kind === 'calls' && row.name === 'scale').length, open);
    assert.equal(facts.relations.filter(row => row.kind === 'calls').length, 1);
  }
});

test('an increment keeps, reads and drops exactly the files that the roster names', async t => {
  const [a, b, c, d] = ['alpha', 'beta', 'gamma', 'delta'].map((name, i) =>
    ({ path: `src/${'abcd'[i]}.rs`, source: `pub fn ${name}() -> u32 { ${i} }\n` }));
  const edited = { ...d, source: 'pub fn delta_edited() -> u32 { 40 }\n' };
  const facts = await increment(t, [a, c, d], [a, b, edited]);
  assert.deepEqual(facts.symbols.filter(row => row.kind === 'function').map(row => row.qualifiedName).sort(),
    ['src/a.rs::alpha', 'src/b.rs::beta', 'src/d.rs::delta_edited']);
});

test('an empty Python suite does not refuse the generation', async t => {
  const engine = open(t);
  await engine.index(files({ 'src/hooks.py': 'def pending():\n    # leftover from a generator\n\n' +
    'def publish(value):\n    parsed = parse(value)\n    return validate(parsed)\n' }));
  const facts = await engine.facts();
  symbol(facts, 'src/hooks.py::pending');
  symbol(facts, 'src/hooks.py::publish');
});

const FIXTURES = join(__dirname, '../../tracedecay-code-extraction/fixtures/cross-file-calls');
const letters = '\\p{Alphabetic}\\p{N}_';

function fixture(language) {
  const root = join(FIXTURES, language);
  return readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name))
    .map(path => ({ path: path.slice(root.length + 1).replaceAll('\\', '/'), source: readFileSync(path, 'utf8') }))
    .sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
}

for (const language of ['rust', 'typescript', 'python', 'go', 'java', 'ruby']) {
  test(`shifting a ${language} file or renaming any symbol in it matches a full build`, async t => {
    const engine = open(t);
    const cold = open(t);
    const base = fixture(language);
    await engine.index(base);
    const facts = await engine.facts(true);
    let edits = 0;
    let moved = 0;
    for (const [at, file] of base.entries()) {
      if (/\.(toml|json|mod)$/.test(file.path)) continue;
      const names = new Set(facts.symbols.filter(row => row.path === file.path).map(row => row.name)
        .filter(name => new RegExp(`^[${letters}]+$`, 'u').test(name)));
      const sources = ['\n\n' + file.source, ...[...names].map(name =>
        file.source.replace(new RegExp(`(?<![${letters}])${name}(?![${letters}])`, 'gu'), `${name}Renamed`))];
      for (const source of sources) {
        const next = base.with(at, { ...file, source });
        const changed = await edit(engine, cold, base, next);
        // Undoing the edit has to give back the first answers.
        await engine.indexRetained([file], base.filter(row => row !== file).map(retain));
        assert.deepEqual(await engine.facts(true), facts);
        edits += 1;
        if (JSON.stringify(changed.relations) !== JSON.stringify(facts.relations)) moved += 1;
      }
    }
    t.diagnostic(JSON.stringify({ edits, moved }));
    assert.ok(edits > 0 && moved > 0);
  });
}
