const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, nodeId, read, syntax } = require('../support.cjs');

/** The first function or method with this name or qualified name. */
function callable(file, name) {
  const found = file.all('function', 'method').find(node => [node.name, node.qualifiedName].includes(name));
  assert.ok(found, `missing ${name}`);
  return found;
}

test('test_rust_cfg_attribute_in_struct_pattern_field', async () => {
  const file = await read('test.rs', `
struct Context {
    live: bool,
    test_runtime: bool,
}

fn destructure(context: Context) {
    let Context {
        live,
        #[cfg(test)]
        test_runtime,
    } = context;
    let _ = (live, test_runtime);
}
`);
  assert.equal(file.lost, null, 'the grammar must accept attributes on struct-pattern fields');
});

test('test_rust_file_node_is_root', async () => {
  const file = await extract('test.rs', 'fn main() {}');
  assert.deepEqual(file.names('file'), ['test.rs']);
});

test('test_rust_function', async () => {
  const file = await extract('math.rs', `
/// Adds two numbers.
pub fn add(a: i32, b: i32) -> i32 {
    a + b
}

fn helper() {}
`);
  assert.deepEqual(file.all('function').map(node => [node.name, node.visibility, node.signature]), [
    ['add', 'public', 'pub fn add(a: i32, b: i32) -> i32'],
    ['helper', 'private', 'fn helper()'],
  ]);
});

test('test_rust_async_function', async () => {
  const file = await extract('async.rs', `
pub async fn fetch_data() -> String {
    String::new()
}
`);
  assert.deepEqual(file.all('function').map(node => [node.name, node.async]), [['fetch_data', true]]);
});

test('test_rust_struct_and_fields', async () => {
  const file = await extract('types.rs', `
pub struct Point {
    pub x: f64,
    pub y: f64,
    label: String,
}
`);
  assert.deepEqual(file.all('struct').map(node => [node.name, node.visibility]), [['Point', 'public']]);
  assert.deepEqual(file.all('field').map(node => [node.name, node.visibility]), [
    ['x', 'public'], ['y', 'public'], ['label', 'private'],
  ]);
});

test('test_rust_enum_and_variants', async () => {
  const file = await extract('color.rs', `
pub enum Color {
    Red,
    Green,
    Blue(u8, u8, u8),
}
`);
  assert.deepEqual(file.names('enum'), ['Color']);
  assert.deepEqual(file.names('enum_variant'), ['Red', 'Green', 'Blue']);
});

test('test_rust_trait', async () => {
  const file = await extract('draw.rs', `
pub trait Drawable {
    fn draw(&self);
    fn area(&self) -> f64;
}
`);
  assert.deepEqual(file.all('trait').map(node => [node.name, node.visibility]), [['Drawable', 'public']]);
  // Members are as visible as their trait.
  assert.deepEqual(file.all('method').map(node => [node.name, node.visibility]), [
    ['draw', 'public'], ['area', 'public'],
  ]);
});

test('test_rust_impl_block', async () => {
  const file = await extract('rect.rs', `
struct Rect { w: f64, h: f64 }

impl Rect {
    pub fn new(w: f64, h: f64) -> Self {
        Rect { w, h }
    }

    pub fn area(&self) -> f64 {
        self.w * self.h
    }
}
`);
  assert.equal(file.all('impl').length, 1);
  assert.deepEqual(file.names('method'), ['new', 'area']);
  assert.deepEqual(file.pairs('contains'), [
    ['rect.rs', 'Rect'], ['Rect', 'w'], ['Rect', 'h'], ['rect.rs', 'Rect'], ['Rect', 'new'], ['Rect', 'area'],
  ]);
});

test('test_rust_use_declarations', async () => {
  const file = await extract('imports.rs', `
mod read;
use crate::target::{helper, nested::{other as alias}};
use crate::OrderLine;
pub use read::{self, Item, nested::{Detail as PublicDetail}};
use std::collections::HashMap;
use std::io::{self, Read};
`);
  assert.equal(file.all('use').length, 5);
  const row = ({ module, imported, local, relative, public: open }) => [module, imported, local, relative, open];
  assert.deepEqual(file.imports.map(row), [
    ['crate::target', 'helper', 'helper', true, false],
    ['crate::target::nested', 'other', 'alias', true, false],
    ['crate', 'OrderLine', 'OrderLine', true, false],
    // A path that starts at a module of this file is relative to it.
    ['self', 'read', 'read', true, true],
    ['self::read', 'Item', 'Item', true, true],
    ['self::read::nested', 'Detail', 'PublicDetail', true, true],
    ['std::collections', 'HashMap', 'HashMap', false, false],
    ['std', 'io', 'io', false, false],
    ['std::io', 'Read', 'Read', false, false],
  ]);
});

test('test_rust_restricted_reexports_are_not_public_import_evidence', async () => {
  const file = await extract('reexports.rs', `
mod read;
pub use read::Open;
pub(crate) use read::CrateOnly;
pub(super) use read::ParentOnly;
pub(self) use read::SelfOnly;
pub(in crate::read) use read::InOnly;
use read::Private;
`);
  assert.deepEqual(file.imports.map(row => [row.local, row.public, row.scope]), [
    ['Open', true, null],
    ['CrateOnly', false, 'crate'],
    ['ParentOnly', false, 'super'],
    ['SelfOnly', false, 'self'],
    ['InOnly', false, { module: 'read' }],
    ['Private', false, null],
  ]);
});

test('test_rust_const_and_static', async () => {
  const file = await extract('consts.rs', `
pub const MAX_SIZE: usize = 1024;
static COUNTER: u32 = 0;
`);
  assert.deepEqual(file.names('const'), ['MAX_SIZE']);
  assert.deepEqual(file.names('static'), ['COUNTER']);
});

test('test_rust_type_alias', async () => {
  const file = await extract('types.rs', `
pub type Result<T> = std::result::Result<T, Error>;
`);
  assert.deepEqual(file.names('type_alias'), ['Result']);
});

test('test_rust_module', async () => {
  const file = await extract('lib.rs', `
pub mod inner {
    pub fn foo() {}
}
`);
  assert.deepEqual(file.names('module'), ['inner']);
  assert.deepEqual(file.names('function'), ['foo']);
});

test('test_rust_cfg_test_module_annotations', async () => {
  const file = await extract('src/lib.rs', `
pub fn production_code() -> i32 { 42 }

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_production_code() {
        assert_eq!(production_code(), 42);
    }
}
`);
  assert.deepEqual(file.names('module'), ['tests']);
  const annotations = target => file.edges.filter(edge => edge.kind === 'annotates' && edge.target === target.id)
    .map(edge => file.owner(edge.source)).map(node => [node.kind, node.name, node.signature]);
  assert.deepEqual(annotations(file.node('tests', 'module')), [['annotation_usage', 'cfg', '#[cfg(test)]']]);
  assert.deepEqual(annotations(file.node('test_production_code', 'function')), [['annotation_usage', 'test', '#[test]']]);
});

