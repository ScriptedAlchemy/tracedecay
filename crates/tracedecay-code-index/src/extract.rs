//! Parser selection and sealing of budgeted extraction evidence.

mod budget;
#[cfg(any(test, feature = "test-helpers"))]
pub mod fixture;
mod seal;

use budget::fit_file_budget;
pub(crate) use seal::parser_import_rows_digest;

use serde::{Deserialize, Serialize};
use tracedecay_code_extraction::{
    ExtractionArtifactV1, SchemaEvidenceIssueV1, TypeScriptExtractor,
};
use tracedecay_domain::{
    CodeGenerationId, ContentDigest, ExtractorRevision, FileOccurrenceId, GrammarRevision,
    LanguageDescriptorRevision, LanguageDescriptorV1, LanguageId, ManifestDigest, SourceSpan,
    ValidatedCodeFileV1,
};
use tracedecay_process_resources::resident_memory::ResidentMemoryOperationV1;

use super::{
    intake::{BoundCodeFileAuthorityV1, BoundCodeFileV1},
    languages::canonical_language_id,
    production::{CodeIndexExecutionControlV1, CodeIndexProductionErrorV1, checkpoint},
};

/// Binding spans identify individual imported names. File relationships also
/// need the whole statement, including multiline clauses and the terminator.
/// Keep these presentation spans separate from the sealed binding authority.
pub fn import_statements(source: &str, extension: &str) -> Result<Vec<SourceSpan>, String> {
    let tree = if extension.eq_ignore_ascii_case("py") {
        tracedecay_code_extraction::ts_provider::parse_extractor_source("python", "Python", source)?
    } else {
        TypeScriptExtractor::parse_source(source, extension)?
    };
    let root = tree.root_node();
    let mut cursor = root.walk();
    Ok(root
        .named_children(&mut cursor)
        .filter(|node| {
            matches!(node.kind(), "import_statement" | "import_from_statement") && !node.has_error()
        })
        .map(|node| SourceSpan {
            start_byte: node.start_byte() as u64,
            end_byte: node.end_byte() as u64,
        })
        .collect())
}

pub use tracedecay_code_extraction::syntax::{SyntaxFailure, read_syntax};

/// The output of one language extractor for one validated file. Identical
/// input, registry, and extractor revisions produce stable canonical rows
/// and digests on every supported host; parse errors and unsupported
/// constructs are preserved as evidence.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ExtractionBatchV1 {
    pub generation_id: CodeGenerationId,
    pub file_occurrence_id: FileOccurrenceId,
    pub language: LanguageId,
    pub descriptor_revision: LanguageDescriptorRevision,
    pub grammar_revision: GrammarRevision,
    pub extractor_revision: ExtractorRevision,
    pub content_digest: ContentDigest,
    pub parse_outcome: ParseOutcomeV1,
    pub parsed_ranges: Vec<SourceSpan>,
    pub error_ranges: Vec<SourceSpan>,
    pub unsupported_ranges: Vec<SourceSpan>,
    pub coverage: ExtractionCoverageV1,
    /// Digest of the canonical parser-emitted import rows before file
    /// occurrence binding. Downstream artifacts compare against this single
    /// parser authority instead of persisting a self-referential copy.
    pub parser_import_rows_digest: ManifestDigest,
    pub rows_digest: ManifestDigest,
}

/// Parse outcome; bounded traversal or extraction caps propagate as partial.
/// Extraction never invents successful structure.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[serde(tag = "outcome", content = "detail", rename_all = "snake_case")]
pub enum ParseOutcomeV1 {
    Complete,
    Partial { reason: String },
    NotRead { reason: String },
}

/// Extraction coverage and ambiguity evidence. These are canonical raw
/// quantifier inputs; no universal quality score is defined here.
#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ExtractionCoverageV1 {
    pub parsed_bytes: u64,
    pub error_bytes: u64,
    pub unsupported_bytes: u64,
    pub symbols_extracted: u64,
    pub relations_extracted: u64,
    pub ambiguity_count: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "failure", content = "detail", rename_all = "snake_case")]
