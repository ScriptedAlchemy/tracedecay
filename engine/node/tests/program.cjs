const assert = require('node:assert/strict');
const { test } = require('node:test');
const { CodeEngine } = require(process.env.TRACEDECAY_ENGINE_ADDON);

function opened(t) {
  const engine = new CodeEngine('program.project', 'program.worktree');
  t.after(() => engine.close());
  return engine;
}

const rows = files => Object.entries(files).map(([path, source]) => ({ path, source }));

/** The files of a program by their paths. */
async function read(t, files, ...rest) {
  const texts = await opened(t).program(rows(files), ...rest);
  return Object.fromEntries(texts.map(text => JSON.parse(text)).map(file => [file.path, file]));
}

const steps = room => room.blocks.flatMap(block => block.operations);
const calls = file => file.definitions.flatMap(steps).filter(step => step.kind === 'call').map(({ text, binding }) => text + ' ' + binding);

const main = `import { helper as first } from './helper';
import { readFile } from 'node:fs';

export class Reader {
  static open = async (path: string) => first(path) ?? (await readFile(path));
  get size() { return this.open(1); }
}
export default function () { return new Reader(); }
first(1);
`;
const helper = 'export function helper(value: unknown) {\n  if (!value) throw new Error("none");\n  return value;\n}\n';

test('rooms and calls keep the addresses that notes are saved under', async t => {
  const program = await read(t, { 'src/main.ts': main, 'src/helper.ts': helper });
  assert.deepEqual(Object.keys(program), ['src/helper.ts', 'src/main.ts']);
  const rooms = Object.values(program).flatMap(file => file.definitions);
  assert.deepEqual(rooms.map(({ name, kind, owner, id }) => [name, kind, owner, id]), [
    ['helper', 'function', '', 'def-7a8ee262cd51427136cea0934f656d55'],
    ['open', 'arrow', 'Reader', 'def-ea9286e4f4d64ee6a665fb7e84e52e40'],
    ['size', 'getter', 'Reader', 'def-a49584e978bdb6929bd0a7310b16819a'],
    ['default', 'function', '', 'def-ba3ac0b1c082194784eaa30da32cf088'],
    ['<module>', 'module', '', 'def-3487db88778c3eb9baa9f1934eb336e8'],
  ]);
  assert.deepEqual(rooms.flatMap(steps).filter(step => step.kind === 'call').map(({ text, id }) => [text, id]), [
    ['new Error("none")', 'op-abdcee18f6cbc778f3d3d6bd3e2a8641-1'],
    ['first(path)', 'op-81584cabb169af43501f60e224074d90-1'],
    ['readFile(path)', 'op-ce3a88c344496190c35998de51d7e20e-1'],
    ['this.open(1)', 'op-f18eb5de0bd54f7e95a46ae055f5608d-1'],
    ['new Reader()', 'op-75732cc7bf328be551a3d430833066ff-1'],
    ['first(1)', 'op-7f68cd88042d6b9df264aaa8a4b24e9d-1'],
  ]);
});

test('a call into a file that was read with it is resolved, and one that leaves names its module', async t => {
  const { 'src/main.ts': file } = await read(t, { 'src/main.ts': main, 'src/helper.ts': helper });
  assert.deepEqual(calls(file), ['first(path) resolved', 'readFile(path) unresolved', 'this.open(1) unresolved', 'new Reader() unresolved', 'first(1) resolved']);
  assert.equal(steps(file.definitions[0]).find(step => step.text === 'readFile(path)').externalModule, 'node:fs');
  assert.deepEqual([file.status, file.limitations[0]], ['partial', 'Module "node:fs" is outside the resolved source graph.']);
});

test('an entry brings only what it imports, and names come without their bodies', async t => {
  const files = { 'src/main.ts': main, 'src/helper.ts': helper, 'src/other.ts': 'export function other() {}' };
  assert.deepEqual(Object.keys(await read(t, files, 'src/main.ts')), ['src/helper.ts', 'src/main.ts']);
  assert.deepEqual(Object.keys(await read(t, files, 'src/gone.ts')), []);
  const named = await read(t, files, undefined, true);
  assert.deepEqual(named['src/main.ts'].definitions.map(room => [room.name, room.blocks]), [['open', []], ['size', []], ['default', []], ['<module>', []]]);
});

test('files need no index and leave the active one alone', async t => {
  const engine = opened(t);
  await engine.index([{ path: 'src/lib.rs', source: 'pub fn kept() {}' }]);
  await engine.program(rows({ 'a.ts': 'f();' }));
  await engine.shapes(rows({ 'a.ts': 'f();' }));
  assert.deepEqual((await engine.facts()).symbols.map(symbol => symbol.name), ['kept']);
  assert.throws(() => engine.program('abc'), { code: 'ArrayExpected' });
  assert.throws(() => engine.program([], '/etc/hosts'), { code: 'InvalidArg' });
  assert.throws(() => engine.program([], undefined, 1), { code: 'BooleanExpected' });
});