test('test_rust_call_sites', async () => {
  const file = await extract('calls.rs', `
fn caller() {
    helper();
    std::io::stdout();
}
fn helper() {}
`);
  assert.deepEqual(file.calls(), ['helper', 'std::io::stdout']);
});

test('test_rust_dotted_calls_on_typed_bindings_also_name_the_method_by_type', async () => {
  const file = await extract('typed.rs', `
fn assemble(args: &HiArgs, raw: Vec<u8>) -> Widget {
    let mut builder: ignore::WalkBuilder = ignore::WalkBuilder::new(&raw);
    let types = ignore::types::TypesBuilder::new().build()?;
    let parsed: config::Parsed = config::parse(raw)?;
    let fallback: Fallback = Fallback::default().unwrap();
    let literal = Literal { raw };
    args.walk_builder();
    builder.build();
    types.matched();
    parsed.entries();
    fallback.apply();
    literal.len();
    raw.len();
    types.clone().matched();
}
`);
  // `Vec::len` is stated too: which owners never bind cross-file is the
  // index's blocklist policy, not the extractor's. A `let` initialised by a
  // call chain has no stated type, so `types.matched` names no owner.
  assert.deepEqual(file.calls(file.node('assemble', 'function')), [
    'ignore::WalkBuilder::new', 'ignore::types::TypesBuilder::new', 'ignore::types::TypesBuilder::new().build',
    'config::parse', 'Fallback::default', 'Fallback::default().unwrap',
    'HiArgs::walk_builder', 'args.walk_builder', 'builder.build', 'ignore::WalkBuilder::build', 'types.matched',
    'config::Parsed::entries', 'parsed.entries', 'Fallback::apply', 'fallback.apply', 'Literal::len', 'literal.len',
    'Vec::len', 'raw.len', 'types.clone', 'types.clone().matched',
  ]);
});

test('test_rust_constructor_like_names_do_not_infer_receiver_types', async () => {
  const file = await extract('factory.rs', `
struct Factory;
struct Product;
impl Factory {
    fn new() -> Product { Product }
    fn run(&self) {}
}
impl Product {
    fn run(&self) {}
}
fn assemble() {
    let p = Factory::new();
    p.run();
    let q = Factory::with_defaults();
    q.run();
    let r = Factory::from_config();
    r.run();
}
`);
  // Without an explicit type or a struct literal, neither Factory::run nor Product::run is named.
  assert.deepEqual(file.calls(file.node('assemble', 'function')), [
    'Factory::new', 'p.run', 'Factory::with_defaults', 'q.run', 'Factory::from_config', 'r.run',
  ]);
  // Each associated call keeps the type that it names.
  assert.deepEqual(file.refs('type_of'), ['Factory', 'Factory', 'Factory']);
});

test('test_rust_turbofish_associated_call_names_the_bare_owner', async () => {
  const file = await extract('factory.rs', `
struct Factory;
impl Factory {
    fn new<T: Default>() -> Factory { Factory }
}
fn assemble() {
    let p = Factory::<u32>::new();
    let _ = p;
}
`);
  assert.deepEqual(file.calls(file.node('assemble', 'function')), ['Factory::new']);
  assert.deepEqual(file.references.filter(row => row.kind === 'type_of').map(row => [row.name, row.arguments]), [
    ['Factory', null],
  ]);
});

/** `[name, parameters, variadic]` of every arity row. */
const arities = file => file.arities.map(row => [file.owner(row.node).name, row.parameters, row.variadic]);

test('rust_tuple_constructor_arity_uses_field_types_past_const_generic_operators', async () => {
  const file = await extract('tuple.rs', `struct Tuple<const CHECK: bool = { 1 > 0 }>(pub u8, /* field */ fn() -> u8);
struct Named { value: u8 }
struct Unit;
`);
  assert.deepEqual(arities(file), [['Tuple', 2, false]]);
});

test('rust_generic_call_paths_keep_operator_and_unicode_token_identity', async () => {
  const source = `struct Factory<T>(core::marker::PhantomData<T>);
impl<T> Factory<T> {
    fn new() -> Self { Self(core::marker::PhantomData) }
}
struct Flag<const CHECK: bool>;
impl<const CHECK: bool> Flag<CHECK> {
    fn new() -> Self { Self }
}
fn café() {}
fn assemble() {
    let _ = Factory::<fn() -> u8>::new();
    let _ = Flag::<{ 1 > 0 }>::new();
    café();
}
`;
  const file = await extract('factory.rs', source);
  const caller = file.node('assemble');
  const token = ({ line, column }) => Buffer.from(source.split('\n')[line]).toString('utf8', column);
  assert.deepEqual(file.references.filter(row => row.source === caller.id && ['calls', 'type_of'].includes(row.kind))
    .map(row => [row.name, row.arguments, token(row)]), [
    ['Factory', null, 'Factory::<fn() -> u8>::new();'],
    ['Factory::new', 0, 'new();'],
    ['Flag', null, 'Flag::<{ 1 > 0 }>::new();'],
    ['Flag::new', 0, 'new();'],
    ['café', 0, 'café();'],
  ]);
});

test('test_rust_method_initializers_do_not_fabricate_receiver_types', async () => {
  const file = await extract('initializers.rs', `
struct Literal;
struct Questioned;
impl Literal {
    fn len(&self) {}
}
impl Questioned {
    fn len(&self) {}
}
fn assemble() -> Questioned {
    let unwrapped = Literal {}.unwrap();
    unwrapped.len();
    let expected = Literal {}.expect("msg");
    expected.len();
    let questioned = Questioned {}?;
    questioned.len();
    Questioned {}
}
`);
  // Only a struct literal behind `?` still states its type.
  assert.deepEqual(file.calls(file.node('assemble', 'function')), [
    'Literal {}.unwrap', 'unwrapped.len', 'Literal {}.expect', 'expected.len', 'Questioned::len', 'questioned.len',
  ]);
});

test('test_rust_rebound_or_pattern_bound_receivers_have_no_typed_call', async () => {
  const file = await extract('rebound.rs', `
fn rebound(builders: Vec<Builder>, pair: (Builder, Builder), maybe: Option<Builder>) {
    let builder = Builder::new();
    builder.build();
    let builder = Other::new();
    builder.build();
    for item in builders {
        item.build();
    }
    let (left, right) = pair;
    left.build();
    if let Some(found) = maybe {
        found.build();
    }
    let shadow = Builder::new();
    let handler = |shadow| shadow.build();
    let typed = |arg: Builder| arg.build();
}
`);
  // Only the typed closure parameter has one stated type.
  assert.deepEqual(file.calls(file.node('rebound', 'function')), [
    'Builder::new', 'builder.build', 'Other::new', 'builder.build', 'item.build', 'left.build', 'found.build',
    'Builder::new', 'shadow.build', 'Builder::build', 'arg.build',
  ]);
});

