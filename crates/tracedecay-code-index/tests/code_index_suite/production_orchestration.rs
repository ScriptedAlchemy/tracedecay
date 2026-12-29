use std::{
    collections::{BTreeMap, BTreeSet},
    sync::Arc,
    sync::atomic::{AtomicUsize, Ordering},
    time::Duration,
};
use tracedecay_process_resources::resident_memory::{
    ProcessResidentMemoryV1, detected_process_resident_memory_limit_v1,
};

use sha2::{Digest, Sha256};
use tracedecay_code_extraction::incremental::ParseLimits;
use tracedecay_code_index::{
    chunks::content_digest,
    lineage::{LineageKindV1, LineageMethodV1},
    production::{
        CodeIndexBuildRequestV1, CodeIndexCapturedFileV1, CodeIndexExecutionControlV1,
        CodeIndexInterruptionV1, CodeIndexProductionConfigV1, CodeIndexProductionErrorV1,
        CodeIndexProductionOwnerV1, CodeIndexPublishedGenerationV1,
        CodeIndexRepositoryParseIdentityV1,
    },
    provider::GenerationTestAttributionJoinReadPort,
    retained_parse::{RetainedParsePoolLimits, SharedRetainedParsePool},
};
use tracedecay_domain::{
    ChunkerRevision, CodeSearchChunkGrainV1, CodeSnapshotFileV1, CodeSnapshotV1, CommitId,
    EdgeAuthorityV1, FileOccurrenceId, LanguageId, ManifestDigest, ProjectId, ProjectionKeyV1,
    ProjectionKindV1, ProviderEvaluationStateV1, RefId, RelationEdgeKindV1, RepositoryDirtyStateV1,
    RepositoryId, SnapshotFileDispositionV1, SymbolOccurrenceId, TestAttributionEvidenceClassV1,
    TreeId, UtcMicros, WorktreeId,
};

use crate::support::{RUST_SOURCE, id};
mod attribution_equivalence;
mod parallel_equivalence;
pub(super) struct ActiveControl;

impl CodeIndexExecutionControlV1 for ActiveControl {
    fn is_cancelled(&self) -> bool {
        false
    }

    fn is_deadline_exceeded(&self) -> bool {
        false
    }
}

struct CancelledControl;

impl CodeIndexExecutionControlV1 for CancelledControl {
    fn is_cancelled(&self) -> bool {
        true
    }

    fn is_deadline_exceeded(&self) -> bool {
        false
    }
}

struct ExpiredControl;

impl CodeIndexExecutionControlV1 for ExpiredControl {
    fn is_cancelled(&self) -> bool {
        false
    }

    fn is_deadline_exceeded(&self) -> bool {
        true
    }
}

pub(super) fn config() -> CodeIndexProductionConfigV1 {
    CodeIndexProductionConfigV1 {
        include_submodules: false,
        project_id: id::<ProjectId>("project.production"),
        repository: id::<RepositoryId>("repository.production"),
        chunker_revision: id::<ChunkerRevision>("chunker.v2"),
        max_snapshot_age_micros: None,
    }
}

pub(super) fn applying_owner() -> CodeIndexProductionOwnerV1 {
    CodeIndexProductionOwnerV1::new(config()).expect("production owner")
}

fn projection_key() -> ProjectionKeyV1 {
    ProjectionKeyV1 {
        kind: ProjectionKindV1::Lexical,
        schema_revision: "lexical.v1".to_owned(),
        profile_digest: id::<ManifestDigest>(&format!("sha256:{}", "e".repeat(64))),
    }
}

fn request(file_occurrence: &str, sealed_at: i64) -> CodeIndexBuildRequestV1 {
    request_at_path(file_occurrence, "src/lib.rs", sealed_at)
}

fn request_in_scope(
    file_occurrence: &str,
    sealed_at: i64,
    reference: &str,
    worktree: Option<&str>,
    source_revision: &str,
) -> CodeIndexBuildRequestV1 {
    let mut request = request(file_occurrence, sealed_at);
    request.snapshot.reference = Some(id::<RefId>(reference));
    request.snapshot.worktree = worktree.map(id::<WorktreeId>);
    request.snapshot.source_revision = Some(id::<CommitId>(source_revision));
    request.repository_parse_identity = CodeIndexRepositoryParseIdentityV1 {
        include_submodules: false,
        tree: Some(id::<TreeId>(&format!("tree.{source_revision}"))),
        dirty: RepositoryDirtyStateV1::Dirty,
    };
    request
}

