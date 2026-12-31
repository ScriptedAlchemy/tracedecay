const assert = require('node:assert/strict');
const { test } = require('node:test');
const { digest, files, open } = require('./support/graph.cjs');

const json = value => JSON.stringify(value);
const size = value => Buffer.byteLength(json(value));
const names = page => page.rows.nodes.map(node => node.name);
const sources = files({
  'src/a.ts': '\uFEFFimport { greet } from "./b";\nimport lost from "nowhere";\nexport function caller() { "😀"; return greet(); }\nfunction spare() {}\n',
  'src/b.ts': 'export function greet() { return 1; }\nfunction greeting() {}\n',
  'tests/c.ts': 'function greet_check() {}\n',
});

test('a page keeps its property order and says where a declaration stands for an editor', async t => {
  const engine = open(t);
  await engine.index(sources);
  const page = await engine.search(['GREET'], 50, [{ path: 'src/b.ts', tier: 2 }], { identity: true });
  assert.deepEqual(Object.keys(page), ['summary', 'notRead', 'unresolvedImports', 'withheld', 'rows']);
  assert.deepEqual(Object.keys(page.rows), ['nodes', 'files', 'sourceDigests', 'resultLimitReached', 'matches']);
  // The exact name comes first. A copy of another project ranks behind a test.
  assert.deepEqual(page.rows.matches.map(row => [row.symbol.name, row.score, row.highlights]),
    [['greet', 4, []], ['greet_check', 3, []], ['greeting', 3, []]]);
  assert.deepEqual(page.rows.matches.map(row => row.symbol), page.rows.nodes);
  const [{ id, identity, ...node }] = page.rows.nodes;
  assert.match(id, /^symbol\.v1\.sha256:[0-9a-f]{64}$/);
  assert.match(identity, /^sha256:[0-9a-f]{64}$/);
  assert.equal(json(node), json({ name: 'greet', qualifiedName: 'src/b.ts::greet', kind: 'function', language: 'typescript',
    path: 'src/b.ts', startLine: 1, endLine: 1, startColumn: 7, endColumn: 37, signature: 'function greet()', isExported: true }));
  assert.equal(json(page.rows.files), json([{ path: 'src/b.ts' }, { path: 'tests/c.ts' }]));
  assert.equal(page.rows.sourceDigests[0].digest, digest(sources[1].source).slice('sha256:'.length));
  assert.equal((await engine.search(['greet'], 1, [])).rows.resultLimitReached, true);
  assert.ok(!('identity' in (await engine.search(['greet'], 1, [])).rows.nodes[0]));

  const uses = await engine.dependencies('src/b.ts', 'imported-by', 50);
  assert.equal(uses.unresolvedImports, true);
  assert.deepEqual(names(uses), ['b.ts', 'a.ts', 'caller', 'spare', './b', 'nowhere']);
  const [, file, caller, , statement] = uses.rows.nodes;
  // Columns count UTF-16 units, and the first line starts behind the signature.
  assert.deepEqual([caller.startLine, caller.startColumn, caller.endColumn], [3, 7, 'export function caller() { "😀"; return greet(); }'.length]);
  assert.equal(json(file), json({ id: 'file:src/a.ts', name: 'a.ts', qualifiedName: 'src/a.ts', kind: 'file', language: 'typescript',
    path: 'src/a.ts', startLine: 1, startColumn: 0, endLine: 5, endColumn: 0, signature: null, isExported: false }));
  assert.equal(json(statement), json({ id: 'import:src/a.ts:3', kind: 'import', name: './b', qualifiedName: './b', path: 'src/a.ts',
    language: 'typescript', startLine: 1, startColumn: 0, endLine: 1, endColumn: 28, signature: null, isExported: false }));
  assert.deepEqual(names(await engine.dependencies('src/a.ts', 'imports', 50)), ['a.ts', 'b.ts', 'greet', 'greeting']);
  assert.equal((await engine.dependencies('src/none.ts', 'imports', 50)).rows, undefined);
});

