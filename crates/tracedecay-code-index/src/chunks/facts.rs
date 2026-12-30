//! Write one file's parser rows as the words that Blood indexes.
//!
//! A text is its position and length in the bytes beside the words, and an
//! absent one has `u64::MAX` for its position. A row count comes before each
//! table.

use std::collections::HashMap;
use std::collections::hash_map::Entry;

use tracedecay_code_extraction::{
    ExtractedImportEvidenceV1, ExtractionArtifactV1, GoMethodSetRowV1, GoTypeTokenV1, GoTypeV1,
    ImportModuleKindV1, ImportNamespaceV1, ImportReexportScopeV1, TypeScriptReceiverV1,
    TypeScriptTypeRowV1,
};
use tracedecay_domain::{
    CodeSnapshotFileV1, LanguageDescriptorV1, Node, UnmodeledImportShapeV1, Visibility,
};

use crate::extract::ParseOutcomeV1;

#[derive(Default)]
pub(super) struct Facts {
    pub(super) text: Vec<u8>,
    pub(super) words: Vec<u64>,
}

/// Declarations by ID. One that only another table names follows those that the
/// file keeps.
struct Declarations<'a> {
    ordinals: HashMap<&'a str, u64>,
    named: Vec<&'a str>,
    kept: usize,
}

impl<'a> Declarations<'a> {
    fn new(nodes: &'a [Node]) -> Self {
        let mut ordinals = HashMap::with_capacity(nodes.len());
        for (ordinal, node) in nodes.iter().enumerate() {
            ordinals.entry(node.id.as_str()).or_insert(ordinal as u64);
        }
        Self {
            ordinals,
            named: Vec::new(),
            kept: nodes.len(),
        }
    }

    fn ordinal(&mut self, id: &'a str) -> u64 {
        match self.ordinals.entry(id) {
            Entry::Occupied(entry) => *entry.get(),
            Entry::Vacant(entry) => {
                self.named.push(id);
                *entry.insert((self.kept + self.named.len() - 1) as u64)
            }
        }
    }
}

impl Facts {
    pub(super) fn new(
        repository: &str,
        file: &CodeSnapshotFileV1,
        descriptor: &LanguageDescriptorV1,
        artifact: &ExtractionArtifactV1,
        outcome: &ParseOutcomeV1,
        truncated: bool,
    ) -> Self {
        let mut out = Self::default();
        for text in [
            repository,
            &file.logical_path,
            file.file_occurrence_id.as_str(),
            file.content_digest.as_str(),
            descriptor.language.as_str(),
        ] {
            out.text(text);
        }
        out.word(truncated);
        let (outcome, reason) = match outcome {
            ParseOutcomeV1::Complete => (3_u64, ""),
            ParseOutcomeV1::Partial { reason } => (4, reason.as_str()),
            ParseOutcomeV1::NotRead { reason } => (1, reason.as_str()),
        };
        out.word(outcome);
        out.text(reason);
        out.word(descriptor.stable_member_spans);

        let result = &artifact.result;
        let mut declarations = Declarations::new(&result.nodes);
        out.table(&result.edges, |out, row| {
            out.word(declarations.ordinal(&row.source));
            out.word(declarations.ordinal(&row.target));
            out.text(row.kind.as_str());
        });
        out.table(&result.unresolved_refs, |out, row| {
            out.word(declarations.ordinal(&row.from_node_id));
            out.text(&row.reference_name);
            out.text(row.reference_kind.as_str());
            out.word(row.line);
            out.word(row.column);
            out.word(match row.unmodeled_import {
                None => 0_u64,
                Some(UnmodeledImportShapeV1::BlockGlob) => 1,
                Some(UnmodeledImportShapeV1::InlineModuleGlob) => 2,
            });
            out.word(row.argument_count.is_some());
            out.word(row.argument_count.unwrap_or(0));
        });
        out.table(&artifact.imports, Self::import);
        out.table(&artifact.callable_arities, |out, row| {
            out.word(declarations.ordinal(&row.node_id));
            out.word(row.arity.parameters);
            out.word(row.arity.variadic);
        });
        let mut tokens = Vec::new();
        out.table(&artifact.go_method_sets, |out, row| {
            out.word(declarations.ordinal(&row.node_id));
            out.go_method(&row.row, &mut tokens);
        });
        out.table(&tokens, |out, &token| out.word(token));
        out.table(&artifact.typescript_types, |out, row| {
            out.word(declarations.ordinal(&row.node_id));
            out.typescript_type(&row.row);
        });
        out.word(result.nodes.len() as u64);
        out.word((result.nodes.len() + declarations.named.len()) as u64);
        for node in &result.nodes {
            out.declaration(node);
        }
        for id in declarations.named {
            out.text(id);
            // Nothing but its ID is known, so it has no source.
            for _ in 0..3 {
                out.text("");
            }
            out.word(false);
            out.text("file");
            out.words.extend([0; 7]);
        }
        out
    }

    fn word(&mut self, value: impl Into<u64>) {
        self.words.push(value.into());
    }

    fn text(&mut self, value: &str) {
        self.word(self.text.len() as u64);
        self.word(value.len() as u64);
        self.text.extend_from_slice(value.as_bytes());
    }

    fn optional(&mut self, value: Option<&str>) {
        match value {
            Some(value) => self.text(value),
            None => self.words.extend([u64::MAX, 0]),
        }
    }