pub enum ExtractionFailureV1 {
    GrammarUnavailable { language: LanguageId },
    ParseFailed { detail: String },
    Cancelled,
    TimedOut,
    IncompatibleDescriptor { detail: String },
}

/// Extraction and chunking stop at deterministic boundaries without
/// publishing partial mutation state.
pub trait ExtractionCancellation {
    /// Whether cancellation was requested.
    fn is_cancelled(&self) -> bool;
}

/// A cancellation token that never fires; the default for synchronous
/// indexing drivers and tests.
pub struct NeverCancelled;

impl ExtractionCancellation for NeverCancelled {
    fn is_cancelled(&self) -> bool {
        false
    }
}

/// One canonical extraction batch paired with the parser rows that
/// produced it. The parser rows remain code-index-local so downstream
/// chunking can reuse them without widening the durable domain contract.
#[derive(Debug)]
pub struct ExtractedCodeFileV1 {
    authority: BoundCodeFileAuthorityV1,
    batch: ExtractionBatchV1,
    parse_artifact: ExtractionArtifactV1,
}

impl ExtractedCodeFileV1 {
    pub fn batch(&self) -> &ExtractionBatchV1 {
        &self.batch
    }

    /// Repository-relative logical path that authorized these parser rows.
    pub fn logical_path(&self) -> &str {
        &self.authority.logical_path
    }

    pub fn authority(&self) -> &BoundCodeFileAuthorityV1 {
        &self.authority
    }

    pub(crate) fn parse_artifact(&self) -> &ExtractionArtifactV1 {
        &self.parse_artifact
    }

    pub(crate) fn into_parts(
        self,
    ) -> (
        BoundCodeFileAuthorityV1,
        ExtractionBatchV1,
        ExtractionArtifactV1,
    ) {
        (self.authority, self.batch, self.parse_artifact)
    }
}

pub(crate) fn rebind_extraction_batch(
    authority: &BoundCodeFileAuthorityV1,
    batch: &ExtractionBatchV1,
    file: &BoundCodeFileV1,
) -> Result<ExtractionBatchV1, ExtractionFailureV1> {
    let target_authority = file.authority();
    if authority.project_id != target_authority.project_id
        || authority.repository_id != target_authority.repository_id
        || authority.logical_path != target_authority.logical_path
        || authority.content_digest != target_authority.content_digest
        || batch.content_digest != authority.content_digest
    {
        return Err(ExtractionFailureV1::IncompatibleDescriptor {
            detail:
                "extraction authority does not match target project, repository, path, or content"
                    .to_owned(),
        });
    }
    let target = file.validated_file();
    let mut rebound = batch.clone();
    rebound.generation_id = target.generation_id.clone();
    rebound.file_occurrence_id = target.file.file_occurrence_id.clone();
    Ok(rebound)
}

/// Pinned maximum source prefix parsed by one extraction operation. Bytes
/// beyond the cap remain explicit unsupported evidence in the batch.
pub const MAX_EXTRACTION_SOURCE_BYTES: usize = 1024 * 1024;

/// Parser registry shared by declaration discovery and indexed extraction.
pub struct TreeSitterExtractor {
    parsers: tracedecay_code_extraction::LanguageRegistry,
}

/// Hints for choosing which files to seal. They carry no occurrence IDs,
/// source positions or relation evidence.
pub struct DeclarationNames {
    pub language: String,
    pub names: Vec<String>,
    pub partial: bool,
}

pub fn is_declaration_kind(kind: &str) -> bool {
    !matches!(
        kind,
        "file" | "use" | "annotation_usage" | "include" | "decorator" | "export"
    )
}

impl TreeSitterExtractor {
    /// Create the adapter over a freshly built extraction registry.
    pub fn new() -> Self {
        Self {
            parsers: tracedecay_code_extraction::LanguageRegistry::new(),
        }
    }

