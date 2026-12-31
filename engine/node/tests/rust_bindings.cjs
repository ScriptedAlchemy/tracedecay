// How Rust calls, type mentions and impls bind across modules and crates.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { covered, publish } = require('./support/graph.cjs');

// Every `binds` relation has to join by name and every `leaves` one has to be
// absent. A row is a source, a target and a kind, which is `calls` by default.
const CASES = [{
  name: 'a cross-crate impl binds through a public re-export chain',
  files: {
    'crates/a/src/lib.rs': `mod api;
pub use api::T;
`,
    'crates/a/src/api.rs': `mod traits;
pub use traits::T;
`,
    'crates/a/src/api/traits.rs': 'pub trait T {}\n',
    'crates/b/src/lib.rs': `use a::T;
pub struct S;
impl T for S {}
`,
  },
  binds: [['crates/b/src/lib.rs::S', 'crates/a/src/api/traits.rs::T', 'implements']],
}, {
  // The Rust engine recursed without end here and took the process with it.
  name: 'modules that re-export each other by the name of their crate',
  files: {
    'Cargo.toml': '[package]\nname = "ring"\n',
    'src/lib.rs': 'pub mod a;\npub mod b;\n',
    'src/a.rs': 'pub use ring::b::*;\npub fn run() { C::f(); }\n',
    'src/b.rs': 'pub use ring::a::*;\npub fn go() { ring::a::run(); }\n',
  },
  binds: [['src/b.rs::go', 'src/a.rs::run']],
}, {
  name: 'a constructor and a typed receiver bind through the crate path',
  files: {
    'crates/widgets/src/lib.rs': `mod builder;
pub use crate::builder::{Builder, Widget};
`,
    'crates/widgets/src/builder.rs': `pub struct Widget;
pub struct Builder;
impl Builder {
    pub fn new() -> Builder { Builder }
    pub fn build(&self) -> Widget { Widget }
}
`,
    'crates/app/src/main.rs': `fn assemble() -> widgets::Widget {
    let mut builder: widgets::Builder = widgets::Builder::new();
    builder.build()
}
fn main() { assemble(); }
`,
  },
  binds: [
    ['crates/app/src/main.rs::assemble', 'crates/widgets/src/builder.rs::Builder::new'],
    ['crates/app/src/main.rs::assemble', 'crates/widgets/src/builder.rs::Builder::build'],
    ['crates/app/src/main.rs::assemble', 'crates/widgets/src/builder.rs::Builder', 'type_of'],
  ],
}, {
  // Otherwise the callers of `GrafeoDB` would be empty and complete, while a
  // text search still finds where it is made.
  name: 'an associated constructor is a use of its struct',
  files: {
    'crates/engine/src/lib.rs': `pub struct GrafeoDB;
impl GrafeoDB {
    pub fn open(_path: &str) -> GrafeoDB { GrafeoDB }
}
`,
    'crates/cli/src/data.rs': `pub fn load(path: &str) -> engine::GrafeoDB {
    engine::GrafeoDB::open(path)
}
`,
  },
  binds: [
    ['crates/cli/src/data.rs::load', 'crates/engine/src/lib.rs::GrafeoDB::open'],
    ['crates/cli/src/data.rs::load', 'crates/engine/src/lib.rs::GrafeoDB', 'type_of'],
  ],
}, {
  // `new` returns another type here, and no type is written at the call.
  name: 'a receiver made by a factory binds no method',
  files: {
    'crates/widgets/src/lib.rs': `pub struct Factory;
pub struct Product;
impl Factory {
    pub fn new() -> Product { Product }
    pub fn run(&self) {}
}
impl Product {
    pub fn run(&self) {}
}
`,
    'crates/app/src/main.rs': `fn assemble() {
    let p = widgets::Factory::new();
    p.run();
}
fn main() { assemble(); }
`,
  },
  binds: [['crates/app/src/main.rs::assemble', 'crates/widgets/src/lib.rs::Factory::new']],
  leaves: [
    ['crates/app/src/main.rs::assemble', 'crates/widgets/src/lib.rs::Factory::run'],
    ['crates/app/src/main.rs::assemble', 'crates/widgets/src/lib.rs::Product::run'],
  ],
}, {
  name: 'an inherent method resolves when its type is in another file',
  files: {
    'crates/widgets/src/lib.rs': `mod methods;
pub struct Builder;
`,
    'crates/widgets/src/methods.rs': `use super::Builder;
impl Builder {
    pub fn build(&self) {}
}
`,
    'crates/app/src/main.rs': `fn assemble(builder: &widgets::Builder) {
    builder.build();
}
fn main() {}
`,
  },
  binds: [['crates/app/src/main.rs::assemble', 'crates/widgets/src/methods.rs::Builder::build']],
}, {
  name: 'a generic inherent impl matches a typed receiver by its nominal type',
  files: {
    'crates/widgets/src/lib.rs': `mod methods;
pub struct Builder<T>(pub T);
`,
    'crates/widgets/src/methods.rs': `use super::Builder;
impl<T> Builder<T> {
    pub fn build(&self) {}
}
`,
    'crates/app/src/main.rs': `fn assemble(builder: &widgets::Builder<u8>) {
    builder.build();
}
fn main() {}
`,
  },
  binds: [['crates/app/src/main.rs::assemble', 'crates/widgets/src/methods.rs::Builder<T>::build']],
}, {
  name: 'a qualified impl owner resolves to its type',
  files: {
    'crates/widgets/src/lib.rs': `pub mod builder;
mod methods;
pub use builder::Builder;
`,
    'crates/widgets/src/builder.rs': 'pub struct Builder;\n',
    'crates/widgets/src/methods.rs': `impl crate::builder::Builder {
    pub fn build(&self) {}
}
`,
    'crates/app/src/main.rs': `fn assemble(builder: &widgets::Builder) {
    builder.build();
}
fn main() {}
`,
  },
  binds: [['crates/app/src/main.rs::assemble', 'crates/widgets/src/methods.rs::crate::builder::Builder::build']],
}, {
  name: 'a public trait method is callable from another crate',
  files: {
    'crates/dep/src/lib.rs': `pub trait PublicTrait {
    fn work(&self);
}
`,
    'crates/app/src/main.rs': `fn run(value: &dyn dep::PublicTrait) {
    value.work();
}
fn main() {}
`,
  },
  binds: [['crates/app/src/main.rs::run', 'crates/dep/src/lib.rs::PublicTrait::work']],
}, {
  name: 'two trait impls of one method are no inherent method',
  files: {
    'crates/widgets/src/lib.rs': `mod first;
mod second;
pub struct Builder;
pub trait First { fn build(&self); }
pub trait Second { fn build(&self); }
`,
    'crates/widgets/src/first.rs': 'impl crate::First for crate::Builder { fn build(&self) {} }\n',
    'crates/widgets/src/second.rs': 'impl crate::Second for crate::Builder { fn build(&self) {} }\n',
    'crates/app/src/main.rs': `use widgets::First;
fn assemble(builder: &widgets::Builder) {
    builder.build();
}
fn main() {}
`,
  },
  leaves: [
    ['crates/app/src/main.rs::assemble', 'crates/widgets/src/first.rs::<crate::Builder as crate::First>::build'],
    ['crates/app/src/main.rs::assemble', 'crates/widgets/src/second.rs::<crate::Builder as crate::Second>::build'],
  ],
}, {
  // `inner::Builder` is another type than `widgets::Builder`.
  name: 'a method does not bind to a type of the same name in another module',
  files: {
    'crates/widgets/src/lib.rs': `mod inner;
pub struct Builder;
impl Builder {
    pub fn finish(&self) {}
}
`,
    'crates/widgets/src/inner.rs': `pub struct Builder;
impl Builder {
    pub fn build(&self) {}
}
`,
    'crates/app/src/main.rs': `fn assemble(builder: &widgets::Builder) {
    builder.build();
    builder.finish();
}
fn main() {}
`,
  },
  binds: [['crates/app/src/main.rs::assemble', 'crates/widgets/src/lib.rs::Builder::finish']],
  leaves: [['crates/app/src/main.rs::assemble', 'crates/widgets/src/inner.rs::Builder::build']],
}, {
  name: 'an inherent impl resolves when a submodule re-exports its type',
  files: {
    'crates/widgets/src/lib.rs': `mod builder;
mod methods;
mod finish;
pub use crate::builder::Builder;
`,
    'crates/widgets/src/builder.rs': 'pub struct Builder;\n',
    'crates/widgets/src/methods.rs': `use crate::builder::Builder;
impl Builder {
    pub fn build(&self) {}
}
`,
    'crates/widgets/src/finish.rs': `use crate::Builder;
impl Builder {
    pub fn finish(&self) {}
}
`,
    'crates/app/src/main.rs': `fn assemble(builder: &widgets::Builder) {
    builder.build();
    builder.finish();
}
fn main() {}
`,
  },
  binds: [
    ['crates/app/src/main.rs::assemble', 'crates/widgets/src/methods.rs::Builder::build'],
    ['crates/app/src/main.rs::assemble', 'crates/widgets/src/finish.rs::Builder::finish'],
  ],
}, {
  name: 'a std module path does not bind to a project file of that name',
  files: {
    'crates/widgets/src/lib.rs': 'pub mod fs;\n',
    'crates/widgets/src/fs.rs': 'pub fn read(path: &str) -> Vec<u8> { path.as_bytes().to_vec() }\n',
    'crates/ignore/src/lib.rs': `mod walk;
pub use walk::WalkBuilder;
`,
    'crates/ignore/src/walk.rs': `pub struct WalkBuilder;
impl WalkBuilder {
    pub fn new() -> WalkBuilder { WalkBuilder }
}
`,
    'crates/app/src/main.rs': `use std::fs;
fn load() {
    fs::read("x");
}
fn walk() {
    ignore::WalkBuilder::new();
}
fn main() { load(); walk(); }
`,
  },
  binds: [['crates/app/src/main.rs::walk', 'crates/ignore/src/walk.rs::WalkBuilder::new']],
  leaves: [['crates/app/src/main.rs::load', 'crates/widgets/src/fs.rs::read']],
}, {
  name: 'a typed parameter binds its method through an import and a re-export',
  files: {
    'crates/core/src/main.rs': `mod flags;
use crate::flags::HiArgs;
fn search(args: &HiArgs) -> bool {
    args.walk_builder();
    true
}
fn main() {}
`,
    'crates/core/src/flags/mod.rs': `mod hiargs;
pub(crate) use crate::flags::hiargs::HiArgs;
`,
    'crates/core/src/flags/hiargs.rs': `pub(crate) struct HiArgs;
impl HiArgs {
    pub(crate) fn walk_builder(&self) {}
}
`,
  },
  binds: [['crates/core/src/main.rs::search', 'crates/core/src/flags/hiargs.rs::HiArgs::walk_builder']],
}, {
  name: 'a restricted re-export does not leave its crate',
  files: {
    'crates/widgets/src/lib.rs': `mod hidden;
pub(crate) use hidden::Builder;
`,
    'crates/widgets/src/hidden.rs': `pub struct Builder;
impl Builder { pub fn build(&self) {} }
`,
    'crates/app/src/main.rs': `fn assemble(builder: &widgets::Builder) {
    builder.build();
}
fn main() {}
`,
  },
  leaves: [['crates/app/src/main.rs::assemble', 'crates/widgets/src/hidden.rs::Builder::build']],
}, {
  // A receiver that a `for` pattern binds has no stated type.
  name: 'a call on an untyped receiver stays open',
  files: {
    'crates/widgets/src/lib.rs': `pub struct Builder;
impl Builder {
    pub fn build(&self) {}
}
`,
    'crates/app/src/main.rs': `fn assemble(builders: Vec<widgets::Builder>) {
    for builder in builders {
        builder.build();
    }
}
fn main() {}
`,
  },
  leaves: [['crates/app/src/main.rs::assemble', 'crates/widgets/src/lib.rs::Builder::build']],
}, {
  // `util::normalize` names its module, and `store.total()` is a method call.
  name: 'calls inside macro arguments bind like calls outside them',
  files: {
    'crates/app/src/main.rs': `mod legacy;
mod math;
mod util;

fn total() -> i64 { 0 }

fn main() {
    let store = util::Store;
    println!("{} {}", math::fact(5), util::normalize("x"));
    assert_eq!(store.total(), 0);
}
`,
    'crates/app/src/math.rs': 'pub fn fact(n: u64) -> u64 { n }\n',
    'crates/app/src/util.rs': `pub struct Store;
impl Store {
    pub fn total(&self) -> i64 { 0 }
}
pub fn normalize(s: &str) -> String { s.to_owned() }
`,
    'crates/app/src/legacy.rs': 'pub fn normalize(s: &str) -> String { s.to_owned() }\n',
  },
  binds: [
    ['crates/app/src/main.rs::main', 'crates/app/src/math.rs::fact'],
    ['crates/app/src/main.rs::main', 'crates/app/src/util.rs::normalize'],
  ],
  leaves: [
    ['crates/app/src/main.rs::main', 'crates/app/src/legacy.rs::normalize'],
    ['crates/app/src/main.rs::main', 'crates/app/src/main.rs::total'],
  ],
}, {
  name: 'a local type hides one that a parent glob imports',
  files: {
    'crates/service/src/parent.rs': `mod target;
use target::T;
mod dispatch;
`,
    'crates/service/src/parent/target.rs': 'pub trait T {}\n',
    'crates/service/src/parent/dispatch.rs': `use super::*;
trait T {}
pub struct S;
impl T for S {}
`,
  },
  leaves: [['crates/service/src/parent/dispatch.rs::S', 'crates/service/src/parent/target.rs::T', 'implements']],
}];