test('a_rust_local_hides_an_item_only_after_its_own_statement', async () => {
  const file = await read('shadow.rs', `
fn run() {
    { let inner = 1; inner(); }
    inner();
    let pool = pool();
    let Ok(lane) = lane() else { return lane() };
    pool();
    lane();
    let each = |job| job();
    for job in job() { job(); }
    each();
}
`);
  // Each name once, in alphabetical order.
  assert.deepEqual([...new Set(file.calls(file.node('run', 'function')))].sort(), ['inner', 'job', 'lane', 'pool']);
});

test('test_rust_trait_impl', async () => {
  const file = await extract('greet.rs', `
trait Greet {
    fn hello(&self) -> String;
}

struct Bot;

impl Greet for Bot {
    fn hello(&self) -> String {
        "Hi".to_string()
    }
}
`);
  assert.equal(file.all('impl').length, 1);
  assert.deepEqual(file.all('method').map(node => node.qualifiedName), [
    'greet.rs::Greet::hello', 'greet.rs::<Bot as Greet>::hello',
  ]);
  assert.deepEqual(file.references.filter(row => row.kind === 'implements').map(row => [row.source, row.name]), [
    [file.node('Bot', 'impl').id, 'Greet'],
  ]);
});

test('test_rust_empty_source', async () => {
  const file = await extract('empty.rs', '');
  assert.deepEqual(file.nodes.map(node => node.kind), ['file']);
});

test('test_rust_annotation_extraction', async () => {
  const file = await extract('attrs.rs', `
#[test]
fn my_test() {}

#[cfg(test)]
#[allow(dead_code)]
fn guarded_fn() {}

#[inline]
pub fn fast_add(a: i32, b: i32) -> i32 { a + b }

#[derive(Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    pub name: String,
}
`);
  // `derive` is no annotation: it has its own references.
  assert.deepEqual(file.names('annotation_usage'), ['test', 'cfg', 'allow', 'inline', 'serde']);
  assert.deepEqual(file.pairs('annotates'), [
    ['test', 'my_test'], ['cfg', 'guarded_fn'], ['allow', 'guarded_fn'], ['inline', 'fast_add'], ['serde', 'Config'],
  ]);
  assert.deepEqual(file.references.filter(row => row.kind === 'annotates').map(row => [row.source, row.name]),
    file.all('annotation_usage').map(node => [node.id, node.name]));
});

test('test_attrs_start_line_walks_back_over_doc_comments_and_attrs', async () => {
  const file = await extract('doc.rs', `
/// First doc line.
/// Second doc line.
#[inline]
#[must_use]
pub fn double(x: i32) -> i32 {
    x * 2
}

pub fn no_attrs(y: i32) -> i32 {
    y
}
`);
  // Two doc lines and two attributes precede `double`. Nothing precedes
  // `no_attrs`, so its walk stops at once.
  const lines = ({ attrsLine, startLine }) => [attrsLine, startLine];
  assert.deepEqual(lines(file.node('double')), [1, 5]);
  assert.deepEqual(lines(file.node('no_attrs')), [9, 9]);
});

test('test_emit_type_refs_for_struct_fields', async () => {
  const file = await extract('c.rs', `
pub struct Container {
    pub name: String,
    pub items: Vec<MyItem>,
    count: usize,
}
`);
  assert.deepEqual(file.refs('type_of'), ['String', 'Vec', 'MyItem', 'usize']);
});

test('test_emit_type_refs_for_function_signatures', async () => {
  const file = await extract('f.rs', `
pub fn make(name: String, count: usize) -> Result<MyType, MyError> {
    todo!()
}
`);
  assert.deepEqual(file.refs('type_of'), ['String', 'usize']);
  assert.deepEqual(file.refs('returns'), ['Result', 'MyType', 'MyError']);
});

test('test_rust_call_inside_macro_invocation', async () => {
  const file = await extract('src/lib.rs', `
fn check_count(n: usize) -> bool { n > 0 }

fn test_check() {
    assert!(check_count(5));
    println!("{}", check_count(3));
}
`);
  assert.deepEqual(file.calls(file.node('test_check', 'function')), ['assert', 'check_count', 'println', 'check_count']);
});

test('test_rust_method_call_on_instance', async () => {
  const file = await extract('src/lib.rs', `
struct Foo;
impl Foo {
    fn new() -> Self { Foo }
    fn bar(&self) -> i32 { 42 }
}

fn use_foo() {
    let f = Foo::new();
    let _ = f.bar();
}
`);
  // `Foo::new()` does not state that `f` is a Foo. A bare `bar` or a `Foo::bar`
  // would invent a caller for the method of this file.
  assert.deepEqual(file.calls(file.node('use_foo', 'function')), ['Foo::new', 'f.bar']);
});

test('bare_receiver_calls_name_self_without_the_method_simple_name', async () => {
  const file = await extract('src/lib.rs', `
fn prepare(value: i32) {}
fn push(value: i32) {}

struct Rows;
impl Rows {
    fn len(&self) -> usize { 0 }
    fn measure(&self) -> usize { self.len() }
    fn via_explicit(self: &Self) -> usize { self.len() }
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
`);
  // Inside `impl Span for Rows`, self is Rows and not Span.
  for (const owner of ['measure', 'via_explicit', 'wide']) {
    assert.deepEqual(file.calls(callable(file, owner)), ['Rows::len', 'self.len'], owner);
  }
  assert.deepEqual(file.calls(callable(file, 'caller')), [
    'make', 'foreign.prepare', 'Vec::push', 'items.push', 'prepare', 'push', 'Rows::len', 'rows.len',
  ]);
});

test('trait_bound_calls_name_the_trait_without_a_bare_method', async () => {
  const file = await extract('src/lib.rs', `
trait Processor {
    fn process(&self, input: u32) -> u32;
    fn via_self(&self, input: u32) -> u32 {
        self.process(input)
    }
}
trait Other {
    fn process(&self, input: u32) -> u32;
}
struct Doubler;
impl Doubler {
    fn kick(&self, input: u32) -> u32 {
        self.process(input)
    }
}
impl Processor for Doubler {
    fn process(&self, input: u32) -> u32 {
        input * 2
    }
}
fn via_dyn(processor: &dyn Processor, input: u32) -> u32 {
    processor.process(input)
}
fn via_impl(processor: impl Processor + 'static, input: u32) -> u32 {
    processor.process(input)
}
fn via_bound<T: Processor>(processor: &T, input: u32) -> u32 {
    processor.process(input)
}
fn via_where<T>(processor: &T, input: u32) -> u32
where
    T: Processor,
{
    processor.process(input)
}
fn ambiguous<T: Processor + Other>(processor: &T, input: u32) -> u32 {
    processor.process(input)
}
`);
  const calls = owner => file.calls(callable(file, owner)).toSorted();
  assert.deepEqual(calls('via_self'), ['Processor::process', 'self.process']);
  for (const owner of ['via_dyn', 'via_impl', 'via_bound', 'via_where']) {
    assert.deepEqual(calls(owner), ['Processor::process', 'processor.process'], owner);
  }
  // Self in an inherent impl stays the type, not the trait.
  assert.deepEqual(calls('kick'), ['Doubler::process', 'self.process']);
  // Two trait bounds pick no callee.
  assert.deepEqual(calls('ambiguous'), ['processor.process']);
});

