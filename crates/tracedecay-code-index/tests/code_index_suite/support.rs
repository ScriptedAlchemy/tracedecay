use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::Arc;

use tracedecay_code_index::chunks::{CodeIndexUnresolvedReferenceV1, content_digest};
use tracedecay_code_index::lineage::GenerationSymbolV1;
use tracedecay_code_index::production::{
    CodeIndexBuildRequestV1, CodeIndexCapturedFileV1, CodeIndexPublishedGenerationV1,
};
use tracedecay_domain::{
    CodeSnapshotFileV1, CodeSnapshotV1, FileOccurrenceId, RelationEdgeKindV1,
    SnapshotFileDispositionV1, SymbolOccurrenceId, UtcMicros,
};
use tracedecay_process_resources::resident_memory::{
    ProcessResidentMemoryV1, detected_process_resident_memory_limit_v1,
};

use crate::production_orchestration::{ActiveControl, applying_owner};

pub const RUST_SOURCE: &str = "//! Module documentation.\n\nuse std::collections::HashMap;\n\n/// Increment a value.\npub fn alpha(value: u32) -> u32 {\n    value + 1\n}\n\npub struct Holder {\n    map: HashMap<u32, u32>,\n}\n\nimpl Holder {\n    pub fn get(&self, key: u32) -> Option<u32> {\n        self.map.get(&key).copied()\n    }\n}\n\n// trailing window text\n";

pub use tracedecay_domain::test_fixtures::id;

/// A request for `(occurrence, path, language, source)` rows, all captured.
pub fn request(sources: &[(&str, &str, &str, &str)]) -> CodeIndexBuildRequestV1 {
    let mut sources = sources.to_vec();
    sources.sort_by_key(|&(occurrence, path, ..)| (path, occurrence));
    let identity = sources
        .iter()
        .map(|(_, path, _, source)| format!("{path}\0{source}\0"))
        .collect::<String>();
    let snapshot = CodeSnapshotV1 {
        repository: id("repository.production"),
        worktree: None,
        reference: None,
        source_revision: None,
        content_identity: content_digest(identity.as_bytes()),
        captured_at: UtcMicros(1_000_000),
        files: sources
            .iter()
            .map(|&(occurrence, path, language, source)| CodeSnapshotFileV1 {
                file_occurrence_id: id(occurrence),
                logical_path: path.to_owned(),
                language: Some(id(language)),
                content_digest: content_digest(source.as_bytes()),
                disposition: SnapshotFileDispositionV1::Present,
            })
            .collect(),
        omitted_sources: Vec::new(),
    };
    snapshot.validate().expect("fixture snapshot is canonical");
    CodeIndexBuildRequestV1 {
        resident_memory: Arc::new(ProcessResidentMemoryV1::new(
            detected_process_resident_memory_limit_v1(),
        )),
        snapshot,
        captured_files: sources
            .iter()
            .map(|&(occurrence, _, _, source)| CodeIndexCapturedFileV1 {
                file_occurrence_id: id(occurrence),
                source_bytes: Arc::from(source.as_bytes()),
            })
            .collect(),
    }
}

fn language_for(path: &str) -> &'static str {
    match path.rsplit('.').next() {
        Some("py") => "python",
        Some("go" | "mod") => "go",
        Some("java") => "java",
        Some("rb") => "ruby",
        Some("rs") => "rust",
        Some("toml") => "toml",
        Some("ts" | "tsx" | "mts" | "cts" | "js" | "jsx" | "mjs" | "cjs") => "typescript",
        Some("json") => "json",
        Some("kt") => "kotlin",
        Some("swift") => "swift",
        Some("scala") => "scala",
        Some("php") => "php",
        other => panic!("fixture file {path} has an unexpected extension {other:?}"),
    }
}