test('a bounded dependency page keeps a connecting edge for every displayed file', async t => {
  const engine = open(t);
  const to = 'defs.ts';
  await engine.index(files({
    [to]: 'export function greet() {}\nexport function other() {}\n',
    ...Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`use${i}.ts`,
      'import { greet, other } from "./defs";\nimport "./defs";\nexport function here() { "😀"; greet(); other(); }\n'])),
  }));
  const edges = ({ rows }) => rows.edges;
  const evidence = edge => [edge.kind, edge.line, edge.column, edge.referenceName, edge.resolvedBy, edge.evidenceGrade];
  const outgoing = await engine.dependencies('use0.ts', 'imports', 10);
  assert.deepEqual(edges(outgoing).map(evidence), [
    ['imports', 1, 0, './defs', 'name_resolved', 'static-candidate'],
    ['imports', 2, 0, './defs', 'name_resolved', 'static-candidate'],
    ['calls', 3, 'export function here() { "😀"; '.length, 'greet', 'name_resolved', 'static-candidate'],
  ]);
  const read = (limit, frame) => engine.dependencies(to, 'imported-by', limit, { frame });
  const whole = await read(200);
  assert.deepEqual(edges(whole).slice(0, 8).map(edge => edge.source), whole.rows.nodes.slice(1, 9).map(node => node.id));
  assert.deepEqual(edges(whole).filter(edge => edge.source === 'file:use0.ts'), edges(outgoing));
  const host = 150;
  const bytes = host + size(whole.rows);
  const exact = await read(200, { bytes, host });
  assert.deepEqual(exact.rows, whole.rows);
  const tight = Math.floor(bytes * 0.45);
  for (const { rows } of [await read(4), await read(200, { bytes: tight, host })]) {
    assert.equal(rows.resultLimitReached, true);
    assert.ok(rows.nodes.length > 1);
    assert.equal(rows.nodes[0].id, 'file:' + to);
    const neighbors = rows.nodes.filter(node => node.kind === 'file').slice(1);
    assert.deepEqual(rows.edges.slice(0, neighbors.length).map(edge => edge.source), neighbors.map(node => node.id));
    assert.ok(rows.edges.every(edge => edge.target === 'file:' + to && neighbors.some(node => node.id === edge.source)));
    assert.deepEqual(rows.files.map(file => file.path), [to, ...neighbors.map(node => node.path)]);
  }
  assert.ok(host + size((await read(200, { bytes: tight, host })).rows) <= tight);
});

test('a page that has to share a frame is cut until all of it fits', async t => {
  const engine = open(t);
  const wide = Array.from({ length: 30 }, (_, i) => `face${i} = "\\n😀"`).join(', ');
  await engine.index(files({ 'src/wide.ts': Array.from({ length: 40 }, (_, i) => `export function wide${i}(${wide}) {}\n`).join('') }));
  const host = 100;
  const whole = await engine.search(['wide'], 40, [], { identity: true });
  const fits = bytes => engine.search(['wide'], 40, [], { identity: true, frame: { bytes, host } });
  const total = host + size(whole.rows);
  assert.deepEqual((await fits(total)).rows, whole.rows);
  const cut = await fits(total - 1);
  assert.equal(cut.rows.matches.length, 40);
  assert.ok(cut.rows.nodes.every(node => node.signature.endsWith('…') && node.signature.length <= 161 && node.signature.isWellFormed()));
  for (let bytes = total; bytes > 200; bytes = Math.floor(bytes * 0.7)) {
    const { rows } = await fits(bytes);
    if (rows) assert.ok(host + size(rows) <= bytes && rows.nodes.length > 0, String(bytes));
  }
  assert.equal((await fits(host)).rows, undefined);
});