test('self_receiver_names_carry_module_scope_and_the_outer_as_delimiter', async () => {
  const file = await extract('src/lib.rs', `
mod inner {
    pub struct Rows;
    impl Rows {
        fn len(&self) -> usize { 0 }
        fn measure(&self) -> usize { self.len() }
    }
    trait Wide { fn wide(&self) -> usize; }
    impl Wide for Rows {
        fn wide(&self) -> usize { self.len() }
    }
}
struct Foo;
trait Assoc { type Item; }
trait Local { fn span(&self) -> usize; }
impl Local for <Foo as Assoc>::Item {
    fn span(&self) -> usize { self.len() }
}
`);
  const calls = name => file.calls(callable(file, name)).toSorted();
  assert.deepEqual(calls('src/lib.rs::inner::Rows::measure'), ['inner::Rows::len', 'self.len']);
  assert.deepEqual(calls('src/lib.rs::inner::<Rows as Wide>::wide'), ['inner::Rows::len', 'self.len']);
  // A projected self type splits at the outer `as`.
  assert.deepEqual(calls('src/lib.rs::<<Foo as Assoc>::Item as Local>::span'), ['<Foo as Assoc>::Item::len', 'self.len']);
});

test('wildcard_imports_retain_unresolved_dependencies_alongside_named_bindings', async () => {
  const file = await extract('src/lib.rs', 'use crate::one::*;\nuse crate::two::{Item, *};');
  assert.deepEqual(file.refs('uses'), ['crate::one::*', 'crate::two::{Item, *}', 'Item']);
});

// tokio wraps module declarations, re-exports and whole modules in
// `cfg_*! { ... }` item-list macros. Their items belong to the enclosing
// scope at their own source positions.
test('item_list_macro_bodies_contribute_their_items_and_imports', async () => {
  const file = await extract('src/lib.rs', `cfg_rt! {
    pub mod foo {
        pub fn bar() {}
    }
    mod builder;
    pub use self::builder::Builder;
}
`);
  assert.deepEqual(file.nodes.filter(node => !['file', 'use'].includes(node.kind))
    .map(node => [node.qualifiedName, node.kind, node.startLine]).sort(), [
    ['src/lib.rs::builder', 'module', 4],
    ['src/lib.rs::foo', 'module', 1],
    ['src/lib.rs::foo::bar', 'function', 2],
  ]);
  assert.deepEqual(file.imports.map(row => [row.module, row.imported, row.public]), [['self::builder', 'Builder', true]]);
});

// A body that is no item list stays unexpanded: the invocation is a `name!`
// node that owns the calls written inside it. An item list beside it still
// yields its function.
test('non_item_macro_bodies_become_invocation_nodes_that_own_their_calls', async () => {
  const file = await extract('src/lib.rs', `route! { "/" => handler() }
cfg_rt! { pub fn plain() {} }
`);
  assert.deepEqual(file.nodes.filter(node => node.kind !== 'file').map(node => [node.name, node.kind, node.startLine]), [
    ['route!', 'macro_invocation', 0], ['plain', 'function', 1],
  ]);
  const route = file.node('route!');
  assert.deepEqual(file.references.filter(row => row.kind === 'calls' && row.source === route.id)
    .map(row => [row.name, row.line]), [['handler', 0]]);
});

/**
 * Calls through a `use` that holds in one scope only: the name that each call
 * carries to the resolver, and the glob that could have supplied it.
 */
async function scopedCalls(source, name) {
  const file = await extract('src/lib.rs', source);
  const caller = file.node(name, 'function');
  return file.references.filter(row => row.kind === 'calls' && row.source === caller.id).map(row => [row.name, row.glob]);
}

// A `use` in an inline `mod` body binds for that module's functions, with
// `self::` and `super::` read against the inline module, not the file.
test('inline_module_uses_qualify_calls_against_the_inline_module', async () => {
  const source = `mod m;
fn local() {}
mod inner {
    use crate::m::h;
    use super::m::k;
    use super::local;
    use self::deeper::d;
    mod deeper { pub fn d() {} }
    pub fn inline_caller() { h(); k(); local(); d(); }
}
pub fn outer() { h(); }
`;
  assert.deepEqual(await scopedCalls(source, 'inline_caller'), [
    ['crate::m::h', null], ['self::m::k', null], ['local', null], ['d', null],
  ]);
  assert.deepEqual(await scopedCalls(source, 'outer'), [['h', null]]);
});

// A glob `use` in a block or an inline module qualifies the calls that it could
// supply into its one project module, and marks them. A named `use` still wins,
// and an external glob or a prelude name is left alone.
test('glob_uses_qualify_and_mark_the_calls_they_could_supply', async () => {
  const source = `mod m;
mod n;
pub fn glob_caller() {
    use crate::m::*;
    use crate::n::named;
    g();
    named();
    Some(1);
    println!("{}", 1);
}
pub fn two_globs() {
    use crate::m::*;
    use crate::n::*;
    g();
}
pub fn external_glob() {
    use std::collections::*;
    g();
}
mod inner {
    use crate::m::*;
    pub fn inline_caller() { g(); }
}
`;
  assert.deepEqual(await scopedCalls(source, 'glob_caller'), [
    ['crate::m::g', 'block'], ['crate::n::named', null], ['Some', null], ['println', null],
  ]);
  assert.deepEqual(await scopedCalls(source, 'two_globs'), [['g', 'block']]);
  assert.deepEqual(await scopedCalls(source, 'external_glob'), [['g', null]]);
  assert.deepEqual(await scopedCalls(source, 'inline_caller'), [['crate::m::g', 'inline_module']]);
});

test('test_rust_const_and_static_initializers_own_their_calls', async () => {
  const file = await extract('lib.rs', `static REGISTRY: LazyLock<Registry> = LazyLock::new(|| build_registry());
const LIMIT: usize = compute_limit();

fn run() {
    work();
}
`);
  assert.deepEqual(file.callsByOwner(), [
    ['static', 'REGISTRY', 0, ['LazyLock::new', 'build_registry']],
    ['const', 'LIMIT', 1, ['compute_limit']],
    ['function', 'run', 3, ['work']],
  ]);
});

test('rust_callable_arities_count_parameters_with_nested_types', async () => {
  const file = await read('arity.rs', `fn combine(
    pair: (u8, (u16, u32)),
    values: Result<Vec<(u8, u8)>, (u16, u16)>,
    select: fn(u8, u8) -> u8,
) {}
fn empty() {}
struct Receiver;
impl Receiver {
    fn receive(&self, value: u8) {}
    fn associated(value: u8) {}
}
`);
  // Methods have no arity.
  assert.deepEqual(arities(file).sort(), [['combine', 3, false], ['empty', 0, false]]);
});

/** `[name, arguments, line, column]` of every call. */
const callSites = file => file.references.filter(row => row.kind === 'calls')
  .map(row => [row.name, row.arguments, row.line, row.column]);

