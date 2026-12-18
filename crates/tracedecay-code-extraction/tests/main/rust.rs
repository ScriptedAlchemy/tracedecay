use tracedecay_code_extraction::{
    ImportModuleKindV1, ImportReexportScopeV1, LanguageExtractor, RustExtractor,
};
use tracedecay_domain::*;
use tree_sitter::Parser;

include!("support/edges.rs");
include!("support/calls.rs");

#[test]
fn test_rust_cfg_attribute_in_struct_pattern_field() {
    let source = r#"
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
"#;
    let mut parser = Parser::new();
    parser
        .set_language(
            &tracedecay_code_extraction::ts_provider::try_language("rust")
                .expect("bundled Rust grammar"),
        )
        .expect("configure Rust parser");
    let tree = parser.parse(source, None).expect("parse Rust source");
    assert!(
        !tree.root_node().has_error(),
        "the Rust grammar must accept attributes on struct-pattern fields"
    );
}

#[test]
fn test_rust_file_node_is_root() {
    let source = r#"fn main() {}"#;
    let extractor = RustExtractor;
    let result = extractor.extract_artifact("test.rs", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let files: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::File)
        .collect();
    assert_eq!(files.len(), 1);
    assert_eq!(files[0].name, "test.rs");
}

#[test]
fn test_rust_function() {
    let source = r#"
/// Adds two numbers.
pub fn add(a: i32, b: i32) -> i32 {
    a + b
}

fn helper() {}
"#;
    let extractor = RustExtractor;
    let result = extractor.extract_artifact("math.rs", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let fns: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Function)
        .collect();
    assert_eq!(
        fns.len(),
        2,
        "expected 2 functions, got: {:?}",
        fns.iter().map(|n| &n.name).collect::<Vec<_>>()
    );
    let add_fn = fns.iter().find(|f| f.name == "add").expect("add not found");
    assert_eq!(add_fn.visibility, Visibility::Pub);
    assert!(
        add_fn
            .docstring
            .as_deref()
            .unwrap_or("")
            .contains("Adds two numbers")
    );
    assert!(add_fn.signature.as_deref().unwrap_or("").contains("fn add"));
    let helper = fns
        .iter()
        .find(|f| f.name == "helper")
        .expect("helper not found");
    assert_eq!(helper.visibility, Visibility::Private);
}

#[test]
fn test_rust_enum_variant_docstrings() {
    let source = r#"
pub enum Mode {
    /// Uses the safe behavior.
    Safe,
    Fast,
}
"#;
    let result = RustExtractor.extract_artifact("mode.rs", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let safe = result
        .nodes
        .iter()
        .find(|node| node.kind == NodeKind::EnumVariant && node.name == "Safe")
        .expect("Safe variant");
    let fast = result
        .nodes
        .iter()
        .find(|node| node.kind == NodeKind::EnumVariant && node.name == "Fast")
        .expect("Fast variant");
    assert_eq!(safe.docstring.as_deref(), Some("Uses the safe behavior."));
    assert_eq!(fast.docstring, None);
}

#[test]
fn test_rust_async_function() {
    let source = r#"
pub async fn fetch_data() -> String {
    String::new()
}
"#;
    let extractor = RustExtractor;
    let result = extractor.extract_artifact("async.rs", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let fns: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Function)
        .collect();
    assert_eq!(fns.len(), 1);
    assert!(fns[0].is_async, "expected async function");
}

#[test]
fn test_rust_struct_and_fields() {
    let source = r#"
pub struct Point {
    pub x: f64,
    pub y: f64,
    label: String,
}
"#;
    let extractor = RustExtractor;
    let result = extractor.extract_artifact("types.rs", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let structs: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Struct)
        .collect();
    assert_eq!(structs.len(), 1);
    assert_eq!(structs[0].name, "Point");
    assert_eq!(structs[0].visibility, Visibility::Pub);

    let fields: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Field)
        .collect();
    assert_eq!(
        fields.len(),
        3,
        "expected 3 fields, got: {:?}",
        fields.iter().map(|n| &n.name).collect::<Vec<_>>()
    );
    assert!(
        fields
            .iter()
            .any(|f| f.name == "x" && f.visibility == Visibility::Pub)
    );
    assert!(
        fields
            .iter()
            .any(|f| f.name == "label" && f.visibility == Visibility::Private)
    );
}

#[test]
fn test_rust_enum_and_variants() {
    let source = r#"
pub enum Color {
    Red,
    Green,
    Blue(u8, u8, u8),
}
"#;
    let extractor = RustExtractor;
    let result = extractor.extract_artifact("color.rs", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let enums: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Enum)
        .collect();
    assert_eq!(enums.len(), 1);
    assert_eq!(enums[0].name, "Color");
    let variants: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::EnumVariant)
        .collect();
    assert_eq!(
        variants.len(),
        3,
        "expected 3 variants, got: {:?}",
        variants.iter().map(|n| &n.name).collect::<Vec<_>>()
    );
    assert!(variants.iter().any(|v| v.name == "Red"));
    assert!(variants.iter().any(|v| v.name == "Blue"));
}

#[test]
fn test_rust_trait() {
    let source = r#"
pub trait Drawable {
    fn draw(&self);
    fn area(&self) -> f64;
}
"#;
    let extractor = RustExtractor;
    let result = extractor.extract_artifact("draw.rs", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let traits: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Trait)
        .collect();
    assert_eq!(traits.len(), 1);
    assert_eq!(traits[0].name, "Drawable");
    assert_eq!(traits[0].visibility, Visibility::Pub);
    let methods: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Method)
        .collect();
    assert_eq!(methods.len(), 2);
    assert!(
        methods
            .iter()
            .all(|method| method.visibility == Visibility::Pub)
    );
}

#[test]
fn test_rust_impl_block() {
    let source = r#"
struct Rect { w: f64, h: f64 }

impl Rect {
    pub fn new(w: f64, h: f64) -> Self {
        Rect { w, h }
    }

    pub fn area(&self) -> f64 {
        self.w * self.h
    }
}
"#;
    let extractor = RustExtractor;
    let result = extractor.extract_artifact("rect.rs", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let impls: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Impl)
        .collect();
    assert_eq!(impls.len(), 1);
    let methods: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Method)
        .collect();
    assert_eq!(
        methods.len(),
        2,
        "methods: {:?}",
        methods.iter().map(|n| &n.name).collect::<Vec<_>>()
    );
    assert!(methods.iter().any(|m| m.name == "new"));
    assert!(methods.iter().any(|m| m.name == "area"));
    assert!(result.edges.iter().any(|e| e.kind == EdgeKind::Contains));
}

