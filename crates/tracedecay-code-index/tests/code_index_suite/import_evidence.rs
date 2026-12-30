use std::collections::BTreeSet;

use tracedecay_code_extraction::{ImportModuleKindV1, ImportNamespaceV1};
use tracedecay_code_index::{
    chunks::CodeIndexImportEvidenceV1, production::CodeIndexPublishedGenerationV1,
};
use tracedecay_domain::{EdgeAuthorityV1, RelationEdgeKindV1, SourceSpan, UnmodeledImportShapeV1};

use crate::support::{callers_of, endpoint, publish, symbol, unbound_calls_naming};

const FIRST_SOURCE: &str = concat!(
    "import type { Foo, Bar as Baz } from \"../models\";\n",
    "export function local() { return Foo; }\n",
);
const SECOND_SOURCE: &str = concat!(
    "import { run as execute } from \"runner\";\n",
    "execute();\n",
);

fn published_import_generation() -> CodeIndexPublishedGenerationV1 {
    publish(&[("src/a.ts", FIRST_SOURCE), ("src/b.ts", SECOND_SOURCE)])
}

/// The authority of the first edge of `kind` that joins two named symbols.
fn joined(
    generation: &CodeIndexPublishedGenerationV1,
    from: &str,
    to: &str,
    kind: RelationEdgeKindV1,
) -> Option<EdgeAuthorityV1> {
    // A misspelled name must fail rather than report a missing edge.
    for name in [from, to] {
        symbol(generation, name);
    }
    let named = |occurrence, name| endpoint(generation, occurrence).qualified_name == name;
    generation
        .edges()
        .iter()
        .find(|edge| {
            edge.kind == kind
                && named(&edge.from_occurrence, from)
                && named(&edge.to_occurrence, to)
        })
        .map(|edge| edge.authority)
}

fn assert_resolved_edge(
    generation: &CodeIndexPublishedGenerationV1,
    from: &str,
    to: &str,
    kind: RelationEdgeKindV1,
) {
    assert_eq!(
        joined(generation, from, to, kind),
        Some(EdgeAuthorityV1::NameResolved),
        "{kind:?} edge from {from} to {to}"
    );
}

#[test]
fn rust_child_glob_imports_parent_use_bindings_for_calls() {
    let generation = publish(&[
        (
            "crates/service/src/parent.rs",
            "mod child;\nuse child::f;\nmod dispatch;\n",
        ),
        ("crates/service/src/parent/child.rs", "pub fn f() {}\n"),
        (
            "crates/service/src/parent/dispatch.rs",
            "use super::*;\npub fn g() { f(); f(); }\n",
        ),
    ]);
    let caller = "crates/service/src/parent/dispatch.rs::g";
    let target = "crates/service/src/parent/child.rs::f";
    assert!(
        generation.imports().iter().any(|binding| {
            binding.logical_path == "crates/service/src/parent/dispatch.rs"
                && binding.module_specifier == "super"
                && binding.is_glob
        }),
        "the parser must retain the child glob as structured import evidence: {:?}",
        generation.imports()
    );

    assert_resolved_edge(&generation, caller, target, RelationEdgeKindV1::Calls);
    assert_eq!(
        resolved_callers(&generation, target),
        [caller, caller],
        "resolution caching must preserve each call site's evidence edge"
    );
}

/// Every bound call as `caller -> target`, sorted.
fn bound_calls(generation: &CodeIndexPublishedGenerationV1) -> Vec<String> {
    let name = |occurrence| endpoint(generation, occurrence).qualified_name.as_str();
    let mut calls = generation
        .edges()
        .iter()
        .filter(|edge| edge.kind == RelationEdgeKindV1::Calls)
        .map(|edge| {
            format!(
                "{} -> {}",
                name(&edge.from_occurrence),
                name(&edge.to_occurrence)
            )
        })
        .collect::<Vec<_>>();
    calls.sort();
    calls
}

#[test]
fn rust_nested_module_calls_what_its_enclosing_modules_declare_and_import() {
    let generation = publish(&[
        ("src/lib.rs", "mod a;\nmod far;\n"),
        (
            "src/far.rs",
            "pub struct Far;\nimpl Far { pub fn new() -> Self { Far } }\n",
        ),
        (
            "src/a.rs",
            "use crate::far::Far;\nuse std::fs;\nstruct Near;\n\
             impl Near { fn new() -> Self { Near } }\nfn helper() {}\nmod tests;\n",
        ),
        (
            "src/a/tests.rs",
            "use super::*;\nmod deep;\nfn near() { helper(); Near::new(); }\n\
             fn far() { Far::new(); fs::read(\"x\"); }\n",
        ),
        (
            "src/a/tests/deep.rs",
            "use super::*;\nstruct Near;\nimpl Near { fn new() -> Self { Near } }\n\
             fn own() { Near::new(); helper(); }\n",
        ),
        // Without the glob import the names are not in scope.
        (
            "src/a/other.rs",
            "fn outside() { helper(); Near::new(); }\n",
        ),
        ("src/a/fs.rs", "pub fn read(_: &str) {}\n"),
    ]);
    assert_eq!(
        bound_calls(&generation),
        [
            "src/a/tests.rs::far -> src/far.rs::Far::new",
            "src/a/tests.rs::near -> src/a.rs::Near::new",
            "src/a/tests.rs::near -> src/a.rs::helper",
            "src/a/tests/deep.rs::own -> src/a.rs::helper",
            "src/a/tests/deep.rs::own -> src/a/tests/deep.rs::Near::new",
        ]
    );
}

#[test]
fn rust_crate_path_import_follows_the_module_that_reexports_the_item() {
    let generation = publish(&[
        ("src/lib.rs", "mod build;\nmod user;\n"),
        (
            "src/build/mod.rs",
            "mod bound;\npub(crate) use bound::limit;\nuse bound::hidden;\n",
        ),
        (
            "src/build/bound.rs",
            "pub(crate) fn limit() {}\npub(crate) fn hidden() {}\n",
        ),
        (
            "src/user.rs",
            "use crate::build::{hidden, limit};\nfn caller() { limit(); hidden(); }\n",
        ),
    ]);
    // `hidden` is a private import there, so the path does not compile.
    assert_eq!(
        bound_calls(&generation),
        ["src/user.rs::caller -> src/build/bound.rs::limit"]
    );
}