for (const { name, files, binds = [], leaves = [] } of CASES) {
  test(name, async t => {
    const graph = await publish(t, files);
    for (const row of binds) assert.equal(graph.authority(...row), 'name_resolved', row.join(' -> '));
    for (const row of leaves) assert.equal(graph.authority(...row), undefined, row.join(' -> '));
  });
}

test('a child glob imports the use bindings of its parent, for every call', async t => {
  const graph = await publish(t, {
    'crates/service/src/parent.rs': `mod child;
use child::f;
mod dispatch;
`,
    'crates/service/src/parent/child.rs': 'pub fn f() {}\n',
    'crates/service/src/parent/dispatch.rs': `use super::*;
pub fn g() { f(); f(); }
`,
  });
  const caller = 'crates/service/src/parent/dispatch.rs';
  assert.ok(graph.facts.imports.some(row => row.path === caller && row.specifier === 'super' && row.importedName === '*'));
  const target = 'crates/service/src/parent/child.rs::f';
  assert.equal(graph.authority(caller + '::g', target), 'name_resolved');
  assert.deepEqual(graph.callers(target), [caller + '::g', caller + '::g']);
});

test('a nested module calls what its enclosing modules declare and import', async t => {
  // Without the glob import, `other.rs` has none of these names in scope.
  const graph = await publish(t, {
    'src/lib.rs': `mod a;
mod far;
`,
    'src/far.rs': `pub struct Far;
impl Far { pub fn new() -> Self { Far } }
`,
    'src/a.rs': `use crate::far::Far;
use std::fs;
struct Near;
impl Near { fn new() -> Self { Near } }
fn helper() {}
mod tests;
`,
    'src/a/tests.rs': `use super::*;
mod deep;
fn near() { helper(); Near::new(); }
fn far() { Far::new(); fs::read("x"); }
`,
    'src/a/tests/deep.rs': `use super::*;
struct Near;
impl Near { fn new() -> Self { Near } }
fn own() { Near::new(); helper(); }
`,
    'src/a/other.rs': 'fn outside() { helper(); Near::new(); }\n',
    'src/a/fs.rs': 'pub fn read(_: &str) {}\n',
  });
  assert.deepEqual(graph.calls(), [
    'src/a/tests.rs::far -> src/far.rs::Far::new',
    'src/a/tests.rs::near -> src/a.rs::Near::new',
    'src/a/tests.rs::near -> src/a.rs::helper',
    'src/a/tests/deep.rs::own -> src/a.rs::helper',
    'src/a/tests/deep.rs::own -> src/a/tests/deep.rs::Near::new',
  ]);
});