    /// Use the same language dispatch and declaration kinds as symbol lookup.
    /// Names can prioritize a file, but only a sealed selection can cite it.
    pub(crate) fn declaration_names(&self, path: &str, source: &str) -> Option<DeclarationNames> {
        let parser = self.parsers.extractor_for_file(path)?;
        let result = parser.extract_declarations(path, source).result;
        let mut names = result
            .nodes
            .into_iter()
            .filter(|node| is_declaration_kind(node.kind.as_str()) && !node.name.is_empty())
            .map(|node| node.name)
            .collect::<Vec<_>>();
        names.sort_unstable();
        names.dedup();
        Some(DeclarationNames {
            language: canonical_language_id(parser.language_name()),
            names,
            partial: !result.errors.is_empty(),
        })
    }

    /// Resolve the parser for one file, falling back to the descriptor's
    /// declared extensions when the logical path carries no (recognized)
    /// extension.
    pub(crate) fn resolve_parser(
        &self,
        file: &ValidatedCodeFileV1,
        descriptor: &LanguageDescriptorV1,
    ) -> Result<&dyn tracedecay_code_extraction::LanguageExtractor, ExtractionFailureV1> {
        if let Some(declared) = &file.file.language
            && declared != &descriptor.language
        {
            return Err(ExtractionFailureV1::IncompatibleDescriptor {
                detail: format!(
                    "file declares language {} but descriptor is {}",
                    declared, descriptor.language
                ),
            });
        }
        let parser = self
            .parsers
            .extractor_for_file(&file.file.logical_path)
            .or_else(|| {
                descriptor.extensions.iter().find_map(|extension| {
                    self.parsers
                        .extractor_for_file(&format!("probe.{extension}"))
                })
            })
            .ok_or_else(|| ExtractionFailureV1::GrammarUnavailable {
                language: descriptor.language.clone(),
            })?;
        if canonical_language_id(parser.language_name()) != descriptor.language.as_str() {
            return Err(ExtractionFailureV1::IncompatibleDescriptor {
                detail: format!(
                    "descriptor {} resolved to a {} parser",
                    descriptor.language,
                    parser.language_name()
                ),
            });
        }
        Ok(parser)
    }
}

impl Default for TreeSitterExtractor {
    fn default() -> Self {
        Self::new()
    }
}