#[test]
fn test_rust_use_declarations() {
    let source = r#"
mod read;
use crate::target::{helper, nested::{other as alias}};
use crate::OrderLine;
pub use read::{self, Item, nested::{Detail as PublicDetail}};
use std::collections::HashMap;
use std::io::{self, Read};
"#;
    let extractor = RustExtractor;
    let artifact = extractor.extract_artifact("imports.rs", source);
    let result = artifact.result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let uses: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Use)
        .collect();
    assert_eq!(
        uses.len(),
        5,
        "expected 5 use decls, got: {:?}",
        uses.iter().map(|n| &n.name).collect::<Vec<_>>()
    );
    assert_eq!(artifact.imports.len(), 9);
    let import = artifact
        .imports
        .iter()
        .find(|import| import.imported_name.as_deref() == Some("helper"))
        .unwrap();
    assert_eq!(import.module_specifier, "crate::target");
    assert_eq!(import.imported_name.as_deref(), Some("helper"));
    assert_eq!(import.local_name.as_deref(), Some("helper"));
    assert!(!import.is_public);
    assert_eq!(import.module_kind, ImportModuleKindV1::ProjectRelative);
    let root_import = artifact
        .imports
        .iter()
        .find(|import| import.imported_name.as_deref() == Some("OrderLine"))
        .unwrap();
    assert_eq!(root_import.module_specifier, "crate");
    assert_eq!(root_import.module_kind, ImportModuleKindV1::ProjectRelative);
    let alias = artifact
        .imports
        .iter()
        .find(|import| import.local_name.as_deref() == Some("alias"))
        .unwrap();
    assert_eq!(alias.module_specifier, "crate::target::nested");
    assert_eq!(alias.imported_name.as_deref(), Some("other"));
    let sibling = artifact
        .imports
        .iter()
        .find(|import| import.local_name.as_deref() == Some("PublicDetail"))
        .unwrap();
    assert_eq!(sibling.module_specifier, "self::read::nested");
    assert_eq!(sibling.imported_name.as_deref(), Some("Detail"));
    assert!(sibling.is_public);
    assert_eq!(sibling.module_kind, ImportModuleKindV1::ProjectRelative);
}

#[test]
fn test_rust_restricted_reexports_are_not_public_import_evidence() {
    let source = r#"
mod read;
pub use read::Open;
pub(crate) use read::CrateOnly;
pub(super) use read::ParentOnly;
pub(self) use read::SelfOnly;
pub(in crate::read) use read::InOnly;
use read::Private;
"#;
    let artifact = RustExtractor.extract_artifact("reexports.rs", source);
    assert!(
        artifact.result.errors.is_empty(),
        "errors: {:?}",
        artifact.result.errors
    );
    let visibility = |name: &str| {
        let import = artifact
            .imports
            .iter()
            .find(|import| import.local_name.as_deref() == Some(name))
            .unwrap_or_else(|| panic!("{name} missing from {:?}", artifact.imports));
        (import.is_public, import.reexport_scope.clone())
    };
    assert_eq!(visibility("Open"), (true, None));
    for (name, scope) in [
        ("CrateOnly", ImportReexportScopeV1::Crate),
        ("ParentOnly", ImportReexportScopeV1::Super),
        ("SelfOnly", ImportReexportScopeV1::SelfModule),
        ("InOnly", ImportReexportScopeV1::Module("read".to_owned())),
    ] {
        assert_eq!(visibility(name), (false, Some(scope)));
    }
    assert_eq!(visibility("Private"), (false, None));
}

#[test]
fn test_rust_const_and_static() {
    let source = r#"
pub const MAX_SIZE: usize = 1024;
static COUNTER: u32 = 0;
"#;
    let extractor = RustExtractor;
    let result = extractor.extract_artifact("consts.rs", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let consts: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Const)
        .collect();
    assert_eq!(consts.len(), 1);
    assert_eq!(consts[0].name, "MAX_SIZE");
    let statics: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Static)
        .collect();
    assert_eq!(statics.len(), 1);
    assert_eq!(statics[0].name, "COUNTER");
}

#[test]
fn test_rust_type_alias() {
    let source = r#"
pub type Result<T> = std::result::Result<T, Error>;
"#;
    let extractor = RustExtractor;
    let result = extractor.extract_artifact("types.rs", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let aliases: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::TypeAlias)
        .collect();
    assert_eq!(aliases.len(), 1);
    assert_eq!(aliases[0].name, "Result");
}

#[test]
fn test_rust_module() {
    let source = r#"
pub mod inner {
    pub fn foo() {}
}
"#;
    let extractor = RustExtractor;
    let result = extractor.extract_artifact("lib.rs", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let modules: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Module)
        .collect();
    assert_eq!(modules.len(), 1);
    assert_eq!(modules[0].name, "inner");
    let fns: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Function)
        .collect();
    assert_eq!(fns.len(), 1);
    assert_eq!(fns[0].name, "foo");
}

#[test]
fn test_rust_cfg_test_module_annotations() {
    let source = r#"
pub fn production_code() -> i32 { 42 }

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_production_code() {
        assert_eq!(production_code(), 42);
    }
}
"#;
    let extractor = RustExtractor;
    let result = extractor.extract_artifact("src/lib.rs", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    let modules: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Module && n.name == "tests")
        .collect();
    assert_eq!(modules.len(), 1, "expected 'tests' module");

    // #[cfg(test)] should produce an AnnotationUsage annotating the module.
    let cfg_annotations: Vec<_> = result
        .edges
        .iter()
        .filter(|e| e.kind == EdgeKind::Annotates && e.target == modules[0].id)
        .collect();
    assert_eq!(cfg_annotations.len(), 1);
    let cfg_source = result
        .nodes
        .iter()
        .find(|n| n.id == cfg_annotations[0].source)
        .expect("annotation source node");
    assert_eq!(cfg_source.kind, NodeKind::AnnotationUsage);
    assert_eq!(cfg_source.name, "cfg");
    assert!(
        cfg_source
            .signature
            .as_deref()
            .unwrap_or("")
            .contains("cfg(test)"),
        "annotation signature should contain cfg(test)"
    );

    // #[test] should annotate the test function.
    let test_fn = result
        .nodes
        .iter()
        .find(|n| n.kind == NodeKind::Function && n.name == "test_production_code")
        .expect("test function");
    let test_annotations: Vec<_> = result
        .edges
        .iter()
        .filter(|e| e.kind == EdgeKind::Annotates && e.target == test_fn.id)
        .collect();
    assert_eq!(test_annotations.len(), 1);
    let test_annot = result
        .nodes
        .iter()
        .find(|n| n.id == test_annotations[0].source)
        .expect("test annotation node");
    assert_eq!(test_annot.kind, NodeKind::AnnotationUsage);
    assert_eq!(test_annot.name, "test");
}