// Syntax of the language that the parser's grammar lacks or reads as something else.
for (const [what, source, expected, path = 'a.ts'] of [
  ['an import in a type', 'let a: typeof import("./b")[]; f<import("./c").D>(a);', ['f<import("./c").D>(a) unresolved']],
  ['variance', 'interface A<in out T, const U> { t: T } f();', ['f() unresolved']],
  ['types passed on by a star', 'export type * from "./b"; f();', ['f() unresolved']],
  ['a generic template', 'const a = g(sql<{ a: string; b: number }>`x${f()}`);', ['g(sql<{ a: string; b: number }>`x${f()}`) unresolved']],
  ['generic calls between commas', 'g(await f<Record<string, number>, {}>(1), h<A, B>(2));',
    ['f<Record<string, number>, {}>(1) unresolved', 'h<A, B>(2) unresolved', 'g(await f<Record<string, number>, {}>(1), h<A, B>(2)) unresolved']],
  ['comparisons between commas', 'g(a < b, c > (d));', ['g(a < b, c > (d)) unresolved'], 'a.js'],
  ['a call of a call with types', 'f("a")<string, number>(b);', ['f("a") unresolved', 'f("a")<string, number>(b) unresolved']],
  ['generic signatures without semicolons', 'type A = {\n  <B>(b: B): <C>(c: C) => B & C\n  // two\n  <B, C>(b: B): B & C\n}\nf();', ['f() unresolved']],
  ['a generic arrow behind an arrow', 'const a = (b: B) =>\n  <C>(c: C) => f(c);', ['f(c) unresolved']],
  ['ampersands in markup', 'const a = <p title="b&c=d">e & f &amp; {b(() => g())} & h & i</p>;', ['g() unresolved'], 'a.tsx'],
  ['a raw template', 'f(String.raw`C:\\users\\x${g()}\\u`);', ['f(String.raw`C:\\users\\x${g()}\\u`) unresolved']],
  ['a lone carriage return', 'f()\rg()', ['f() unresolved', 'g() unresolved']],
  ['types behind operators', 'f(a ?? b!, await c as D, !d as E);', ['f(a ?? b!, await c as D, !d as E) unresolved']],
]) test('reads ' + what, async t => {
  const { [path]: file } = await read(t, { [path]: source });
  assert.deepEqual(file.diagnostics, []);
  assert.deepEqual(calls(file), expected);
});

test('a file with a gap keeps the rest, and calls into it are no longer sure', async t => {
  const { 'a.ts': broken, 'b.ts': caller } = await read(t, {
    'a.ts': 'export function whole() { return 1; }\n\nexport function half( {\n', 'b.ts': 'import { whole } from "./a"; whole();' });
  assert.equal(broken.status, 'partial');
  assert.equal(broken.definitions[0].name, 'whole');
  assert.ok(broken.diagnostics.length > 0 && broken.diagnostics.every(row => row.line >= 3 && row.source === 'TraceDecay'));
  assert.match(broken.limitations.join(' '), /could not read part of this file/);
  assert.deepEqual(calls(caller), ['whole() candidate']);
  const { 'c.ts': open } = await read(t, { 'c.ts': 'function f() {\n  g();\n' });
  assert.deepEqual(open.diagnostics.map(row => row.line), [3]);
});

test('a file too deep to draw is refused alone', async t => {
  const deep = levels => `export function deep() { return ${'('.repeat(levels)}1${')'.repeat(levels)}; }`;
  const files = await read(t, { 'a.ts': deep(3_000), 'b.ts': deep(200_000), 'c.ts': 'export function other() {}' });
  assert.deepEqual(Object.values(files).map(file => [file.status, file.definitions.length]), [['analyzed', 1], ['failed', 0], ['analyzed', 1]]);
  assert.deepEqual(files['b.ts'].limitations, ['This file is nested too deeply to analyze.']);
});

test('a body that repeats too much of the source is emptied alone', async t => {
  const levels = 1_500, long = '"' + 'x'.repeat(100_000) + '"';
  const { 'a.ts': file } = await read(t, { 'a.ts': `export const f = () => ${'('.repeat(levels)}${long}${' + 1)'.repeat(levels)};\nexport function g() { return 1; }` });
  assert.deepEqual(file.definitions.map(room => [room.name, room.blocks.length > 0]), [['f', false], ['g', true], ['<module>', true]]);
  assert.match(file.definitions[0].limitations[0], /repeats more source text/);
});

test('modules that pass a name around in circles end somewhere', async t => {
  const files = await read(t, {
    'a.ts': "export * from './b'; export * from './c';", 'b.ts': "export { x } from './a';", 'c.ts': 'export function x() {}',
    'd.ts': "import { x } from './a'; x(); import p = q.r; import q = p.r; p();" });
  assert.deepEqual(calls(files['d.ts']), ['x() unresolved', 'p() unresolved']);
});

test('the first of two declarations that exclude each other is the one that a name means', async t => {
  const { 'a.ts': file } = await read(t, { 'a.ts': 'const f = () => 1; const f = () => 2; f(); enum E { A } const E = () => 3; E();' });
  const [first] = file.definitions;
  assert.deepEqual(steps(file.definitions.at(-1)).filter(step => step.kind === 'call').map(step => [step.text, step.target]), [['f()', first.id], ['E()', undefined]]);
});

test('the shape of a file follows its syntax and names and nothing else', async t => {
  const [shape, spaced, renamed, broken, empty] = (await opened(t).shapes(rows({
    'a.ts': main, 'b.ts': '// note\n' + main.replaceAll('\n', '\n\n'), 'c.ts': main.replaceAll('Reader', 'Writer'), 'd.ts': main + '}', 'e.ts': '' }))).map(text => JSON.parse(text));
  assert.deepEqual(shape, { declarations: 5, functions: 2, classes: 1, methods: 1, types: 0, fields: 1, imports: 2, calls: 5,
    branches: 0, loops: 0, awaits: 1, writes: 0, exports: 2, shape: 208869889 });
  assert.deepEqual(spaced, shape);
  assert.deepEqual([renamed.calls, renamed.shape === shape.shape], [shape.calls, false]);
  assert.equal(broken, null);
  assert.equal(empty.declarations, 0);
});