#[test]
fn rust_glob_reexports_forward_names_the_module_does_not_declare() {
    let generation = publish(&[
        (
            "crates/core/src/lib.rs",
            "mod text;\nmod own;\npub use text::*;\npub use own::*;\npub fn own_name() {}\n",
        ),
        (
            "crates/core/src/text.rs",
            "mod deep;\npub use self::deep::*;\nuse self::deep::secret;\npub fn digest() {}\n",
        ),
        (
            "crates/core/src/text/deep.rs",
            "pub fn sink() {}\npub(crate) fn secret() {}\n",
        ),
        ("crates/core/src/own.rs", "pub fn own_name() {}\n"),
        (
            "crates/user/src/lib.rs",
            "use core::{digest, own_name, secret, sink};\n\
             pub fn caller() { digest(); sink(); own_name(); secret(); }\n",
        ),
    ]);
    assert_eq!(
        bound_calls(&generation),
        [
            "crates/user/src/lib.rs::caller -> crates/core/src/lib.rs::own_name",
            "crates/user/src/lib.rs::caller -> crates/core/src/text.rs::digest",
            "crates/user/src/lib.rs::caller -> crates/core/src/text/deep.rs::sink",
        ]
    );
}

#[test]
fn typescript_calls_bind_to_module_constants_and_not_past_a_hiding_local() {
    let generation = publish(&[
        (
            "src/a.ts",
            "const make = (f: any) => f;\nexport function plain() {}\n\
                 export const built = make(plain);\nexport function same() { built(); }\n",
        ),
        (
            "src/b.test.ts",
            "import { built, plain } from './a';\nexport function uses() { built(); }\n\
                 test('hides', () => wrap(() => { const plain = () => 1; plain(); }));\n",
        ),
    ]);
    let calls = bound_calls(&generation);
    let into = |target: &str| {
        calls
            .iter()
            .filter_map(|call| call.strip_suffix(&format!(" -> {target}")))
            .collect::<Vec<_>>()
    };
    assert_eq!(
        into("src/a.ts::built"),
        ["src/a.ts::same", "src/b.test.ts::uses"]
    );
    assert!(into("src/a.ts::plain").is_empty(), "{calls:?}");
}

#[test]
fn rust_cross_crate_impl_binds_through_public_reexport_chain() {
    let generation = publish(&[
        ("crates/a/src/lib.rs", "mod api;\npub use api::T;\n"),
        ("crates/a/src/api.rs", "mod traits;\npub use traits::T;\n"),
        ("crates/a/src/api/traits.rs", "pub trait T {}\n"),
        (
            "crates/b/src/lib.rs",
            "use a::T;\npub struct S;\nimpl T for S {}\n",
        ),
    ]);
    let implementor = "crates/b/src/lib.rs::S";
    let target = "crates/a/src/api/traits.rs::T";

    assert_resolved_edge(
        &generation,
        implementor,
        target,
        RelationEdgeKindV1::Implements,
    );
}

/// tokio 1.53.1 `tokio/tests/macros_rename_test.rs`, verbatim.
const TOKIO_MACROS_RENAME_TEST: &str = r#"#![cfg(all(feature = "full", not(target_os = "wasi")))] // Wasi doesn't support threading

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
"#;

#[test]
fn rust_extern_prelude_absolute_use_paths_index_like_their_relative_form() {
    let generation = publish(&[
        ("crates/a/src/lib.rs", "pub trait T {}\n"),
        (
            "crates/b/src/lib.rs",
            // The local `mod a` must not capture the extern-prelude path `::a`.
            "mod a {}\nuse ::a::T;\npub struct S;\nimpl T for S {}\n",
        ),
        (
            "tokio/tests/macros_rename_test.rs",
            TOKIO_MACROS_RENAME_TEST,
        ),
    ]);

    let bindings = |path: &str| {
        generation
            .imports()
            .iter()
            .filter(|binding| binding.logical_path == path)
            .map(|binding| {
                (
                    binding.module_specifier.as_str(),
                    binding.imported_name.as_deref(),
                    binding.local_name.as_deref(),
                )
            })
            .collect::<Vec<_>>()
    };
    assert_eq!(
        bindings("crates/b/src/lib.rs"),
        [("a", Some("T"), Some("T"))]
    );
    // `use ::tokio as tokio1;` binds a crate root, exactly like `use std as tokio;`.
    assert_eq!(
        bindings("tokio/tests/macros_rename_test.rs"),
        Vec::<(&str, Option<&str>, Option<&str>)>::new()
    );

    assert_resolved_edge(
        &generation,
        "crates/b/src/lib.rs::S",
        "crates/a/src/lib.rs::T",
        RelationEdgeKindV1::Implements,
    );
    let compute_main = "tokio/tests/macros_rename_test.rs::compute_main";
    let compute = "tokio/tests/macros_rename_test.rs::compute";
    assert!(
        joined(
            &generation,
            compute_main,
            compute,
            RelationEdgeKindV1::Calls
        )
        .is_some(),
        "the file behind `use ::tokio as tokio1;` must be indexed with its calls"
    );
}

#[test]
fn rust_constructor_and_typed_receiver_calls_bind_through_the_crate_path() {
    let generation = publish(&[
        (
            "crates/widgets/src/lib.rs",
            "mod builder;\npub use crate::builder::{Builder, Widget};\n",
        ),
        (
            "crates/widgets/src/builder.rs",
            "pub struct Widget;\npub struct Builder;\nimpl Builder {\n    pub fn new() -> Builder { Builder }\n    pub fn build(&self) -> Widget { Widget }\n}\n",
        ),
        (
            "crates/app/src/main.rs",
            "fn assemble() -> widgets::Widget {\n    let mut builder: widgets::Builder = widgets::Builder::new();\n    builder.build()\n}\nfn main() { assemble(); }\n",
        ),
    ]);
    let caller = "crates/app/src/main.rs::assemble";
    let constructor = "crates/widgets/src/builder.rs::Builder::new";
    let build = "crates/widgets/src/builder.rs::Builder::build";

    assert_resolved_edge(&generation, caller, constructor, RelationEdgeKindV1::Calls);
    assert_resolved_edge(&generation, caller, build, RelationEdgeKindV1::Calls);
    let builder = "crates/widgets/src/builder.rs::Builder";
    assert_resolved_edge(&generation, caller, builder, RelationEdgeKindV1::TypeOf);
}