#[test]
fn test_rust_complexity_branches_and_loops() {
    let source = r#"
fn complex(x: i32) -> i32 {
    if x > 0 {
        for i in 0..x {
            if i % 2 == 0 {
                return i;
            }
        }
    }
    0
}
"#;
    let extractor = RustExtractor;
    let result = extractor.extract_artifact("complex.rs", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let fns: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Function)
        .collect();
    assert_eq!(fns.len(), 1);
    let f = &fns[0];
    assert!(
        f.branches >= 2,
        "expected >= 2 branches, got {}",
        f.branches
    );
    assert!(f.loops >= 1, "expected >= 1 loop, got {}", f.loops);
    assert!(f.returns >= 1, "expected >= 1 return, got {}", f.returns);
    assert!(
        f.max_nesting >= 2,
        "expected >= 2 nesting, got {}",
        f.max_nesting
    );
}

#[test]
fn test_rust_unsafe_and_unwrap_detection() {
    let source = r#"
fn risky(v: Option<i32>) -> i32 {
    let val = v.unwrap();
    unsafe {
        std::ptr::read(&val)
    }
}
"#;
    let extractor = RustExtractor;
    let result = extractor.extract_artifact("risky.rs", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let fns: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Function)
        .collect();
    assert_eq!(fns.len(), 1);
    let f = &fns[0];
    assert!(
        f.unsafe_blocks >= 1,
        "expected >= 1 unsafe block, got {}",
        f.unsafe_blocks
    );
    assert!(
        f.unchecked_calls >= 1,
        "expected >= 1 unchecked call (unwrap), got {}",
        f.unchecked_calls
    );
}