test('a crate path import follows the module that re-exports the item', async t => {
  const graph = await publish(t, {
    'src/lib.rs': `mod build;
mod user;
`,
    'src/build/mod.rs': `mod bound;
pub(crate) use bound::limit;
use bound::hidden;
`,
    'src/build/bound.rs': `pub(crate) fn limit() {}
pub(crate) fn hidden() {}
`,
    'src/user.rs': `use crate::build::{hidden, limit};
fn caller() { limit(); hidden(); }
`,
  });
  // `hidden` is a private import there, so the path does not compile.
  assert.deepEqual(graph.calls(), ['src/user.rs::caller -> src/build/bound.rs::limit']);
});

test('a glob re-export forwards the names that its module does not declare', async t => {
  const graph = await publish(t, {
    'crates/core/src/lib.rs': `mod text;
mod own;
pub use text::*;
pub use own::*;
pub fn own_name() {}
`,
    'crates/core/src/text.rs': `mod deep;
pub use self::deep::*;
use self::deep::secret;
pub fn digest() {}
`,
    'crates/core/src/text/deep.rs': `pub fn sink() {}
pub(crate) fn secret() {}
`,
    'crates/core/src/own.rs': 'pub fn own_name() {}\n',
    'crates/user/src/lib.rs': `use core::{digest, own_name, secret, sink};
pub fn caller() { digest(); sink(); own_name(); secret(); }
`,
  });
  assert.deepEqual(graph.calls(), [
    'crates/user/src/lib.rs::caller -> crates/core/src/lib.rs::own_name',
    'crates/user/src/lib.rs::caller -> crates/core/src/text.rs::digest',
    'crates/user/src/lib.rs::caller -> crates/core/src/text/deep.rs::sink',
  ]);
});