fn request_at_path(
    file_occurrence: &str,
    logical_path: &str,
    sealed_at: i64,
) -> CodeIndexBuildRequestV1 {
    let source = RUST_SOURCE.as_bytes();
    let file = CodeSnapshotFileV1 {
        file_occurrence_id: id::<FileOccurrenceId>(file_occurrence),
        logical_path: logical_path.to_owned(),
        language: Some(id::<LanguageId>("rust")),
        content_digest: content_digest(source),
        disposition: SnapshotFileDispositionV1::Present,
    };
    let snapshot = CodeSnapshotV1 {
        repository: id::<RepositoryId>("repository.production"),
        worktree: None,
        reference: None,
        source_revision: None,
        content_identity: content_digest(source),
        captured_at: UtcMicros(1_000_000),
        files: vec![file.clone()],
        omitted_sources: Vec::new(),
    };

    CodeIndexBuildRequestV1 {
        resident_memory: std::sync::Arc::new(ProcessResidentMemoryV1::new(
            detected_process_resident_memory_limit_v1(),
        )),
        snapshot,
        captured_files: vec![CodeIndexCapturedFileV1 {
            file_occurrence_id: file.file_occurrence_id,
            source_bytes: Arc::from(source),
        }],
        changed_files: BTreeSet::new(),
        invalidations: BTreeSet::new(),
        ignored_source_admissions: Vec::new(),
        repository_parse_identity: CodeIndexRepositoryParseIdentityV1 {
            include_submodules: false,
            tree: None,
            dirty: RepositoryDirtyStateV1::Dirty,
        },
        sealed_at: UtcMicros(sealed_at),
        target_projection_key: projection_key(),
    }
}

pub(super) fn request_with_source(
    file_occurrence: &str,
    sealed_at: i64,
    source_revision: &str,
    tree: &str,
    source: &str,
) -> CodeIndexBuildRequestV1 {
    let mut request = request_in_scope(
        file_occurrence,
        sealed_at,
        "refs/heads/feature",
        Some("worktree.feature"),
        source_revision,
    );
    let bytes = source.as_bytes().to_vec();
    request.snapshot.files[0].content_digest = content_digest(&bytes);
    request.snapshot.content_identity = content_digest(&bytes);
    request.captured_files[0].source_bytes = bytes.into();
    request.repository_parse_identity.tree = Some(id::<TreeId>(tree));
    request.changed_files.insert("src/lib.rs".to_owned());
    request
}

pub(super) fn add_present_typescript_file(
    request: &mut CodeIndexBuildRequestV1,
    occurrence: &str,
    logical_path: &str,
    source: &str,
) {
    let bytes = source.as_bytes().to_vec();
    let file_occurrence_id = id::<FileOccurrenceId>(occurrence);
    request.snapshot.files.push(CodeSnapshotFileV1 {
        file_occurrence_id: file_occurrence_id.clone(),
        logical_path: logical_path.to_owned(),
        language: Some(id::<LanguageId>("typescript")),
        content_digest: content_digest(&bytes),
        disposition: SnapshotFileDispositionV1::Present,
    });
    request.captured_files.push(CodeIndexCapturedFileV1 {
        file_occurrence_id,
        source_bytes: Arc::from(bytes),
    });
    request.changed_files.insert(logical_path.to_owned());
}