#[test]
fn test_rust_call_sites() {
    let source = r#"
fn caller() {
    helper();
    std::io::stdout();
}
fn helper() {}
"#;
    let extractor = RustExtractor;
    let result = extractor.extract_artifact("calls.rs", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    assert!(
        result
            .unresolved_refs
            .iter()
            .any(|r| r.reference_kind == EdgeKind::Calls),
        "expected Calls refs"
    );
}

/// Every `Calls` reference name the function `function_name` emits.
fn call_names(result: &ExtractionResult, function_name: &str) -> Vec<String> {
    let function = result
        .nodes
        .iter()
        .find(|node| node.kind == NodeKind::Function && node.name == function_name)
        .unwrap_or_else(|| panic!("function {function_name} is extracted"));
    let mut names = result
        .unresolved_refs
        .iter()
        .filter(|reference| {
            reference.reference_kind == EdgeKind::Calls && reference.from_node_id == function.id
        })
        .map(|reference| reference.reference_name.clone())
        .collect::<Vec<_>>();
    names.sort();
    names.dedup();
    names
}

#[test]
fn test_rust_dotted_calls_on_typed_bindings_also_name_the_method_by_type() {
    let source = r#"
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
"#;
    let result = RustExtractor.extract_artifact("typed.rs", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let names = call_names(&result, "assemble");
    // `Vec::len` is stated too: which owners never bind cross-file is the
    // index's blocklist policy, not the extractor's.
    for expected in [
        "HiArgs::walk_builder",
        "ignore::WalkBuilder::build",
        "config::Parsed::entries",
        "Fallback::apply",
        "Literal::len",
        "Vec::len",
    ] {
        assert!(
            names.contains(&expected.to_owned()),
            "{expected} missing from {names:?}"
        );
    }
    assert!(
        !names.iter().any(|name| name.ends_with("::matched")),
        "a `let` initialised by a call chain has no stated type: {names:?}"
    );
    assert!(
        names.contains(&"raw.len".to_owned()) && names.contains(&"builder.build".to_owned()),
        "the receiver-dotted forms stay alongside the typed ones: {names:?}"
    );
}

#[test]
fn test_rust_constructor_like_names_do_not_infer_receiver_types() {
    let source = r#"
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
"#;
    let result = RustExtractor.extract_artifact("factory.rs", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let names = call_names(&result, "assemble");
    assert!(
        !names.iter().any(|name| name == "Factory::run"),
        "constructor-like names must not fabricate Factory::run callers: {names:?}"
    );
    assert!(
        !names.iter().any(|name| name == "Product::run"),
        "without an explicit type or struct literal, abstain from Product::run too: {names:?}"
    );
    assert!(
        names.contains(&"p.run".to_owned()) && names.contains(&"Factory::new".to_owned()),
        "receiver-dotted and associated-function forms remain: {names:?}"
    );
    let owners = result
        .unresolved_refs
        .iter()
        .filter(|reference| {
            reference.reference_kind == EdgeKind::TypeOf && reference.reference_name == "Factory"
        })
        .count();
    assert_eq!(
        owners, 3,
        "each associated invocation retains its owner type"
    );
}

#[test]
fn test_rust_turbofish_associated_call_names_the_bare_owner() {
    let source = r#"
struct Factory;
impl Factory {
    fn new<T: Default>() -> Factory { Factory }
}
fn assemble() {
    let p = Factory::<u32>::new();
    let _ = p;
}
"#;
    let result = RustExtractor.extract_artifact("factory.rs", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    assert_eq!(call_names(&result, "assemble"), ["Factory::new"]);
    let owner = result
        .unresolved_refs
        .iter()
        .find(|reference| {
            reference.reference_name == "Factory" && reference.reference_kind == EdgeKind::TypeOf
        })
        .expect("associated owner type evidence");
    assert_eq!(owner.reference_kind, EdgeKind::TypeOf);
    assert_eq!(owner.argument_count, None);
}

#[test]
fn rust_tuple_constructor_arity_uses_field_types_past_const_generic_operators() {
    let source = concat!(
        "struct Tuple<const CHECK: bool = { 1 > 0 }>(pub u8, /* field */ fn() -> u8);\n",
        "struct Named { value: u8 }\n",
        "struct Unit;\n",
    );
    let artifact = RustExtractor.extract_artifact("tuple.rs", source);
    assert!(
        artifact.result.errors.is_empty(),
        "{:?}",
        artifact.result.errors
    );
    let arities = artifact
        .callable_arities
        .iter()
        .map(|entry| {
            let node = artifact
                .result
                .nodes
                .iter()
                .find(|node| node.id == entry.node_id)
                .expect("constructor symbol");
            (
                node.name.as_str(),
                entry.arity.parameters,
                entry.arity.variadic,
            )
        })
        .collect::<Vec<_>>();
    assert_eq!(arities, [("Tuple", 2, false)]);
}

#[test]
fn rust_generic_call_paths_keep_operator_and_unicode_token_identity() {
    let source = r#"struct Factory<T>(core::marker::PhantomData<T>);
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
"#;
    let result = RustExtractor.extract_artifact("factory.rs", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let caller = result
        .nodes
        .iter()
        .find(|node| node.name == "assemble")
        .unwrap();
    let calls = result
        .unresolved_refs
        .iter()
        .filter(|reference| {
            reference.from_node_id == caller.id
                && matches!(reference.reference_kind, EdgeKind::Calls | EdgeKind::TypeOf)
        })
        .map(|reference| {
            let line = source.lines().nth(reference.line as usize).unwrap();
            let token = line.get(reference.column as usize..).unwrap();
            (
                reference.reference_name.as_str(),
                reference.argument_count,
                token,
            )
        })
        .collect::<Vec<_>>();
    assert_eq!(
        calls,
        [
            ("Factory", None, "Factory::<fn() -> u8>::new();"),
            ("Factory::new", Some(0), "new();"),
            ("Flag", None, "Flag::<{ 1 > 0 }>::new();"),
            ("Flag::new", Some(0), "new();"),
            ("café", Some(0), "café();"),
        ]
    );
}

#[test]
fn test_rust_method_initializers_do_not_fabricate_receiver_types() {
    let source = r#"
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
"#;
    let result = RustExtractor
        .extract_artifact("initializers.rs", source)
        .result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let names = call_names(&result, "assemble");
    assert!(
        !names.iter().any(|name| name == "Literal::len"),
        "unwrap/expect must not fabricate Literal::len: {names:?}"
    );
    assert!(
        names.contains(&"Questioned::len".to_owned()),
        "a struct literal behind `?` still states its type: {names:?}"
    );
}

#[test]
fn test_rust_rebound_or_pattern_bound_receivers_have_no_typed_call() {
    let source = r#"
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
"#;
    let result = RustExtractor.extract_artifact("rebound.rs", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let names = call_names(&result, "rebound");
    assert_eq!(
        names
            .iter()
            .filter(|name| name.contains("::build"))
            .collect::<Vec<_>>(),
        vec!["Builder::build"],
        "only the typed closure parameter has one stated type; rebound, pattern-bound, \
         and closure-shadowed receivers have none: {names:?}"
    );
    assert!(names.contains(&"Builder::new".to_owned()) && names.contains(&"Other::new".to_owned()));
}

#[test]
fn test_rust_trait_impl() {
    let source = r#"
trait Greet {
    fn hello(&self) -> String;
}

struct Bot;

impl Greet for Bot {
    fn hello(&self) -> String {
        "Hi".to_string()
    }
}
"#;
    let extractor = RustExtractor;
    let result = extractor.extract_artifact("greet.rs", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let impls: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Impl)
        .collect();
    assert_eq!(impls.len(), 1);
    assert!(result.nodes.iter().any(|node| {
        node.kind == NodeKind::Method && node.qualified_name == "greet.rs::<Bot as Greet>::hello"
    }));
    assert!(
        result
            .unresolved_refs
            .iter()
            .any(|r| r.reference_kind == EdgeKind::Implements),
        "expected Implements ref for `impl Greet for Bot`"
    );
}

#[test]
fn test_rust_empty_source() {
    let extractor = RustExtractor;
    let result = extractor.extract_artifact("empty.rs", "").result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let files: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::File)
        .collect();
    assert_eq!(files.len(), 1);
}

#[test]
fn test_rust_annotation_extraction() {
    let source = r#"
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
"#;
    let extractor = RustExtractor;
    let result = extractor.extract_artifact("attrs.rs", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    let annots: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::AnnotationUsage)
        .collect();

    let annot_names: Vec<&str> = annots.iter().map(|a| a.name.as_str()).collect();

    assert!(
        annot_names.contains(&"test"),
        "expected 'test' annotation, got: {:?}",
        annot_names
    );

    assert!(
        annot_names.contains(&"cfg"),
        "expected 'cfg' annotation, got: {:?}",
        annot_names
    );

    assert!(
        annot_names.contains(&"allow"),
        "expected 'allow' annotation, got: {:?}",
        annot_names
    );

    assert!(
        annot_names.contains(&"inline"),
        "expected 'inline' annotation, got: {:?}",
        annot_names
    );

    // #[serde(rename_all = "camelCase")] on Config (derive is skipped)
    assert!(
        annot_names.contains(&"serde"),
        "expected 'serde' annotation, got: {:?}",
        annot_names
    );

    // derive should NOT be in AnnotationUsage. It's handled separately by DerivesMacro
    assert!(
        !annot_names.contains(&"derive"),
        "derive should not appear as AnnotationUsage, got: {:?}",
        annot_names
    );

    let annotates_edges: Vec<_> = result
        .edges
        .iter()
        .filter(|e| e.kind == EdgeKind::Annotates)
        .collect();
    assert_eq!(
        edge_pairs(&result, EdgeKind::Annotates),
        [
            ("test", "my_test"),
            ("cfg", "guarded_fn"),
            ("allow", "guarded_fn"),
            ("inline", "fast_add"),
            ("serde", "Config")
        ]
    );
    assert_eq!(
        annotates_edges.len(),
        annots.len(),
        "each AnnotationUsage should have an Annotates edge"
    );

    let annotates_refs: Vec<_> = result
        .unresolved_refs
        .iter()
        .filter(|r| r.reference_kind == EdgeKind::Annotates)
        .collect();
    assert_eq!(
        annotates_refs.len(),
        annots.len(),
        "each AnnotationUsage should have an Annotates unresolved ref"
    );
}

#[test]
fn test_attrs_start_line_walks_back_over_doc_comments_and_attrs() {
    let source = r#"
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
"#;
    let result = RustExtractor.extract_artifact("doc.rs", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let double = result
        .nodes
        .iter()
        .find(|n| n.name == "double")
        .expect("double not found");
    let no_attrs = result
        .nodes
        .iter()
        .find(|n| n.name == "no_attrs")
        .expect("no_attrs not found");

    // `double` has 2 doc lines + 2 attribute lines preceding `pub fn double`.
    // Source is 0-indexed by tree-sitter. With the leading newline, the first
    // doc comment is at row 1 and `pub fn double` is at row 5.
    assert!(
        double.attrs_start_line < double.start_line,
        "attrs_start_line ({}) should be < start_line ({}) when leading docs/attrs present",
        double.attrs_start_line,
        double.start_line
    );
    assert_eq!(
        double.start_line - double.attrs_start_line,
        4,
        "expected attrs_start_line to walk back over 2 doc + 2 attribute lines"
    );

    // `no_attrs` has nothing leading it that should count. Its blank gap means
    // the walk stops, so attrs_start_line == start_line.
    assert_eq!(no_attrs.attrs_start_line, no_attrs.start_line);
}

#[test]
fn test_emit_type_refs_for_struct_fields() {
    let source = r#"
pub struct Container {
    pub name: String,
    pub items: Vec<MyItem>,
    count: usize,
}
"#;
    let result = RustExtractor.extract_artifact("c.rs", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let type_of_refs: Vec<_> = result
        .unresolved_refs
        .iter()
        .filter(|r| r.reference_kind == EdgeKind::TypeOf)
        .map(|r| r.reference_name.as_str())
        .collect();
    assert!(
        type_of_refs.contains(&"String"),
        "expected TypeOf ref to String, got {type_of_refs:?}"
    );
    assert!(
        type_of_refs.contains(&"Vec"),
        "expected TypeOf ref to Vec, got {type_of_refs:?}"
    );
    assert!(
        type_of_refs.contains(&"MyItem"),
        "expected TypeOf ref to MyItem (inner generic), got {type_of_refs:?}"
    );
}

#[test]
fn test_emit_type_refs_for_function_signatures() {
    let source = r#"
pub fn make(name: String, count: usize) -> Result<MyType, MyError> {
    todo!()
}
"#;
    let result = RustExtractor.extract_artifact("f.rs", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let type_of: Vec<_> = result
        .unresolved_refs
        .iter()
        .filter(|r| r.reference_kind == EdgeKind::TypeOf)
        .map(|r| r.reference_name.as_str())
        .collect();
    let returns: Vec<_> = result
        .unresolved_refs
        .iter()
        .filter(|r| r.reference_kind == EdgeKind::Returns)
        .map(|r| r.reference_name.as_str())
        .collect();

    assert!(
        type_of.contains(&"String"),
        "param TypeOf String missing: {type_of:?}"
    );
    assert!(
        returns.contains(&"Result"),
        "Returns Result missing: {returns:?}"
    );
    assert!(
        returns.contains(&"MyType"),
        "Returns MyType missing: {returns:?}"
    );
    assert!(
        returns.contains(&"MyError"),
        "Returns MyError missing: {returns:?}"
    );
}

#[test]
fn test_rust_call_inside_macro_invocation() {
    let source = r#"
fn check_count(n: usize) -> bool { n > 0 }

fn test_check() {
    assert!(check_count(5));
    println!("{}", check_count(3));
}
"#;
    let extractor = RustExtractor;
    let result = extractor.extract_artifact("src/lib.rs", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    let test_fn = result
        .nodes
        .iter()
        .find(|n| n.kind == NodeKind::Function && n.name == "test_check")
        .expect("test_check function");

    let call_refs: Vec<_> = result
        .unresolved_refs
        .iter()
        .filter(|r| r.from_node_id == test_fn.id && r.reference_kind == EdgeKind::Calls)
        .collect();
    let ref_names: Vec<&str> = call_refs
        .iter()
        .map(|r| r.reference_name.as_str())
        .collect();
    assert!(
        ref_names.contains(&"check_count"),
        "expected call to check_count inside macro, got: {ref_names:?}"
    );
}

#[test]
fn test_rust_method_call_on_instance() {
    let source = r#"
struct Foo;
impl Foo {
    fn new() -> Self { Foo }
    fn bar(&self) -> i32 { 42 }
}

fn use_foo() {
    let f = Foo::new();
    let _ = f.bar();
}
"#;
    let extractor = RustExtractor;
    let result = extractor.extract_artifact("src/lib.rs", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    let use_fn = result
        .nodes
        .iter()
        .find(|n| n.kind == NodeKind::Function && n.name == "use_foo")
        .expect("use_foo function");

    let call_refs: Vec<_> = result
        .unresolved_refs
        .iter()
        .filter(|r| r.from_node_id == use_fn.id && r.reference_kind == EdgeKind::Calls)
        .collect();
    let ref_names: Vec<&str> = call_refs
        .iter()
        .map(|r| r.reference_name.as_str())
        .collect();

    // Foo::new() produces "Foo::new". Should resolve via qualified match.
    assert!(
        ref_names.contains(&"Foo::new"),
        "expected Foo::new call, got: {ref_names:?}"
    );
    assert!(
        ref_names.contains(&"f.bar"),
        "the receiver-dotted form remains: {ref_names:?}"
    );
    // `Foo::new()` does not state that `f` is Foo, and `bar` is the method of
    // an impl in this file. Emitting the simple name would invent that caller.
    assert!(
        !ref_names.contains(&"bar"),
        "untyped f.bar() must not emit a bare method name: {ref_names:?}"
    );
    assert!(
        !ref_names.contains(&"Foo::bar"),
        "constructor-like Foo::new() must not fabricate a Foo receiver: {ref_names:?}"
    );
}

#[test]
fn bare_receiver_calls_name_self_without_the_method_simple_name() {
    let source = r#"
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
"#;
    let result = RustExtractor.extract_artifact("src/lib.rs", source).result;
    assert!(result.errors.is_empty(), "{:?}", result.errors);

    let from = |name: &str| {
        let function = result
            .nodes
            .iter()
            .find(|node| {
                matches!(node.kind, NodeKind::Function | NodeKind::Method) && node.name == name
            })
            .unwrap_or_else(|| panic!("{name} is extracted"));
        result
            .unresolved_refs
            .iter()
            .filter(|reference| {
                reference.reference_kind == EdgeKind::Calls && reference.from_node_id == function.id
            })
            .map(|reference| reference.reference_name.as_str())
            .collect::<Vec<_>>()
    };

    let measure = from("measure");
    assert!(
        measure.contains(&"self.len") && measure.contains(&"Rows::len"),
        "{measure:?}"
    );
    assert!(
        !measure.contains(&"len"),
        "self.len() must not emit the bare method name: {measure:?}"
    );

    let via_explicit = from("via_explicit");
    assert!(
        via_explicit.contains(&"Rows::len"),
        "self: &Self still names the enclosing type: {via_explicit:?}"
    );

    let wide = from("wide");
    assert!(
        wide.contains(&"Rows::len"),
        "self inside `impl Span for Rows` names Rows, not Span: {wide:?}"
    );
    assert!(!wide.contains(&"Span::len"), "{wide:?}");

    let caller = from("caller");
    assert!(caller.contains(&"prepare"), "{caller:?}");
    assert!(caller.contains(&"push"), "{caller:?}");
    assert!(caller.contains(&"Rows::len"), "{caller:?}");
    assert!(caller.contains(&"Vec::push"), "{caller:?}");
    assert!(caller.contains(&"foreign.prepare"), "{caller:?}");
    assert!(caller.contains(&"items.push"), "{caller:?}");
    assert_eq!(
        caller.iter().filter(|name| **name == "prepare").count(),
        1,
        "foreign.prepare() invented a second prepare call: {caller:?}"
    );
    assert_eq!(
        caller.iter().filter(|name| **name == "push").count(),
        1,
        "items.push() invented a second push call: {caller:?}"
    );
}

#[test]
fn trait_bound_calls_name_the_trait_without_a_bare_method() {
    let source = r#"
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
"#;
    let result = RustExtractor.extract_artifact("src/lib.rs", source).result;
    assert!(result.errors.is_empty(), "{:?}", result.errors);
    let from = |name: &str| {
        let function = result
            .nodes
            .iter()
            .find(|node| {
                matches!(node.kind, NodeKind::Function | NodeKind::Method) && node.name == name
            })
            .unwrap_or_else(|| panic!("{name} is extracted"));
        result
            .unresolved_refs
            .iter()
            .filter(|reference| {
                reference.reference_kind == EdgeKind::Calls && reference.from_node_id == function.id
            })
            .map(|reference| reference.reference_name.as_str())
            .collect::<Vec<_>>()
    };

    for owner in ["via_self", "via_dyn", "via_impl", "via_bound", "via_where"] {
        let names = from(owner);
        assert!(
            names.contains(&"Processor::process"),
            "{owner} must name the trait callee: {names:?}"
        );
        assert!(
            !names.contains(&"process"),
            "{owner} must not reintroduce the bare method name: {names:?}"
        );
    }
    let kick = from("kick");
    assert!(
        kick.contains(&"Doubler::process") && !kick.contains(&"Processor::process"),
        "self in an inherent impl stays the type, not the trait: {kick:?}"
    );
    assert!(!kick.contains(&"process"), "{kick:?}");
    let ambiguous = from("ambiguous");
    assert!(
        !ambiguous.iter().any(|name| name.contains("::process")),
        "two trait bounds must not pick a callee: {ambiguous:?}"
    );
    assert!(!ambiguous.contains(&"process"), "{ambiguous:?}");
}

#[test]
fn self_receiver_names_carry_module_scope_and_the_outer_as_delimiter() {
    let source = r#"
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
"#;
    let result = RustExtractor.extract_artifact("src/lib.rs", source).result;
    assert!(result.errors.is_empty(), "{:?}", result.errors);

    let from = |qualified: &str| {
        let function = result
            .nodes
            .iter()
            .find(|node| {
                matches!(node.kind, NodeKind::Function | NodeKind::Method)
                    && node.qualified_name == qualified
            })
            .unwrap_or_else(|| panic!("{qualified} is extracted"));
        result
            .unresolved_refs
            .iter()
            .filter(|reference| {
                reference.reference_kind == EdgeKind::Calls && reference.from_node_id == function.id
            })
            .map(|reference| reference.reference_name.as_str())
            .collect::<Vec<_>>()
    };

    let measure = from("src/lib.rs::inner::Rows::measure");
    assert!(
        measure.contains(&"inner::Rows::len"),
        "self inside `mod inner` names the module-scoped type: {measure:?}"
    );
    let wide = from("src/lib.rs::inner::<Rows as Wide>::wide");
    assert!(
        wide.contains(&"inner::Rows::len"),
        "a trait impl in a module keeps the module path: {wide:?}"
    );
    let span = from("src/lib.rs::<<Foo as Assoc>::Item as Local>::span");
    assert!(
        span.contains(&"<Foo as Assoc>::Item::len"),
        "a projected self type splits at the outer `as`: {span:?}"
    );
}

#[test]
fn wildcard_imports_retain_unresolved_dependencies_alongside_named_bindings() {
    let result = RustExtractor
        .extract_artifact(
            "src/lib.rs",
            "use crate::one::*;\nuse crate::two::{Item, *};",
        )
        .result;
    assert!(result.errors.is_empty(), "{:?}", result.errors);
    let uses: Vec<_> = result
        .unresolved_refs
        .iter()
        .filter(|reference| reference.reference_kind == EdgeKind::Uses)
        .map(|reference| reference.reference_name.as_str())
        .collect();
    assert!(uses.contains(&"crate::one::*"), "{uses:?}");
    assert!(uses.contains(&"crate::two::{Item, *}"), "{uses:?}");
    assert!(uses.contains(&"Item"), "{uses:?}");
}

/// tokio wraps module declarations, re-exports, and whole modules in
/// `cfg_*! { ... }` item-list macros; their items belong to the enclosing
/// scope at their own source positions.
#[test]
fn item_list_macro_bodies_contribute_their_items_and_imports() {
    let source = "\
cfg_rt! {
    pub mod foo {
        pub fn bar() {}
    }
    mod builder;
    pub use self::builder::Builder;
}
";
    let result = RustExtractor.extract_artifact("src/lib.rs", source);
    assert!(
        result.result.errors.is_empty(),
        "{:?}",
        result.result.errors
    );
    let mut symbols = result
        .result
        .nodes
        .iter()
        .filter(|node| !matches!(node.kind, NodeKind::File | NodeKind::Use))
        .map(|node| {
            (
                node.qualified_name.as_str(),
                node.kind.as_str(),
                node.start_line,
            )
        })
        .collect::<Vec<_>>();
    symbols.sort();
    assert_eq!(
        symbols,
        vec![
            ("src/lib.rs::builder", "module", 4),
            ("src/lib.rs::foo", "module", 1),
            ("src/lib.rs::foo::bar", "function", 2),
        ]
    );
    let imports = result
        .imports
        .iter()
        .map(|import| {
            (
                import.module_specifier.as_str(),
                import.imported_name.as_deref(),
                import.is_public,
            )
        })
        .collect::<Vec<_>>();
    assert_eq!(imports, vec![("self::builder", Some("Builder"), true)]);
}

/// A body that is not an item list stays unexpanded: the invocation is a
/// `name!` macro-invocation node owning the calls written inside it, while an
/// item-list sibling still yields its function.
#[test]
fn non_item_macro_bodies_become_invocation_nodes_that_own_their_calls() {
    let source = "\
route! { \"/\" => handler() }
cfg_rt! { pub fn plain() {} }
";
    let result = RustExtractor.extract_artifact("src/lib.rs", source).result;
    assert!(result.errors.is_empty(), "{:?}", result.errors);
    let nodes = result
        .nodes
        .iter()
        .filter(|node| node.kind != NodeKind::File)
        .map(|node| (node.name.as_str(), node.kind.as_str(), node.start_line))
        .collect::<Vec<_>>();
    assert_eq!(
        nodes,
        vec![("route!", "macro_invocation", 0), ("plain", "function", 1)]
    );
    let route = result
        .nodes
        .iter()
        .find(|node| node.name == "route!")
        .expect("route! invocation node");
    let calls = result
        .unresolved_refs
        .iter()
        .filter(|reference| {
            reference.reference_kind == EdgeKind::Calls && reference.from_node_id == route.id
        })
        .map(|reference| (reference.reference_name.as_str(), reference.line))
        .collect::<Vec<_>>();
    assert_eq!(calls, vec![("handler", 0)]);
}

#[test]
fn file_macro_registration_lists_keep_callback_tokens_without_inventing_calls() {
    let source = "fn registered_case() {}\nsuite! { registered_case, }\nstruct Cases;\nimpl Cases { declare! { registered_case, } }\n";
    let result = RustExtractor.extract_artifact("src/lib.rs", source).result;
    let uses = result
        .unresolved_refs
        .iter()
        .filter(|reference| reference.reference_name == "registered_case")
        .map(|r| (r.reference_kind, r.line, r.column))
        .collect::<Vec<_>>();
    assert_eq!(uses, [(EdgeKind::ValueUse, 1, 9)]);
}

#[test]
fn impl_macro_method_arguments_retain_scoped_uses_of_the_written_tokens() {
    let source = r#"macro_rules! forward {
    ($entry:ident) => { forward!($entry, default_handler); };
    ($entry:ident, $handler:ident) => {
        fn $entry(self) { self.$handler(); }
    };
}
macro_rules! declare {
    ($entry:ident, $handler:ident) => {
        fn $entry(self) { stringify!(self.$handler()); }
    };
}
struct Reader<T>(T);
impl<T> Reader<T> {
    fn int(&self) {}
    fn uint(&self) {}
    fn float(&self) {}
}
trait Decode {}
impl<T> Decode for &mut Reader<T> {
    forward!(read_int, int);
    forward!(read_uint, /* handler */ uint);
    forward!(read_float, float);
    forward!(read_default);
    declare!(read_other, int);
}
fn int() {}
struct Other;
impl Other { fn uint(&self) {} }
"#;
    let result = RustExtractor.extract_artifact("src/de.rs", source).result;
    assert!(result.errors.is_empty(), "{:?}", result.errors);
    let references = result
        .unresolved_refs
        .iter()
        .filter_map(|reference| {
            let owner = result
                .nodes
                .iter()
                .find(|node| node.id == reference.from_node_id)?;
            (owner.kind == NodeKind::MacroInvocation).then_some((
                owner.name.as_str(),
                reference.reference_kind,
                reference.reference_name.as_str(),
                reference.line,
                reference.column,
                reference.argument_count,
            ))
        })
        .collect::<Vec<_>>();
    assert_eq!(
        references,
        [
            ("forward!", EdgeKind::ValueUse, "Reader::int", 19, 23, None),
            ("forward!", EdgeKind::ValueUse, "Reader::uint", 20, 38, None),
            (
                "forward!",
                EdgeKind::ValueUse,
                "Reader::float",
                21,
                25,
                None
            ),
        ]
    );
    assert!(
        result
            .nodes
            .iter()
            .any(|node| node.name == "declare!" && node.kind == NodeKind::MacroInvocation)
    );
    assert!(!result.nodes.iter().any(|node| node.name == "read_int"));
}

#[test]
fn function_local_impl_owns_its_direct_and_macro_nested_calls() {
    let source = r#"fn escape(_source: &str) {}
fn callback() {}
fn wrapper() {
    struct Adapter;
    impl Write for Adapter {
        fn write_str(&self, text: &str) {
            match escape(text) { () => {} }
            outer!(inner!(crate::ser::escape /* keep the comment */ (text)));
            outer!(items.map(callback));
            outer!(escape { field: callback });
            outer!(path::Container::<T>::escape(text));
        }
    }
}
"#;
    let result = RustExtractor.extract_artifact("src/ser.rs", source).result;
    assert!(result.errors.is_empty(), "{:?}", result.errors);
    let method = result
        .nodes
        .iter()
        .find(|node| node.name == "write_str")
        .expect("nested method");
    assert_eq!(method.kind, NodeKind::Method);
    assert_eq!(
        method.qualified_name,
        "src/ser.rs::wrapper::<Adapter as Write>::write_str"
    );
    let wrapper = result
        .nodes
        .iter()
        .find(|node| node.name == "wrapper")
        .expect("outer function");
    let observed = result
        .unresolved_refs
        .iter()
        .filter(|reference| {
            matches!(
                reference.reference_kind,
                EdgeKind::Calls | EdgeKind::ValueUse
            )
        })
        .map(|reference| {
            assert_eq!(
                reference.from_node_id, method.id,
                "outer owner was {}",
                wrapper.id
            );
            (
                reference.reference_kind,
                reference.reference_name.as_str(),
                reference.line,
                reference.column,
            )
        })
        .collect::<Vec<_>>();
    assert_eq!(
        observed,
        [
            (EdgeKind::Calls, "escape", 6, 18),
            (EdgeKind::Calls, "outer", 7, 12),
            (EdgeKind::Calls, "crate::ser::escape", 7, 38),
            (EdgeKind::Calls, "outer", 8, 12),
            (EdgeKind::Calls, "items.map", 8, 25),
            (EdgeKind::ValueUse, "callback", 8, 29),
            (EdgeKind::Calls, "outer", 9, 12),
            (EdgeKind::Calls, "outer", 10, 12),
        ]
    );
}

#[test]
fn grouped_rust_reexport_aliases_keep_their_paths_and_private_imports_stay_imports() {
    let path = "crates/core/flags/mod.rs";
    let source = r#"pub(crate) use crate::flags::{
    complete::{bash::generate as generate_complete_bash},
    doc::{help::generate_long as generate_help_long, version::generate_long as generate_version_long},
};
use crate::flags::private::unused as private_import;
"#;
    let artifact = RustExtractor.extract_artifact(path, source);
    assert!(
        artifact.result.errors.is_empty(),
        "{:?}",
        artifact.result.errors
    );
    let rows = artifact
        .imports
        .iter()
        .map(|row| {
            (
                row.module_specifier.as_str(),
                row.imported_name.as_deref(),
                row.local_name.as_deref(),
                row.reexport_scope.as_ref(),
                &source[row.span.start_byte as usize..row.span.end_byte as usize],
            )
        })
        .collect::<Vec<_>>();
    assert_eq!(
        rows,
        [
            (
                "crate::flags::complete::bash",
                Some("generate"),
                Some("generate_complete_bash"),
                Some(&ImportReexportScopeV1::Crate),
                "bash::generate as generate_complete_bash"
            ),
            (
                "crate::flags::doc::help",
                Some("generate_long"),
                Some("generate_help_long"),
                Some(&ImportReexportScopeV1::Crate),
                "help::generate_long as generate_help_long"
            ),
            (
                "crate::flags::doc::version",
                Some("generate_long"),
                Some("generate_version_long"),
                Some(&ImportReexportScopeV1::Crate),
                "version::generate_long as generate_version_long"
            ),
            (
                "crate::flags::private",
                Some("unused"),
                Some("private_import"),
                None,
                "crate::flags::private::unused as private_import"
            ),
        ]
    );
    assert!(
        artifact
            .result
            .unresolved_refs
            .iter()
            .all(|reference| reference.reference_kind == EdgeKind::Uses)
    );
}

/// Calls through a `use` the extractor sees only inside one scope, with the
/// name each call carries to the resolver and the unmodeled-import shape it
/// is marked with.
fn scoped_calls(source: &str, function: &str) -> Vec<(String, Option<UnmodeledImportShapeV1>)> {
    let result = RustExtractor.extract_artifact("src/lib.rs", source).result;
    assert!(result.errors.is_empty(), "{:?}", result.errors);
    let caller = result
        .nodes
        .iter()
        .find(|node| node.name == function && node.kind == NodeKind::Function)
        .unwrap_or_else(|| panic!("function {function}"));
    result
        .unresolved_refs
        .iter()
        .filter(|reference| {
            reference.reference_kind == EdgeKind::Calls && reference.from_node_id == caller.id
        })
        .map(|reference| (reference.reference_name.clone(), reference.unmodeled_import))
        .collect()
}

/// A `use` in an inline `mod` body binds for that module's functions, with
/// `self::`/`super::` read against the inline module, not the file.
#[test]
fn inline_module_uses_qualify_calls_against_the_inline_module() {
    let source = "\
mod m;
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
";
    assert_eq!(
        scoped_calls(source, "inline_caller"),
        vec![
            ("crate::m::h".to_owned(), None),
            ("self::m::k".to_owned(), None),
            ("local".to_owned(), None),
            ("d".to_owned(), None),
        ]
    );
    assert_eq!(scoped_calls(source, "outer"), vec![("h".to_owned(), None)]);
}

/// A glob `use` in a block or inline module qualifies the calls it could
/// supply into its one project module and marks them with its shape; a
/// named `use` still wins, and an external glob or a prelude name is left
/// alone.
#[test]
fn glob_uses_qualify_and_mark_the_calls_they_could_supply() {
    let source = "\
mod m;
mod n;
pub fn glob_caller() {
    use crate::m::*;
    use crate::n::named;
    g();
    named();
    Some(1);
    println!(\"{}\", 1);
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
";
    assert_eq!(
        scoped_calls(source, "glob_caller"),
        vec![
            (
                "crate::m::g".to_owned(),
                Some(UnmodeledImportShapeV1::BlockGlob)
            ),
            ("crate::n::named".to_owned(), None),
            ("Some".to_owned(), None),
            ("println".to_owned(), None),
        ]
    );
    assert_eq!(
        scoped_calls(source, "two_globs"),
        vec![("g".to_owned(), Some(UnmodeledImportShapeV1::BlockGlob))]
    );
    assert_eq!(
        scoped_calls(source, "external_glob"),
        vec![("g".to_owned(), None)]
    );
    assert_eq!(
        scoped_calls(source, "inline_caller"),
        vec![(
            "crate::m::g".to_owned(),
            Some(UnmodeledImportShapeV1::InlineModuleGlob)
        )]
    );
}

#[test]
fn test_rust_const_and_static_initializers_own_their_calls() {
    let source = r#"static REGISTRY: LazyLock<Registry> = LazyLock::new(|| build_registry());
const LIMIT: usize = compute_limit();

fn run() {
    work();
}
"#;
    let result = RustExtractor.extract_artifact("lib.rs", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    assert_eq!(
        calls_by_owner(&result),
        [
            (
                "static",
                "REGISTRY",
                0,
                vec!["LazyLock::new", "build_registry"]
            ),
            ("const", "LIMIT", 1, vec!["compute_limit"]),
            ("function", "run", 3, vec!["work"]),
        ]
    );
}

#[test]
fn rust_callable_arities_count_parameters_with_nested_types() {
    let source = r#"fn combine(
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
"#;
    let artifact = RustExtractor.extract_artifact("arity.rs", source);
    let mut arities = artifact
        .callable_arities
        .iter()
        .map(|row| {
            let node = artifact
                .result
                .nodes
                .iter()
                .find(|node| node.id == row.node_id)
                .unwrap();
            (node.name.as_str(), row.arity.parameters, row.arity.variadic)
        })
        .collect::<Vec<_>>();
    arities.sort();
    assert_eq!(arities, [("combine", 3, false), ("empty", 0, false)]);
}

#[test]
fn rust_call_argument_counts_follow_nested_expression_boundaries() {
    let source = r#"fn caller() {
    target(
        pair(1, 2),
        ((3, 4), 5),
        Vec::<(u8, u8)>::new(),
    );
    target(/* empty */);
}
"#;
    let result = RustExtractor.extract_artifact("calls.rs", source).result;
    let calls = result
        .unresolved_refs
        .iter()
        .filter(|reference| reference.reference_kind == EdgeKind::Calls)
        .map(|reference| {
            (
                reference.reference_name.as_str(),
                reference.argument_count,
                reference.line,
                reference.column,
            )
        })
        .collect::<Vec<_>>();
    assert_eq!(
        calls,
        [
            ("target", Some(3), 1, 4),
            ("pair", Some(2), 2, 8),
            ("Vec::new", Some(0), 4, 25),
            ("target", Some(0), 6, 4),
        ]
    );
}

#[test]
fn rust_call_argument_evidence_retains_each_caller_and_site() {
    let source = "fn first() { target((1, 2)); }\nfn second() { target(1, 2); }\n";
    let result = RustExtractor.extract_artifact("owners.rs", source).result;
    let calls = result
        .unresolved_refs
        .iter()
        .filter(|reference| reference.reference_kind == EdgeKind::Calls)
        .map(|reference| {
            let caller = result
                .nodes
                .iter()
                .find(|node| node.id == reference.from_node_id)
                .unwrap();
            (
                caller.name.as_str(),
                reference.reference_name.as_str(),
                reference.argument_count,
                reference.file_path.as_str(),
                reference.line,
                reference.column,
            )
        })
        .collect::<Vec<_>>();
    assert_eq!(
        calls,
        [
            ("first", "target", Some(1), "owners.rs", 0, 13),
            ("second", "target", Some(2), "owners.rs", 1, 14),
        ]
    );
}