    fn table<'a, T>(&mut self, rows: &'a [T], mut write: impl FnMut(&mut Self, &'a T)) {
        self.word(rows.len() as u64);
        for row in rows {
            write(self, row);
        }
    }

    fn declaration(&mut self, row: &Node) {
        self.text(&row.id);
        self.text(&row.name);
        self.text(&row.qualified_name);
        self.optional(row.signature.as_deref());
        self.word(row.signature.is_some());
        self.text(row.kind.as_str());
        self.word(row.start_line);
        self.word(row.start_column);
        self.word(row.end_line);
        self.word(row.end_column);
        self.word(match row.visibility {
            Visibility::Pub => 0_u64,
            Visibility::Private => 1,
            Visibility::PubCrate => 131_072,
            Visibility::PubSuper => 262_144,
        });
        self.word(row.is_async);
        self.word(row.attrs_start_line);
    }

    fn import(&mut self, row: &ExtractedImportEvidenceV1) {
        self.text(&row.module_specifier);
        self.optional(row.imported_name.as_deref());
        self.optional(row.local_name.as_deref());
        let (scope, restriction) = match &row.reexport_scope {
            None => ("", 0_u64),
            Some(ImportReexportScopeV1::Crate) => ("", 2),
            Some(ImportReexportScopeV1::Super) => ("", 3),
            Some(ImportReexportScopeV1::SelfModule) => ("", 4),
            Some(ImportReexportScopeV1::Module(scope)) => (scope.as_str(), 5),
        };
        self.text(scope);
        self.word(restriction);
        self.word(match row.namespace {
            ImportNamespaceV1::Value => 0_u64,
            ImportNamespaceV1::Type => 1,
            ImportNamespaceV1::SideEffect => 2,
        });
        self.word(row.is_public);
        self.word(row.is_glob);
        self.word(row.module_kind == ImportModuleKindV1::ProjectRelative);
        self.words.extend([row.span.start_byte, row.span.end_byte]);
    }

    fn go_method(&mut self, row: &GoMethodSetRowV1, tokens: &mut Vec<u32>) {
        let embedded = |ty| (std::slice::from_ref(ty), &[][..]);
        let (kind, generic, name, receiver, (params, results)): (u64, bool, &str, &str, _) =
            match row {
                GoMethodSetRowV1::Field { name } => (90, false, name, "", Default::default()),
                GoMethodSetRowV1::NamedType => (91, false, "", "", Default::default()),
                GoMethodSetRowV1::EmptyInterface => (92, false, "", "", Default::default()),
                GoMethodSetRowV1::GenericInterface => (93, false, "", "", Default::default()),
                GoMethodSetRowV1::Receiver {
                    type_name,
                    method,
                    generic,
                } => {
                    let types = (&method.params[..], &method.results[..]);
                    (94, *generic, &method.name, type_name, types)
                }
                GoMethodSetRowV1::InterfaceMethod { method } => {
                    let types = (&method.params[..], &method.results[..]);
                    (95, false, &method.name, "", types)
                }
                GoMethodSetRowV1::Promotes { embedded: ty } => (96, false, "", "", embedded(ty)),
                GoMethodSetRowV1::Embeds { embedded: ty } => (97, false, "", "", embedded(ty)),
            };
        self.word(kind);
        self.word(generic);
        self.word(params.len() as u64);
        self.text(name);
        self.text(receiver);
        let first = tokens.len() as u64;
        let mut signature = String::new();
        for ty in params.iter().chain(results) {
            go_type(ty, &mut signature, tokens);
        }
        self.text(&signature);
        self.word(first);
        self.word(tokens.len() as u64);
    }

    fn typescript_type(&mut self, row: &TypeScriptTypeRowV1) {
        let (kind, flag, name, imported, span): (u64, bool, &str, &str, _) = match row {
            TypeScriptTypeRowV1::InstanceMethod => (109, false, "", "", None),
            TypeScriptTypeRowV1::CallableReturn { name, promise } => {
                (110, *promise, name, "", None)
            }
            TypeScriptTypeRowV1::ReceiverCall { span, receiver } => match receiver {
                TypeScriptReceiverV1::Named { name, constructor } => {
                    (111, *constructor, name, "", Some(span))
                }
                TypeScriptReceiverV1::AwaitedFactory { name } => (112, false, name, "", Some(span)),
                TypeScriptReceiverV1::ModuleExport {
                    module_specifier,
                    imported_name,
                } => (113, false, module_specifier, imported_name, Some(span)),
            },
        };
        self.word(kind);
        self.word(flag);
        self.text(name);
        self.text(imported);
        self.words
            .extend(span.map_or([0; 2], |span| [span.start_byte, span.end_byte]));
    }
}

/// A kind, the end of a package name and the end of each token, then a zero
/// row that closes the type.
fn go_type(ty: &GoTypeV1, signature: &mut String, tokens: &mut Vec<u32>) {
    let end = |signature: &String| u32::try_from(signature.len()).unwrap_or(u32::MAX);
    for token in ty {
        let (kind, middle) = match token {
            GoTypeTokenV1::Text(text) => (1, (text, None)),
            GoTypeTokenV1::Local(text) => (2, (text, None)),
            GoTypeTokenV1::Qualified { package, name } => (3, (package, Some(name))),
        };
        signature.push_str(middle.0);
        let split = middle.1.map_or(0, |name| {
            let split = end(signature);
            signature.push_str(name);
            split
        });
        tokens.extend([kind, split, end(signature)]);
    }
    tokens.extend([0, 0, end(signature)]);
}