/// `GrafeoDB::open` in grafeo-cli must be a caller of the struct, not only of
/// the associated function. Otherwise callers of `GrafeoDB` is empty-complete
/// while rg still finds the construction sites.
#[test]
fn rust_associated_open_is_a_caller_of_the_struct() {
    let generation = publish(&[
        (
            "crates/engine/src/lib.rs",
            "pub struct GrafeoDB;\nimpl GrafeoDB {\n    pub fn open(_path: &str) -> GrafeoDB { GrafeoDB }\n}\n",
        ),
        (
            "crates/cli/src/data.rs",
            "pub fn load(path: &str) -> engine::GrafeoDB {\n    engine::GrafeoDB::open(path)\n}\n",
        ),
    ]);
    let caller = "crates/cli/src/data.rs::load";
    let database = "crates/engine/src/lib.rs::GrafeoDB";
    let open = "crates/engine/src/lib.rs::GrafeoDB::open";
    assert_resolved_edge(&generation, caller, open, RelationEdgeKindV1::Calls);
    assert_resolved_edge(&generation, caller, database, RelationEdgeKindV1::TypeOf);
}

#[test]
fn rust_generic_associated_calls_seal_exact_owner_and_member_tokens() {
    let source = concat!(
        "pub struct Factory<T>(core::marker::PhantomData<T>);\n",
        "impl<T> Factory<T> { pub fn new() -> Self { Self(core::marker::PhantomData) } }\n",
        "pub struct Flag<const CHECK: bool>;\n",
        "impl<const CHECK: bool> Flag<CHECK> { pub fn new() -> Self { Self } }\n",
        "pub fn café() {}\n",
        "pub fn assemble() {\n",
        "    Factory::<fn() -> u8>::new();\n",
        "    Flag::<{ 1 > 0 }>::new();\n",
        "    café();\n",
        "}\n",
    );
    let generation = publish(&[("crates/app/src/lib.rs", source)]);
    let caller = symbol(&generation, "crates/app/src/lib.rs::assemble");
    let observed = generation
        .edges()
        .iter()
        .filter(|edge| {
            edge.from_occurrence == caller
                && matches!(
                    edge.kind,
                    RelationEdgeKindV1::Calls | RelationEdgeKindV1::TypeOf
                )
                && edge.authority == EdgeAuthorityV1::SyntaxExact
        })
        .map(|edge| {
            let target = endpoint(&generation, &edge.to_occurrence);
            let token = &source
                [edge.evidence_span.start_byte as usize..edge.evidence_span.end_byte as usize];
            (target.qualified_name.as_str(), token)
        })
        .collect::<BTreeSet<_>>();
    assert_eq!(
        observed,
        BTreeSet::from([
            ("crates/app/src/lib.rs::Factory", "Factory"),
            ("crates/app/src/lib.rs::Factory<T>::new", "new"),
            ("crates/app/src/lib.rs::Flag", "Flag"),
            ("crates/app/src/lib.rs::Flag<CHECK>::new", "new"),
            ("crates/app/src/lib.rs::café", "café"),
        ])
    );
}

#[test]
fn rust_factory_new_style_receivers_do_not_fabricate_calls_edges() {
    let generation = publish(&[
        (
            "crates/widgets/src/lib.rs",
            "pub struct Factory;\npub struct Product;\nimpl Factory {\n    pub fn new() -> Product { Product }\n    pub fn run(&self) {}\n}\nimpl Product {\n    pub fn run(&self) {}\n}\n",
        ),
        (
            "crates/app/src/main.rs",
            "fn assemble() {\n    let p = widgets::Factory::new();\n    p.run();\n}\nfn main() { assemble(); }\n",
        ),
    ]);
    let caller = "crates/app/src/main.rs::assemble";
    let factory_run = "crates/widgets/src/lib.rs::Factory::run";
    let product_run = "crates/widgets/src/lib.rs::Product::run";
    let factory_new = "crates/widgets/src/lib.rs::Factory::new";

    assert_resolved_edge(&generation, caller, factory_new, RelationEdgeKindV1::Calls);
    assert_eq!(
        joined(&generation, caller, factory_run, RelationEdgeKindV1::Calls),
        None,
        "Factory::new() must not invent a Factory::run caller edge"
    );
    assert_eq!(
        joined(&generation, caller, product_run, RelationEdgeKindV1::Calls),
        None,
        "without an explicit type, abstain from a Product::run caller edge"
    );
}

#[test]
fn rust_inherent_impl_methods_resolve_when_type_and_impl_are_in_different_files() {
    let generation = publish(&[
        (
            "crates/widgets/src/lib.rs",
            "mod methods;\npub struct Builder;\n",
        ),
        (
            "crates/widgets/src/methods.rs",
            "use super::Builder;\nimpl Builder {\n    pub fn build(&self) {}\n}\n",
        ),
        (
            "crates/app/src/main.rs",
            "fn assemble(builder: &widgets::Builder) {\n    builder.build();\n}\nfn main() {}\n",
        ),
    ]);
    let caller = "crates/app/src/main.rs::assemble";
    let build = "crates/widgets/src/methods.rs::Builder::build";

    assert_resolved_edge(&generation, caller, build, RelationEdgeKindV1::Calls);
}