/// A request for `(path, source)` files. Each file's position names its
/// occurrence, and an edited path gets a fresh one.
pub fn tree_request<S: AsRef<str>>(files: &[(S, S)], edited: &[&str]) -> CodeIndexBuildRequestV1 {
    let occurrences = files
        .iter()
        .enumerate()
        .map(|(ordinal, (path, _))| {
            let round = if edited.contains(&path.as_ref()) {
                2
            } else {
                1
            };
            format!("file.tree.{ordinal:02}.{round}")
        })
        .collect::<Vec<_>>();
    let rows = files
        .iter()
        .zip(&occurrences)
        .map(|((path, source), occurrence)| {
            let path = path.as_ref();
            (&**occurrence, path, language_for(path), source.as_ref())
        })
        .collect::<Vec<_>>();
    request(&rows)
}

/// Publish `(path, source)` files through the production owner.
pub fn publish<S: AsRef<str>>(files: &[(S, S)]) -> CodeIndexPublishedGenerationV1 {
    applying_owner()
        .build(tree_request(files, &[]), None, &ActiveControl)
        .expect("generation publishes")
}

/// Every file under `root`, path-sorted, as `(root-relative path, source)`.
pub fn fixture_files(root: &Path) -> Vec<(String, String)> {
    fn walk(root: &Path, dir: &Path, out: &mut Vec<(String, String)>) {
        let mut entries = std::fs::read_dir(dir)
            .expect("fixture directory")
            .map(|entry| entry.expect("fixture entry").path())
            .collect::<Vec<_>>();
        entries.sort();
        for path in entries {
            if path.is_dir() {
                walk(root, &path, out);
            } else {
                let relative = path
                    .strip_prefix(root)
                    .expect("fixture path under root")
                    .to_string_lossy()
                    .replace('\\', "/");
                out.push((
                    relative,
                    std::fs::read_to_string(&path).expect("fixture source"),
                ));
            }
        }
    }
    let mut files = Vec::new();
    walk(root, root, &mut files);
    assert!(!files.is_empty(), "fixture {} is present", root.display());
    files
}

/// The first symbol published under `qualified_name`.
pub fn symbol(
    generation: &CodeIndexPublishedGenerationV1,
    qualified_name: &str,
) -> SymbolOccurrenceId {
    generation
        .symbols()
        .symbols
        .iter()
        .find(|symbol| symbol.qualified_name == qualified_name)
        .unwrap_or_else(|| panic!("missing symbol {qualified_name}"))
        .occurrence
        .clone()
}

/// The published symbol an edge endpoint names.
pub fn endpoint<'g>(
    generation: &'g CodeIndexPublishedGenerationV1,
    occurrence: &SymbolOccurrenceId,
) -> &'g GenerationSymbolV1 {
    let symbols = &generation.symbols().symbols;
    symbols
        .iter()
        .find(|symbol| symbol.occurrence == *occurrence)
        .expect("an edge joins published symbols")
}

/// The qualified name behind every call edge into `target`, sorted.
pub fn callers_of<'g>(
    generation: &'g CodeIndexPublishedGenerationV1,
    target: &SymbolOccurrenceId,
) -> Vec<&'g str> {
    let mut callers = generation
        .edges()
        .iter()
        .filter(|edge| edge.kind == RelationEdgeKindV1::Calls && edge.to_occurrence == *target)
        .map(|edge| {
            endpoint(generation, &edge.from_occurrence)
                .qualified_name
                .as_str()
        })
        .collect::<Vec<_>>();
    callers.sort_unstable();
    callers
}

/// Withhold every capture except those of `paths`.
pub fn capture_only(request: &mut CodeIndexBuildRequestV1, paths: &[&str]) {
    let kept = request
        .snapshot
        .files
        .iter()
        .filter(|file| paths.contains(&file.logical_path.as_str()))
        .map(|file| file.file_occurrence_id.clone())
        .collect::<BTreeSet<_>>();
    request
        .captured_files
        .retain(|file| kept.contains(&file.file_occurrence_id));
}

/// The published symbols of one file, in symbol order.
pub fn file_symbols<'g>(
    generation: &'g CodeIndexPublishedGenerationV1,
    file: &str,
) -> Vec<&'g GenerationSymbolV1> {
    let file = id::<FileOccurrenceId>(file);
    generation
        .symbols()
        .symbols
        .iter()
        .zip(generation.symbol_spans())
        .filter_map(|(symbol, (owner, _))| (*owner == file).then_some(symbol))
        .collect()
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
