const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Graph, covered, digest, open } = require('./support/graph.cjs');

// Index one file alone and read back what the engine keeps of it.
async function read(t, path, source) {
  const engine = open(t);
  const { coverage } = await engine.index([{ path, source }]);
  const graph = new Graph(await engine.facts());
  const { symbols, relations, unresolved } = graph.facts;
  const text = row => covered(source, row);
  symbols.sort((a, b) => a.startByte - b.startByte || b.endByte - a.endByte);
  const related = kind => graph.edges(kind).map(row => [row.from.qualifiedName, row.to.qualifiedName]).sort();
  return { coverage, symbols, relations, unresolved, text, related, shown: symbols.map(row => [row.name, text(row)]) };
}

const rust = (t, source, path = 'src/lib.rs') => read(t, path, source);
// Every call as short names of its caller and callee.
const calls = async (t, path, source) => (await read(t, path, source)).related('calls')
  .map(ends => ends.map(name => name.split('::').at(-1))).sort();

test('a symbol is shown with the blank text or comment beside it', async t => {
  for (const [source, shown] of [
    ['pub fn alpha() {}\n\npub fn beta() {}\n', [
      ['alpha', 'pub fn alpha() {}\n\n'],
      ['beta', 'pub fn beta() {}\n'],
    ]],
    ['pub fn alpha() {}\n// note\npub fn beta() {}\n', [
      ['alpha', 'pub fn alpha() {}\n'],
      ['beta', '// note\npub fn beta() {}\n'],
    ]],
    // A statement between two symbols is shown with neither.
    ['pub fn alpha() {}\nuse std::fmt;\npub fn beta() {}\n', [
      ['alpha', 'pub fn alpha() {}'],
      ['beta', 'pub fn beta() {}\n'],
    ]],
  ]) assert.deepEqual((await rust(t, source)).shown, shown);
});

test('a member is shown with its attributes', async t => {
  const { shown } = await rust(t,
    'pub enum DomainError {\n    #[error("starts late")]\n    InvalidTimeInterval,\n}\n');
  assert.match(shown.find(([name]) => name === 'InvalidTimeInterval')[1], /starts late/);
});

// A long symbol is planned in overlapping windows or at its members. What it
// shows must still be the whole declaration.
test('an oversized symbol is shown whole', async t => {
  const members = Array.from({ length: 80 }, (_, i) =>
    `    pub fn method_${i}() -> usize {\n        ${'1 + '.repeat(300)}1 // é\n    }\n`).join('');
  const source = `impl Big {\n${members}}\n`;
  assert.ok(source.length > 65536);
  const { shown } = await rust(t, source);
  assert.equal(shown.length, 81);
  assert.equal(shown[0][1], source);
  for (const [i, [name, text]] of shown.slice(1).entries()) {
    assert.equal(name, `method_${i}`);
    assert.ok(text.trimStart().startsWith(`pub fn method_${i}()`), name);
    assert.ok(text.trimEnd().endsWith('}'), name);
  }
  const minified = `pub fn minified() { let mut total = 0; ${'total += 1; '.repeat(6000)}}\n`;
  assert.deepEqual((await rust(t, minified)).shown, [['minified', minified]]);
});

test('files without declarations have no symbols and are complete', async t => {
  for (const source of ['', '   \n\n\t  \n', '// only a comment\n']) {
    const { symbols, coverage } = await rust(t, source);
    assert.deepEqual(symbols, [], JSON.stringify(source));
    assert.equal(coverage.filesIndexed, 1);
    assert.equal(coverage.filesPartial, 0);
  }
});

test('a final nesting cut publishes partial facts while syntax keeps the original source', async t => {
  const engine = open(t);
  const path = 'nested.js';
  // Removing the deep middle statement joins the surrounding expressions.
  const source = `${'!'.repeat(998)}x\nif(1){${'if(1)'.repeat(997)}x();}\n+y;`;
  const { coverage, partialPaths } = await engine.index([{ path, source }]);
  assert.deepEqual([coverage.filesIndexed, coverage.filesPartial, coverage.notRead, partialPaths], [1, 1, [], [path]]);

  const syntax = await engine.syntax(path);
  assert.equal(syntax.state, 'rows');
  assert.equal(syntax.digest, digest(source));
  assert.equal(syntax.nodes[3], Buffer.byteLength(source));
  assert.ok(syntax.names.includes('if_statement'));
});