test('a review names what the host has to count and shows the hints that nothing uses unseen', async t => {
  const engine = open(t);
  const contents = files({
    'a.py': '@app.route("/")\ndef _index(): pass\ndef _spare(): pass\ndef _used(): pass\n_used()\n@app.task\nclass Job: pass\ndef open_task(): pass\n',
    'b.c': '__attribute__ ( (constructor) ) static void boot(void) {}\nstatic void idle(void) {}\n',
    'c.js': 'function online() {}\nonl\\u0069ne();\nfunction rest() {}\nfunction main() {}\nexport function shown() {}\n',
    'd.rs': '#[no_mangle]\npub fn called() {}\n#[derive(Debug)]\npub struct Shelf;\n#[test]\nfn checks() {}\n',
  });
  await engine.index(contents);
  const { names: counted, withheld } = await engine.unusedCandidates();
  assert.deepEqual([withheld, counted.toSorted()], [false, ['_index', '_spare', 'boot', 'idle', 'online', 'rest']]);
  for (const [path, hints, left] of [['a.py', ['_index', '_spare', 'Job', 'open_task'], ['_spare', 'open_task']], ['b.c', ['boot', 'idle'], ['idle']],
    ['c.js', ['online', 'rest', 'shown'], ['rest', 'shown']], ['d.rs', ['called', 'Shelf', 'checks'], ['Shelf']]]) {
    const page = await engine.unused(hints.map(name => [path, name]), 50);
    assert.deepEqual(names(page), left, path);
    assert.deepEqual([page.rows.files, page.rows.resultLimitReached], [[{ path }], false]);
  }
  // A hint names one file. Its namesakes elsewhere are other declarations.
  assert.deepEqual(names(await engine.unused([['a.py', 'rest'], ['none.js', 'rest'], ['c.js']], 50)), []);
  const cut = await engine.unused([['b.c', 'idle'], ['c.js', 'rest'], ['c.js', 'shown']], 2, { identity: true });
  assert.deepEqual([names(cut), cut.rows.resultLimitReached, 'identity' in cut.rows.nodes[0]], [['idle', 'rest'], true, true]);
  await engine.index(files({ 'c.js': 'function rest() {}\n', 'deep.swift': '/*'.repeat(5000) }));
  assert.deepEqual(await engine.unusedCandidates(), { names: [], withheld: true });
});

test('a listing for a review holds what each file spells once and what it says about others', async t => {
  const engine = open(t);
  const rows = await engine.declarationNames(files({
    'src/a.ts': "import { x } from './b';\nfunction once() {}\nfunction twice() {}\ntwice();\nexport function shown() {}\nexport type Kind = string;\n" +
      'export class Shop { sell() {} }\nexport const { part } = x;\nexport namespace Inner { export const deep = 1; }\n',
    'src/a.test.ts': 'function idle() {}\n',
    'src/types.d.ts': 'export interface Ambient { a: string }\n',
    'src/broken.ts': 'function ( {\nexport function odd() {}\n',
    'Shop.java': 'public class Shop { private void spare() {} public void sell() {} }\n',
    'notes.txt': 'function no() {}\n',
  }), true);
  const at = Object.fromEntries(rows.map(row => [row.path, row]));
  assert.deepEqual([at['src/a.ts'].functions, at['src/a.ts'].exports], [['once'], ['shown', 'Kind', 'Shop']]);
  assert.equal(at['src/a.ts'].leads, (await engine.leads([['src/a.ts', "import { x } from './b';\n"]]))[0]);
  assert.deepEqual(['functions', 'exports', 'test'].map(key => at['src/a.test.ts'][key]), [[], [], true]);
  assert.deepEqual(at['src/types.d.ts'].exports, []);
  assert.deepEqual([at['src/broken.ts'].partial, at['src/broken.ts'].functions, at['src/broken.ts'].exports], [true, [], []]);
  assert.deepEqual([at['Shop.java'].functions, at['Shop.java'].exports], [['spare'], []]);
  assert.ok(!('functions' in at['notes.txt']));
  assert.ok(!('functions' in (await engine.declarationNames(files({ 'a.ts': 'function a() {}' })))[0]));
});

test('the texts of a file come without its code, its comments and the paths of its imports', async t => {
  const engine = open(t);
  assert.deepEqual(await engine.texts([
    ['a.ts', "import a from './one';\nconst two = 'three'; // 'four'\nuse(`five ${six} ${'seven'}`);\n"], ['a.rs', '#[serde(with = "one")]\nfn two() {}\n'], ['a.txt', "const one = 'two';\n"],
  ]), ['three\nfive \n \nseven\n', 'one\n', "const one = 'two';\n"]);
  await assert.rejects(engine.texts([['a.ts']]), /a source has a path and a text/);
});

