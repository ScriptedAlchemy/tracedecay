//! Parser-backed evidence emitted alongside the extraction graph.

use std::cmp::Ordering;

use serde::{Deserialize, Serialize};
use tracedecay_domain::{ExtractionResult, SourceSpan};

/// Semantic namespace occupied by one imported binding.
#[derive(Clone, Copy, Debug, Serialize, Deserialize, Eq, PartialEq, Ord, PartialOrd, Hash)]
#[serde(rename_all = "snake_case")]
pub enum ImportNamespaceV1 {
    Type,
    Value,
    SideEffect,
}

/// Resolution boundary implied by a source module specifier.
#[derive(Clone, Copy, Debug, Serialize, Deserialize, Eq, PartialEq, Ord, PartialOrd, Hash)]
#[serde(rename_all = "snake_case")]
pub enum ImportModuleKindV1 {
    BareModule,
    ProjectRelative,
}

/// Scope that a restricted Rust re-export exposes.
#[derive(Clone, Debug, Serialize, Deserialize, Eq, PartialEq, Ord, PartialOrd, Hash)]
#[serde(rename_all = "snake_case", tag = "kind", content = "module")]
pub enum ImportReexportScopeV1 {
    Crate,
    Super,
    SelfModule,
    Module(String),
}

/// One parser-backed import binding or side-effect statement.
#[derive(Clone, Debug, Serialize, Deserialize, Eq, PartialEq, Hash)]
#[serde(deny_unknown_fields)]
pub struct ExtractedImportEvidenceV1 {
    pub logical_path: String,
    pub module_specifier: String,
    pub imported_name: Option<String>,
    pub local_name: Option<String>,
    #[serde(default)]
    pub is_public: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reexport_scope: Option<ImportReexportScopeV1>,
    #[serde(default)]
    pub is_glob: bool,
    pub namespace: ImportNamespaceV1,
    pub module_kind: ImportModuleKindV1,
    pub span: SourceSpan,
    pub start_line: u32,
    pub start_column: u32,
}

impl Ord for ExtractedImportEvidenceV1 {
    fn cmp(&self, other: &Self) -> Ordering {
        fn key(row: &ExtractedImportEvidenceV1) -> impl Ord + '_ {
            (
                &row.logical_path,
                row.span,
                &row.module_specifier,
                &row.imported_name,
                &row.local_name,
                row.is_public,
                &row.reexport_scope,
                row.is_glob,
                row.namespace,
                row.module_kind,
                row.start_line,
                row.start_column,
            )
        }
        key(self).cmp(&key(other))
    }
}

impl PartialOrd for ExtractedImportEvidenceV1 {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

/// The declared parameter list of a callable: `parameters` formal
/// parameters, the last a variable-arity `T...` one when `variadic`.
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[serde(deny_unknown_fields)]
pub struct CallableArityV1 {
    pub parameters: u32,
    pub variadic: bool,
}

/// The parameter list of the callable node `node_id`.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(deny_unknown_fields)]
pub struct ExtractedCallableArityV1 {
    pub node_id: String,
    pub arity: CallableArityV1,
}

/// One token of a Go type after parameter names and whitespace are
/// normalized. The seal qualifies `Local` through the file's package and
/// `Qualified` through the file's imports.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[serde(rename_all = "snake_case")]
pub enum GoTypeTokenV1 {
    /// Punctuation, keywords, predeclared identifiers, struct field names:
    /// `[]`, `map[`, `]`, `*`, `chan `, `func(`, `,`, `)`, `...`, `int`.
    Text(String),
    /// A bare identifier that is not predeclared.
    Local(String),
    /// `pkg.Name`.
    Qualified { package: String, name: String },
}

pub type GoTypeV1 = Vec<GoTypeTokenV1>;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[serde(deny_unknown_fields)]
pub struct GoMethodSignatureV1 {
    pub name: String,
    pub params: Vec<GoTypeV1>,
    pub results: Vec<GoTypeV1>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "snake_case")]