// Two same-line methods share a kind, name and start line. Each relation must
// still bind to its own symbol.
test('same-line symbols bind relations to their own occurrence', async t => {
  const compact = await rust(t, 'struct A; struct B; fn alpha() {} fn beta() {} ' +
    'impl A { fn run() { alpha(); } } impl B { fn run() { beta(); } }\n');
  assert.deepEqual(compact.symbols.filter(row => row.kind === 'method').map(row => row.qualifiedName),
    ['src/lib.rs::A::run', 'src/lib.rs::B::run']);
  const bound = {
    contains: [['src/lib.rs::A', 'src/lib.rs::A::run'], ['src/lib.rs::B', 'src/lib.rs::B::run']],
    calls: [['src/lib.rs::A::run', 'src/lib.rs::alpha'], ['src/lib.rs::B::run', 'src/lib.rs::beta']],
  };
  // Separate lines change neither the relations nor the logical identities.
  const formatted = await rust(t, 'struct A;\nstruct B;\nfn alpha() {}\nfn beta() {}\n' +
    'impl A {\n    fn run() {\n        alpha();\n    }\n}\nimpl B {\n    fn run() {\n        beta();\n    }\n}\n');
  for (const file of [compact, formatted]) {
    for (const kind of ['contains', 'calls']) assert.deepEqual(file.related(kind), bound[kind]);
  }
  // Only the file, which is no symbol, leaves the relations to its six
  // declarations out of the graph.
  for (const file of [compact, formatted]) assert.equal(file.coverage.edgeAbstentions, 6);
  assert.equal(formatted.relations.length, compact.relations.length);
  const identities = file => file.symbols.map(row => [row.qualifiedName, row.kind, row.identity]).sort();
  assert.deepEqual(identities(formatted), identities(compact));
});

// A primitive type has no import or glob, so a function without calls states
// no relation. The second file shows that this is not a dead path.
test('a function without calls states no relation', async t => {
  const path = 'src/refresh_batch/file_0000.rs';
  const probe = await rust(t, 'pub fn refresh_probe_0000_000(input: u32) -> u32 { input + 0 }\n', path);
  assert.equal(probe.symbols.length, 1);
  assert.deepEqual(probe.relations, []);
  // The file still contains the function. That relation is counted, not lost.
  assert.equal(probe.coverage.edgeAbstentions, 1);
  for (const row of probe.unresolved) {
    assert.equal(row.name, 'u32');
    assert.ok(['type_of', 'returns'].includes(row.kind), row.kind);
  }
  const calling = await rust(t, 'pub fn caller() -> u32 { refresh_probe_0000_000(1) }\n' +
    'pub fn refresh_probe_0000_000(input: u32) -> u32 { input + 0 }\n', path);
  assert.equal(calling.related('calls').length, 1);
});

test('resolved calls keep the span of each invocation', async t => {
  const file = await rust(t,
    'pub fn target() {}\npub fn caller() {\n    let _label = "λ"; target();\n    target();\n}\n');
  assert.deepEqual(file.related('calls'), Array(2).fill(['src/lib.rs::caller', 'src/lib.rs::target']));
  const sites = file.relations.filter(row => row.kind === 'calls');
  assert.deepEqual(sites.map(file.text), ['target', 'target']);
  assert.notEqual(sites[0].startByte, sites[1].startByte);
});

test('a bare receiver method call does not invent a same-file caller', async t => {
  const file = await rust(t, `
fn prepare(value: i32) {}
fn push(value: i32) {}

struct Rows;
impl Rows {
    fn len(&self) -> usize { 0 }
    fn measure(&self) -> usize { self.len() }
}
trait Span {}
impl Span for Rows {
    fn wide(&self) -> usize { self.len() }
}

fn caller(items: Vec<i32>, rows: Rows) {
    let foreign = make();
    foreign.prepare(1);
    items.push(1);
    prepare(1);
    push(1);
    rows.len();
}
fn make() -> Vec<i32> { Vec::new() }
`.slice(1));
  // `self` and typed bindings still bind.
  assert.deepEqual(file.related('calls'), [
    ['<Rows as Span>::wide', 'Rows::len'],
    ['Rows::measure', 'Rows::len'],
    ['caller', 'Rows::len'],
    ['caller', 'make'],
    ['caller', 'prepare'],
    ['caller', 'push'],
  ].map(ends => ends.map(name => `src/lib.rs::${name}`)));
});