test('rust_call_argument_counts_follow_nested_expression_boundaries', async () => {
  const file = await read('calls.rs', `fn caller() {
    target(
        pair(1, 2),
        ((3, 4), 5),
        Vec::<(u8, u8)>::new(),
    );
    target(/* empty */);
}
`);
  assert.deepEqual(callSites(file), [['target', 3, 1, 4], ['pair', 2, 2, 8], ['Vec::new', 0, 4, 25], ['target', 0, 6, 4]]);
});

test('rust_call_argument_evidence_retains_each_caller_and_site', async () => {
  const file = await read('owners.rs', 'fn first() { target((1, 2)); }\nfn second() { target(1, 2); }\n');
  assert.deepEqual(callSites(file), [['target', 1, 0, 13], ['target', 2, 1, 14]]);
  assert.deepEqual(file.callsByOwner(), [['function', 'first', 0, ['target']], ['function', 'second', 1, ['target']]]);
});

test('cfg_file_module_still_qualifies_direct_and_aliased_calls', async () => {
  const file = await extract('lib.rs', `#[cfg(unix)] mod backend;
#[cfg(windows)] mod backend { pub fn run() {} }
fn entry() { use self::backend::run as go; self::backend::run(); go(); }`);
  assert.deepEqual(file.callsByOwner(), [['function', 'entry', 2, ['self::backend::run', 'self::backend::run']]]);
});

test('shorthand_struct_pattern_shadows_the_parameter_receiver', async () => {
  const file = await extract('lib.rs', 'fn f(x: A, b: B) { let B { x } = b; x.run(); }');
  assert.deepEqual(file.callsByOwner(), [['function', 'f', 0, ['x.run']]]);
});

test('rust_nested_parameter_bindings_shadow_calls', async () => {
  const file = await extract('bindings.rs', `
fn f((left, (right, deep), [_, rest @ ..]): (u8, (u8, u8), [u8; 3])) {
    left(); right(); deep(); rest(); live();
}
`);
  assert.deepEqual(file.calls(file.node('f')), ['live']);
});

test('rust_extraction_filters_shadowed_references_and_keeps_legitimate_nested_calls', async () => {
  const file = await extract('shadowing.rs', `
fn shadowed_calls() {
    retained(shadowed_value(nested_call()));
    let shadowed_value = 1;
    shadowed_value();
    let café = 1;
    café();
    let (first, [second], Point { third: third }) = pattern;
    first();
    second();
    third();
}

fn legitimate_calls() {
    retained(helper(nested_call()));
    helper();
}

fn retained() {}
fn helper() {}
fn nested_call() {}
`);
  // A `let` hides the item only from its own statement on.
  assert.deepEqual(file.calls(file.node('shadowed_calls')), ['retained', 'shadowed_value', 'nested_call']);
  assert.deepEqual(file.calls(file.node('legitimate_calls')), ['retained', 'helper', 'nested_call', 'helper']);
});

test('test_extract_derive_macros', async () => {
  const file = await extract('src/config.rs', `
#[derive(Debug, Clone, Serialize)]
pub struct Config { pub name: String }
`);
  assert.deepEqual(file.refs('derives_macro'), ['Clone', 'Debug', 'Serialize']);
});

test('test_qualified_names', async () => {
  const file = await extract('src/lib.rs', `
mod server {
    pub fn handle_request() {}
}
`);
  assert.deepEqual(file.all('function').map(node => node.qualifiedName), ['src/lib.rs::server::handle_request']);
});

const SAME_LINE = 'struct A; struct B; fn alpha() {} fn beta() {} ' +
  'impl A { fn run() { alpha(); } } impl B { fn run() { beta(); } }\n';

test('rust_same_line_methods_bind_their_own_calls_and_containers', async () => {
  const file = await extract('test.rs', SAME_LINE);
  const name = id => file.owner(id).qualifiedName;
  assert.equal(new Set(file.nodes.map(node => node.id)).size, file.nodes.length, 'two nodes share an ID');
  assert.deepEqual(file.names('method'), ['run', 'run']);
  assert.deepEqual(file.references.filter(row => row.kind === 'calls').map(row => [name(row.source), row.name]), [
    ['test.rs::A::run', 'alpha'], ['test.rs::B::run', 'beta'],
  ]);
  // A struct and its implementation have one name, so the file contains two of each.
  assert.deepEqual(file.edges.filter(edge => edge.kind === 'contains')
    .map(edge => [name(edge.source), name(edge.target)]).sort(), [
    ['test.rs', 'test.rs::A'], ['test.rs', 'test.rs::A'], ['test.rs', 'test.rs::B'], ['test.rs', 'test.rs::B'],
    ['test.rs', 'test.rs::alpha'], ['test.rs', 'test.rs::beta'],
    ['test.rs::A', 'test.rs::A::run'], ['test.rs::B', 'test.rs::B::run'],
  ]);
});

test('line_leading_constructs_keep_line_keyed_ids_regardless_of_indentation', async () => {
  const [compact, indented] = await Promise.all(['', '        '].map(indent =>
    extract('test.rs', `impl A {\n${indent}fn run() {}\n}\n`)));
  const nodeIds = file => file.nodes.map(node => node.id);
  assert.deepEqual(nodeIds(indented), nodeIds(compact), 'indentation must not move IDs');
  assert.equal(indented.node('run', 'method').id, nodeId('test.rs', 'method', 'run', 1));
});

test('only_constructs_sharing_a_line_with_earlier_source_carry_a_column', async () => {
  const file = await read('test.rs', SAME_LINE);
  assert.equal(file.node('A', 'struct').id, nodeId('test.rs', 'struct', 'A', 0));
  // The second declaration of a line has its column in the ID.
  assert.equal(file.node('B', 'struct').id, nodeId('test.rs', 'struct', 'B', '0:10'));
});

test('rust_safe_modifiers_preserve_foreign_signatures_and_byte_offsets', async () => {
  const source = '// 界\r\nunsafe extern "C" {\r\n    pub safe /* ok */ fn read_count() -> i32;\r\n' +
    '    safe fn reset();\r\n    pub safe static LIMIT: i32;\r\n}\r\nfn call() { reset(); }\r\n';
  const file = await extract('src/lib.rs', source);
  assert.equal(file.lost, null);
  const { rows } = await syntax('rust', source);
  const start = Buffer.from(source).indexOf('read_count');
  const name = rows.find(row => row.startByte === start && row.endByte === start + 10);
  assert.equal(name?.kind, 'identifier');
});

test('safe modifier recovery crosses nested modules and preserves unrelated errors', async () => {
  const source = `mod a { mod b { unsafe extern "C" {
    pub safe fn f();
    fn g();
    safe static S: u8;
} } }
fn clean() { let _ = 1; }
unsafe extern "C" { /* c */ safe /* d */ fn h(); }
`;
  assert.equal((await extract('src/lib.rs', source)).lost, null);
  assert.match((await read('src/lib.rs', source + 'fn broken() { @ }\n')).lost, /SyntaxErrors/);
});