test('a map connects files first, names its edges by the sample and makes room for a review', async t => {
  const engine = open(t);
  const uses = Array.from({ length: 60 }, (_, i) => `export function use${i}() { greet(); use${(i + 1) % 60}(); }`).join('\n');
  const contents = files({ 'a.ts': `import { greet } from './b';\n${uses}\nfunction idle() {}\n`, 'b.ts': 'export function greet() {}\n' });
  await engine.index(contents);
  const read = (names, frame) => engine.map('sample', ['b.ts', 'a.ts'], ['a.ts', 'gone.ts'], names, { frame });
  const whole = await read(['idle']);
  assert.deepEqual(Object.keys(whole), ['notRead', 'guesses', 'uncheckedImports', 'structures', 'rows']);
  assert.deepEqual(Object.keys(whole.rows), ['nodes', 'edges', 'filesIndexed', 'unresolved', 'truncated', 'unused']);
  assert.equal(json((({ shape: _, ...row }) => row)(whole.structures[0])), json({ path: 'a.ts', basis: 'graph',
    declarations: whole.structures[0].declarations, functions: 61, classes: 0, methods: 0, types: 0, fields: 0, imports: 1, calls: 120,
    branches: 0, loops: 0, awaits: 0, writes: 0, exports: 0 }));
  const paths = new Map(whole.rows.nodes.map(node => [node.id, node.path]));
  const cross = edge => paths.get(edge.source) !== paths.get(edge.target);
  const roads = whole.rows.edges.filter(cross);
  assert.ok(roads.length >= 62 && whole.rows.edges.slice(0, roads.length).every(cross));
  for (const { id, source, target, kind, authority } of whole.rows.edges) {
    assert.equal(id, digest(json(['sample', source, target, kind, authority])).slice('sha256:'.length));
  }
  const [{ id: _, ...idle }] = whole.rows.unused.candidates;
  assert.deepEqual(idle, { path: 'a.ts', name: 'idle', startLine: 62 });
  assert.equal((await read()).rows.unused, undefined);

  const host = 200, notes = 900;
  const total = host + size((await read()).rows);
  // The review and its notes take the room of calls inside one file.
  const shared = await read(['idle'], { bytes: total, host, notes });
  assert.ok(host + notes + size(shared.rows) <= total + 1);
  assert.deepEqual(shared.rows.unused.candidates.length, 1);
  assert.deepEqual(shared.rows.edges.filter(cross), roads);
  // Without room for it, the connections between files stay.
  const tight = await read(['idle'], { bytes: host + 60 * size(roads[0]), host, notes: 1e6 });
  assert.equal(tight.rows.unused, undefined);
  assert.ok(tight.rows.edges.length > 0 && host + size(tight.rows) <= host + 60 * size(roads[0]));
  assert.equal((await read(['idle'], { bytes: 90, host: 80 })).rows, undefined);
});