// tokio 1.53.1 `tokio/tests/macros_rename_test.rs`, verbatim.
const TOKIO_RENAME = `#![cfg(all(feature = "full", not(target_os = "wasi")))] // Wasi doesn't support threading

#[allow(unused_imports)]
use std as tokio;

use ::tokio as tokio1;

mod test {
    pub use ::tokio;
}

async fn compute() -> usize {
    let join = tokio1::spawn(async { 1 });
    join.await.unwrap()
}

#[tokio1::main(crate = "tokio1")]
async fn compute_main() -> usize {
    compute().await
}

#[test]
fn crate_rename_main() {
    assert_eq!(1, compute_main());
}

#[tokio1::test(crate = "tokio1")]
async fn crate_rename_test() {
    assert_eq!(1, compute().await);
}

#[test::tokio::test(crate = "test::tokio")]
async fn crate_path_test() {
    assert_eq!(1, compute().await);
}
`;

test('an absolute extern path is imported like its relative form', async t => {
  // The local `mod a` must not capture the extern path `::a`.
  const graph = await publish(t, {
    'crates/a/src/lib.rs': 'pub trait T {}\n',
    'crates/b/src/lib.rs': 'mod a {}\nuse ::a::T;\npub struct S;\nimpl T for S {}\n',
    'tokio/tests/macros_rename_test.rs': TOKIO_RENAME,
  });
  const imports = path => graph.facts.imports.filter(row => row.path === path).map(row => [row.specifier, row.importedName]);
  assert.deepEqual(imports('crates/b/src/lib.rs'), [['a', 'T']]);
  // `use ::tokio as tokio1;` binds a crate root, exactly like `use std as tokio;`.
  assert.deepEqual(imports('tokio/tests/macros_rename_test.rs'), []);
  assert.equal(graph.authority('crates/b/src/lib.rs::S', 'crates/a/src/lib.rs::T', 'implements'), 'name_resolved');
  assert.ok(graph.authority('tokio/tests/macros_rename_test.rs::compute_main', 'tokio/tests/macros_rename_test.rs::compute'));
});