test('rust_safe_modifier_recovery_leaves_other_errors_visible', async () => {
  // Each error is the place of the word that the repair must not accept, except
  // the last: an open function keeps the whole file from being repaired.
  for (const [source, column] of [
    ['extern "C" { safe fn wrong_block(); }', 14],
    ['pub safe fn outside() {}', 5],
    ['unsafe extern "C" { pub typo fn wrong_word(); }', 25],
    ['unsafe extern "C" { pub safe fn valid(); } fn unfinished(', 25],
  ]) {
    const file = await read('src/lib.rs', source);
    assert.equal(file.lost, `retained parse incomplete: [SyntaxErrors]; first Error at 1:${column}`, source);
  }
});

test('rust_hot_walk_owns_only_signature_prefixes', async () => {
  const body = `    acc ^= 251; // ${'x'.repeat(960)}\n`.repeat(640);
  const file = await extract('hot.rs', '/// Hot fixture: tiny header, huge body.\npub fn hot_path(seed: u64) -> u64 {\n' +
    `    let mut acc = seed;\n${body}    acc\n}\n\n/// Marker struct after the hot function.\npub struct Marker;\n`);
  assert.deepEqual(file.nodes.slice(1).map(node => [node.kind, node.name, node.signature, node.async]), [
    ['function', 'hot_path', 'pub fn hot_path(seed: u64) -> u64', false],
    ['struct', 'Marker', 'pub struct Marker;', false],
  ]);
  // The walk took 705,248 bytes: about 1.1 KB for each of the 640 statements, however
  // long their comments are. A copy of the function adds 627,000.
  file.assertBorrowed(1_000_000);
});