#[test]
fn cross_file_edges_require_path_binding_evidence() {
    let sources = [
        (
            "file.binding.feedback-consumer",
            "crates/consumer/src/lib.rs",
            "rust",
            "use tracedecay_contracts::feedback::{CanonicalAffectedTestsProjectionV1, CanonicalFeedbackImpactProjectionV1};\npub fn project(tests: CanonicalAffectedTestsProjectionV1, impact: CanonicalFeedbackImpactProjectionV1) { let _ = (tests, impact); }\n",
        ),
        (
            "file.binding.other-read",
            "crates/other/src/read.rs",
            "rust",
            "pub struct CanonicalAffectedTestsProjectionV1;\n",
        ),
        (
            "file.binding.feedback-mod",
            "crates/tracedecay-contracts/src/feedback/mod.rs",
            "rust",
            "mod read;\npub use read::{CanonicalAffectedTestsProjectionV1, CanonicalFeedbackImpactProjectionV1};\n",
        ),
        (
            "file.binding.feedback-read",
            "crates/tracedecay-contracts/src/feedback/read.rs",
            "rust",
            "pub struct CanonicalAffectedTestsProjectionV1;\npub struct CanonicalFeedbackImpactProjectionV1;\n",
        ),
        (
            "file.binding.contracts-lib",
            "crates/tracedecay-contracts/src/lib.rs",
            "rust",
            "pub mod feedback;\n",
        ),
        (
            "file.binding.model",
            "dashboard/model.tsx",
            "typescript",
            "import { imported } from './target.js';\nexport function str(value: unknown): string { return String(value); }\nexport function local(): string { imported(); return str('x'); }\nexport function shadowed(imported: () => void): void { imported(); }\nexport function locallyShadowed(): void { const imported = () => {}; imported(); }\nexport function arrowShadowed(): void { const run = imported => imported(); run(() => {}); }\nexport function varShadowed(): void { if (true) { var imported = () => {}; } imported(); }\nexport function nestedCapture(): () => void { const imported = () => {}; function inner(): void { imported(); } return inner; }\n",
        ),
        (
            "file.binding.ts-target",
            "dashboard/target.ts",
            "typescript",
            "export function imported() {}\n",
        ),
        (
            "file.binding.caller",
            "src/caller.rs",
            "rust",
            "use crate::target::helper;\npub fn caller(value: &str) { let _ = value; helper(); let _ = crate::target::real(); }\npub fn shadowed(helper: fn()) { helper(); }\npub fn locally_shadowed() { let helper: fn() = || {}; helper(); }\n",
        ),
        (
            "file.binding.target",
            "src/target.rs",
            "rust",
            "pub fn helper() {}\npub fn real() {}\n",
        ),
    ];
    let mut request = request("file.binding.seed", 1_100_000);
    request.snapshot.files.clear();
    request.captured_files.clear();
    let mut identity = Sha256::new();
    for (occurrence, path, language, source) in sources {
        identity.update(path.as_bytes());
        identity.update([0]);
        identity.update(source.as_bytes());
        let file_occurrence_id = id::<FileOccurrenceId>(occurrence);
        request.snapshot.files.push(CodeSnapshotFileV1 {
            file_occurrence_id: file_occurrence_id.clone(),
            logical_path: path.to_owned(),
            language: Some(id::<LanguageId>(language)),
            content_digest: content_digest(source.as_bytes()),
            disposition: SnapshotFileDispositionV1::Present,
        });
        request.captured_files.push(CodeIndexCapturedFileV1 {
            file_occurrence_id,
            source_bytes: Arc::from(source.as_bytes()),
        });
    }
    request.snapshot.content_identity = content_digest(&identity.finalize());

    let generation = applying_owner()
        .build(request, None, &ActiveControl)
        .expect("generation publishes");

    let occurrence = |qualified_name: &str| {
        generation
            .symbols()
            .symbols
            .iter()
            .find(|symbol| symbol.qualified_name == qualified_name)
            .unwrap_or_else(|| panic!("missing {qualified_name}"))
            .occurrence
            .clone()
    };
    let caller = occurrence("src/caller.rs::caller");
    let helper = occurrence("src/target.rs::helper");
    let real = occurrence("src/target.rs::real");
    let imported = occurrence("dashboard/target.ts::imported");
    let str_helper = occurrence("dashboard/model.tsx::str");
    let local = occurrence("dashboard/model.tsx::local");
    let ts_shadowed = occurrence("dashboard/model.tsx::shadowed");
    let ts_locally_shadowed = occurrence("dashboard/model.tsx::locallyShadowed");
    let ts_arrow_shadowed = occurrence("dashboard/model.tsx::arrowShadowed");
    let ts_var_shadowed = occurrence("dashboard/model.tsx::varShadowed");
    let rust_shadowed = occurrence("src/caller.rs::shadowed");
    let rust_locally_shadowed = occurrence("src/caller.rs::locally_shadowed");
    let affected_tests = occurrence(
        "crates/tracedecay-contracts/src/feedback/read.rs::CanonicalAffectedTestsProjectionV1",
    );
    let feedback_impact = occurrence(
        "crates/tracedecay-contracts/src/feedback/read.rs::CanonicalFeedbackImpactProjectionV1",
    );
    let incoming = |target: &SymbolOccurrenceId| {
        generation
            .edges()
            .iter()
            .filter(|edge| &edge.to_occurrence == target)
            .count()
    };
    let incoming_sites = |target: &SymbolOccurrenceId| {
        let mut sites = generation
            .edges()
            .iter()
            .filter(|edge| &edge.to_occurrence == target)
            .map(|edge| (edge.from_occurrence.clone(), edge.kind))
            .collect::<Vec<_>>();
        sites.sort();
        sites
    };
    let mut reexport_and_type_sites = vec![
        (
            occurrence("crates/tracedecay-contracts/src/feedback/mod.rs::read"),
            RelationEdgeKindV1::Uses,
        ),
        (
            occurrence("crates/consumer/src/lib.rs::project"),
            RelationEdgeKindV1::TypeOf,
        ),
    ];
    reexport_and_type_sites.sort();

    assert_eq!(incoming(&str_helper), 1, "only the same-file call is real");
    assert_eq!(
        incoming(&helper),
        1,
        "the explicit Rust import remains bound"
    );
    assert_eq!(incoming(&real), 1, "the qualified Rust path remains bound");
    assert_eq!(
        incoming_sites(&affected_tests),
        reexport_and_type_sites,
        "the grouped re-export and dependent parameter type retain their exact owners",
    );
    assert_eq!(
        incoming_sites(&feedback_impact),
        reexport_and_type_sites,
        "both grouped bindings preserve the same import and type evidence",
    );
    assert_eq!(
        incoming(&occurrence(
            "crates/other/src/read.rs::CanonicalAffectedTestsProjectionV1"
        )),
        0,
        "a same-named struct off the re-export path stays unbound",
    );
    assert_eq!(
        incoming(&imported),
        1,
        "only the unshadowed imported call remains bound"
    );
    assert!(generation.edges().iter().any(|edge| {
        edge.from_occurrence == local
            && edge.to_occurrence == str_helper
            && edge.kind == RelationEdgeKindV1::Calls
            && edge.authority == EdgeAuthorityV1::SyntaxExact
    }));
    assert!(generation.edges().iter().any(|edge| {
        edge.from_occurrence == caller
            && edge.to_occurrence == helper
            && edge.kind == RelationEdgeKindV1::Calls
            && edge.authority == EdgeAuthorityV1::NameResolved
    }));
    assert!(generation.edges().iter().any(|edge| {
        edge.from_occurrence == caller
            && edge.to_occurrence == real
            && edge.kind == RelationEdgeKindV1::Calls
            && edge.authority == EdgeAuthorityV1::NameResolved
    }));
    assert!(generation.edges().iter().any(|edge| {
        edge.from_occurrence == local
            && edge.to_occurrence == imported
            && edge.kind == RelationEdgeKindV1::Calls
            && edge.authority == EdgeAuthorityV1::NameResolved
    }));
    assert!(
        !generation
            .edges()
            .iter()
            .any(|edge| { edge.from_occurrence == ts_shadowed && edge.to_occurrence == imported })
    );
    assert!(
        !generation
            .edges()
            .iter()
            .any(|edge| { edge.from_occurrence == rust_shadowed && edge.to_occurrence == helper })
    );
    assert!(!generation.edges().iter().any(|edge| {
        edge.from_occurrence == ts_locally_shadowed && edge.to_occurrence == imported
    }));
    assert!(!generation.edges().iter().any(|edge| {
        edge.from_occurrence == ts_arrow_shadowed && edge.to_occurrence == imported
    }));
    assert!(
        !generation.edges().iter().any(|edge| {
            edge.from_occurrence == ts_var_shadowed && edge.to_occurrence == imported
        })
    );
    assert!(!generation.edges().iter().any(|edge| {
        edge.from_occurrence == rust_locally_shadowed && edge.to_occurrence == helper
    }));
}