#[test]
fn rust_generic_inherent_impl_matches_a_nominal_typed_receiver() {
    let generation = publish(&[
        (
            "crates/widgets/src/lib.rs",
            "mod methods;\npub struct Builder<T>(pub T);\n",
        ),
        (
            "crates/widgets/src/methods.rs",
            "use super::Builder;\nimpl<T> Builder<T> {\n    pub fn build(&self) {}\n}\n",
        ),
        (
            "crates/app/src/main.rs",
            "fn assemble(builder: &widgets::Builder<u8>) {\n    builder.build();\n}\nfn main() {}\n",
        ),
    ]);
    let caller = "crates/app/src/main.rs::assemble";
    let build = "crates/widgets/src/methods.rs::Builder<T>::build";

    assert_resolved_edge(&generation, caller, build, RelationEdgeKindV1::Calls);
}

#[test]
fn rust_qualified_inherent_impl_owner_resolves_to_its_type() {
    let generation = publish(&[
        (
            "crates/widgets/src/lib.rs",
            "pub mod builder;\nmod methods;\npub use builder::Builder;\n",
        ),
        ("crates/widgets/src/builder.rs", "pub struct Builder;\n"),
        (
            "crates/widgets/src/methods.rs",
            "impl crate::builder::Builder {\n    pub fn build(&self) {}\n}\n",
        ),
        (
            "crates/app/src/main.rs",
            "fn assemble(builder: &widgets::Builder) {\n    builder.build();\n}\nfn main() {}\n",
        ),
    ]);
    let caller = "crates/app/src/main.rs::assemble";
    let build = "crates/widgets/src/methods.rs::crate::builder::Builder::build";

    assert_resolved_edge(&generation, caller, build, RelationEdgeKindV1::Calls);
}

#[test]
fn rust_public_trait_methods_are_callable_across_crates() {
    let generation = publish(&[
        (
            "crates/dep/src/lib.rs",
            "pub trait PublicTrait {\n    fn work(&self);\n}\n",
        ),
        (
            "crates/app/src/main.rs",
            "fn run(value: &dyn dep::PublicTrait) {\n    value.work();\n}\nfn main() {}\n",
        ),
    ]);
    let caller = "crates/app/src/main.rs::run";
    let work = "crates/dep/src/lib.rs::PublicTrait::work";

    assert_resolved_edge(&generation, caller, work, RelationEdgeKindV1::Calls);
}

#[test]
fn rust_trait_impl_methods_do_not_masquerade_as_inherent_methods() {
    let generation = publish(&[
        (
            "crates/widgets/src/lib.rs",
            "mod first;\nmod second;\npub struct Builder;\npub trait First { fn build(&self); }\npub trait Second { fn build(&self); }\n",
        ),
        (
            "crates/widgets/src/first.rs",
            "impl crate::First for crate::Builder { fn build(&self) {} }\n",
        ),
        (
            "crates/widgets/src/second.rs",
            "impl crate::Second for crate::Builder { fn build(&self) {} }\n",
        ),
        (
            "crates/app/src/main.rs",
            "use widgets::First;\nfn assemble(builder: &widgets::Builder) {\n    builder.build();\n}\nfn main() {}\n",
        ),
    ]);
    let caller = "crates/app/src/main.rs::assemble";
    let first = "crates/widgets/src/first.rs::<crate::Builder as crate::First>::build";
    let second = "crates/widgets/src/second.rs::<crate::Builder as crate::Second>::build";

    for target in [first, second] {
        assert_eq!(
            joined(&generation, caller, target, RelationEdgeKindV1::Calls),
            None
        );
    }
}

#[test]
fn rust_type_path_call_binds_unique_trait_impl_method() {
    let generation = publish(&[
        (
            "crates/walk/src/lib.rs",
            concat!(
                "mod build;\n",
                "pub struct WalkDir;\n",
                "pub struct WalkEventIter;\n",
                "impl From<WalkDir> for WalkEventIter {\n",
                "    fn from(it: WalkDir) -> Self { let _ = it; WalkEventIter }\n",
                "}\n",
            ),
        ),
        (
            "crates/walk/src/build.rs",
            concat!(
                "use crate::{WalkDir, WalkEventIter};\n",
                "pub fn build(wd: WalkDir) {\n",
                "    let _ = WalkEventIter::from(wd);\n",
                "}\n",
            ),
        ),
        (
            "crates/app/src/main.rs",
            concat!(
                "struct Local;\n",
                "impl From<u8> for Local {\n",
                "    fn from(value: u8) -> Self { let _ = value; Local }\n",
                "}\n",
                "fn main() {\n",
                "    let _ = Local::from(1u8);\n",
                "}\n",
            ),
        ),
    ]);
    let same_file_caller = "crates/app/src/main.rs::main";
    let same_crate_caller = "crates/walk/src/build.rs::build";
    let local_from = "crates/app/src/main.rs::<Local as From<u8>>::from";
    let walk_from = "crates/walk/src/lib.rs::<WalkEventIter as From<WalkDir>>::from";

    assert_eq!(
        joined(
            &generation,
            same_file_caller,
            local_from,
            RelationEdgeKindV1::Calls
        ),
        Some(EdgeAuthorityV1::SyntaxExact),
        "same-file Local::from must bind the UFCS From impl"
    );
    assert_resolved_edge(
        &generation,
        same_crate_caller,
        walk_from,
        RelationEdgeKindV1::Calls,
    );
}

#[test]
fn rust_inherent_method_does_not_bind_to_a_same_named_type_in_another_module() {
    let generation = publish(&[
        (
            "crates/widgets/src/lib.rs",
            "mod inner;\npub struct Builder;\nimpl Builder {\n    pub fn finish(&self) {}\n}\n",
        ),
        (
            "crates/widgets/src/inner.rs",
            "pub struct Builder;\nimpl Builder {\n    pub fn build(&self) {}\n}\n",
        ),
        (
            "crates/app/src/main.rs",
            "fn assemble(builder: &widgets::Builder) {\n    builder.build();\n    builder.finish();\n}\nfn main() {}\n",
        ),
    ]);
    let caller = "crates/app/src/main.rs::assemble";
    let finish = "crates/widgets/src/lib.rs::Builder::finish";
    let inner_build = "crates/widgets/src/inner.rs::Builder::build";

    assert_resolved_edge(&generation, caller, finish, RelationEdgeKindV1::Calls);
    assert_eq!(
        joined(&generation, caller, inner_build, RelationEdgeKindV1::Calls),
        None,
        "`inner::Builder::build` belongs to a different type than `widgets::Builder`"
    );
}