test('a generic associated call names its exact owner and member', async t => {
  const source = `pub struct Factory<T>(core::marker::PhantomData<T>);
impl<T> Factory<T> { pub fn new() -> Self { Self(core::marker::PhantomData) } }
pub struct Flag<const CHECK: bool>;
impl<const CHECK: bool> Flag<CHECK> { pub fn new() -> Self { Self } }
pub fn café() {}
pub fn assemble() {
    Factory::<fn() -> u8>::new();
    Flag::<{ 1 > 0 }>::new();
    café();
}
`;
  const path = 'crates/app/src/lib.rs';
  const graph = await publish(t, { [path]: source });
  const observed = graph.edges().filter(row => row.from.qualifiedName === path + '::assemble' &&
    ['calls', 'type_of'].includes(row.kind) && row.authority === 'syntax_exact')
    .map(row => `${row.to.qualifiedName} ${covered(source, row)}`);
  assert.deepEqual([...new Set(observed)].sort(), [
    path + '::Factory Factory',
    path + '::Factory<T>::new new',
    path + '::Flag Flag',
    path + '::Flag<CHECK>::new new',
    path + '::café café',
  ]);
});

test('a type path call binds the one trait impl that has the method', async t => {
  const graph = await publish(t, {
    'crates/walk/src/lib.rs': `mod build;
pub struct WalkDir;
pub struct WalkEventIter;
impl From<WalkDir> for WalkEventIter {
    fn from(it: WalkDir) -> Self { let _ = it; WalkEventIter }
}
`,
    'crates/walk/src/build.rs': `use crate::{WalkDir, WalkEventIter};
pub fn build(wd: WalkDir) {
    let _ = WalkEventIter::from(wd);
}
`,
    'crates/app/src/main.rs': `struct Local;
impl From<u8> for Local {
    fn from(value: u8) -> Self { let _ = value; Local }
}
fn main() {
    let _ = Local::from(1u8);
}
`,
  });
  assert.equal(graph.authority('crates/app/src/main.rs::main', 'crates/app/src/main.rs::<Local as From<u8>>::from'),
    'syntax_exact');
  assert.equal(graph.authority('crates/walk/src/build.rs::build',
    'crates/walk/src/lib.rs::<WalkEventIter as From<WalkDir>>::from'), 'name_resolved');
});