/// A full build retains no parse tree; an increment retains the files it
/// re-extracts, and the next increment editing one of them reparses only the
/// changed region. The fillers keep each one-file edit an increment over its
/// sealed parent rather than a cold rebuild.
#[test]
fn production_increment_reuses_retained_tree_and_reports_bounded_parse_work() {
    let owner = CodeIndexProductionOwnerV1::new(config()).expect("production owner");
    let build = |prior: Option<&CodeIndexPublishedGenerationV1>,
                 owner: &CodeIndexProductionOwnerV1,
                 ordinal: i64,
                 edited: u32| {
        let occurrence = format!("file.retained.{ordinal}");
        let source = format!("fn unchanged() -> u32 {{ 1 }}\nfn edited() -> u32 {{ {edited} }}\n");
        let mut sources = SPARSE_FILLERS.to_vec();
        sources.push((&occurrence, "src/lib.rs", &source));
        sources.sort_by_key(|&(_, path, _)| path);
        owner
            .build(
                rust_request(
                    &sources,
                    BTreeSet::from(["src/lib.rs".to_owned()]),
                    1_000_000 + ordinal * 100_000,
                ),
                prior,
                &ActiveControl,
            )
            .expect("generation")
    };
    let fillers = SPARSE_FILLERS.len() as u64;
    let first = build(None, &owner, 1, 2);
    let cold = owner.retained_parse_stats();
    assert_eq!(cold.initial_parses, fillers + 1);
    assert_eq!(cold.full_extractions, fillers + 1);
    assert_eq!(cold.retained_documents, 0);

    let second = build(Some(&first), &owner, 2, 20);
    let first_increment = owner.retained_parse_stats();
    assert_eq!(first_increment.initial_parses, fillers + 2);
    assert_eq!(first_increment.incremental_parses, 0);
    assert_eq!(first_increment.full_extractions, fillers + 2);
    assert_eq!(first_increment.retained_documents, 1);

    build(Some(&second), &owner, 3, 200);
    let stats = owner.retained_parse_stats();
    assert_eq!(stats.initial_parses, fillers + 2);
    assert_eq!(stats.incremental_parses, 1);
    assert_eq!(stats.full_extractions, fillers + 2);
    assert_eq!(stats.incremental_extractions, 1);
    assert_eq!(stats.reset_extractions, 0);
    assert_eq!(stats.retained_documents, 1);
    assert!(stats.changed_bytes - first_increment.changed_bytes < 60);
    assert!(stats.visited_top_level_nodes - first_increment.visited_top_level_nodes <= 3);
    assert!(stats.extracted_bytes - first_increment.extracted_bytes < 120);
}