#[test]
fn rust_inherent_impl_resolves_when_type_is_reexported_from_a_submodule() {
    let generation = publish(&[
        (
            "crates/widgets/src/lib.rs",
            "mod builder;\nmod methods;\nmod finish;\npub use crate::builder::Builder;\n",
        ),
        ("crates/widgets/src/builder.rs", "pub struct Builder;\n"),
        (
            "crates/widgets/src/methods.rs",
            "use crate::builder::Builder;\nimpl Builder {\n    pub fn build(&self) {}\n}\n",
        ),
        (
            "crates/widgets/src/finish.rs",
            "use crate::Builder;\nimpl Builder {\n    pub fn finish(&self) {}\n}\n",
        ),
        (
            "crates/app/src/main.rs",
            "fn assemble(builder: &widgets::Builder) {\n    builder.build();\n    builder.finish();\n}\nfn main() {}\n",
        ),
    ]);
    let caller = "crates/app/src/main.rs::assemble";
    let build = "crates/widgets/src/methods.rs::Builder::build";
    let finish = "crates/widgets/src/finish.rs::Builder::finish";

    assert_resolved_edge(&generation, caller, build, RelationEdgeKindV1::Calls);
    assert_resolved_edge(&generation, caller, finish, RelationEdgeKindV1::Calls);
}

#[test]
fn rust_std_module_paths_do_not_bind_to_same_stem_project_files() {
    let generation = publish(&[
        ("crates/widgets/src/lib.rs", "pub mod fs;\n"),
        (
            "crates/widgets/src/fs.rs",
            "pub fn read(path: &str) -> Vec<u8> { path.as_bytes().to_vec() }\n",
        ),
        (
            "crates/ignore/src/lib.rs",
            "mod walk;\npub use walk::WalkBuilder;\n",
        ),
        (
            "crates/ignore/src/walk.rs",
            "pub struct WalkBuilder;\nimpl WalkBuilder {\n    pub fn new() -> WalkBuilder { WalkBuilder }\n}\n",
        ),
        (
            "crates/app/src/main.rs",
            "use std::fs;\nfn load() {\n    fs::read(\"x\");\n}\nfn walk() {\n    ignore::WalkBuilder::new();\n}\nfn main() { load(); walk(); }\n",
        ),
    ]);
    let load = "crates/app/src/main.rs::load";
    let project_read = "crates/widgets/src/fs.rs::read";
    let walk = "crates/app/src/main.rs::walk";
    let walk_builder_new = "crates/ignore/src/walk.rs::WalkBuilder::new";

    assert_eq!(
        joined(&generation, load, project_read, RelationEdgeKindV1::Calls),
        None,
        "`fs::read` through `use std::fs` must not bind to a project `fs.rs::read`"
    );
    assert_resolved_edge(
        &generation,
        walk,
        walk_builder_new,
        RelationEdgeKindV1::Calls,
    );
}

#[test]
fn rust_typed_parameter_method_call_binds_through_import_and_crate_reexport() {
    let generation = publish(&[
        (
            "crates/core/src/main.rs",
            "mod flags;\nuse crate::flags::HiArgs;\nfn search(args: &HiArgs) -> bool {\n    args.walk_builder();\n    true\n}\nfn main() {}\n",
        ),
        (
            "crates/core/src/flags/mod.rs",
            "mod hiargs;\npub(crate) use crate::flags::hiargs::HiArgs;\n",
        ),
        (
            "crates/core/src/flags/hiargs.rs",
            "pub(crate) struct HiArgs;\nimpl HiArgs {\n    pub(crate) fn walk_builder(&self) {}\n}\n",
        ),
    ]);
    let caller = "crates/core/src/main.rs::search";
    let target = "crates/core/src/flags/hiargs.rs::HiArgs::walk_builder";

    assert_resolved_edge(&generation, caller, target, RelationEdgeKindV1::Calls);
}

#[test]
fn rust_restricted_reexport_does_not_escape_its_crate() {
    let generation = publish(&[
        (
            "crates/widgets/src/lib.rs",
            "mod hidden;\npub(crate) use hidden::Builder;\n",
        ),
        (
            "crates/widgets/src/hidden.rs",
            "pub struct Builder;\nimpl Builder { pub fn build(&self) {} }\n",
        ),
        (
            "crates/app/src/main.rs",
            "fn assemble(builder: &widgets::Builder) {\n    builder.build();\n}\nfn main() {}\n",
        ),
    ]);
    let caller = "crates/app/src/main.rs::assemble";
    let build = "crates/widgets/src/hidden.rs::Builder::build";

    assert_eq!(
        joined(&generation, caller, build, RelationEdgeKindV1::Calls),
        None
    );
}

#[test]
fn rust_dotted_call_on_untyped_receiver_stays_unresolved() {
    let generation = publish(&[
        (
            "crates/widgets/src/lib.rs",
            "pub struct Builder;\nimpl Builder {\n    pub fn build(&self) {}\n}\n",
        ),
        (
            "crates/app/src/main.rs",
            "fn assemble(builders: Vec<widgets::Builder>) {\n    for builder in builders {\n        builder.build();\n    }\n}\nfn main() {}\n",
        ),
    ]);
    let caller = "crates/app/src/main.rs::assemble";
    let build = "crates/widgets/src/lib.rs::Builder::build";

    assert_eq!(
        joined(&generation, caller, build, RelationEdgeKindV1::Calls),
        None,
        "a receiver bound by a `for` pattern has no stated type and must not bind"
    );
}