test('self, crate and super paths bind the item of the module they name', async t => {
  const graph = await publish(t, {
    'crates/app/src/lib.rs': `mod other;

pub fn helper() -> u32 { 0 }

pub fn via_self() -> u32 { self::helper() }

pub fn via_crate() -> u32 { crate::helper() }

mod tests {
    fn via_super() -> u32 { super::helper() }
    fn via_super_in_macro() { assert_eq!(super::helper(), 0); }
}
`,
    'crates/app/src/other.rs': `fn helper() -> u32 { 1 }

pub fn via_parent() -> u32 { super::helper() }
`,
  });
  assert.deepEqual(graph.callers('crates/app/src/lib.rs::helper'), [
    'crates/app/src/lib.rs::tests::via_super',
    'crates/app/src/lib.rs::tests::via_super_in_macro',
    'crates/app/src/lib.rs::via_crate',
    'crates/app/src/lib.rs::via_self',
    'crates/app/src/other.rs::via_parent',
  ]);
  assert.deepEqual(graph.callers('crates/app/src/other.rs::helper'), []);
});

test('a call binds every cfg variant, and modules that are named like std ones', async t => {
  const graph = await publish(t, {
    'src/main.rs': `mod configs;
mod modules;
`,
    'src/configs/mod.rs': 'pub mod status;\n',
    'src/configs/status.rs': 'pub struct StatusConfig;\n',
    'src/modules/mod.rs': `mod aws;
mod container;
mod status;

pub fn handle() -> u32 {
    aws::module() + container::module() + status::module()
}
`,
    'src/modules/aws.rs': 'pub fn module() -> u32 { 1 }\n',
    'src/modules/container.rs': `#[cfg(not(target_os = "linux"))]
pub fn module() -> u32 { 0 }

#[cfg(target_os = "linux")]
pub fn module() -> u32 { 2 }
`,
    'src/modules/status.rs': 'pub fn module() -> u32 { 3 }\n',
  });
  const targets = graph.edges('calls').filter(row => row.from.qualifiedName === 'src/modules/mod.rs::handle')
    .map(row => `${row.to.qualifiedName} ${row.to.startLine}`);
  assert.deepEqual(targets.sort(), [
    'src/modules/aws.rs::module 1',
    'src/modules/container.rs::module 2',
    'src/modules/container.rs::module 5',
    'src/modules/status.rs::module 1',
  ]);
});