#[test]
fn unchanged_increment_shares_chunks_and_survives_interruption() {
    let owner = applying_owner();
    let first = owner
        .build(request("file.carry.1", 1_100_000), None, &ActiveControl)
        .unwrap();
    let mut next = request("file.carry.1", 1_200_000);
    next.captured_files.clear();
    for (control, reason) in [
        (
            &CancelledControl as &dyn CodeIndexExecutionControlV1,
            CodeIndexInterruptionV1::Cancelled,
        ),
        (&ExpiredControl, CodeIndexInterruptionV1::DeadlineExceeded),
    ] {
        assert!(
            matches!(owner.build(next.clone(),Some(&first),control),Err(CodeIndexProductionErrorV1::Interrupted(r)) if r==reason)
        );
    }
    let second = owner.build(next, Some(&first), &ActiveControl).unwrap();
    assert!(!first.symbols().symbols.is_empty());
    assert_eq!(second.lineage().len(), first.symbols().symbols.len());
    for (row, symbol) in second.lineage().iter().zip(&first.symbols().symbols) {
        assert_eq!(row.prior_occurrence, symbol.occurrence);
        assert_eq!(row.current_occurrence, symbol.occurrence);
        assert_eq!(row.kind, LineageKindV1::Unchanged);
        assert_eq!(row.method, LineageMethodV1::ExactIdentityTuple);
        assert_eq!(
            row.evidence.prior_digest.as_ref(),
            Some(&symbol.content_digest)
        );
        assert!(row.alternatives.is_empty());
        assert!(row.abstention.is_none());
    }
    assert!(!first.chunks().chunks().is_empty());
    assert_eq!(
        first.chunks().chunks().len(),
        second.chunks().chunks().len()
    );
    for (a, b) in first.chunks().chunks().iter().zip(second.chunks().chunks()) {
        assert!(Arc::ptr_eq(a, b));
    }
    assert_eq!(owner.retained_parse_stats().full_extractions, 1);
}
#[test]
fn resumed_parse_quanta_publish_the_same_complete_generation() {
    // One nanosecond forces every Tree-sitter progress checkpoint to suspend.
    let pool = SharedRetainedParsePool::new(RetainedParsePoolLimits {
        document: ParseLimits {
            max_parse_time: Duration::from_nanos(1),
            ..ParseLimits::default()
        },
        ..RetainedParsePoolLimits::default()
    })
    .expect("retained parse pool");

    let owner = CodeIndexProductionOwnerV1::new(config())
        .expect("production owner")
        .with_retained_parse_pool(pool);

    let fast_source = "fn fast() -> u32 { 1 }\n";
    let slow_source = (0..2_000)
        .map(|index| format!("fn generated_{index}() -> u64 {{ {index} }}\n"))
        .collect::<String>();
    let fast = CodeSnapshotFileV1 {
        file_occurrence_id: id::<FileOccurrenceId>("file.fast"),
        logical_path: "src/fast.rs".to_owned(),
        language: Some(id::<LanguageId>("rust")),
        content_digest: content_digest(fast_source.as_bytes()),
        disposition: SnapshotFileDispositionV1::Present,
    };
    let slow = CodeSnapshotFileV1 {
        file_occurrence_id: id::<FileOccurrenceId>("file.slow"),
        logical_path: "src/slow.rs".to_owned(),
        language: Some(id::<LanguageId>("rust")),
        content_digest: content_digest(slow_source.as_bytes()),
        disposition: SnapshotFileDispositionV1::Present,
    };
    let request = CodeIndexBuildRequestV1 {
        resident_memory: std::sync::Arc::new(ProcessResidentMemoryV1::new(
            detected_process_resident_memory_limit_v1(),
        )),
        snapshot: CodeSnapshotV1 {
            repository: id::<RepositoryId>("repository.production"),
            worktree: None,
            reference: None,
            source_revision: None,
            content_identity: content_digest(format!("{fast_source}{slow_source}").as_bytes()),
            captured_at: UtcMicros(1_000_000),
            files: vec![fast.clone(), slow.clone()],
            omitted_sources: Vec::new(),
        },
        captured_files: vec![
            CodeIndexCapturedFileV1 {
                file_occurrence_id: fast.file_occurrence_id.clone(),
                source_bytes: Arc::from(fast_source.as_bytes()),
            },
            CodeIndexCapturedFileV1 {
                file_occurrence_id: slow.file_occurrence_id.clone(),
                source_bytes: Arc::from(slow_source.into_bytes()),
            },
        ],
        changed_files: BTreeSet::new(),
        invalidations: BTreeSet::new(),
        ignored_source_admissions: Vec::new(),
        repository_parse_identity: CodeIndexRepositoryParseIdentityV1 {
            include_submodules: false,
            tree: None,
            dirty: RepositoryDirtyStateV1::Dirty,
        },
        sealed_at: UtcMicros(1_100_000),
        target_projection_key: projection_key(),
    };

    let cold_request = request.clone();
    let generation = owner
        .build(request, None, &ActiveControl)
        .expect("admitted parsing resumes to completion");

    assert_eq!(generation.coverage().files_eligible, 2);
    assert_eq!(generation.coverage().files_unsupported, 0);
    let admitted = generation.chunks().chunks();
    assert!(
        admitted
            .iter()
            .any(|chunk| chunk.anchor.file_occurrence_id.as_str() == "file.slow")
    );
    let cold_owner = CodeIndexProductionOwnerV1::new(config()).expect("cold production owner");
    let cold = cold_owner
        .build(cold_request, None, &ActiveControl)
        .expect("cold generation");

    assert_eq!(generation.manifest(), cold.manifest());
    assert_eq!(generation.chunks().chunks(), cold.chunks().chunks());
    assert_eq!(generation.edges(), cold.edges());
}