#[test]
fn ruby_receiver_call_of_the_same_name_is_not_recursion() {
    let generation = publish(&[(
        "lib/util.rb",
        "module Util\n  def self.clamp(x, lo, hi)\n    x.clamp(lo, hi)\n  end\n\n  def self.fact(n)\n    n <= 1 ? 1 : n * fact(n - 1)\n  end\nend\n",
    )]);
    // `fact(n - 1)` recurses. `x.clamp(lo, hi)` calls the receiver's method,
    // not the enclosing one.
    assert_eq!(
        bound_calls(&generation),
        ["lib/util.rb::Util::fact -> lib/util.rb::Util::fact"]
    );
}

#[test]
fn rust_calls_inside_macro_arguments_bind_like_calls_outside_them() {
    let generation = publish(&[
        (
            "crates/app/src/main.rs",
            "mod legacy;\nmod math;\nmod util;\n\nfn total() -> i64 { 0 }\n\nfn main() {\n    let store = util::Store;\n    println!(\"{} {}\", math::fact(5), util::normalize(\"x\"));\n    assert_eq!(store.total(), 0);\n}\n",
        ),
        (
            "crates/app/src/math.rs",
            "pub fn fact(n: u64) -> u64 { n }\n",
        ),
        (
            "crates/app/src/util.rs",
            "pub struct Store;\nimpl Store {\n    pub fn total(&self) -> i64 { 0 }\n}\npub fn normalize(s: &str) -> String { s.to_owned() }\n",
        ),
        (
            "crates/app/src/legacy.rs",
            "pub fn normalize(s: &str) -> String { s.to_owned() }\n",
        ),
    ]);
    let main = "crates/app/src/main.rs::main";
    let calls = RelationEdgeKindV1::Calls;
    for target in ["math.rs::fact", "util.rs::normalize"] {
        assert_resolved_edge(
            &generation,
            main,
            &format!("crates/app/src/{target}"),
            calls,
        );
    }
    assert_eq!(
        joined(
            &generation,
            main,
            "crates/app/src/legacy.rs::normalize",
            calls
        ),
        None,
        "`util::normalize` names its module, not the same-named legacy function"
    );
    assert_eq!(
        joined(&generation, main, "crates/app/src/main.rs::total", calls),
        None,
        "`store.total()` is a receiver call, not the same-file `total`"
    );
}

#[test]
fn rust_in_file_relative_calls_bind_the_same_file_item() {
    let generation = publish(&[
        (
            "crates/app/src/lib.rs",
            "mod other;\n\npub fn helper() -> u32 { 0 }\n\npub fn via_self() -> u32 { self::helper() }\n\npub fn via_crate() -> u32 { crate::helper() }\n\nmod tests {\n    fn via_super() -> u32 { super::helper() }\n    fn via_super_in_macro() { assert_eq!(super::helper(), 0); }\n}\n",
        ),
        (
            "crates/app/src/other.rs",
            "fn helper() -> u32 { 1 }\n\npub fn via_parent() -> u32 { super::helper() }\n",
        ),
    ]);
    assert_eq!(
        resolved_callers(&generation, "crates/app/src/lib.rs::helper"),
        [
            "crates/app/src/lib.rs::tests::via_super",
            "crates/app/src/lib.rs::tests::via_super_in_macro",
            "crates/app/src/lib.rs::via_crate",
            "crates/app/src/lib.rs::via_self",
            "crates/app/src/other.rs::via_parent",
        ]
    );
    assert!(
        resolved_callers(&generation, "crates/app/src/other.rs::helper").is_empty(),
        "`super::helper` in other.rs names the crate root's helper"
    );
}

#[test]
fn rust_parent_glob_does_not_override_a_local_type_binding() {
    let generation = publish(&[
        (
            "crates/service/src/parent.rs",
            "mod target;\nuse target::T;\nmod dispatch;\n",
        ),
        ("crates/service/src/parent/target.rs", "pub trait T {}\n"),
        (
            "crates/service/src/parent/dispatch.rs",
            "use super::*;\ntrait T {}\npub struct S;\nimpl T for S {}\n",
        ),
    ]);
    let implementor = "crates/service/src/parent/dispatch.rs::S";
    let glob_target = "crates/service/src/parent/target.rs::T";

    assert_eq!(
        joined(
            &generation,
            implementor,
            glob_target,
            RelationEdgeKindV1::Implements
        ),
        None,
        "a local binding must suppress the parent-glob candidate"
    );
}

fn file_imports(generation: &CodeIndexPublishedGenerationV1) -> Vec<CodeIndexImportEvidenceV1> {
    generation
        .imports()
        .iter()
        .filter(|row| row.logical_path == "src/a.ts")
        .cloned()
        .collect()
}

#[test]
fn file_import_artifacts_require_nondefault_canonical_rows() {
    let generation = published_import_generation();

    assert_eq!(
        file_imports(&generation)
            .iter()
            .map(|row| (
                row.logical_path.as_str(),
                row.module_specifier.as_str(),
                row.imported_name.as_deref(),
                row.local_name.as_deref(),
                row.namespace,
                row.module_kind,
                row.span,
            ))
            .collect::<Vec<_>>(),
        vec![
            (
                "src/a.ts",
                "../models",
                Some("Foo"),
                Some("Foo"),
                ImportNamespaceV1::Type,
                ImportModuleKindV1::ProjectRelative,
                SourceSpan {
                    start_byte: 14,
                    end_byte: 17,
                },
            ),
            (
                "src/a.ts",
                "../models",
                Some("Bar"),
                Some("Baz"),
                ImportNamespaceV1::Type,
                ImportModuleKindV1::ProjectRelative,
                SourceSpan {
                    start_byte: 19,
                    end_byte: 29,
                },
            ),
        ]
    );
}

#[test]
fn import_spans_cover_each_binding() {
    let imports = file_imports(&published_import_generation());
    assert_eq!(
        imports
            .iter()
            .map(|row| {
                &FIRST_SOURCE[usize::try_from(row.span.start_byte).expect("span start")
                    ..usize::try_from(row.span.end_byte).expect("span end")]
            })
            .collect::<Vec<_>>(),
        vec!["Foo", "Bar as Baz"]
    );
}