test('an outline answers until the next index and never touches the graph', async t => {
  const engine = open(t);
  const found = async () => (await engine.search(['f'], 50, [])).rows.nodes.map(node => node.name);
  const source = 'export function first() {}\nexport function follow() { first(); }\n';
  await engine.index(files({ 'a.ts': source }));
  const row = { path: 'a.ts', digest: digest(source) };
  const edges = async () => (await engine.facts()).relations.length;
  assert.equal(await edges(), 1);
  const { summary } = await engine.outline(files({ 'b.ts': 'export function further() { first(); }\n' }), [row]);
  const { symbols } = await engine.facts();
  assert.deepEqual(summary, { nodes: symbols.length, edges: 0, files: 2, pending: 0, indexedLanguages: ['typescript'] });
  assert.deepEqual([await found(), await edges()], [['first', 'follow', 'further'], 0]);
  // A sample hides it, and a retained row must come from what was seen last.
  engine.beginSample();
  await engine.index(files({ 'c.ts': 'function fresh() {}\n' }));
  assert.deepEqual(await found(), ['fresh']);
  await engine.outline(files({ 'c.ts': 'function fewer() {}\n' }));
  assert.deepEqual(await found(), ['fewer']);
  engine.endSample();
  assert.deepEqual(await found(), ['first', 'follow', 'further']);
  await engine.outline([], [row]);
  assert.deepEqual(await found(), ['first', 'follow']);
  await assert.rejects(engine.outline(files({ 'a.ts': 'x' }), [{ path: 'b.ts', digest: row.digest }]), { code: 'InvalidArg' });
  assert.deepEqual(await found(), ['first', 'follow']);
  const cancelled = engine.outline(files({ 'd.ts': 'function fourth() {}\n' }));
  assert.equal(engine.cancel(), true);
  await assert.rejects(cancelled, { code: 'Cancelled' });
  assert.deepEqual(await found(), ['first', 'follow']);
  await engine.indexRetained([], [row]);
  assert.equal(await edges(), 1);
  assert.deepEqual(await found(), ['first', 'follow']);
});

test('an opened file lists its rooms and calls, and a search lists names in any case', async t => {
  const engine = open(t);
  const go = 'package shop\n\nvar open = true\n\nfunc (s *Shop) Greet() { helper(); helper() }\n\nfunc helper() {}\n';
  await engine.index(files({ 'shop.go': go, 'other.go': 'package shop\n\nfunc user() { helper() }\n' }));
  const room = await engine.places('shop.go');
  assert.deepEqual(Object.keys(room), ['notRead', 'files']);
  assert.deepEqual(room.files.map(file => Object.keys(file)), [['path', 'language', 'definitions', 'calls']]);
  const [{ definitions, calls }] = room.files;
  const at = Object.fromEntries(definitions.map(row => [row.name, row]));
  const { id, startByte, endByte, ...greet } = at.Greet;
  assert.equal(json(greet), json({ name: 'Greet', kind: 'method', owner: 'Shop', line: 5, endLine: 5 }));
  assert.equal(go.slice(startByte, endByte).trim(), 'func (s *Shop) Greet() { helper(); helper() }');
  assert.deepEqual([at.open.kind, at.open.owner], ['var', '']);
  // The call from the other file belongs to a relation between files.
  const first = go.indexOf('helper'), second = go.indexOf('helper', first + 1);
  assert.equal(json(calls), json([first, second].map(start => ({ source: id, target: at.helper.id,
    authority: 'syntax_exact', startByte: start, endByte: start + 6, listed: true, line: 5 }))));

  const found = await engine.places(undefined, 'HELP');
  assert.deepEqual(found.files.map(file => [file.path, file.definitions.map(row => row.name), 'calls' in file]),
    [['other.go', [], false], ['shop.go', ['helper'], false]]);
  assert.equal('startByte' in found.files[1].definitions[0], false);
  assert.deepEqual(await engine.places('none.go'), { notRead: [], files: [] });
});

test('a question about a whole file names its importers and tells its declarations apart', async t => {
  const engine = open(t);
  const [first, second] = files({
    'src/a.ts': 'export class A { run() {} }\nexport class B { run() {} }\n',
    'src/b.ts': '// first\nimport "./a";\nimport { A } from "./a";\nexport const used = new A();\n',
  });
  await engine.index([first, second]);
  const whole = await engine.impact('src/a.ts');
  assert.deepEqual(whole.importers, [{ path: 'src/b.ts', sha256: digest(second.source).slice('sha256:'.length), line: 2 }]);
  assert.deepEqual(whole.symbols.filter(row => row.name === 'run').map(row => row.qualifiedName), ['src/a.ts::A::run', 'src/a.ts::B::run']);
  assert.ok(whole.symbols.filter(row => row.name !== 'run').every(row => !('qualifiedName' in row)));
  assert.deepEqual((await engine.impact('src/b.ts')).importers, []);
  const one = await engine.impact('src/a.ts', 'A');
  assert.ok(!('importers' in one) && !('leftOut' in one));
});