#[test]
fn resumed_parse_aborts_without_publication_when_operation_control_expires() {
    struct DuringParseControl {
        checks: AtomicUsize,
        deadline: bool,
    }
    impl CodeIndexExecutionControlV1 for DuringParseControl {
        fn is_cancelled(&self) -> bool {
            !self.deadline && self.checks.fetch_add(1, Ordering::Relaxed) >= 100
        }
        fn is_deadline_exceeded(&self) -> bool {
            self.deadline && self.checks.fetch_add(1, Ordering::Relaxed) >= 100
        }
    }
    let source = (0..2_000)
        .map(|n| format!("fn item_{n}() -> u64 {{ {n} }}\n"))
        .collect::<String>();
    for deadline in [false, true] {
        let pool = SharedRetainedParsePool::new(RetainedParsePoolLimits {
            document: ParseLimits {
                max_parse_time: Duration::from_nanos(1),
                ..ParseLimits::default()
            },
            ..RetainedParsePoolLimits::default()
        })
        .expect("parse pool");

        let owner = CodeIndexProductionOwnerV1::new(config())
            .expect("owner")
            .with_retained_parse_pool(pool.clone());
        let request = request_with_source(
            "file.interrupted-parse",
            1_100_000,
            "commit.parse",
            "tree.parse",
            &source,
        );
        let error = owner
            .build(
                request.clone(),
                None,
                &DuringParseControl {
                    checks: AtomicUsize::new(0),
                    deadline,
                },
            )
            .expect_err("interrupted parse cannot publish");
        let expected = if deadline {
            CodeIndexInterruptionV1::DeadlineExceeded
        } else {
            CodeIndexInterruptionV1::Cancelled
        };
        assert!(
            matches!(error, CodeIndexProductionErrorV1::Interrupted(reason) if reason == expected)
        );
        assert_eq!(
            pool.stats().failed_parses,
            1,
            "control expires inside the retained parser"
        );

        let recovered = owner
            .build(request, None, &ActiveControl)
            .expect("retry after cancellation resets parser");

        assert_eq!(recovered.coverage().files_unsupported, 0);
        assert!(!recovered.chunks().chunks().is_empty());
    }
}

#[test]
fn retained_parse_syntax_errors_publish_partial_generation_coverage() {
    let owner = CodeIndexProductionOwnerV1::new(config()).expect("production owner");
    let generation = owner
        .build(
            request_with_source(
                "file.retained.partial",
                1_100_000,
                "commit.retained.partial",
                "tree.retained.partial",
                "fn broken(\n",
            ),
            None,
            &ActiveControl,
        )
        .expect("partial generation publishes");

    assert_eq!(generation.coverage().files_partial, 1);
}

#[test]
fn published_generation_serves_current_conservative_test_attribution() {
    let owner = CodeIndexProductionOwnerV1::new(config()).expect("production owner");
    let generation = owner
        .build(
            request_at_path("file.production.test", "tests/production.rs", 1_100_000),
            None,
            &ActiveControl,
        )
        .expect("test generation publishes");

    let authority = generation
        .prepare_test_attribution(
            &tracedecay_code_index::production::UninterruptibleCodeIndexControlV1,
        )
        .expect("attribution authority");

    let read = authority.read_test_attribution(&generation.manifest().generation_id);

    assert!(matches!(
        read.provider_state,
        ProviderEvaluationStateV1::SupportedCompletedComplete | ProviderEvaluationStateV1::Partial
    ));
    let join = read.evidence.as_ref().expect("generation attribution");
    assert_eq!(join.generation_id, generation.manifest().generation_id);
    assert_eq!(
        join.test_watermark.snapshot_digest,
        generation.manifest().snapshot_digest
    );
    // Every callable in a test file is a test; neither fixture callable calls
    // another fixture symbol, so each covers only itself.
    let occurrence_of = |qualified_name: &str| {
        generation
            .symbols()
            .symbols
            .iter()
            .find(|symbol| symbol.qualified_name == qualified_name)
            .unwrap_or_else(|| panic!("fixture symbol {qualified_name}"))
            .occurrence
            .clone()
    };
    let alpha = occurrence_of("tests/production.rs::alpha");
    let get = occurrence_of("tests/production.rs::Holder::get");
    let attributed = join
        .records
        .iter()
        .map(|record| {
            (
                record.attribution.test_occurrence.clone(),
                record.attribution.covered_occurrences.clone(),
            )
        })
        .collect::<BTreeMap<_, _>>();
    assert_eq!(
        attributed,
        BTreeMap::from([(alpha.clone(), vec![alpha]), (get.clone(), vec![get])])
    );
    assert!(join.records.iter().all(|record| {
        record.attribution.evidence_class
            == TestAttributionEvidenceClassV1::ConservativeDependencyCandidates
    }));
}