// tokio declares modules inside `cfg_rt! { ... }` item lists.
test('an item inside an item list macro is a symbol with resolved callers', async t => {
  const graph = await publish(t, {
    'src/lib.rs': `cfg_rt! { pub mod foo { pub fn bar() {} } }
mod user;
pub fn local() { foo::bar(); }
`,
    'src/user.rs': 'pub fn remote() { crate::foo::bar(); }\n',
  });
  const bar = 'src/lib.rs::foo::bar';
  assert.deepEqual(graph.callers(bar), ['src/lib.rs::local', 'src/user.rs::remote']);
  assert.equal(graph.authority('src/lib.rs::local', bar), 'syntax_exact');
  assert.equal(graph.authority('src/user.rs::remote', bar), 'name_resolved');
});

test('only a tuple struct can be called', async t => {
  const graph = await publish(t, {
    'crates/app/src/lib.rs': `mod types;
mod caller;
pub struct LocalUnit;
pub struct LocalNamed { pub value: u8 }
pub struct LocalTuple(pub u8);
fn local() { LocalUnit(); LocalNamed(); LocalTuple(0); }
`,
    'crates/app/src/types.rs': `pub struct Unit;
pub struct Named { pub value: u8 }
pub struct Tuple(pub u8);
`,
    'crates/app/src/caller.rs': `use crate::types::{Unit, Named, Tuple};
fn imported() { Unit(); Named(); Tuple(0); }
fn qualified() { crate::types::Unit(); crate::types::Named(); crate::types::Tuple(0); }
`,
  });
  for (const name of ['lib.rs::LocalUnit', 'lib.rs::LocalNamed', 'types.rs::Unit', 'types.rs::Named']) {
    assert.deepEqual(graph.callers('crates/app/src/' + name), [], name);
  }
  assert.deepEqual(graph.callers('crates/app/src/lib.rs::LocalTuple'), ['crates/app/src/lib.rs::local']);
  assert.deepEqual(graph.callers('crates/app/src/types.rs::Tuple'),
    ['crates/app/src/caller.rs::imported', 'crates/app/src/caller.rs::qualified']);
});