#[test]
fn raw_use_and_imported_bindings_never_become_canonical_symbols() {
    let generation = published_import_generation();
    let symbols = &generation.symbols().symbols;

    assert!(
        symbols.iter().any(|symbol| symbol.simple_name == "local"),
        "the fixture must exercise canonical TypeScript symbol materialization"
    );
    assert!(symbols.iter().all(|symbol| {
        symbol.kind != "use"
            && !matches!(
                symbol.simple_name.as_str(),
                "../models" | "runner" | "Foo" | "Bar" | "Baz" | "run" | "execute"
            )
    }));
}

#[test]
fn rust_calls_bind_every_cfg_variant_and_declared_modules_named_like_std() {
    let generation = publish(&[
        ("src/main.rs", "mod configs;\nmod modules;\n"),
        ("src/configs/mod.rs", "pub mod status;\n"),
        ("src/configs/status.rs", "pub struct StatusConfig;\n"),
        (
            "src/modules/mod.rs",
            "mod aws;\nmod container;\nmod status;\n\npub fn handle() -> u32 {\n    \
             aws::module() + container::module() + status::module()\n}\n",
        ),
        ("src/modules/aws.rs", "pub fn module() -> u32 { 1 }\n"),
        (
            "src/modules/container.rs",
            "#[cfg(not(target_os = \"linux\"))]\npub fn module() -> u32 { 0 }\n\n\
             #[cfg(target_os = \"linux\")]\npub fn module() -> u32 { 2 }\n",
        ),
        ("src/modules/status.rs", "pub fn module() -> u32 { 3 }\n"),
    ]);
    let handle = symbol(&generation, "src/modules/mod.rs::handle");
    let mut callees = generation
        .edges()
        .iter()
        .filter(|edge| edge.from_occurrence == handle && edge.kind == RelationEdgeKindV1::Calls)
        .map(|edge| {
            let symbol = endpoint(&generation, &edge.to_occurrence);
            (symbol.qualified_name.as_str(), symbol.start_line)
        })
        .collect::<Vec<_>>();
    callees.sort();
    assert_eq!(
        callees,
        vec![
            ("src/modules/aws.rs::module", 0),
            ("src/modules/container.rs::module", 1),
            ("src/modules/container.rs::module", 4),
            ("src/modules/status.rs::module", 0),
        ],
        "handle calls three module identities; the cfg-duplicated one binds at both sites"
    );
}

/// tokio declares modules inside `cfg_rt! { ... }` item lists; a function in
/// such a module is a symbol whose same-file and cross-file callers resolve.
#[test]
fn rust_items_inside_item_list_macros_are_symbols_with_resolved_callers() {
    let generation = publish(&[
        (
            "src/lib.rs",
            "cfg_rt! { pub mod foo { pub fn bar() {} } }\n\
             mod user;\n\
             pub fn local() { foo::bar(); }\n",
        ),
        ("src/user.rs", "pub fn remote() { crate::foo::bar(); }\n"),
    ]);
    let bar = symbol(&generation, "src/lib.rs::foo::bar");
    let mut callers = generation
        .edges()
        .iter()
        .filter(|edge| edge.to_occurrence == bar && edge.kind == RelationEdgeKindV1::Calls)
        .map(|edge| {
            let caller = endpoint(&generation, &edge.from_occurrence);
            (caller.qualified_name.as_str(), edge.authority)
        })
        .collect::<Vec<_>>();
    callers.sort_by_key(|(name, _)| *name);
    assert_eq!(
        callers,
        [
            ("src/lib.rs::local", EdgeAuthorityV1::SyntaxExact),
            ("src/user.rs::remote", EdgeAuthorityV1::NameResolved),
        ]
    );
}

fn resolved_callers<'g>(
    generation: &'g CodeIndexPublishedGenerationV1,
    target: &str,
) -> Vec<&'g str> {
    callers_of(generation, &symbol(generation, target))
}

/// The callers of the function `helper`, which shares its name with a struct.
fn helper_function_callers(generation: &CodeIndexPublishedGenerationV1) -> Vec<&str> {
    let function = generation
        .symbols()
        .symbols
        .iter()
        .find(|symbol| {
            symbol.qualified_name == "crates/app/src/lib.rs::helper" && symbol.kind == "function"
        })
        .expect("missing fn helper");
    callers_of(generation, &function.occurrence)
}

#[test]
fn rust_struct_calls_require_tuple_constructor_evidence() {
    let generation = publish(&[
        (
            "crates/app/src/lib.rs",
            "mod types;\nmod caller;\npub struct LocalUnit;\npub struct LocalNamed { pub value: u8 }\npub struct LocalTuple(pub u8);\nfn local() { LocalUnit(); LocalNamed(); LocalTuple(0); }\n",
        ),
        (
            "crates/app/src/types.rs",
            "pub struct Unit;\npub struct Named { pub value: u8 }\npub struct Tuple(pub u8);\n",
        ),
        (
            "crates/app/src/caller.rs",
            "use crate::types::{Unit, Named, Tuple};\nfn imported() { Unit(); Named(); Tuple(0); }\nfn qualified() { crate::types::Unit(); crate::types::Named(); crate::types::Tuple(0); }\n",
        ),
    ]);
    for name in [
        "crates/app/src/lib.rs::LocalUnit",
        "crates/app/src/lib.rs::LocalNamed",
        "crates/app/src/types.rs::Unit",
        "crates/app/src/types.rs::Named",
    ] {
        assert!(
            resolved_callers(&generation, name).is_empty(),
            "a unit or named-field struct has no callable constructor: {name}"
        );
    }
    assert_eq!(
        resolved_callers(&generation, "crates/app/src/lib.rs::LocalTuple"),
        ["crates/app/src/lib.rs::local"]
    );
    assert_eq!(
        resolved_callers(&generation, "crates/app/src/types.rs::Tuple"),
        [
            "crates/app/src/caller.rs::imported",
            "crates/app/src/caller.rs::qualified"
        ]
    );
}