#[test]
fn published_generation_attributes_inline_rust_tests_to_called_symbols() {
    let owner = CodeIndexProductionOwnerV1::new(config()).expect("production owner");
    let generation = owner
        .build(
            request_with_source(
                "file.production.inline-test",
                1_100_000,
                "commit.production.inline-test",
                "tree.production.inline-test",
                r#"pub fn feedback_entry(input: u32) -> u32 {
    feedback_public_replay_missing_symbol(input)
}

#[cfg(test)]
mod tests {
    fn support_helper() {
        super::feedback_entry(0);
    }

    #[test]
    fn feedback_entry_test() {
        assert_eq!(super::feedback_entry(1), 1);
    }
}

#[test]
fn root_feedback_entry_test() {
    assert_eq!(feedback_entry(2), 2);
}
"#,
            ),
            None,
            &ActiveControl,
        )
        .expect("test generation publishes");

    let authority = generation
        .prepare_test_attribution(
            &tracedecay_code_index::production::UninterruptibleCodeIndexControlV1,
        )
        .expect("attribution authority");

    let read = authority.read_test_attribution(&generation.manifest().generation_id);
    let join = read.evidence.as_ref().expect("generation attribution");
    let inline_test = generation
        .symbols()
        .symbols
        .iter()
        .find(|symbol| {
            symbol
                .qualified_name
                .ends_with("::tests::feedback_entry_test")
        })
        .expect("inline test symbol");
    let root_test = generation
        .symbols()
        .symbols
        .iter()
        .find(|symbol| {
            symbol
                .qualified_name
                .ends_with("::root_feedback_entry_test")
        })
        .expect("root test symbol");
    let support_helper = generation
        .symbols()
        .symbols
        .iter()
        .find(|symbol| symbol.qualified_name.ends_with("::tests::support_helper"))
        .expect("test-module helper symbol");
    let records = join
        .records
        .iter()
        .filter(|record| {
            record.attribution.test_occurrence == inline_test.occurrence
                || record.attribution.test_occurrence == root_test.occurrence
        })
        .collect::<Vec<_>>();
    assert_eq!(records.len(), 2);
    assert!(
        join.records
            .iter()
            .all(|record| record.attribution.test_occurrence != support_helper.occurrence)
    );
    let feedback_entry = generation
        .symbols()
        .symbols
        .iter()
        .find(|symbol| symbol.qualified_name.ends_with("::feedback_entry"))
        .expect("called production symbol");

    assert!(records.iter().all(|record| {
        record
            .attribution
            .covered_occurrences
            .contains(&feedback_entry.occurrence)
    }));
}

#[test]
fn index_drops_whitespace_only_window_chunks() {
    const FUNCTIONS: usize = 32;
    let source: String = (0..FUNCTIONS)
        .map(|index| format!("pub fn symbol_{index}() {{}}\n\n"))
        .collect();
    let owner = applying_owner();
    let generation = owner
        .build(
            request_with_source(
                "file.whitespace-window-attribution",
                1_260_000,
                "commit.whitespace-window-attribution",
                "tree.whitespace-window-attribution",
                &source,
            ),
            None,
            &ActiveControl,
        )
        .expect("whitespace-heavy fixture publishes");

    let chunks = generation.chunks().chunks();
    assert!(
        chunks.iter().all(|chunk| {
            chunk.anchor.grain != CodeSearchChunkGrainV1::FileWindow
                || !chunk.text.as_str().chars().all(char::is_whitespace)
        }),
        "sealed rows must not include whitespace-only FileWindow chunks"
    );
    // One-line functions previously minted signature + body + whitespace window
    // (3N). Attribution keeps signature + body only.
    assert_eq!(chunks.len(), FUNCTIONS * 2);
    assert!(
        chunks.len() < FUNCTIONS * 3,
        "sealed chunk count must drop below the three-per-function baseline"
    );
}

#[test]
fn cross_file_resolution_is_width_invariant() {
    parallel_equivalence::assert_cross_file_resolution_is_width_invariant();
}

fn rust_request(
    sources: &[(&str, &str, &str)],
    changed_files: BTreeSet<String>,
    sealed_at: i64,
) -> CodeIndexBuildRequestV1 {
    let mut identity = Sha256::new();
    let mut files = Vec::new();
    let mut captured_files = Vec::new();
    for &(occurrence, logical_path, source) in sources {
        identity.update(logical_path.as_bytes());
        identity.update([0]);
        identity.update(source.as_bytes());
        let file_occurrence_id = id::<FileOccurrenceId>(occurrence);
        files.push(CodeSnapshotFileV1 {
            file_occurrence_id: file_occurrence_id.clone(),
            logical_path: logical_path.to_owned(),
            language: Some(id::<LanguageId>("rust")),
            content_digest: content_digest(source.as_bytes()),
            disposition: SnapshotFileDispositionV1::Present,
        });
        captured_files.push(CodeIndexCapturedFileV1 {
            file_occurrence_id,
            source_bytes: Arc::from(source.as_bytes()),
        });
    }
    CodeIndexBuildRequestV1 {
        resident_memory: std::sync::Arc::new(ProcessResidentMemoryV1::new(
            detected_process_resident_memory_limit_v1(),
        )),
        snapshot: CodeSnapshotV1 {
            repository: id::<RepositoryId>("repository.production"),
            worktree: None,
            reference: None,
            source_revision: None,
            content_identity: content_digest(&identity.finalize()),
            captured_at: UtcMicros(1_000_000),
            files,
            omitted_sources: Vec::new(),
        },
        captured_files,
        changed_files,
        invalidations: BTreeSet::new(),
        ignored_source_admissions: Vec::new(),
        repository_parse_identity: CodeIndexRepositoryParseIdentityV1 {
            include_submodules: false,
            tree: None,
            dirty: RepositoryDirtyStateV1::Dirty,
        },
        sealed_at: UtcMicros(sealed_at),
        target_projection_key: projection_key(),
    }
}