test('a call names the function beside a struct of the same name, unless the struct can be called', async t => {
  const path = 'crates/app/src/lib.rs';
  const caller = path + '::caller';
  for (const [source, expected] of [
    ['pub struct helper;\n\nfn helper() {}\n\nfn caller() { helper(); }\n', [caller]],
    // Fields between braces cannot be constructed by a call.
    ['pub struct helper<T: Fn(u8)> /* note /* ( */ still braced */ { pub value: T }\n\nfn helper<T>() {}\n\n' +
      'fn caller() { helper::<u32>(); }\n', [caller]],
    // `helper::<u8>(0)` spells both, so it must never guess.
    ['pub struct helper<T> /* documented inline */ (pub T);\n\nfn helper<T>() {}\n\nfn caller() { helper::<u8>(0); }\n', []],
  ]) {
    const graph = await publish(t, { [path]: source, 'crates/app/src/other.rs': 'pub fn unrelated() {}\n' });
    assert.deepEqual(graph.callers(graph.symbol(path + '::helper', 'function')), expected, source);
  }
});

test('a use inside a block binds the calls of that block alone', async t => {
  const graph = await publish(t, {
    'crates/app/src/lib.rs': `mod m;
mod n;
mod runtime;
use crate::n::g;
pub fn f() { use crate::m::g; g(); }
pub fn module_scope() { g(); }
pub fn spawn_inner() {
    use crate::runtime::{context, task};
    context::with_current();
    task::schedule();
}
pub fn timer() {
    #[cfg(feature = "rt")]
    {
        use crate::runtime::context;
        context::with_current();
    }
}
mod inner { pub fn x() {} }
pub fn same_file() { use self::inner::x; x(); }
`,
    'crates/app/src/m.rs': 'pub fn g() {}\n',
    'crates/app/src/n.rs': 'pub fn g() {}\n',
    'crates/app/src/runtime/mod.rs': `pub mod context;
pub mod task;
`,
    'crates/app/src/runtime/context.rs': `mod current;
pub(crate) use current::with_current;
`,
    'crates/app/src/runtime/context/current.rs': 'pub(crate) fn with_current() {}\n',
    'crates/app/src/runtime/task.rs': 'pub fn schedule() {}\n',
  });
  const lib = 'crates/app/src/lib.rs::';
  // It hides the import of the module only inside `f`.
  assert.deepEqual(graph.callers('crates/app/src/m.rs::g'), [lib + 'f']);
  assert.deepEqual(graph.callers('crates/app/src/n.rs::g'), [lib + 'module_scope']);
  assert.deepEqual(graph.callers('crates/app/src/runtime/context/current.rs::with_current'), [lib + 'spawn_inner', lib + 'timer']);
  assert.deepEqual(graph.callers('crates/app/src/runtime/task.rs::schedule'), [lib + 'spawn_inner']);
  // One that names an item of its own file keeps binding it there.
  assert.deepEqual(graph.callers(lib + 'inner::x'), [lib + 'same_file']);
});

test('calls bind through a glob in a block and a use in an inline module', async t => {
  const graph = await publish(t, {
    'crates/app/src/lib.rs': `mod m;
mod n;
use crate::n::only_in_n;
pub fn glob_caller() {
    use crate::m::*;
    g();
}
pub fn glob_miss() {
    use crate::m::*;
    only_in_n();
}
mod inner {
    use crate::m::h;
    pub fn inline_caller() {
        h();
    }
}
mod globbed {
    use crate::m::*;
    pub fn inline_glob_caller() {
        g();
    }
}
`,
    'crates/app/src/m.rs': `pub fn g() {}
pub fn h() {}
`,
    'crates/app/src/n.rs': 'pub fn only_in_n() {}\n',
  });
  const lib = 'crates/app/src/lib.rs::';
  assert.deepEqual(graph.callers('crates/app/src/m.rs::g'), [lib + 'glob_caller', lib + 'globbed::inline_glob_caller']);
  assert.deepEqual(graph.callers('crates/app/src/m.rs::h'), [lib + 'inner::inline_caller']);
  // The module of that glob does not define `only_in_n`. Whether Rust then
  // reaches the import of the module is not modeled, so the call stays open.
  assert.deepEqual(graph.callers('crates/app/src/n.rs::only_in_n'), []);
  assert.equal(graph.open(lib + 'glob_miss', 'only_in_n').length, 1);
  assert.ok(!graph.partial('crates/app/src/m.rs::g'));
});
