//! Graph node, edge, and extraction contracts shared across the workspace.
//!
//! Traversal, search, and context-assembly shapes that only the root façade
//! consumes live in `tracedecay::types` instead, so edits to them do not
//! invalidate every crate that depends on this one.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// Declares a graph vocabulary enum and its persistence spelling in one place.
///
/// Each `Variant => "wire"` line is the sole authority for that variant: it
/// emits the enum variant and its `as_str` arm, so a new variant fails to
/// compile until its spelling is declared here. Serde representations come from
/// the derives passed through on the enum and are independent of these spellings.
macro_rules! wire_enum {
    (
        $(#[$meta:meta])*
        $vis:vis enum $name:ident {
            $(
                $(#[$variant_meta:meta])*
                $variant:ident => $wire:literal
            ),+ $(,)?
        }
    ) => {
        $(#[$meta])*
        $vis enum $name {
            $( $(#[$variant_meta])* $variant, )+
        }

        impl $name {
            pub const fn as_str(&self) -> &'static str {
                match self {
                    $(Self::$variant => $wire,)+
                }
            }
        }
    };
}

wire_enum! {
    /// The persistence spelling is a contract, not a display detail: node IDs
    /// are `"{wire}:{hash}"` (see [`generate_node_id`]), so a renamed spelling
    /// invalidates every stored ID for that kind.
    #[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
    pub enum NodeKind {
        File => "file",
        Module => "module",
        Struct => "struct",
        Enum => "enum",
        EnumVariant => "enum_variant",
        Trait => "trait",
        Function => "function",
        Method => "method",
        Impl => "impl",
        Const => "const",
        Static => "static",
        TypeAlias => "type_alias",
        Field => "field",
        Macro => "macro",
        /// An item-position macro invocation whose body is not an item list;
        /// it owns the calls written in that unexpanded body.
        MacroInvocation => "macro_invocation",
        Use => "use",
        // Java-specific
        Class => "class",
        Interface => "interface",
        Constructor => "constructor",
        Annotation => "annotation",
        AnnotationUsage => "annotation_usage",
        Package => "package",
        InnerClass => "inner_class",
        InitBlock => "init_block",
        AbstractMethod => "abstract_method",
        // Go-specific
        InterfaceType => "interface_type",
        StructMethod => "struct_method",
        GoPackage => "go_package",
        StructTag => "struct_tag",
        // Scala-specific
        ScalaObject => "object",
        CaseClass => "case_class",
        ScalaPackage => "scala_package",
        ValField => "val",
        VarField => "var",
        // Shared
        GenericParam => "generic_param",
        // TypeScript/JavaScript-specific
        ArrowFunction => "arrow_function",
        Decorator => "decorator",
        Export => "export",
        Namespace => "namespace",
        // C/C++-specific
        Union => "union",
        Typedef => "typedef",
        Include => "include",
        PreprocessorDef => "preprocessor_def",
        Template => "template",
        // Kotlin-specific
        DataClass => "data_class",
        SealedClass => "sealed_class",
        CompanionObject => "companion_object",
        KotlinObject => "kotlin_object",
        KotlinPackage => "kotlin_package",
        Property => "property",
        // Dart-specific
        Mixin => "mixin",
        Extension => "extension",
        Library => "library",
        // C#-specific
        Delegate => "delegate",
        Event => "event",
        Record => "record",
        CSharpProperty => "csharp_property",
        // Pascal-specific
        Procedure => "procedure",
        PascalUnit => "pascal_unit",
        PascalProgram => "pascal_program",
        PascalRecord => "pascal_record",
        // Protobuf-specific. These are unconditional domain vocabulary; parser
        // availability remains a root-crate feature concern.
        ProtoMessage => "proto_message",
        ProtoService => "proto_service",
        ProtoRpc => "proto_rpc",
    }
}

impl NodeKind {
    /// Returns `true` if this node kind represents a callable definition that
    /// should participate in test-coverage / attribution accounting.
    ///
    /// This includes free functions and methods across all languages, plus
    /// TypeScript/JavaScript arrow functions (`const f = () => {}`), which are
    /// the dominant way tests and helpers are written in TS test suites. Without
    /// arrow functions the TS coverage denominators silently exclude most of the
    /// callable universe.
    pub fn is_callable_kind(&self) -> bool {
        matches!(
            self,
            NodeKind::Function | NodeKind::Method | NodeKind::ArrowFunction
        )
    }
}

wire_enum! {
    #[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
    pub enum EdgeKind {
        Contains => "contains",
        Calls => "calls",
        Uses => "uses",
        Implements => "implements",
        TypeOf => "type_of",
        Returns => "returns",
        DerivesMacro => "derives_macro",
        Extends => "extends",
        Annotates => "annotates",
        Receives => "receives",
    }
}

wire_enum! {
    #[derive(Debug, Clone, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
    pub enum Visibility {
        Pub => "public",
        PubCrate => "pub_crate",
        PubSuper => "pub_super",
        #[default]
        Private => "private",
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Node {
    pub id: String,
    pub kind: NodeKind,
    pub name: String,
    pub qualified_name: String,
    pub file_path: String,
    pub start_line: u32,
    /// First line of the leading doc-comment / attribute block, or `start_line`
    /// when no such block exists. Lets refactoring tools select the full span
    /// of an item (delete, move, rewrite) without losing its documentation.
    pub attrs_start_line: u32,
    pub end_line: u32,
    pub start_column: u32,
    pub end_column: u32,
    pub signature: Option<String>,
    pub visibility: Visibility,
    pub is_async: bool,
    /// `id` of the enclosing scope (module, impl, class, …). `None` for
    /// top-level nodes whose parent is the file itself. Populated from
    /// `Contains` edges at insert time; once written, callers should prefer
    /// `parent_id` over walking edges.
    pub parent_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Edge {
    pub source: String,
    pub target: String,
    pub kind: EdgeKind,
    pub line: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UnresolvedRef {
    pub from_node_id: String,
    pub reference_name: String,
    pub reference_kind: EdgeKind,
    pub line: u32,
    pub column: u32,
    pub file_path: String,
    /// The import shape this call site sits under when the extractor could
    /// not model its binding exactly; the resolver keeps such a site as a
    /// disclosed gap while it stays unbound.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unmodeled_import: Option<UnmodeledImportShapeV1>,
    /// Arguments the call site passes, where the extractor counts them;
    /// overload resolution binds only a declaration that accepts them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub argument_count: Option<u32>,
}

/// A `use` whose binding the extractor cannot decide from one file: a glob
/// names every public item of a module the file cannot see.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UnmodeledImportShapeV1 {
    /// A glob `use` declared in a block.
    BlockGlob,
    /// A glob `use` declared in an inline `mod` body.
    InlineModuleGlob,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExtractionResult {
    pub nodes: Vec<Node>,
    pub edges: Vec<Edge>,
    pub unresolved_refs: Vec<UnresolvedRef>,
    pub errors: Vec<String>,
    pub duration_ms: u64,
}

/// Generates a deterministic node ID from file path, kind, name, and line number.
///
/// The ID format is `"kind:32hexchars"` where the hex portion is the first 32
/// characters of the SHA-256 hash of the input components.
/// Extracted names may be empty for anonymous source constructs; file, kind,
/// and line keep those identities deterministic and distinct.
pub fn generate_node_id(file_path: &str, kind: &NodeKind, name: &str, line: u32) -> String {
    hash_node_id(
        kind,
        &format!("{}:{}:{}:{}", file_path, kind.as_str(), name, line),
    )
}

/// Generates the node ID for a construct that shares its line with preceding
/// source text, so the start column also participates.
///
/// Extraction mints [`generate_node_id`] for constructs that begin their line
/// (only blanks precede them) and this form otherwise. Two constructs of the
/// same kind and name on one line. `impl A { fn run() {} } impl B { fn run()
/// {} }`, therefore never share an ID, while indentation and one-construct
/// lines leave the line-keyed ID unchanged.
pub fn generate_node_id_at(
    file_path: &str,
    kind: &NodeKind,
    name: &str,
    line: u32,
    column: u32,
) -> String {
    hash_node_id(
        kind,
        &format!(
            "{}:{}:{}:{}:{}",
            file_path,
            kind.as_str(),
            name,
            line,
            column
        ),
    )
}

fn hash_node_id(kind: &NodeKind, input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    let hash = hasher.finalize();
    let hex_str = crate::canonical_text::encode_lowercase_hex(&hash);
    format!("{}:{}", kind.as_str(), &hex_str[..32])
}

#[cfg(test)]
mod same_line_node_id_tests {
    use super::{NodeKind, generate_node_id, generate_node_id_at};

    #[test]
    fn column_keyed_ids_are_deterministic_and_distinct_from_line_keyed_ids() {
        let line_keyed = generate_node_id("src/lib.rs", &NodeKind::Method, "run", 3);
        let first = generate_node_id_at("src/lib.rs", &NodeKind::Method, "run", 3, 60);
        let second = generate_node_id_at("src/lib.rs", &NodeKind::Method, "run", 3, 94);

        assert_eq!(
            first,
            generate_node_id_at("src/lib.rs", &NodeKind::Method, "run", 3, 60)
        );
        assert_ne!(first, second, "same-line constructs must stay distinct");
        assert_ne!(first, line_keyed);
        assert_ne!(second, line_keyed);
        assert!(first.starts_with("method:"), "unexpected id shape: {first}");
    }
}

#[cfg(test)]
mod empty_name_node_id_tests {
    use super::{NodeKind, generate_node_id};

    #[test]
    fn empty_name_yields_a_deterministic_id_in_every_profile() {
        let first = generate_node_id(
            "integration/fs-routes-test.ts",
            &NodeKind::Function,
            "",
            286,
        );
        let second = generate_node_id(
            "integration/fs-routes-test.ts",
            &NodeKind::Function,
            "",
            286,
        );

        assert_eq!(first, second, "empty-name ids must be deterministic");
        assert!(
            first.starts_with("function:"),
            "unexpected id shape: {first}"
        );
    }

    #[test]
    fn empty_name_ids_stay_distinct_per_file_kind_and_line() {
        let base = generate_node_id("a.ts", &NodeKind::Function, "", 286);

        assert_ne!(base, generate_node_id("b.ts", &NodeKind::Function, "", 286));
        assert_ne!(base, generate_node_id("a.ts", &NodeKind::Class, "", 286));
        assert_ne!(base, generate_node_id("a.ts", &NodeKind::Function, "", 287));
    }
}

#[cfg(test)]
mod wire_spelling_tests {
    use super::{EdgeKind, NodeKind, Visibility, generate_node_id};

    /// Spellings that do not follow from the variant name.
    #[test]
    fn representative_spellings() {
        assert_eq!(NodeKind::ScalaObject.as_str(), "object");
        assert_eq!(NodeKind::ValField.as_str(), "val");
        assert_eq!(NodeKind::VarField.as_str(), "var");
        assert_eq!(NodeKind::EnumVariant.as_str(), "enum_variant");
        assert_eq!(EdgeKind::TypeOf.as_str(), "type_of");
        assert_eq!(Visibility::Pub.as_str(), "public");
        assert!(
            generate_node_id("Main.scala", &NodeKind::ScalaObject, "Main", 1)
                .starts_with("object:")
        );

        assert_eq!(Visibility::default(), Visibility::Private);
    }
}