/// Files no fixture edit touches. With them a one-file edit stays within the
/// share of a corpus an increment seals over its parent.
pub(super) const SPARSE_FILLERS: [(&str, &str, &str); 7] = [
    (
        "file.filler.0",
        "src/filler_0.rs",
        "pub const FILLER_0: u64 = 0;\n",
    ),
    (
        "file.filler.1",
        "src/filler_1.rs",
        "pub const FILLER_1: u64 = 1;\n",
    ),
    (
        "file.filler.2",
        "src/filler_2.rs",
        "pub const FILLER_2: u64 = 2;\n",
    ),
    (
        "file.filler.3",
        "src/filler_3.rs",
        "pub const FILLER_3: u64 = 3;\n",
    ),
    (
        "file.filler.4",
        "src/filler_4.rs",
        "pub const FILLER_4: u64 = 4;\n",
    ),
    (
        "file.filler.5",
        "src/filler_5.rs",
        "pub const FILLER_5: u64 = 5;\n",
    ),
    (
        "file.filler.6",
        "src/filler_6.rs",
        "pub const FILLER_6: u64 = 6;\n",
    ),
];

#[test]
fn empty_python_suites_do_not_refuse_the_generation() {
    const PYTHON_SOURCE: &str = "\
def pending():
    # leftover from a generator

def publish(value):
    parsed = parse(value)
    return validate(parsed)
";
    let mut request = request_at_path("file.empty-span.python", "src/hooks.py", 1_100_000);
    request.snapshot.files[0].language = Some(id::<LanguageId>("python"));
    request.snapshot.files[0].content_digest = content_digest(PYTHON_SOURCE.as_bytes());
    request.snapshot.content_identity = content_digest(PYTHON_SOURCE.as_bytes());
    request.captured_files[0].source_bytes = Arc::from(PYTHON_SOURCE.as_bytes());

    let generation = applying_owner()
        .build(request, None, &ActiveControl)
        .expect("one empty Python suite must not refuse the generation");

    let names = generation
        .symbols()
        .symbols
        .iter()
        .map(|symbol| symbol.qualified_name.as_str())
        .collect::<Vec<_>>();
    assert!(
        names.iter().any(|name| name.ends_with("::pending")),
        "the stub remains a symbol: {names:?}"
    );
    assert!(
        names.iter().any(|name| name.ends_with("::publish")),
        "the neighboring function remains a symbol: {names:?}"
    );
}

#[test]
fn a_500_file_generation_stays_within_the_resident_budget() {
    const RESIDENT_BUDGET_BYTES: u64 = 13_500_000;

    let mut request = request("file.resident.seed", 1_100_000);
    request.snapshot.files.clear();
    request.captured_files.clear();
    let mut identity = Sha256::new();
    for ordinal in 0..500 {
        let source = format!(
            "pub fn transform_{ordinal}(input: &str, limit: usize) -> usize {{\n    let trimmed = input.trim();\n    let mut total = 0;\n    for (index, part) in trimmed.split(',').enumerate() {{\n        if index >= limit {{ break; }}\n        total += part.len() * {ordinal};\n    }}\n    total\n}}\n\npub fn describe_{ordinal}(value: u64) -> String {{\n    let doubled = value * 2;\n    let label = format!(\"{{doubled}}-{ordinal}\");\n    label.to_uppercase()\n}}\n"
        );
        let path = format!("src/module_{ordinal:03}.rs");
        identity.update(path.as_bytes());
        identity.update([0]);
        identity.update(source.as_bytes());
        let file_occurrence_id = id::<FileOccurrenceId>(&format!("file.resident.{ordinal:03}"));
        request.snapshot.files.push(CodeSnapshotFileV1 {
            file_occurrence_id: file_occurrence_id.clone(),
            logical_path: path,
            language: Some(id::<LanguageId>("rust")),
            content_digest: content_digest(source.as_bytes()),
            disposition: SnapshotFileDispositionV1::Present,
        });
        request.captured_files.push(CodeIndexCapturedFileV1 {
            file_occurrence_id,
            source_bytes: Arc::from(source.as_bytes()),
        });
    }
    request.snapshot.content_identity = content_digest(&identity.finalize());

    let generation = applying_owner()
        .build(request, None, &ActiveControl)
        .expect("generation publishes");

    assert_eq!(generation.symbols().symbols.len(), 1_000);
    let retained = generation.retained_bytes();
    assert!(
        retained <= RESIDENT_BUDGET_BYTES,
        "a 500-file generation retains {retained} bytes, over its {RESIDENT_BUDGET_BYTES}-byte budget"
    );
}