#[test]
fn rust_value_call_binds_the_function_not_the_same_named_struct() {
    let generation = publish(&[
        (
            "crates/app/src/lib.rs",
            "pub struct helper;\n\nfn helper() {}\n\nfn caller() { helper(); }\n",
        ),
        ("crates/app/src/other.rs", "pub fn unrelated() {}\n"),
    ]);
    assert_eq!(
        helper_function_callers(&generation),
        ["crates/app/src/lib.rs::caller"],
        "a `helper()` site invokes the function namespace; the same-named \
         unit struct must not render the call ambiguous"
    );
}

#[test]
fn rust_generic_call_binds_the_function_past_a_named_field_struct() {
    let generation = publish(&[(
        "crates/app/src/lib.rs",
        "pub struct helper<T: Fn(u8)> /* note /* ( */ still braced */ { pub value: T }\n\nfn helper<T>() {}\n\nfn caller() { helper::<u32>(); }\n",
    )]);
    assert_eq!(
        helper_function_callers(&generation),
        ["crates/app/src/lib.rs::caller"],
        "a named-field struct cannot be constructed by a call, so \
         `helper::<u32>()` names the generic function"
    );
}

#[test]
fn rust_tuple_struct_constructor_keeps_the_generic_call_ambiguous() {
    let generation = publish(&[(
        "crates/app/src/lib.rs",
        "pub struct helper<T> /* documented inline */ (pub T);\n\nfn helper<T>() {}\n\nfn caller() { helper::<u8>(0); }\n",
    )]);
    assert_eq!(
        helper_function_callers(&generation),
        Vec::<&str>::new(),
        "`helper::<u8>(0)` spells tuple-struct construction and generic \
         invocation identically; it must stay ambiguous, never guess"
    );
}

#[test]
fn rust_calls_bind_through_a_use_declared_in_the_calling_block() {
    let generation = publish(&[
        (
            "crates/app/src/lib.rs",
            "mod m;\nmod n;\nmod runtime;\nuse crate::n::g;\n\
             pub fn f() { use crate::m::g; g(); }\n\
             pub fn module_scope() { g(); }\n\
             pub fn spawn_inner() {\n    use crate::runtime::{context, task};\n    context::with_current();\n    task::schedule();\n}\n\
             pub fn timer() {\n    #[cfg(feature = \"rt\")]\n    {\n        use crate::runtime::context;\n        context::with_current();\n    }\n}\n\
             mod inner { pub fn x() {} }\n\
             pub fn same_file() { use self::inner::x; x(); }\n",
        ),
        ("crates/app/src/m.rs", "pub fn g() {}\n"),
        ("crates/app/src/n.rs", "pub fn g() {}\n"),
        (
            "crates/app/src/runtime/mod.rs",
            "pub mod context;\npub mod task;\n",
        ),
        (
            "crates/app/src/runtime/context.rs",
            "mod current;\npub(crate) use current::with_current;\n",
        ),
        (
            "crates/app/src/runtime/context/current.rs",
            "pub(crate) fn with_current() {}\n",
        ),
        ("crates/app/src/runtime/task.rs", "pub fn schedule() {}\n"),
    ]);
    let block_g = "crates/app/src/m.rs::g";
    let module_g = "crates/app/src/n.rs::g";
    let with_current = "crates/app/src/runtime/context/current.rs::with_current";
    let schedule = "crates/app/src/runtime/task.rs::schedule";
    let inner_x = "crates/app/src/lib.rs::inner::x";

    // The block's `use` shadows the module-scope import only inside `f`.
    assert_eq!(
        resolved_callers(&generation, block_g),
        ["crates/app/src/lib.rs::f"]
    );
    assert_eq!(
        resolved_callers(&generation, module_g),
        ["crates/app/src/lib.rs::module_scope"]
    );
    assert_eq!(
        resolved_callers(&generation, with_current),
        [
            "crates/app/src/lib.rs::spawn_inner",
            "crates/app/src/lib.rs::timer"
        ]
    );
    assert_eq!(
        resolved_callers(&generation, schedule),
        ["crates/app/src/lib.rs::spawn_inner"]
    );
    // A block `use` of this file's own item keeps binding it in-file.
    assert_eq!(
        resolved_callers(&generation, inner_x),
        ["crates/app/src/lib.rs::same_file"]
    );
}

#[test]
fn rust_calls_bind_through_block_globs_and_inline_module_uses() {
    let generation = publish(&[
        (
            "crates/app/src/lib.rs",
            "mod m;\nmod n;\nuse crate::n::only_in_n;\n\
             pub fn glob_caller() {\n    use crate::m::*;\n    g();\n}\n\
             pub fn glob_miss() {\n    use crate::m::*;\n    only_in_n();\n}\n\
             mod inner {\n    use crate::m::h;\n    pub fn inline_caller() {\n        h();\n    }\n}\n\
             mod globbed {\n    use crate::m::*;\n    pub fn inline_glob_caller() {\n        g();\n    }\n}\n",
        ),
        ("crates/app/src/m.rs", "pub fn g() {}\npub fn h() {}\n"),
        ("crates/app/src/n.rs", "pub fn only_in_n() {}\n"),
    ]);
    let g = "crates/app/src/m.rs::g";
    let h = "crates/app/src/m.rs::h";
    let only_in_n = "crates/app/src/n.rs::only_in_n";

    assert_eq!(
        resolved_callers(&generation, g),
        [
            "crates/app/src/lib.rs::glob_caller",
            "crates/app/src/lib.rs::globbed::inline_glob_caller"
        ]
    );
    assert_eq!(
        resolved_callers(&generation, h),
        ["crates/app/src/lib.rs::inner::inline_caller"]
    );

    // The block glob's module does not define `only_in_n`, and whether Rust
    // then reaches the module-scope import is not modeled: the unbound call
    // names the glob, never a silently complete answer.
    assert_eq!(resolved_callers(&generation, only_in_n), Vec::<&str>::new());
    let unbound_shapes = |target| {
        unbound_calls_naming(&generation, &[symbol(&generation, target)])
            .into_iter()
            .map(|call| call.unmodeled_import)
            .collect::<Vec<_>>()
    };
    assert!(unbound_shapes(only_in_n).contains(&Some(UnmodeledImportShapeV1::BlockGlob)));
    assert!(unbound_shapes(g).is_empty());
}
