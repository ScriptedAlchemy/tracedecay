use std::collections::BTreeMap;
use std::collections::BTreeSet;

use tracedecay_code_index::chunks::{CodeIndexUnresolvedReferenceV1, content_digest};
use tracedecay_code_index::intake::{BoundCodeFileV1, CodeIndexIntake, SnapshotCodeIntake};
use tracedecay_code_index::languages::{LanguageRegistry, StaticLanguageRegistry};
use tracedecay_code_index::production::CodeIndexPublishedGenerationV1;
use tracedecay_domain::{
    CodeGenerationId, CodeSnapshotFileV1, CodeSnapshotV1, FileOccurrenceId, LanguageDescriptorV1,
    LanguageId, ProjectId, RelationEdgeKindV1, RepositoryId, SnapshotFileDispositionV1,
    SymbolOccurrenceId, UtcMicros, ValidatedCodeFileV1,
};

pub const RUST_SOURCE: &str = "//! Module documentation.\n\nuse std::collections::HashMap;\n\n/// Increment a value.\npub fn alpha(value: u32) -> u32 {\n    value + 1\n}\n\npub struct Holder {\n    map: HashMap<u32, u32>,\n}\n\nimpl Holder {\n    pub fn get(&self, key: u32) -> Option<u32> {\n        self.map.get(&key).copied()\n    }\n}\n\n// trailing window text\n";

pub use tracedecay_domain::test_fixtures::id;

pub use tracedecay_domain::test_fixtures::digest;

pub fn rust_source_with_unsupported_tail() -> String {
    // Cross the source cap without also exceeding the per-file facts budget.
    let cap = tracedecay_code_index::extract::MAX_EXTRACTION_SOURCE_BYTES;
    let padding = " ".repeat(cap - RUST_SOURCE.len() - 1);
    format!("{RUST_SOURCE}{padding}\npub fn outside_cap() {{}}\n")
}

pub fn registry() -> StaticLanguageRegistry {
    StaticLanguageRegistry::try_new().unwrap()
}

pub fn rust_descriptor() -> LanguageDescriptorV1 {
    registry()
        .descriptor(&id::<LanguageId>("rust"))
        .expect("rust descriptor")
        .clone()
}

pub fn validated_rust_file(source: &[u8]) -> BoundCodeFileV1 {
    let file = CodeSnapshotFileV1 {
        file_occurrence_id: id::<FileOccurrenceId>("file.fixture"),
        logical_path: "src/lib.rs".to_owned(),
        language: Some(id::<LanguageId>("rust")),
        content_digest: content_digest(source),
        disposition: SnapshotFileDispositionV1::Present,
    };
    let intake = SnapshotCodeIntake::new(registry(), UtcMicros(1_000_000));
    let capability = intake
        .admit(CodeSnapshotV1 {
            repository: id::<RepositoryId>("repo.fixture"),
            worktree: None,
            reference: None,
            source_revision: None,
            content_identity: content_digest(source),
            captured_at: UtcMicros(1_000_000),
            files: vec![file.clone()],
            omitted_sources: Vec::new(),
        })
        .expect("snapshot capability");
    intake
        .bind_file(
            &capability,
            &id::<ProjectId>("project.fixture"),
            ValidatedCodeFileV1 {
                generation_id: id::<CodeGenerationId>("generation.fixture"),
                file,
                snapshot_digest: capability.snapshot().intake_digest.clone(),
                source_bytes: source.to_vec(),
            },
        )
        .expect("bound rust source")
}

/// Retained call references without an edge at the same caller, kind and span.
/// Relation queries explain call sites by the same rule, so a call into an
/// external dependency counts as well.
pub fn unbound_calls(
    generation: &CodeIndexPublishedGenerationV1,
) -> Vec<&CodeIndexUnresolvedReferenceV1> {
    let bound = generation
        .edges()
        .iter()
        .map(|edge| (&edge.from_occurrence, edge.kind, edge.evidence_span))
        .collect::<BTreeSet<_>>();
    generation
        .unresolved_references()
        .map(|(_, call)| call)
        .filter(|call| {
            call.kind == RelationEdgeKindV1::Calls
                && !bound.contains(&(&call.from_occurrence, call.kind, call.evidence_span))
        })
        .collect()
}

/// The function or method name a call reference ends in.
pub fn called_name(call: &CodeIndexUnresolvedReferenceV1) -> &str {
    let name = call.reference_name.as_str();
    match name.rsplit_once('.') {
        Some((_, member)) => member.split("::").next().unwrap_or(member),
        None => name.rsplit("::").next().unwrap_or(name),
    }
}

pub fn unbound_calls_naming<'g>(
    generation: &'g CodeIndexPublishedGenerationV1,
    targets: &[SymbolOccurrenceId],
) -> Vec<&'g CodeIndexUnresolvedReferenceV1> {
    let names = generation
        .symbols()
        .symbols
        .iter()
        .filter(|symbol| targets.contains(&symbol.occurrence))
        .map(|symbol| symbol.simple_name.as_str())
        .collect::<BTreeSet<_>>();
    unbound_calls(generation)
        .into_iter()
        .filter(|call| names.contains(called_name(call)))
        .collect()
}

/// The other files whose symbols call or use symbols of `file`, and whether
/// some unbound call site names one of them.
pub fn file_dependents(
    generation: &CodeIndexPublishedGenerationV1,
    file: &str,
) -> (BTreeSet<String>, bool) {
    let paths = generation
        .symbols()
        .symbols
        .iter()
        .filter_map(|symbol| {
            let (path, _) = symbol.qualified_name.split_once("::")?;
            Some((&symbol.occurrence, path))
        })
        .collect::<BTreeMap<_, _>>();
    let seeds = paths
        .iter()
        .filter(|(_, path)| **path == file)
        .map(|(occurrence, _)| (*occurrence).clone())
        .collect::<Vec<_>>();
    assert!(!seeds.is_empty(), "{file} publishes symbols");
    let dependents = generation
        .edges()
        .iter()
        .filter(|edge| {
            matches!(
                edge.kind,
                RelationEdgeKindV1::Calls | RelationEdgeKindV1::Uses
            ) && seeds.contains(&edge.to_occurrence)
        })
        .filter_map(|edge| paths.get(&edge.from_occurrence))
        .filter(|path| **path != file)
        .map(|path| (*path).to_owned())
        .collect();
    (
        dependents,
        !unbound_calls_naming(generation, &seeds).is_empty(),
    )
}