test('a file of every declaration has these rows and no others', async () => {
  const file = await extract('kit/kit.rs', `//! The kit.
pub(crate) mod shelf;
extern crate alloc;

use ::core::fmt;
use serde;
use shelf::{slots::{Slot as Place}, self};
use extra::Thing;
pub(super) use crate::tools::*;

/// Bounds a crate.
#[cfg(unix)]
pub const LIMIT: [usize; 2] = [
    size(8), 1];
static mut COUNT: u8 = 0;
type Pair<T> = (T, T);

#[derive(Clone, Debug)]
#[repr(C)]
pub(crate) struct Crate<T: Lift> {
    pub item: Box<T>,
    size: fmt::Width,
}
struct Id(u8, pub Pair<i8>);
enum Side { Left, Right(u8) }

pub trait Lift: Send + fmt::Debug {
    const MAX: u8;
    type Load;
    fn lift(&mut self, by: u8) -> Self::Load;
}

impl<T: Lift> Lift for Crate<T> {
    type Load = Id;
    fn lift(&mut self, by: u8, next: T) -> Id {
        fn pair(next: u8) { next.lift(0); }
        next.lift(self.grow(by));
        Id(by, pair(by))
    }
}

#[allow(unused)]
impl Id {
    fn check(&self, id: Id, side: Side) -> Thing {
        self::tests::packs();
        self::shelf::count(|id| id.open());
        let side: Id = side.turn();
        Self::weigh(side.load())
    }
}

pub async fn pack(from: &str, side: Side) -> Result<Id, Error> {
    use crate::tools::*;
    let slot: Place = Place::new(from).await?;
    slot.fill(side, |cut| cut(1));
    wrap(slot)
}

extern "C" { fn abort(code: i32) -> !; }

macro_rules! unused { () => {}; }
bench! { "pack" => side.pack(1), shelf::put(2) }
draft! { struct Half }
once! { pack(3); }
items! { mod extra; fn made() { pack(2); } }

mod tests {
    use super::pack;
    #[test]
    fn packs() { pack("a"); }
}
`);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'kit/kit.rs', 'kit/kit.rs', 'public', '0:0-70:0', null],
      // A comment about the file counts as an attribute of the first item.
      ['module', 'kit/kit.rs::shelf', 'shelf', 'pub_crate', '1:0-1:21', 'mod shelf', { attrsLine: 0 }],
      // `extern crate` has no row.
      ['use', 'kit/kit.rs::::core::fmt', '::core::fmt', 'private', '4:0-4:16', 'use ::core::fmt;'],
      ['use', 'kit/kit.rs::serde', 'serde', 'private', '5:0-5:10', 'use serde;'],
      ['use', 'kit/kit.rs::shelf::{slots::{Slot as Place}, self}', 'shelf::{slots::{Slot as Place}, self}', 'private',
        '6:0-6:42', 'use shelf::{slots::{Slot as Place}, self};'],
      ['use', 'kit/kit.rs::extra::Thing', 'extra::Thing', 'private', '7:0-7:17', 'use extra::Thing;'],
      // A visibility stays in the name, only a leading `use` is dropped.
      ['use', 'kit/kit.rs::pub(super) use crate::tools::*', 'pub(super) use crate::tools::*', 'pub_super',
        '8:0-8:31', 'pub(super) use crate::tools::*;'],
      // The signature of a constant is its first line. Its `cfg` is no annotation.
      ['const', 'kit/kit.rs::LIMIT', 'LIMIT', 'public', '12:0-13:16', 'pub const LIMIT: [usize; 2] = [', { attrsLine: 10 }],
      ['static', 'kit/kit.rs::COUNT', 'COUNT', 'private', '14:0-14:25', 'static mut COUNT: u8 = 0;'],
      ['type_alias', 'kit/kit.rs::Pair', 'Pair', 'private', '15:0-15:22', 'type Pair<T> = (T, T);'],
      // A derive is no annotation. It gives the two `derives_macro` references below.
      ['annotation_usage', 'kit/kit.rs::@repr', 'repr', 'private', '18:0-18:10', '#[repr(C)]', { attrsLine: 17 }],
      ['struct', 'kit/kit.rs::Crate', 'Crate', 'pub_crate', '19:0-22:1', 'pub(crate) struct Crate<T: Lift>',
        { attrsLine: 17 }],
      ['field', 'kit/kit.rs::Crate::item', 'item', 'public', '20:4-20:20', 'pub item: Box<T>'],
      ['field', 'kit/kit.rs::Crate::size', 'size', 'private', '21:4-21:20', 'size: fmt::Width'],
      // The fields of a tuple are only counted, see its arity.
      ['struct', 'kit/kit.rs::Id', 'Id', 'private', '23:0-23:28', 'struct Id'],
      ['enum', 'kit/kit.rs::Side', 'Side', 'private', '24:0-24:29', 'enum Side { Left, Right(u8) }'],
      ['enum_variant', 'kit/kit.rs::Side::Left', 'Left', 'public', '24:12-24:16', 'Left'],
      ['enum_variant', 'kit/kit.rs::Side::Right', 'Right', 'public', '24:18-24:27', 'Right(u8)'],
      // A method is as visible as its trait, a constant is not. An associated type without a value has no row.
      ['trait', 'kit/kit.rs::Lift', 'Lift', 'public', '26:0-30:1', 'trait Lift'],
      ['const', 'kit/kit.rs::Lift::MAX', 'MAX', 'private', '27:4-27:18', 'const MAX: u8;'],
      ['method', 'kit/kit.rs::Lift::lift', 'lift', 'public', '29:4-29:45', 'fn lift(&mut self, by: u8) -> Self::Load'],
      // The members of a trait's implementation have the trait in their names.
      ['impl', 'kit/kit.rs::Crate<T>', 'Crate<T>', 'private', '32:0-39:1', 'impl Lift for Crate<T>'],
      ['type_alias', 'kit/kit.rs::<Crate<T> as Lift>::Load', 'Load', 'private', '33:4-33:19', 'type Load = Id;'],
      // The function inside this one has no row.
      ['method', 'kit/kit.rs::<Crate<T> as Lift>::lift', 'lift', 'private', '34:4-38:5',
        'fn lift(&mut self, by: u8, next: T) -> Id'],
      ['annotation_usage', 'kit/kit.rs::@allow', 'allow', 'private', '41:0-41:16', '#[allow(unused)]'],
      ['impl', 'kit/kit.rs::Id', 'Id', 'private', '42:0-49:1', 'impl Id', { attrsLine: 41 }],
      ['method', 'kit/kit.rs::Id::check', 'check', 'private', '43:4-48:5', 'fn check(&self, id: Id, side: Side) -> Thing'],
      // The `use` in its body has no node. It is the scope of the calls below.
      ['function', 'kit/kit.rs::pack', 'pack', 'public', '51:0-56:1',
        'pub async fn pack(from: &str, side: Side) -> Result<Id, Error>', { async: true }],
      ['function', 'kit/kit.rs::abort', 'abort', 'private', '58:13-58:38', 'fn abort(code: i32) -> !'],
      // `macro_rules!` has no row. The body of `items!` is items, so they stand here instead of the macro.
      ['macro_invocation', 'kit/kit.rs::bench!', 'bench!', 'private', '61:0-61:48', 'bench!'],
      ['macro_invocation', 'kit/kit.rs::draft!', 'draft!', 'private', '62:0-62:22', 'draft!'],
      ['macro_invocation', 'kit/kit.rs::once!', 'once!', 'private', '63:0-63:18', 'once!'],
      ['module', 'kit/kit.rs::extra', 'extra', 'private', '64:9-64:19', 'mod extra'],
      ['function', 'kit/kit.rs::made', 'made', 'private', '64:20-64:42', 'fn made()'],
      ['module', 'kit/kit.rs::tests', 'tests', 'private', '66:0-70:1', 'mod tests'],
      ['use', 'kit/kit.rs::tests::super::pack', 'super::pack', 'private', '67:4-67:20', 'use super::pack;'],
      ['annotation_usage', 'kit/kit.rs::tests::@test', 'test', 'private', '68:4-68:11', '#[test]'],
      ['function', 'kit/kit.rs::tests::packs', 'packs', 'private', '69:4-69:29', 'fn packs()', { attrsLine: 68 }],
    ],
    edges: [
      ['contains', 'kit/kit.rs', 'kit/kit.rs::shelf', 1],
      ['contains', 'kit/kit.rs', 'kit/kit.rs::::core::fmt', 4],
      ['contains', 'kit/kit.rs', 'kit/kit.rs::serde', 5],
      ['contains', 'kit/kit.rs', 'kit/kit.rs::shelf::{slots::{Slot as Place}, self}', 6],
      ['contains', 'kit/kit.rs', 'kit/kit.rs::extra::Thing', 7],
      ['contains', 'kit/kit.rs', 'kit/kit.rs::pub(super) use crate::tools::*', 8],
      ['contains', 'kit/kit.rs', 'kit/kit.rs::LIMIT', 12],
      ['contains', 'kit/kit.rs', 'kit/kit.rs::COUNT', 14],
      ['contains', 'kit/kit.rs', 'kit/kit.rs::Pair', 15],
      ['annotates', 'kit/kit.rs::@repr', 'kit/kit.rs::Crate', 18],
      ['contains', 'kit/kit.rs', 'kit/kit.rs::Crate', 19],
      ['contains', 'kit/kit.rs::Crate', 'kit/kit.rs::Crate::item', 20],
      ['contains', 'kit/kit.rs::Crate', 'kit/kit.rs::Crate::size', 21],
      // The struct and its implementation have one name.
      ['contains', 'kit/kit.rs', 'kit/kit.rs::Id@23:0', 23],
      ['contains', 'kit/kit.rs::Side', 'kit/kit.rs::Side::Left', 24],
      ['contains', 'kit/kit.rs::Side', 'kit/kit.rs::Side::Right', 24],
      ['contains', 'kit/kit.rs', 'kit/kit.rs::Side', 24],
      ['contains', 'kit/kit.rs', 'kit/kit.rs::Lift', 26],
      ['contains', 'kit/kit.rs::Lift', 'kit/kit.rs::Lift::MAX', 27],
      ['contains', 'kit/kit.rs::Lift', 'kit/kit.rs::Lift::lift', 29],
      ['contains', 'kit/kit.rs', 'kit/kit.rs::Crate<T>', 32],
      ['contains', 'kit/kit.rs::Crate<T>', 'kit/kit.rs::<Crate<T> as Lift>::Load', 33],
      ['contains', 'kit/kit.rs::Crate<T>', 'kit/kit.rs::<Crate<T> as Lift>::lift', 34],
      ['annotates', 'kit/kit.rs::@allow', 'kit/kit.rs::Id@42:0', 41],
      ['contains', 'kit/kit.rs', 'kit/kit.rs::Id@42:0', 42],
      ['contains', 'kit/kit.rs::Id@42:0', 'kit/kit.rs::Id::check', 43],
      ['contains', 'kit/kit.rs', 'kit/kit.rs::pack', 51],
      ['contains', 'kit/kit.rs', 'kit/kit.rs::abort', 58],
      ['contains', 'kit/kit.rs', 'kit/kit.rs::bench!', 61],
      ['contains', 'kit/kit.rs', 'kit/kit.rs::draft!', 62],
      ['contains', 'kit/kit.rs', 'kit/kit.rs::once!', 63],
      ['contains', 'kit/kit.rs', 'kit/kit.rs::made', 64],
      ['contains', 'kit/kit.rs', 'kit/kit.rs::extra', 64],
      ['contains', 'kit/kit.rs', 'kit/kit.rs::tests', 66],
      ['contains', 'kit/kit.rs::tests', 'kit/kit.rs::tests::super::pack', 67],
      ['annotates', 'kit/kit.rs::tests::@test', 'kit/kit.rs::tests::packs', 68],
      ['contains', 'kit/kit.rs::tests', 'kit/kit.rs::tests::packs', 69],
    ],
    references: [
      ['uses', 'kit/kit.rs::::core::fmt', 'fmt', '4:4'],
      ['uses', 'kit/kit.rs::serde', 'serde', '5:0'],
      // An import through a module of this file belongs to that module.
      ['uses', 'kit/kit.rs::shelf', 'Place', '6:20'],
      ['uses', 'kit/kit.rs::extra', 'Thing', '7:4'],
      ['uses', 'kit/kit.rs::pub(super) use crate::tools::*', 'pub(super) use crate::tools::*', '8:0'],
      ['calls', 'kit/kit.rs::LIMIT', 'size', '13:4', 1],
      ['derives_macro', 'kit/kit.rs::Crate', 'Clone', '17:0'],
      ['derives_macro', 'kit/kit.rs::Crate', 'Debug', '17:0'],
      ['annotates', 'kit/kit.rs::@repr', 'repr', '18:0'],
      ['type_of', 'kit/kit.rs::Crate::item', 'Box', '20:14'],
      ['type_of', 'kit/kit.rs::Crate::item', 'T', '20:18'],
      ['type_of', 'kit/kit.rs::Crate::size', 'fmt::Width', '21:10'],
      ['extends', 'kit/kit.rs::Lift', 'Send', '26:16'],
      ['extends', 'kit/kit.rs::Lift', 'Debug', '26:23'],
      ['type_of', 'kit/kit.rs::Lift::lift', 'u8', '29:27'],
      ['returns', 'kit/kit.rs::Lift::lift', 'Self::Load', '29:34'],
      ['implements', 'kit/kit.rs::Crate<T>', 'Lift', '32:0'],
      ['type_of', 'kit/kit.rs::<Crate<T> as Lift>::lift', 'u8', '34:27'],
      ['type_of', 'kit/kit.rs::<Crate<T> as Lift>::lift', 'T', '34:37'],
      ['returns', 'kit/kit.rs::<Crate<T> as Lift>::lift', 'Id', '34:43'],
      // The call in the inner function, whose parameters are read without their types.
      ['calls', 'kit/kit.rs::<Crate<T> as Lift>::lift', 'next.lift', '35:33', 1],
      // Here `next` is a `T`, whose bound is `Lift`. A receiver with a type gives two names.
      ['calls', 'kit/kit.rs::<Crate<T> as Lift>::lift', 'Lift::lift', '36:13', 1],
      ['calls', 'kit/kit.rs::<Crate<T> as Lift>::lift', 'next.lift', '36:13', 1],
      ['calls', 'kit/kit.rs::<Crate<T> as Lift>::lift', 'Crate<T>::grow', '36:23', 1],
      ['calls', 'kit/kit.rs::<Crate<T> as Lift>::lift', 'self.grow', '36:23', 1],
      // The inner function hides `pair`.
      ['calls', 'kit/kit.rs::<Crate<T> as Lift>::lift', 'Id', '37:8', 2],
      ['annotates', 'kit/kit.rs::@allow', 'allow', '41:0'],
      ['type_of', 'kit/kit.rs::Id::check', 'Id', '43:24'],
      ['type_of', 'kit/kit.rs::Id::check', 'Side', '43:34'],
      ['returns', 'kit/kit.rs::Id::check', 'Thing', '43:43'],
      // `tests` is in this file, so its function is known by the last name alone. `shelf` is another file.
      ['type_of', 'kit/kit.rs::Id::check', 'self::tests', '44:14'],
      ['calls', 'kit/kit.rs::Id::check', 'packs', '44:21', 0],
      ['type_of', 'kit/kit.rs::Id::check', 'self::shelf', '45:14'],
      ['calls', 'kit/kit.rs::Id::check', 'self::shelf::count', '45:21', 1],
      // The closure has its own `id`, and `side` is bound to two types. Neither call has a type.
      ['calls', 'kit/kit.rs::Id::check', 'id.open', '45:35', 0],
      ['calls', 'kit/kit.rs::Id::check', 'side.turn', '46:28', 0],
      ['type_of', 'kit/kit.rs::Id::check', 'Id', '47:8'],
      ['calls', 'kit/kit.rs::Id::check', 'Id::weigh', '47:14', 1],
      ['calls', 'kit/kit.rs::Id::check', 'side.load', '47:25', 0],
      ['type_of', 'kit/kit.rs::pack', 'str', '51:25'],
      ['type_of', 'kit/kit.rs::pack', 'Side', '51:36'],
      ['returns', 'kit/kit.rs::pack', 'Result', '51:45'],
      ['returns', 'kit/kit.rs::pack', 'Id', '51:52'],
      ['returns', 'kit/kit.rs::pack', 'Error', '51:56'],
      // The type of a `let` gives no row, this is the path of the call.
      ['type_of', 'kit/kit.rs::pack', 'Place', '53:22'],
      // Names that the block's glob import may bring. `cut` is the parameter of a closure and gives none.
      ['calls', 'kit/kit.rs::pack', 'crate::tools::Place::new', '53:29', 1, 'block'],
      ['calls', 'kit/kit.rs::pack', 'crate::tools::Place::fill', '54:9', 2, 'block'],
      ['calls', 'kit/kit.rs::pack', 'slot.fill', '54:9', 2],
      ['calls', 'kit/kit.rs::pack', 'crate::tools::wrap', '55:4', 1, 'block'],
      ['type_of', 'kit/kit.rs::abort', 'i32', '58:28'],
      // Calls in the tokens of a macro have no arity.
      ['calls', 'kit/kit.rs', 'bench', '61:0'],
      ['calls', 'kit/kit.rs::bench!', 'side.pack', '61:24'],
      ['calls', 'kit/kit.rs::bench!', 'shelf::put', '61:33'],
      ['calls', 'kit/kit.rs', 'draft', '62:0'],
      ['calls', 'kit/kit.rs', 'once', '63:0'],
      ['calls', 'kit/kit.rs::once!', 'pack', '63:8'],
      ['calls', 'kit/kit.rs', 'items', '64:0'],
      ['calls', 'kit/kit.rs::made', 'pack', '64:32', 1],
      ['uses', 'kit/kit.rs::tests::super::pack', 'super::pack', '67:4'],
      ['annotates', 'kit/kit.rs::tests::@test', 'test', '68:4'],
      ['calls', 'kit/kit.rs::tests::packs', 'pack', '69:17', 1],
    ],
    imports: [
      // A path of one name is no import, and neither is a `use` in a nested module.
      ['core', 'fmt', 'fmt', 'value', '60-71', '4:4'],
      ['self::shelf::slots', 'Slot', 'Place', 'value', '104-117', '6:20', { relative: true }],
      ['self', 'shelf', 'shelf', 'value', '120-124', '6:36', { relative: true }],
      ['self::extra', 'Thing', 'Thing', 'value', '131-143', '7:4', { relative: true }],
      ['crate::tools', '*', null, 'value', '160-175', '8:15', { relative: true, glob: true, scope: 'super' }],
    ],
    arities: [
      // Only functions outside of traits and implementations, and tuples, have one.
      ['kit/kit.rs::pack', { parameters: 2, variadic: false }],
      ['kit/kit.rs::made', { parameters: 0, variadic: false }],
      ['kit/kit.rs::tests::packs', { parameters: 0, variadic: false }],
      ['kit/kit.rs::abort', { parameters: 1, variadic: false }],
      ['kit/kit.rs::Id@23:0', { parameters: 2, variadic: false }],
    ],
  });
});