pub(crate) fn seal_extraction(
    bound: &BoundCodeFileV1,
    descriptor: &LanguageDescriptorV1,
    mut artifact: ExtractionArtifactV1,
    parsed_len: usize,
    operation: &ResidentMemoryOperationV1,
    control: &dyn CodeIndexExecutionControlV1,
) -> Result<ExtractedCodeFileV1, CodeIndexProductionErrorV1> {
    let _span = tracedecay_domain::telemetry::span("code_index.extract.seal");
    let file = bound.validated_file();
    checkpoint(control)?;
    if file
        .source_bytes
        .get(..parsed_len)
        .is_none_or(|bytes| std::str::from_utf8(bytes).is_err())
    {
        return Err(CodeIndexProductionErrorV1::Extraction(
            ExtractionFailureV1::ParseFailed {
                detail: "retained parse prefix is not an admitted UTF-8 boundary".to_owned(),
            },
        ));
    }
    let source_was_capped = parsed_len < file.source_bytes.len();
    if fit_file_budget(&mut artifact, operation, control)? {
        artifact
            .result
            .errors
            .insert(0, "extracted facts exceed the per-file budget".to_owned());
    }
    if source_was_capped && let Some(evidence) = &mut artifact.schema_evidence {
        evidence.mark_partial(SchemaEvidenceIssueV1::SourceTruncated);
    }
    artifact.result.sanitize();
    checkpoint(control)?;

    let result = &artifact.result;

    let parse_outcome = match (source_was_capped, result.errors.first()) {
        (_, Some(reason)) if parsed_len == 0 => ParseOutcomeV1::NotRead {
            reason: reason.clone(),
        },
        (false, None) => ParseOutcomeV1::Complete,
        (true, None) => ParseOutcomeV1::Partial {
            reason: format!(
                "source byte cap {MAX_EXTRACTION_SOURCE_BYTES} reached; remaining bytes unsupported"
            ),
        },
        (was_capped, Some(first)) => {
            let first: String = first.chars().take(200).collect();
            let cap_reason = if was_capped {
                format!(
                    "; source byte cap {MAX_EXTRACTION_SOURCE_BYTES} reached; remaining bytes unsupported"
                )
            } else {
                String::new()
            };
            ParseOutcomeV1::Partial {
                reason: format!(
                    "{} extraction error(s); first: {first}{cap_reason}",
                    result.errors.len()
                ),
            }
        }
    };

    let file_len = file.source_bytes.len() as u64;
    let parsed_ranges = if parsed_len > 0 {
        vec![SourceSpan {
            start_byte: 0,
            end_byte: parsed_len as u64,
        }]
    } else {
        Vec::new()
    };
    let unsupported_ranges = if (parsed_len as u64) < file_len {
        vec![SourceSpan {
            start_byte: parsed_len as u64,
            end_byte: file_len,
        }]
    } else {
        Vec::new()
    };
    let coverage = ExtractionCoverageV1 {
        parsed_bytes: parsed_len as u64,
        error_bytes: 0,
        unsupported_bytes: file_len - parsed_len as u64,
        symbols_extracted: result.nodes.len() as u64,
        relations_extracted: result.edges.len() as u64,
        ambiguity_count: result.unresolved_refs.len() as u64,
    };
    let (rows_digest, parser_import_rows_digest) = seal::digests(
        &file.file.logical_path,
        descriptor,
        &artifact,
        operation,
        control,
    )?;

    Ok(ExtractedCodeFileV1 {
        authority: bound.authority().clone(),
        batch: ExtractionBatchV1 {
            generation_id: file.generation_id.clone(),
            file_occurrence_id: file.file.file_occurrence_id.clone(),
            language: descriptor.language.clone(),
            descriptor_revision: descriptor.descriptor_revision.clone(),
            grammar_revision: descriptor.grammar_revision.clone(),
            extractor_revision: descriptor.extractor_revision.clone(),
            content_digest: file.file.content_digest.clone(),
            parse_outcome,
            parsed_ranges,
            error_ranges: Vec::new(),
            unsupported_ranges,
            coverage,
            parser_import_rows_digest,
            rows_digest,
        },
        parse_artifact: artifact,
    })
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;
    use std::num::NonZeroU64;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;
    use tracedecay_code_extraction::{CallableArityV1, ExtractedCallableArityV1};
    use tracedecay_domain::{
        CodeGenerationId, CodeSnapshotFileV1, CodeSnapshotV1, Edge, EdgeKind, FileOccurrenceId,
        ProjectId, RepositoryId, SnapshotFileDispositionV1, UtcMicros, ValidatedCodeFileV1,
        WorktreeId,
    };

    use super::fixture::ExtractionFixture;
    use crate::intake::{CodeIndexIntake, SnapshotCodeIntake};
    use crate::languages::{LanguageRegistry, StaticLanguageRegistry};
    use crate::production::{CodeIndexInterruptionV1, UninterruptibleCodeIndexControlV1};
    use tracedecay_process_resources::resident_memory::ProcessResidentMemoryV1;

    fn ledger(limit: u64) -> Arc<ProcessResidentMemoryV1> {
        Arc::new(ProcessResidentMemoryV1::new(
            NonZeroU64::new(limit).unwrap(),
        ))
    }

    fn fit_unbounded(artifact: &mut ExtractionArtifactV1) -> bool {
        let ledger = ledger(1 << 30);
        let cut = fit_file_budget(
            artifact,
            &ledger.begin_operation(),
            &UninterruptibleCodeIndexControlV1,
        )
        .unwrap();
        assert_eq!(ledger.snapshot().used_bytes, 0);
        cut
    }

    fn oversized_artifact() -> ExtractionArtifactV1 {
        let source = (0..6000)
            .map(|i| format!("export function caller{i}() {{ first{i}(); second{i}(); }}\n"))
            .collect::<String>();
        tracedecay_code_extraction::LanguageRegistry::new()
            .extractor_for_file("a.ts")
            .expect("TypeScript")
            .extract_artifact("a.ts", &source)
    }

    #[test]
    fn an_oversized_file_is_admitted_before_its_facts_are_selected() {
        struct StopAfter(AtomicUsize);

        impl CodeIndexExecutionControlV1 for StopAfter {
            fn is_cancelled(&self) -> bool {
                self.0
                    .try_update(Ordering::Relaxed, Ordering::Relaxed, |n| n.checked_sub(1))
                    .is_err()
            }

            fn is_deadline_exceeded(&self) -> bool {
                false
            }
        }

        let mut artifact = oversized_artifact();
        let nodes = artifact.result.nodes.len();
        let calls = artifact.result.unresolved_refs.len();
        let small = ledger(64 * 1024);
        assert!(matches!(
            fit_file_budget(
                &mut artifact,
                &small.begin_operation(),
                &UninterruptibleCodeIndexControlV1,
            ),
            Err(CodeIndexProductionErrorV1::ResidentMemoryRefused(_))
        ));
        assert_eq!(small.snapshot().used_bytes, 0);

        // The first poll precedes Blood. Later ones land in its scans and sorts.
        let ledger = ledger(1 << 30);
        for polls in [0, 1, 2, 9, 20] {
            assert!(matches!(
                fit_file_budget(
                    &mut artifact,
                    &ledger.begin_operation(),
                    &StopAfter(AtomicUsize::new(polls)),
                ),
                Err(CodeIndexProductionErrorV1::Interrupted(
                    CodeIndexInterruptionV1::Cancelled
                ))
            ));
            assert_eq!(ledger.snapshot().used_bytes, 0);
            assert_eq!(artifact.result.nodes.len(), nodes);
            assert_eq!(artifact.result.unresolved_refs.len(), calls);
        }
        assert!(fit_unbounded(&mut artifact));
        assert!(artifact.result.unresolved_refs.len() < calls);
    }

    #[test]
    fn a_file_over_its_facts_budget_keeps_a_consistent_prefix() {
        let parsers = tracedecay_code_extraction::LanguageRegistry::new();
        let parser = parsers.extractor_for_file("a.ts").expect("TypeScript");
        let mut artifact = oversized_artifact();
        let whole = artifact.clone();
        assert!(fit_unbounded(&mut artifact));

        let result = &artifact.result;
        let ids = result
            .nodes
            .iter()
            .map(|node| &node.id)
            .collect::<HashSet<_>>();
        assert!(
            result
                .edges
                .iter()
                .all(|edge| { ids.contains(&edge.source) && ids.contains(&edge.target) })
        );
        assert!(
            result
                .unresolved_refs
                .iter()
                .all(|row| ids.contains(&row.from_node_id))
        );
        // Every declaration fits here, so only calls near the end are cut.
        assert_eq!(result.nodes.len(), whole.result.nodes.len());
        let last = result.unresolved_refs.iter().map(|row| row.line).max();
        assert!(last.is_some_and(|line| line > 100 && line < 5999));
        assert!(result.unresolved_refs.len() < whole.result.unresolved_refs.len());

        let mut small = parser.extract_artifact("a.ts", "export function one() { two(); }");
        let before = small.clone();
        assert!(!fit_unbounded(&mut small));
        assert_eq!(small.result.nodes.len(), before.result.nodes.len());
        assert_eq!(
            small.result.unresolved_refs.len(),
            before.result.unresolved_refs.len()
        );
    }

    #[test]
    fn budget_keeps_every_occurrence_of_a_selected_declaration_id() {
        let parsers = tracedecay_code_extraction::LanguageRegistry::new();
        let parser = parsers.extractor_for_file("a.ts").expect("TypeScript");
        let mut artifact = parser.extract_artifact("a.ts", "export function one() { two(); }");
        let first = artifact
            .result
            .nodes
            .iter()
            .find(|n| n.name == "one")
            .unwrap()
            .clone();
        let mut duplicate = first.clone();
        duplicate.start_line = 3;
        let mut oversized = first.clone();
        oversized.id = "oversized".into();
        oversized.start_line = 2;
        oversized.signature = Some("a".repeat(4 * 1024 * 1024));
        artifact.callable_arities = [&first, &oversized]
            .map(|node| ExtractedCallableArityV1 {
                node_id: node.id.clone(),
                arity: CallableArityV1 {
                    parameters: 0,
                    variadic: false,
                },
            })
            .into();
        artifact.result.nodes = vec![oversized, duplicate, first.clone()];
        artifact.result.edges = vec![Edge {
            source: first.id.clone(),
            target: first.id.clone(),
            kind: EdgeKind::Contains,
            line: None,
        }];

        assert!(fit_unbounded(&mut artifact));
        assert_eq!(artifact.result.nodes.len(), 2);
        assert!(artifact.result.nodes.iter().all(|node| node.id == first.id));
        assert_eq!(artifact.result.edges.len(), 1);
        assert_eq!(artifact.callable_arities.len(), 1);
        assert_eq!(artifact.callable_arities[0].node_id, first.id);
    }

    struct AlwaysCancelled;

    impl CodeIndexExecutionControlV1 for AlwaysCancelled {
        fn is_cancelled(&self) -> bool {
            true
        }

        fn is_deadline_exceeded(&self) -> bool {
            false
        }
    }

    fn validated_file(path: &str, bytes: &[u8]) -> BoundCodeFileV1 {
        validated_file_in_worktree(path, bytes, None)
    }

    fn validated_file_in_worktree(
        path: &str,
        bytes: &[u8],
        worktree: Option<WorktreeId>,
    ) -> BoundCodeFileV1 {
        let file = CodeSnapshotFileV1 {
            file_occurrence_id: FileOccurrenceId::new("file.fixture").expect("valid id"),
            logical_path: path.to_owned(),
            language: Some(tracedecay_domain::LanguageId::new("rust").expect("valid id")),
            content_digest: crate::chunks::content_digest(bytes),
            disposition: SnapshotFileDispositionV1::Present,
        };
        let intake = SnapshotCodeIntake::new(
            StaticLanguageRegistry::try_new().unwrap(),
            UtcMicros(1_000_000),
        );
        let capability = intake
            .admit(CodeSnapshotV1 {
                repository: RepositoryId::new("repo.fixture").expect("valid id"),
                worktree,
                reference: None,
                source_revision: None,
                content_identity: crate::chunks::content_digest(bytes),
                captured_at: UtcMicros(1_000_000),
                files: vec![file.clone()],
                omitted_sources: Vec::new(),
            })
            .expect("snapshot capability");
        intake
            .bind_file(
                &capability,
                &ProjectId::new("project.fixture").expect("valid project"),
                ValidatedCodeFileV1 {
                    generation_id: CodeGenerationId::new("generation.fixture").expect("valid id"),
                    file,
                    snapshot_digest: capability.snapshot().intake_digest.clone(),
                    source_bytes: bytes.to_vec(),
                },
            )
            .expect("bound file")
    }

    fn rust_descriptor() -> LanguageDescriptorV1 {
        StaticLanguageRegistry::try_new()
            .unwrap()
            .descriptor(&tracedecay_domain::LanguageId::new("rust").expect("valid id"))
            .expect("rust descriptor")
            .clone()
    }

    const RUST_SOURCE: &str = "use std::collections::HashMap;\n\n/// Doc.\npub fn alpha(x: u32) -> u32 {\n    x + 1\n}\n\nfn beta() {\n    let _ = alpha(1);\n}\n";

    #[test]
    fn identical_input_produces_identical_rows_digests() {
        let extractor = ExtractionFixture::new().unwrap();
        let file = validated_file("src/lib.rs", RUST_SOURCE.as_bytes());
        let first = extractor
            .parse(
                &file,
                &rust_descriptor(),
                &UninterruptibleCodeIndexControlV1,
            )
            .expect("first extraction");
        let second = extractor
            .parse(
                &file,
                &rust_descriptor(),
                &UninterruptibleCodeIndexControlV1,
            )
            .expect("second extraction");
        // Operational timestamps differ between runs; the canonical digest
        // must not.
        assert_eq!(first.batch().rows_digest, second.batch().rows_digest);
        assert_eq!(first.batch(), second.batch());
    }

    #[test]
    fn canonical_rows_digest_matches_pinned_identity() {
        let extractor = ExtractionFixture::new().unwrap();
        let file = validated_file("src/lib.rs", RUST_SOURCE.as_bytes());
        let descriptor = rust_descriptor();
        let extraction = extractor
            .parse(&file, &descriptor, &UninterruptibleCodeIndexControlV1)
            .expect("extraction succeeds");

        // extractor.rust.v8 records restricted `pub` re-export scope as a
        // typed value and no longer fabricates receiver types for method
        // initializers. v11 drops the bare method name of a dotted call and types
        // `self` from the enclosing impl or trait; v12 binds a receiver typed
        // by a type parameter with one trait bound to `Trait::method`; v13
        // retains parser-positioned receiver-call evidence; v14 extracts
        // item-list macro bodies and binds `#[cfg]` variants; v15 qualifies
        // calls through block-scoped `use` declarations; v16 qualifies calls
        // through inline-module and glob `use` declarations; v17 gives
        // `const`/`static` initializers their calls; v18 binds calls inside
        // macro arguments and in-file `self::`/`super::`/`crate::` paths; v19
        // spells `Self::f` calls by the enclosing type; v20 retains associated
        // owner uses and parser-positioned generic call paths; v21 rejects
        // non-callable struct targets; v22 bounds call names and parser work.
        // The revision is part of the batch identity, so the pinned digest
        // moves with it.
        assert_eq!(descriptor.extractor_revision.as_str(), "extractor.rust.v24");
        assert_eq!(
            extraction.batch().rows_digest.as_str(),
            "sha256:ab260cde2ace0baf500674a04059d9ad769fb71223e50162e048d8623e5e8a26"
        );
    }

    #[test]
    fn cancellation_is_checked_at_deterministic_boundaries() {
        let parser = TreeSitterExtractor::new();
        let file = validated_file("src/lib.rs", RUST_SOURCE.as_bytes());
        let descriptor = rust_descriptor();
        let artifact = parser
            .resolve_parser(&file, &descriptor)
            .unwrap()
            .extract_artifact("src/lib.rs", RUST_SOURCE);
        let ledger = Arc::new(ProcessResidentMemoryV1::new(NonZeroU64::MIN));
        assert!(matches!(
            seal::digests(
                "src/lib.rs",
                &descriptor,
                &artifact,
                &ledger.begin_operation(),
                &AlwaysCancelled,
            ),
            Err(CodeIndexProductionErrorV1::Interrupted(
                CodeIndexInterruptionV1::Cancelled
            ))
        ));
        assert_eq!(ledger.snapshot().used_bytes, 0);
    }

    #[test]
    fn interrupted_seal_discards_the_batch_and_releases_workspace_for_retry() {
        struct StopDuringSeal<'a> {
            ledger: &'a ProcessResidentMemoryV1,
            active: AtomicUsize,
        }

        impl CodeIndexExecutionControlV1 for StopDuringSeal<'_> {
            fn is_cancelled(&self) -> bool {
                self.ledger.snapshot().used_bytes != 0
                    && self.active.fetch_add(1, Ordering::Relaxed) > 0
            }

            fn is_deadline_exceeded(&self) -> bool {
                false
            }
        }

        let source = (0..800)
            .map(|i| format!("pub fn item{i}() {{}}\n"))
            .collect::<String>();
        let file = validated_file("src/lib.rs", source.as_bytes());
        let descriptor = rust_descriptor();
        let parser = TreeSitterExtractor::new();
        let artifact = parser
            .resolve_parser(&file, &descriptor)
            .unwrap()
            .extract_artifact("src/lib.rs", &source);
        let ledger = Arc::new(ProcessResidentMemoryV1::new(
            NonZeroU64::new(16 * 1024 * 1024).unwrap(),
        ));
        let operation = ledger.begin_operation();
        let control = StopDuringSeal {
            ledger: &ledger,
            active: AtomicUsize::new(0),
        };
        let run = |control: &dyn CodeIndexExecutionControlV1| {
            seal_extraction(
                &file,
                &descriptor,
                artifact.clone(),
                source.len(),
                &operation,
                control,
            )
        };
        assert!(matches!(
            run(&control),
            Err(CodeIndexProductionErrorV1::Interrupted(
                CodeIndexInterruptionV1::Cancelled
            ))
        ));
        assert_eq!(ledger.snapshot().used_bytes, 0);
        let retry = run(&UninterruptibleCodeIndexControlV1).unwrap();
        assert!(retry.batch().coverage.symbols_extracted >= 800);
        assert_eq!(ledger.snapshot().used_bytes, 0);
    }

    #[test]
    fn seal_admission_counts_escaped_docstrings_outside_the_facts_allowance() {
        let file = validated_file("src/lib.rs", RUST_SOURCE.as_bytes());
        let descriptor = rust_descriptor();
        let parser = TreeSitterExtractor::new();
        let mut artifact = parser
            .resolve_parser(&file, &descriptor)
            .unwrap()
            .extract_artifact("src/lib.rs", RUST_SOURCE);
        let ledger = Arc::new(ProcessResidentMemoryV1::new(
            NonZeroU64::new(256 * 1024).unwrap(),
        ));
        let operation = ledger.begin_operation();
        let seal = |artifact: &ExtractionArtifactV1| {
            seal::digests(
                "src/lib.rs",
                &descriptor,
                artifact,
                &operation,
                &UninterruptibleCodeIndexControlV1,
            )
        };
        seal(&artifact).unwrap();
        assert_eq!(ledger.snapshot().used_bytes, 0);
        artifact.result.nodes[0].docstring = Some("\0".repeat(64 * 1024));
        assert!(matches!(
            seal(&artifact),
            Err(CodeIndexProductionErrorV1::ResidentMemoryRefused(_))
        ));
        assert_eq!(ledger.snapshot().used_bytes, 0);
    }

    #[test]
    fn unresolved_grammar_and_language_mismatch_are_typed_failures() {
        let extractor = TreeSitterExtractor::new();
        let descriptor = rust_descriptor();

        let mut unavailable = descriptor.clone();
        unavailable.extensions = vec!["unknownext".to_owned()];
        let unknown_extension = validated_file("src/data.unknownext", b"nothing");
        assert!(matches!(
            extractor.resolve_parser(&unknown_extension, &unavailable),
            Err(ExtractionFailureV1::GrammarUnavailable {
                language
            }) if language == descriptor.language
        ));

        let python = StaticLanguageRegistry::try_new()
            .unwrap()
            .descriptor(&tracedecay_domain::LanguageId::new("python").expect("valid id"))
            .expect("python descriptor")
            .clone();
        let file = validated_file("src/lib.rs", RUST_SOURCE.as_bytes());
        assert!(matches!(
            extractor.resolve_parser(&file, &python),
            Err(ExtractionFailureV1::IncompatibleDescriptor { .. })
        ));
    }
}