pub enum GoMethodSetRowV1 {
    /// A method declared on receiver type `type_name` (pointer or value).
    Receiver {
        type_name: String,
        method: GoMethodSignatureV1,
        /// Whether `method`'s parameter or result types name one of the
        /// receiver's type parameters. Such a signature changes with the
        /// type arguments, a substitution the seal does not make.
        generic: bool,
    },
    /// A method spec inside an interface body.
    InterfaceMethod { method: GoMethodSignatureV1 },
    /// An embedded type inside an interface body.
    Embeds { embedded: GoTypeV1 },
    /// An interface declared with a type parameter list.
    GenericInterface,
    /// An interface with an empty body, which every type implements.
    EmptyInterface,
    /// A named type that can own a method set: `type T struct`, `type T U`,
    /// `type T = U`. The row exists so chunking binds the declaration's
    /// occurrence and span.
    NamedType,
    /// A named type whose methods the named type also carries: an embedded
    /// struct field (`T`, `*T`, `pkg.T`, `T[int]`, recorded without pointer
    /// or type arguments) or the target of `type A = T`.
    Promotes { embedded: GoTypeV1 },
    /// A struct field's name, embedded or not. It hides deeper promoted
    /// names.
    Field { name: String },
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(deny_unknown_fields)]
pub struct ExtractedGoMethodSetRowV1 {
    /// The declaring node: the `StructMethod`, the `InterfaceType` (for
    /// `InterfaceMethod`, `Embeds`, `GenericInterface`, `EmptyInterface`),
    /// or the `Struct` / `TypeAlias` node (for `NamedType`, `Field`, and
    /// `Promotes`).
    pub node_id: String,
    pub row: GoMethodSetRowV1,
}

/// A receiver whose binding is attested by the TypeScript syntax tree.
/// Names are resolved in the declaring file at generation sealing; they
/// never authorize a project-wide same-name method match.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum TypeScriptReceiverV1 {
    Named {
        name: String,
        constructor: bool,
    },
    AwaitedFactory {
        name: String,
    },
    /// A destructured CommonJS name bound at this call, never at file scope.
    ModuleExport {
        module_specifier: String,
        imported_name: String,
    },
}

/// Minimal type facts needed to bind an instance call without a compiler.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum TypeScriptTypeRowV1 {
    /// A callable instance member, excluding constructors, static members,
    /// getters, and setters.
    InstanceMethod,
    /// A single named return type, optionally inside the built-in Promise.
    CallableReturn { name: String, promise: bool },
    /// The exact callee span of a call through a stable local binding.
    ReceiverCall {
        span: SourceSpan,
        receiver: TypeScriptReceiverV1,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(deny_unknown_fields)]
pub struct ExtractedTypeScriptTypeRowV1 {
    pub node_id: String,
    pub row: TypeScriptTypeRowV1,
}

/// Graph extraction and structured evidence from the same traversal.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExtractionArtifactV1 {
    pub result: ExtractionResult,
    pub imports: Vec<ExtractedImportEvidenceV1>,
    /// Parameter lists of the callables whose extractor records them, so a
    /// call binds the overload that accepts its arguments.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub callable_arities: Vec<ExtractedCallableArityV1>,
    /// Go receiver methods, interface bodies, and named types, from which
    /// the seal derives implicit interface satisfaction.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub go_method_sets: Vec<ExtractedGoMethodSetRowV1>,
    /// TypeScript receiver and callable-return evidence. Empty for every
    /// other language, so it does not change their serialized bytes.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub typescript_types: Vec<ExtractedTypeScriptTypeRowV1>,
}

impl ExtractionArtifactV1 {
    /// A failed file contributes no declarations, imports or other evidence.
    pub fn unread(reason: String) -> Self {
        let mut artifact = Self::empty();
        artifact.result.errors.push(reason);
        artifact
    }

    pub(crate) fn empty() -> Self {
        Self::from_result(ExtractionResult {
            nodes: Vec::new(),
            edges: Vec::new(),
            unresolved_refs: Vec::new(),
            errors: Vec::new(),
            duration_ms: 0,
        })
    }

    pub(crate) fn from_result(result: ExtractionResult) -> Self {
        Self {
            result,
            imports: Vec::new(),
            callable_arities: Vec::new(),
            go_method_sets: Vec::new(),
            typescript_types: Vec::new(),
        }
    }
}

#[cfg(test)]
mod tests {
    use crate::{ImportModuleKindV1, import_module_kind};

    #[test]
    fn module_kind_uses_the_importing_language_syntax() {
        for specifier in [
            "crate",
            "crate::target",
            "self",
            "self::target",
            "super",
            "super::target",
        ] {
            assert_eq!(
                import_module_kind("rust", specifier),
                Some(ImportModuleKindV1::ProjectRelative)
            );
        }
        assert_eq!(
            import_module_kind("typescript", "crate"),
            Some(ImportModuleKindV1::BareModule)
        );
        assert_eq!(
            import_module_kind("typescript", "../target"),
            Some(ImportModuleKindV1::ProjectRelative)
        );
    }
}