// A parameter, local or import that binds a bare name hides the file's own
// function of that name, so the call stays open.
test('a Go call through a local binding does not reach the file function', async t => {
  assert.deepEqual(await calls(t, 'p/p.go', `
package p

func double(n int) int { return n * 2 }

func byParam(double func(int) int) int { return double(1) }

func byLocal() int {
\tdouble := func(n int) int { return n }
\treturn double(2)
}

func byVar() int {
\tvar double = func(n int) int { return n }
\treturn double(3)
}

func byRange(fs []func(int) int) {
\tfor _, double := range fs {
\t\tdouble(4)
\t}
}

func byClosureParam() {
\tapply(func(double func(int) int) { double(5) })
}

type T struct{}

func (t T) byMethodParam(double func(int) int) int { return double(6) }

func (t T) direct() int { return double(7) }

func apply(f func(func(int) int)) {}

func plain(other func(int) int) int { return double(other(8)) }
`.slice(1)), [
    ['byClosureParam', 'apply'],
    ['direct', 'double'],
    ['plain', 'double'],
  ]);
});

test('a Python call through a local binding does not reach the file function', async t => {
  assert.deepEqual(await calls(t, 'p.py', `
def price(x):
    return x

def by_parameter(price):
    return price(1)

def by_local_import():
    from other import price
    return price(2)

def by_aliased_import():
    from other import cost as price
    return price(3)

def by_assignment():
    price = other.make()
    return price(4)

def by_loop(fs):
    for price in fs:
        price(5)

def by_lambda():
    return lambda price: price(6)

class Shop:
    def by_method_parameter(self, price):
        return price(7)

    def direct(self):
        return price(8)

def plain(other):
    return price(other(9))

def import_of_another_name():
    from other import cost
    return price(cost(10))
`.slice(1)), [
    ['direct', 'price'],
    ['import_of_another_name', 'price'],
    ['plain', 'price'],
  ]);
});

test('each call of a dotted chain keeps the span of its own method', async t => {
  const file = await rust(t, 'fn nested(builder: &WalkBuilder) { builder.repeat().repeat(); }\n');
  const sites = file.unresolved.filter(row => row.name.includes('.'));
  assert.equal(new Set(sites.map(row => row.startByte)).size, 2);
  for (const site of sites) assert.equal(file.text(site), 'repeat');
});

test('a local constructor call does not hide an imported one', async t => {
  const file = await read(t, 'use.ts', "import { Imported } from './other';\nclass Local {}\n" +
    'function make() { new Imported(); new Local(); }\n');
  assert.deepEqual(file.unresolved.map(file.text), ['Imported']);
});

test('a Rust receiver member is found behind comments and line breaks', async t => {
  for (const source of [
    'fn caller(args: &Args) { args.walk_builder()?.\n build(); }\n',
    'fn caller(args: &Args) { args.walk_builder()?. /* comment */ build(); }\n',
    'fn caller(args: &Args) { args.walk_builder()?. /* decoy.unused */ build::<u8>(); }\n',
  ]) {
    const file = await rust(t, source);
    const member = file.unresolved.find(row => row.name.endsWith('.build'));
    assert.ok(member, source);
    assert.equal(file.text(member), 'build');
  }
});

test('a call through one trait bound binds the method of that trait', async t => {
  const file = await rust(t, `
pub trait Processor {
    fn process(&self, input: u32) -> u32;
    fn via_self(&self, input: u32) -> u32 { self.process(input) }
}
pub trait Other { fn process(&self, input: u32) -> u32; }
pub struct Doubler;
impl Doubler { fn kick(&self, input: u32) -> u32 { self.process(input) } }
impl Processor for Doubler { fn process(&self, input: u32) -> u32 { input * 2 } }
pub fn via_dyn(processor: &dyn Processor, input: u32) -> u32 { processor.process(input) }
pub fn via_impl(processor: impl Processor + 'static, input: u32) -> u32 { processor.process(input) }
pub fn via_bound<T: Processor>(processor: &T, input: u32) -> u32 { processor.process(input) }
pub fn via_where<T>(processor: &T, input: u32) -> u32 where T: Processor { processor.process(input) }
pub fn ambiguous<T: Processor + Other>(processor: &T, input: u32) -> u32 { processor.process(input) }
`.slice(1));
  // Two bounds and a bare method name choose none.
  assert.deepEqual(file.related('calls'), [
    ['Doubler::kick', '<Doubler as Processor>::process'],
    ['Processor::via_self', 'Processor::process'],
    ['via_bound', 'Processor::process'],
    ['via_dyn', 'Processor::process'],
    ['via_impl', 'Processor::process'],
    ['via_where', 'Processor::process'],
  ].map(ends => ends.map(name => `src/lib.rs::${name}`)));
});

test('a self call in an inline module binds the method of the module type', async t => {
  const file = await rust(t, `
mod inner {
    pub struct Rows;
    trait Wide { fn wide(&self) -> usize; }
    impl Wide for Rows {
        fn wide(&self) -> usize { 1 }
    }
    impl Rows {
        fn len(&self) -> usize { 0 }
        fn measure(&self) -> usize { self.len() + self.wide() }
    }
}
`.slice(1));
  assert.deepEqual(file.related('calls'), [
    ['Rows::measure', '<Rows as Wide>::wide'],
    ['Rows::measure', 'Rows::len'],
  ].map(ends => ends.map(name => `src/lib.rs::inner::${name}`)));
  assert.deepEqual(file.unresolved.filter(row => row.kind === 'calls'), []);
});

test('a type path binds the only trait method of that type', async t => {
  const file = await rust(t, `
struct WalkEventIter;
struct WalkDir;
impl From<WalkDir> for WalkEventIter {
    fn from(it: WalkDir) -> WalkEventIter { WalkEventIter }
}
fn build(wd: WalkDir) {
    let _ = WalkEventIter::from(wd);
}
`.slice(1), 'src/walk.rs');
  assert.deepEqual(file.related('calls'),
    [['src/walk.rs::build', 'src/walk.rs::<WalkEventIter as From<WalkDir>>::from']]);
  assert.equal(file.relations.find(row => row.kind === 'calls').authority, 'syntax_exact');
  assert.ok(!file.unresolved.some(row => row.name === 'WalkEventIter::from'));
});

test('a type path keeps the inherent method when a trait has the same one', async t => {
  const file = await rust(t, `
struct Builder;
trait First { fn build(&self); }
impl Builder {
    fn build(&self) {}
}
impl First for Builder {
    fn build(&self) {}
}
fn assemble() {
    Builder::build(&Builder);
}
`.slice(1));
  assert.ok(file.symbols.some(row => row.qualifiedName === 'src/lib.rs::<Builder as First>::build'));
  assert.deepEqual(file.related('calls'), [['src/lib.rs::assemble', 'src/lib.rs::Builder::build']]);
});

test('a field type binds the struct and not an impl of the same name', async t => {
  const file = await rust(t, `
pub trait Processor { fn process(&self, value: i32) -> i32; }
pub struct Doubler;
impl Processor for Doubler {
    fn process(&self, value: i32) -> i32 { value * 2 }
}
pub struct Holder { pub processor: Doubler }
`.slice(1));
  assert.ok(file.symbols.some(row => row.name === 'Doubler' && row.kind === 'impl'));
  const field = file.symbols.find(row => row.name === 'processor');
  const types = file.relations.filter(row => row.source === field.id && row.kind === 'type_of');
  assert.equal(types.length, 1);
  assert.equal(types[0].target, file.symbols.find(row => row.name === 'Doubler' && row.kind === 'struct').id);
  assert.equal(file.text(types[0]), 'Doubler');
});

// #1199: a qualified name whose namespace is not in the file stays open, even
// when the file declares the short name. Extraction must not add a bare
// `Result` that would bind the local type.
test('a foreign namespace never binds a local type of the same name', async t => {
  const file = await rust(t, `
use std::fmt;

pub struct Result;

pub fn render(f: &mut fmt::Formatter<'_>) -> fmt::Result {
    write!(f, "rendered")
}
`.slice(1));
  const local = file.symbols.find(row => row.name === 'Result');
  assert.ok(local);
  assert.ok(!file.relations.some(row => row.target === local.id));
  assert.ok(!file.unresolved.some(row => row.name === 'Result'));
});
