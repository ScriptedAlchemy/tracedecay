use std::{
    cell::{Cell, RefCell},
    collections::{BTreeMap, BTreeSet},
    io::Read,
    sync::atomic::{AtomicBool, AtomicUsize, Ordering},
    sync::{Arc, Mutex},
    time::Duration,
};
use tracedecay_process_resources::resident_memory::{
    ProcessResidentMemoryV1, ResidentMemoryOperationV1, detected_process_resident_memory_limit_v1,
};

use sha2::{Digest, Sha256};
use tracedecay_code_extraction::incremental::ParseLimits;
use tracedecay_code_index::{
    capabilities::expected_seal_digest,
    chunks::{CodeIndexImportEvidenceV1, ExtractionAdmittedCodeSearchChunkV1, content_digest},
    clones::{CloneBodyEligibilityV1, CloneBodyOccurrenceV1},
    graph_projection::{
        CODE_GRAPH_PROJECTOR_REVISION, CodeGraphProjectionError, SealedCodeGraphRowsError,
        code_graph_projection_identity,
    },
    production::{
        CodeIndexAtomicPublicationPort, CodeIndexBuildRequestV1, CodeIndexCapturedFileV1,
        CodeIndexExecutionControlV1, CodeIndexGenerationScopeV1, CodeIndexInterruptionV1,
        CodeIndexPreparationPort, CodeIndexProductionConfigV1, CodeIndexProductionErrorV1,
        CodeIndexProductionOwnerV1, CodeIndexPublicationStoreErrorV1, CodeIndexPublishedBuildV1,
        CodeIndexPublishedGenerationV1, CodeIndexRepositoryParseIdentityV1,
        CodeIndexSealedGenerationV1, CodeIndexSealedPublicationV1, MemoryCodeIndexPreparationV1,
        MemorySealedPublicationStoreV1, SEALED_GENERATION_FORMAT_REVISION_V1,
        SealedGenerationContentRosterV1, SealedGenerationFileWindowsV1,
        SealedGenerationPackLayoutV1, SealedGenerationPackReadFactoryV1,
        SealedGenerationPackReadPassV1, SealedGenerationSegmentIdentityV1,
        SealedGenerationSegmentPublicationV1, SealedGenerationSegmentReadV1, SealedSegmentReaderV1,
        SharedDecodedContentPoolV1, SharedPhysicalCodeArtifactPoolV1,
        VerifiedSealedLexicalPageReadV1, VerifiedSealedLexicalPageSourceV1,
        VerifiedSealedLexicalPageV1, advance_import_dictionary_digest,
        initial_import_dictionary_digest,
    },
    provider::GenerationTestAttributionJoinReadPort,
    retained_parse::{RetainedParsePoolLimits, SharedRetainedParsePool},
};
use tracedecay_domain::{
    ChunkerRevision, CodeGenerationId, CodeGenerationManifestV1, CodeSearchChunkGrainV1, CommitId,
    EdgeAuthorityV1, ExtractorRevision, FileOccurrenceId, LanguageId, ManifestDigest,
    PolicyRevisionId, PrivacyDomainId, ProjectId, ProjectionKeyV1, ProjectionKindV1,
    ProviderEvaluationStateV1, RefId, RelationEdgeKindV1, RepositoryDirtyStateV1, RepositoryId,
    SanitizationReceiptId, SanitizedCodeFileV1, SanitizedCodeSnapshotV1, SanitizerRevision,
    SensitivityLevelV1, SnapshotFileDispositionV1, SymbolOccurrenceId,
    TestAttributionEvidenceClassV1, TreeId, UtcMicros, WorktreeId,
};
use tracedecay_graph_db::{GraphDbError, GraphNamespace, GraphProjectorRevision};

use crate::support::{
    PartitionedSealV1, RUST_SOURCE, cold_generation, id, memory_operation, read_pack_bytes,
    reseal_manifest,
};

mod attribution_equivalence;
mod parallel_equivalence;

#[derive(Clone, Default)]
pub(super) struct SharedPublicationStore {
    sealed: MemorySealedPublicationStoreV1,
}

impl SharedPublicationStore {
    fn scope_count(&self) -> usize {
        self.sealed.active_scopes()
    }

    fn shares_repository_store(&self, other: &Self) -> bool {
        self.sealed.shares_state_with(&other.sealed)
    }

    /// The generation `published` sealed, decoded whole from this store.
    pub(super) fn generation(
        &self,
        published: &CodeIndexPublishedBuildV1,
    ) -> Arc<CodeIndexPublishedGenerationV1> {
        cold_generation(published)
    }
}

impl CodeIndexAtomicPublicationPort for SharedPublicationStore {
    type Preparation = MemoryCodeIndexPreparationV1;

    fn load_active(
        &self,
        scope: &CodeIndexGenerationScopeV1,
    ) -> Result<Option<CodeIndexSealedGenerationV1>, CodeIndexPublicationStoreErrorV1> {
        self.sealed.load_active(scope)
    }

    fn commit(
        &mut self,
        preparation: &mut Self::Preparation,
        publication: &CodeIndexSealedPublicationV1,
    ) -> Result<Arc<[u8]>, CodeIndexPublicationStoreErrorV1> {
        self.sealed.commit(preparation, publication)
    }

    fn prepare(
        &mut self,
        scope: &CodeIndexGenerationScopeV1,
        expected_active_generation: Option<&CodeGenerationId>,
        operation: &ResidentMemoryOperationV1,
    ) -> Result<Self::Preparation, CodeIndexPublicationStoreErrorV1> {
        self.sealed
            .prepare(scope, expected_active_generation, operation)
    }
}

/// Models the mispartitioned publication stores the production owner must
/// refuse: one physical active pointer that ignores the requested scope, so
/// the generation sealed for one branch/worktree is answered for every scope.
#[derive(Clone, Default)]
struct PartialKeyPublicationStore {
    sealed: MemorySealedPublicationStoreV1,
    pointer: Arc<Mutex<Option<CodeIndexGenerationScopeV1>>>,
}

impl PartialKeyPublicationStore {
    fn incumbent(
        &self,
        pointer: Option<&CodeIndexGenerationScopeV1>,
    ) -> Result<Option<CodeGenerationId>, CodeIndexPublicationStoreErrorV1> {
        let Some(scope) = pointer else {
            return Ok(None);
        };
        let active = self.sealed.load_active(scope)?.ok_or_else(|| {
            CodeIndexPublicationStoreErrorV1::Unavailable(
                "fixture slot names an absent canonical generation".to_owned(),
            )
        })?;
        let metadata = active
            .metadata()
            .map_err(|error| CodeIndexPublicationStoreErrorV1::Unavailable(error.to_string()))?;
        Ok(Some(metadata.manifest().generation_id.clone()))
    }
}

struct PartialKeyPreparation {
    inner: MemoryCodeIndexPreparationV1,
    scope: CodeIndexGenerationScopeV1,
    expected: Option<CodeGenerationId>,
}

impl CodeIndexPreparationPort for PartialKeyPreparation {
    fn bind_parent(
        &mut self,
        parent: &CodeIndexSealedGenerationV1,
    ) -> Result<(), CodeIndexPublicationStoreErrorV1> {
        self.inner.bind_parent(parent)
    }

    fn write_segment(
        &mut self,
        publication: SealedGenerationSegmentPublicationV1<'_>,
    ) -> Result<(), CodeIndexPublicationStoreErrorV1> {
        self.inner.write_segment(publication)
    }

    fn segment_reader(&self) -> Arc<SealedSegmentReaderV1> {
        self.inner.segment_reader()
    }

    fn finalize_content_pack(
        &mut self,
        segments: &[SealedGenerationSegmentIdentityV1],
    ) -> Result<SealedGenerationContentRosterV1, CodeIndexPublicationStoreErrorV1> {
        self.inner.finalize_content_pack(segments)
    }

    fn pack_reader(&self) -> Arc<SealedSegmentReaderV1> {
        self.inner.pack_reader()
    }

    fn read_pass_factory(&self) -> Arc<SealedGenerationPackReadFactoryV1> {
        self.inner.read_pass_factory()
    }

    fn abort(self) -> Result<(), CodeIndexPublicationStoreErrorV1> {
        self.inner.abort()
    }
}

impl CodeIndexAtomicPublicationPort for PartialKeyPublicationStore {
    type Preparation = PartialKeyPreparation;

    fn load_active(
        &self,
        _scope: &CodeIndexGenerationScopeV1,
    ) -> Result<Option<CodeIndexSealedGenerationV1>, CodeIndexPublicationStoreErrorV1> {
        let pointer = self.pointer.lock().expect("publication lock").clone();
        match pointer {
            Some(scope) => self.sealed.load_active(&scope),
            None => Ok(None),
        }
    }

    fn commit(
        &mut self,
        preparation: &mut Self::Preparation,
        publication: &CodeIndexSealedPublicationV1,
    ) -> Result<Arc<[u8]>, CodeIndexPublicationStoreErrorV1> {
        let mut pointer = self.pointer.lock().expect("publication lock");
        if self.incumbent(pointer.as_ref())?.as_ref() != preparation.expected.as_ref() {
            return Err(CodeIndexPublicationStoreErrorV1::CompareAndSwap);
        }
        let manifest = self.sealed.commit(&mut preparation.inner, publication)?;
        *pointer = Some(preparation.scope.clone());
        Ok(manifest)
    }

    fn prepare(
        &mut self,
        scope: &CodeIndexGenerationScopeV1,
        expected_active_generation: Option<&CodeGenerationId>,
        operation: &ResidentMemoryOperationV1,
    ) -> Result<Self::Preparation, CodeIndexPublicationStoreErrorV1> {
        let pointer = self.pointer.lock().expect("publication lock");
        if self.incumbent(pointer.as_ref())?.as_ref() != expected_active_generation {
            return Err(CodeIndexPublicationStoreErrorV1::CompareAndSwap);
        }
        // The faulty selector has one slot, but its storage still binds every
        // preparation to the exact requested full scope. A label move fences
        // the old slot above and the destination's canonical incumbent here.
        let destination = self
            .sealed
            .load_active(scope)?
            .map(|active| {
                active
                    .metadata()
                    .map(|metadata| metadata.manifest().generation_id.clone())
            })
            .transpose()
            .map_err(|error| CodeIndexPublicationStoreErrorV1::Unavailable(error.to_string()))?;
        let inner = self
            .sealed
            .prepare(scope, destination.as_ref(), operation)?;
        Ok(PartialKeyPreparation {
            inner,
            scope: scope.clone(),
            expected: expected_active_generation.cloned(),
        })
    }
}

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

#[derive(Default)]
struct MutableCancellationControl {
    cancelled: AtomicBool,
}

impl MutableCancellationControl {
    fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
    }

    fn resume(&self) {
        self.cancelled.store(false, Ordering::Release);
    }
}

impl CodeIndexExecutionControlV1 for MutableCancellationControl {
    fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }

    fn is_deadline_exceeded(&self) -> bool {
        false
    }
}

pub(super) fn config() -> CodeIndexProductionConfigV1 {
    CodeIndexProductionConfigV1 {
        include_submodules: false,
        project_id: id::<ProjectId>("project.production"),
        repository: id::<RepositoryId>("repository.production"),
        sanitizer_revision: id::<SanitizerRevision>("sanitizer.v1"),
        policy_revision: id::<PolicyRevisionId>("policy.v1"),
        chunker_revision: id::<ChunkerRevision>("chunker.v2"),
        privacy_domain: id::<PrivacyDomainId>("privacy.production"),
        privacy_key_epoch: 7,
        max_snapshot_age_micros: None,
    }
}

/// A production owner over a fresh in-memory publication store that applies
/// every projection batch.
pub(super) fn applying_owner() -> CodeIndexProductionOwnerV1<SharedPublicationStore> {
    CodeIndexProductionOwnerV1::new(config(), SharedPublicationStore::default())
        .expect("production owner")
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
    let file = SanitizedCodeFileV1 {
        file_occurrence_id: id::<FileOccurrenceId>(file_occurrence),
        logical_path: logical_path.to_owned(),
        language: Some(id::<LanguageId>("rust")),
        content_digest: content_digest(source),
        disposition: SnapshotFileDispositionV1::Present,
    };
    let snapshot = SanitizedCodeSnapshotV1 {
        repository: id::<RepositoryId>("repository.production"),
        worktree: None,
        reference: None,
        source_revision: None,
        sanitizer_revision: id::<SanitizerRevision>("sanitizer.v1"),
        sanitization_receipts: vec![id::<SanitizationReceiptId>("receipt.production")],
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
            sanitized_bytes: Arc::from(source),
            sensitivity_level: tracedecay_domain::SensitivityLevelV1::Public,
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
    request.captured_files[0].sanitized_bytes = bytes.into();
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
    request.snapshot.files.push(SanitizedCodeFileV1 {
        file_occurrence_id: file_occurrence_id.clone(),
        logical_path: logical_path.to_owned(),
        language: Some(id::<LanguageId>("typescript")),
        content_digest: content_digest(&bytes),
        disposition: SnapshotFileDispositionV1::Present,
    });
    request.captured_files.push(CodeIndexCapturedFileV1 {
        file_occurrence_id,
        sanitized_bytes: Arc::from(bytes),
        sensitivity_level: SensitivityLevelV1::Public,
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
    request.snapshot.sanitization_receipts.clear();
    request.captured_files.clear();
    let mut identity = Sha256::new();
    for (ordinal, (occurrence, path, language, source)) in sources.into_iter().enumerate() {
        identity.update(path.as_bytes());
        identity.update([0]);
        identity.update(source.as_bytes());
        let file_occurrence_id = id::<FileOccurrenceId>(occurrence);
        request.snapshot.files.push(SanitizedCodeFileV1 {
            file_occurrence_id: file_occurrence_id.clone(),
            logical_path: path.to_owned(),
            language: Some(id::<LanguageId>(language)),
            content_digest: content_digest(source.as_bytes()),
            disposition: SnapshotFileDispositionV1::Present,
        });
        request
            .snapshot
            .sanitization_receipts
            .push(id::<SanitizationReceiptId>(&format!(
                "receipt.binding.{ordinal}"
            )));
        request.captured_files.push(CodeIndexCapturedFileV1 {
            file_occurrence_id,
            sanitized_bytes: Arc::from(source.as_bytes()),
            sensitivity_level: tracedecay_domain::SensitivityLevelV1::Public,
        });
    }
    request.snapshot.content_identity = content_digest(&identity.finalize());

    let generation = applying_owner()
        .build_and_publish(request, &ActiveControl)
        .expect("generation publishes");
    let generation = cold_generation(&generation);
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
    let store = SharedPublicationStore::default();
    let mut owner =
        CodeIndexProductionOwnerV1::new(config(), store.clone()).expect("production owner");
    let build = |owner: &mut CodeIndexProductionOwnerV1<SharedPublicationStore>,
                 ordinal: i64,
                 edited: u32| {
        let occurrence = format!("file.retained.{ordinal}");
        let source = format!("fn unchanged() -> u32 {{ 1 }}\nfn edited() -> u32 {{ {edited} }}\n");
        let mut sources = SPARSE_FILLERS.to_vec();
        sources.push((&occurrence, "src/lib.rs", &source));
        sources.sort_by_key(|&(_, path, _)| path);
        owner
            .build_and_publish(
                partitioned_request(
                    &sources,
                    BTreeSet::from(["src/lib.rs".to_owned()]),
                    1_000_000 + ordinal * 100_000,
                ),
                &ActiveControl,
            )
            .expect("generation");
    };
    let fillers = SPARSE_FILLERS.len() as u64;
    build(&mut owner, 1, 2);
    let cold = owner.retained_parse_stats();
    assert_eq!(cold.initial_parses, fillers + 1);
    assert_eq!(cold.full_extractions, fillers + 1);
    assert_eq!(cold.retained_documents, 0);
    let initial_clone_stats = owner.physical_artifact_pool_stats();
    assert_eq!(initial_clone_stats.clone_payloads_computed, 2);
    assert_eq!(initial_clone_stats.clone_payloads_reused, 0);

    build(&mut owner, 2, 20);
    let first_increment = owner.retained_parse_stats();
    assert_eq!(first_increment.initial_parses, fillers + 2);
    assert_eq!(first_increment.incremental_parses, 0);
    assert_eq!(first_increment.full_extractions, fillers + 2);
    assert_eq!(first_increment.retained_documents, 1);

    build(&mut owner, 3, 200);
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
    let clone_stats = owner.physical_artifact_pool_stats();
    assert_eq!(clone_stats.clone_payloads_reused, 2);
    assert_eq!(clone_stats.clone_payloads_computed, 4);
}

/// An unchanged file is carried by its sealed descriptor, including after
/// restore: the increment neither parses nor extracts it and builds no clone
/// payload for it, so a later fallback to re-extraction fails these counts.
#[test]
fn unchanged_increment_does_not_reextract_carried_files() {
    let store = SharedPublicationStore::default();
    let mut owner =
        CodeIndexProductionOwnerV1::new(config(), store.clone()).expect("production owner");

    owner
        .build_and_publish(request("file.carry.1", 1_100_000), &ActiveControl)
        .expect("first generation");
    let after_first = owner.retained_parse_stats();
    let clone_after_first = owner.physical_artifact_pool_stats();
    assert_eq!(after_first.full_extractions, 1);
    assert_eq!(after_first.initial_parses, 1);
    assert_eq!(after_first.incremental_parses, 0);
    assert_eq!(after_first.incremental_extractions, 0);
    assert_eq!(after_first.noop_parses, 0);

    owner
        .build_and_publish(request("file.carry.1", 1_200_000), &ActiveControl)
        .expect("unchanged increment");
    let after_second = owner.retained_parse_stats();
    let clone_after_second = owner.physical_artifact_pool_stats();

    assert_eq!(
        after_second.full_extractions, after_first.full_extractions,
        "carry-forward rematerialize must not fall back to full re-extract"
    );
    assert_eq!(
        after_second.incremental_extractions, after_first.incremental_extractions,
        "carry-forward rematerialize must not re-extract incrementally"
    );
    assert_eq!(after_second.initial_parses, after_first.initial_parses);
    assert_eq!(
        after_second.incremental_parses,
        after_first.incremental_parses
    );
    assert_eq!(after_second.noop_parses, after_first.noop_parses);
    assert_eq!(
        clone_after_second.clone_payloads_computed,
        clone_after_first.clone_payloads_computed
    );
    assert_eq!(
        clone_after_second.clone_payloads_reused,
        clone_after_first.clone_payloads_reused
    );

    let mut restarted =
        CodeIndexProductionOwnerV1::new(config(), store.clone()).expect("restart owner");
    let after_restart = restarted.retained_parse_stats();
    assert_eq!(after_restart.full_extractions, 0);
    assert_eq!(after_restart.initial_parses, 0);

    restarted
        .build_and_publish(request("file.carry.1", 1_300_000), &ActiveControl)
        .expect("unchanged increment after restore");
    let after_restored = restarted.retained_parse_stats();
    let clone_after_restored = restarted.physical_artifact_pool_stats();
    assert_eq!(
        after_restored.full_extractions, 0,
        "restored carry-forward rematerialize must not fall back to full re-extract"
    );
    assert_eq!(after_restored.incremental_extractions, 0);
    assert_eq!(after_restored.initial_parses, 0);
    assert_eq!(after_restored.incremental_parses, 0);
    assert_eq!(after_restored.noop_parses, 0);
    assert_eq!(clone_after_restored.clone_payloads_computed, 0);
    assert_eq!(clone_after_restored.clone_payloads_reused, 0);
}

/// A completed build retains sealed segments, while the weak extraction index
/// releases its full artifacts after staging. Explicitly decoding the seal
/// does not transfer those new allocations into that extraction index.
#[test]
fn published_build_and_decode_do_not_pin_physical_extraction_artifacts() {
    let pool = SharedPhysicalCodeArtifactPoolV1::default();
    let store = SharedPublicationStore::default();
    let mut owner = CodeIndexProductionOwnerV1::new(config(), store.clone())
        .expect("production owner")
        .with_physical_artifact_pool(pool.clone());
    let published = owner
        .build_and_publish(request("file.physical.1", 1_100_000), &ActiveControl)
        .expect("generation publishes");
    assert_eq!(pool.stats().inserted, 1);
    assert_eq!(
        pool.stats().resident,
        0,
        "staging releases the extracted corpus"
    );
    let generation = store.generation(&published);
    assert!(!generation.chunks().chunks().is_empty());
    assert_eq!(
        pool.stats().resident,
        0,
        "a decode owns separate serving content"
    );
    drop(generation);
    drop(published);
    drop(owner);
    pool.release_dead_entries();
    assert_eq!(pool.stats().resident, 0);
}

/// A restarted owner reuses the canonical sealed parent's file segments
/// without retaining or extracting the decoded corpus. An independently
/// cold-seeded history produces the same complete successor bytes.
#[test]
fn sealed_parent_reuse_preserves_byte_exact_generation_and_foreign_identity() {
    let store = SharedPublicationStore::default();
    let mut source_owner =
        CodeIndexProductionOwnerV1::new(config(), store.clone()).expect("source owner");
    let source = source_owner
        .build_and_publish(request("file.physical.target", 1_100_000), &ActiveControl)
        .expect("source generation publishes");
    let source_manifest: serde_json::Value =
        serde_json::from_slice(source.manifest_bytes()).expect("source partitioned manifest");
    drop(source_owner);

    let mut reused_owner =
        CodeIndexProductionOwnerV1::new(config(), store).expect("restarted reuse owner");
    let reused = reused_owner
        .build_and_publish(request("file.physical.target", 1_200_000), &ActiveControl)
        .expect("sealed parent successor publishes");
    assert_eq!(reused.cold_reason(), None);
    assert_eq!(reused_owner.retained_parse_stats().full_extractions, 0);
    assert_eq!(reused_owner.retained_parse_stats().initial_parses, 0);
    assert_eq!(reused.lane_digest(), source.lane_digest());
    let reused_manifest: serde_json::Value =
        serde_json::from_slice(reused.manifest_bytes()).expect("successor partitioned manifest");
    assert_eq!(
        reused_manifest["generation"]["file_segments"],
        source_manifest["generation"]["file_segments"],
        "the restarted owner must carry the exact parent file segment descriptors"
    );
    assert_eq!(
        reused.projection().request().changes.reused_count,
        source.projection().request().changes.added_or_changed.len() as u64,
        "every source chunk is reused through the sealed parent"
    );
    let reused_bytes = Arc::clone(reused.manifest_bytes());
    let reused = cold_generation(&reused);
    assert!(
        reused.is_validated(),
        "the explicit decode verifies the restored successor"
    );
    assert!(
        !reused
            .admitted_chunks()
            .expect("restored exact authority")
            .is_empty()
    );

    let mut cold_owner =
        CodeIndexProductionOwnerV1::new(config(), SharedPublicationStore::default())
            .expect("independent comparison owner");
    cold_owner
        .build_and_publish(request("file.physical.target", 1_100_000), &ActiveControl)
        .expect("independent cold seed publishes");
    let cold = cold_owner
        .build_and_publish(request("file.physical.target", 1_200_000), &ActiveControl)
        .expect("independent comparison successor publishes");
    assert_eq!(
        reused_bytes.as_ref(),
        cold.manifest_bytes().as_ref(),
        "published manifest bytes mismatch"
    );
    let cold = cold_generation(&cold);

    let foreign_occurrence = id::<FileOccurrenceId>("file.physical.foreign");
    let mut foreign_owner =
        CodeIndexProductionOwnerV1::new(config(), SharedPublicationStore::default())
            .expect("foreign occurrence owner");
    let foreign = foreign_owner
        .build_and_publish(request("file.physical.foreign", 1_200_000), &ActiveControl)
        .expect("foreign occurrence publishes with its own identity");
    let foreign = cold_generation(&foreign);
    assert!(
        !foreign.chunks().chunks().is_empty(),
        "a foreign occurrence must produce chunks"
    );
    assert!(
        foreign
            .chunks()
            .chunks()
            .iter()
            .all(|chunk| chunk.anchor.file_occurrence_id == foreign_occurrence),
        "published chunks must bind the requesting foreign occurrence"
    );
    assert_ne!(
        PartitionedSealV1::of(&foreign).manifest,
        PartitionedSealV1::of(&reused).manifest,
        "rebound occurrence identity must change the sealed corpus"
    );

    let changed_source = b"fn changed() -> u32 { 9 }\n";
    let mut changed = request("file.physical.changed", 1_300_000);
    changed.snapshot.files[0].content_digest = content_digest(changed_source);
    changed.snapshot.content_identity = content_digest(changed_source);
    changed.captured_files[0].sanitized_bytes = Arc::from(changed_source.as_slice());
    let mut changed_owner =
        CodeIndexProductionOwnerV1::new(config(), SharedPublicationStore::default())
            .expect("changed-content owner");
    let changed = changed_owner
        .build_and_publish(changed, &ActiveControl)
        .expect("different content publishes without borrowing prior identities");
    let changed = cold_generation(&changed);
    let prior_ids = reused
        .chunks()
        .chunks()
        .iter()
        .map(|chunk| &chunk.id)
        .collect::<BTreeSet<_>>();
    assert!(!changed.chunks().chunks().is_empty());
    assert!(
        changed
            .chunks()
            .chunks()
            .iter()
            .all(|chunk| !prior_ids.contains(&chunk.id))
    );

    assert_eq!(reused.manifest(), cold.manifest(), "manifest mismatch");
    assert_eq!(reused.snapshot(), cold.snapshot(), "snapshot mismatch");
    assert_eq!(reused.chunks(), cold.chunks(), "chunk mismatch");
    assert_eq!(reused.symbols(), cold.symbols(), "symbol mismatch");
    assert_eq!(reused.lineage(), cold.lineage(), "lineage mismatch");
    assert_eq!(reused.imports(), cold.imports(), "import mismatch");
    assert_eq!(reused.edges(), cold.edges(), "edge mismatch");
    assert_eq!(
        reused.edge_abstentions(),
        cold.edge_abstentions(),
        "edge abstention mismatch"
    );
    assert_eq!(reused.coverage(), cold.coverage(), "coverage mismatch");
    assert_eq!(
        reused.capability(),
        cold.capability(),
        "capability mismatch"
    );
    assert_eq!(
        reused.projection(),
        cold.projection(),
        "projection mismatch"
    );
    assert_eq!(
        PartitionedSealV1::of(&reused),
        PartitionedSealV1::of(&cold),
        "sealed parent reuse must preserve every durable byte and digest"
    );
    drop(source);
}

/// Expired parse quanta resume while the operation remains admitted; scheduling
/// does not turn a valid source file into a durable unsupported document.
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
    let store = SharedPublicationStore::default();
    let mut owner = CodeIndexProductionOwnerV1::new(config(), store.clone())
        .expect("production owner")
        .with_retained_parse_pool(pool);

    let fast_source = "fn fast() -> u32 { 1 }\n";
    let slow_source = (0..2_000)
        .map(|index| format!("fn generated_{index}() -> u64 {{ {index} }}\n"))
        .collect::<String>();
    let fast = SanitizedCodeFileV1 {
        file_occurrence_id: id::<FileOccurrenceId>("file.fast"),
        logical_path: "src/fast.rs".to_owned(),
        language: Some(id::<LanguageId>("rust")),
        content_digest: content_digest(fast_source.as_bytes()),
        disposition: SnapshotFileDispositionV1::Present,
    };
    let slow = SanitizedCodeFileV1 {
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
        snapshot: SanitizedCodeSnapshotV1 {
            repository: id::<RepositoryId>("repository.production"),
            worktree: None,
            reference: None,
            source_revision: None,
            sanitizer_revision: id::<SanitizerRevision>("sanitizer.v1"),
            sanitization_receipts: vec![id::<SanitizationReceiptId>("receipt.production")],
            content_identity: content_digest(format!("{fast_source}{slow_source}").as_bytes()),
            captured_at: UtcMicros(1_000_000),
            files: vec![fast.clone(), slow.clone()],
            omitted_sources: Vec::new(),
        },
        captured_files: vec![
            CodeIndexCapturedFileV1 {
                file_occurrence_id: fast.file_occurrence_id.clone(),
                sanitized_bytes: Arc::from(fast_source.as_bytes()),
                sensitivity_level: tracedecay_domain::SensitivityLevelV1::Public,
            },
            CodeIndexCapturedFileV1 {
                file_occurrence_id: slow.file_occurrence_id.clone(),
                sanitized_bytes: Arc::from(slow_source.into_bytes()),
                sensitivity_level: tracedecay_domain::SensitivityLevelV1::Public,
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
        .build_and_publish(request, &ActiveControl)
        .expect("admitted parsing resumes to completion");
    let generation = store.generation(&generation);
    assert_eq!(generation.coverage().files_eligible, 2);
    assert_eq!(generation.coverage().files_unsupported, 0);
    let admitted = generation.admitted_chunks().expect("published chunks");
    assert!(
        admitted
            .iter()
            .any(|chunk| chunk.chunk().anchor.file_occurrence_id.as_str() == "file.slow")
    );
    let mut cold_owner =
        CodeIndexProductionOwnerV1::new(config(), SharedPublicationStore::default())
            .expect("cold production owner");
    let cold = cold_owner
        .build_and_publish(cold_request, &ActiveControl)
        .expect("cold generation");
    let cold = store.generation(&cold);
    assert_eq!(
        PartitionedSealV1::of(&generation),
        PartitionedSealV1::of(&cold)
    );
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
        let store = SharedPublicationStore::default();
        let mut owner = CodeIndexProductionOwnerV1::new(config(), store.clone())
            .expect("owner")
            .with_retained_parse_pool(pool.clone());
        let request = request_with_source(
            "file.interrupted-parse",
            1_100_000,
            "commit.parse",
            "tree.parse",
            &source,
        );
        let scope = CodeIndexGenerationScopeV1::for_snapshot(&request.snapshot);
        let error = owner
            .build_and_publish(
                request.clone(),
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
        assert!(
            store
                .load_active(&scope)
                .expect("publication state")
                .is_none()
        );
        let recovered = owner
            .build_and_publish(request, &ActiveControl)
            .expect("retry after cancellation resets parser");
        let recovered = store.generation(&recovered);
        assert_eq!(recovered.coverage().files_unsupported, 0);
        assert!(
            !recovered
                .admitted_chunks()
                .expect("admitted chunks")
                .is_empty()
        );
    }
}

#[test]
fn retained_parse_syntax_errors_publish_partial_generation_coverage() {
    let store = SharedPublicationStore::default();
    let mut owner =
        CodeIndexProductionOwnerV1::new(config(), store.clone()).expect("production owner");
    let generation = owner
        .build_and_publish(
            request_with_source(
                "file.retained.partial",
                1_100_000,
                "commit.retained.partial",
                "tree.retained.partial",
                "fn broken(\n",
            ),
            &ActiveControl,
        )
        .expect("partial generation publishes");
    let generation = store.generation(&generation);

    assert_eq!(generation.coverage().files_partial, 1);
}

#[test]
fn published_generation_serves_current_conservative_test_attribution() {
    let store = SharedPublicationStore::default();
    let mut owner =
        CodeIndexProductionOwnerV1::new(config(), store.clone()).expect("production owner");
    let generation = owner
        .build_and_publish(
            request_at_path("file.production.test", "tests/production.rs", 1_100_000),
            &ActiveControl,
        )
        .expect("test generation publishes");
    let generation = store.generation(&generation);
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
    let store = SharedPublicationStore::default();
    let mut owner =
        CodeIndexProductionOwnerV1::new(config(), store.clone()).expect("production owner");
    let generation = owner
        .build_and_publish(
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
            &ActiveControl,
        )
        .expect("test generation publishes");
    let generation = store.generation(&generation);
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
fn production_owner_publishes_complete_generation_and_restores_it_after_restart() {
    let store = SharedPublicationStore::default();
    let mut owner =
        CodeIndexProductionOwnerV1::new(config(), store.clone()).expect("production owner");

    let first_request = request("file.production.1", 1_100_000);
    let memory = Arc::clone(&first_request.resident_memory);
    let scope = CodeIndexGenerationScopeV1::for_snapshot(&first_request.snapshot);
    let first = owner
        .build_and_publish(first_request, &ActiveControl)
        .expect("first generation publishes");
    let first = store.generation(&first);

    assert_eq!(first.coverage().files_eligible, 1);
    assert!(first.edges().len() + first.edge_abstentions().len() > 0);
    assert!(
        !first
            .admitted_chunks()
            .expect("parser-backed exact authority")
            .is_empty()
    );
    assert_eq!(
        first.projection().source_generation(),
        &first.manifest().generation_id
    );
    let first_commitments = first
        .manifest()
        .source_commitments
        .as_ref()
        .expect("published generation seals source commitments");
    assert_eq!(
        first_commitments.incremental_manifest_digest,
        first.projection().request().changes.manifest_digest
    );
    assert_ne!(
        first_commitments.incremental_manifest_digest,
        first_commitments.full_replay_digest
    );

    let mut restarted =
        CodeIndexProductionOwnerV1::new(config(), store.clone()).expect("restart owner");
    let restored = restarted
        .active_generation(&scope, &memory.begin_operation())
        .expect("active generation loads")
        .expect("published generation survives restart");
    assert_eq!(
        restored
            .metadata()
            .expect("sealed manifest parses")
            .manifest(),
        first.manifest()
    );

    let second = restarted
        .build_and_publish(request("file.production.1", 1_200_000), &ActiveControl)
        .expect("unchanged source carries forward");
    let second = store.generation(&second);
    assert_eq!(
        second.manifest().parent_generation,
        Some(first.manifest().generation_id.clone())
    );
    assert!(
        second
            .projection()
            .request()
            .changes
            .added_or_changed
            .is_empty()
    );
    assert!(second.projection().request().changes.deleted.is_empty());
    assert!(second.projection().request().changes.reused_count > 0);
    let second_commitments = second
        .manifest()
        .source_commitments
        .as_ref()
        .expect("successor seals source commitments");
    assert_eq!(
        second_commitments.incremental_manifest_digest,
        second.projection().request().changes.manifest_digest
    );
    assert_ne!(
        first_commitments.incremental_manifest_digest,
        second_commitments.incremental_manifest_digest,
        "incremental commitments retain the physical generation transition"
    );
    assert_eq!(
        second_commitments.parent_full_replay_digest.as_ref(),
        Some(&first_commitments.full_replay_digest),
        "successor full-replay binds the parent's authenticated digest"
    );
    assert_ne!(
        first_commitments.full_replay_digest, second_commitments.full_replay_digest,
        "parent-delta full-replay seals the successor transition, not a copied corpus hash"
    );
    assert!(
        !second
            .admitted_chunks()
            .expect("carry-forward retains parser-backed exact authority")
            .is_empty()
    );
}

#[test]
fn sealed_store_drops_whitespace_only_window_chunks() {
    const FUNCTIONS: usize = 32;
    let source: String = (0..FUNCTIONS)
        .map(|index| format!("pub fn symbol_{index}() {{}}\n\n"))
        .collect();
    let mut owner = applying_owner();
    let generation = owner
        .build_and_publish(
            request_with_source(
                "file.whitespace-window-attribution",
                1_260_000,
                "commit.whitespace-window-attribution",
                "tree.whitespace-window-attribution",
                &source,
            ),
            &ActiveControl,
        )
        .expect("whitespace-heavy fixture publishes");
    let generation = cold_generation(&generation);
    let chunks = generation.chunks().chunks();
    assert!(
        chunks.iter().all(|chunk| {
            chunk.anchor.grain != CodeSearchChunkGrainV1::FileWindow
                || !chunk
                    .sanitized_text
                    .as_str()
                    .chars()
                    .all(char::is_whitespace)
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
    let sealed = PartitionedSealV1::of(&generation);
    assert!(!sealed.manifest.is_empty(), "sealed store must carry bytes");
}

#[test]
fn published_graph_manifest_projects_files_chunks_symbols_and_replays_byte_identically() {
    let store = SharedPublicationStore::default();
    let mut owner =
        CodeIndexProductionOwnerV1::new(config(), store.clone()).expect("production owner");
    let generation = owner
        .build_and_publish(request("file.graph-projection", 1_250_000), &ActiveControl)
        .expect("generation publishes");
    let generation = store.generation(&generation);
    let projector_revision =
        GraphProjectorRevision::try_from(CODE_GRAPH_PROJECTOR_REVISION.to_owned())
            .expect("projector revision");
    let projection =
        code_graph_projection_identity(GraphNamespace::new("code-graph-test").expect("namespace"))
            .expect("projection identity");
    let sealed = PartitionedSealV1::of(&generation);
    let manifest = sealed.graph_manifest(projection.clone(), &projector_revision);

    let label_count = |label: &str| {
        manifest
            .entities
            .iter()
            .filter(|entity| {
                entity
                    .labels
                    .iter()
                    .any(|candidate| candidate.as_str() == label)
            })
            .count()
    };
    assert_eq!(label_count("CodeFile"), generation.snapshot().files.len());
    assert_eq!(
        label_count("CodeSymbol"),
        generation.symbols().symbols.len()
    );
    // Chunks bind symbols but are not graph rows: no reader addresses one
    // through the graph, and a symbol's binding already names its chunk.
    assert_eq!(label_count("CodeChunk"), 0);
    assert!(
        manifest
            .relations
            .iter()
            .any(|relation| { relation.kind.as_str() == "CodeFileContainsSymbol" })
    );
    assert!(
        manifest
            .relations
            .iter()
            .all(|relation| { relation.kind.as_str() != "CodeChunkDescribesSymbol" })
    );
    assert!(
        manifest.entities.len() < generation.chunks().chunks().len(),
        "the graph must not scale with the chunk count"
    );

    // The restored generation reseals to the same segments, so its graph is
    // the same rows and the same recovered digest.
    let replayed =
        PartitionedSealV1::of(&sealed.restored()).graph_manifest(projection, &projector_revision);
    assert_eq!(manifest, replayed);
    assert_eq!(
        manifest
            .expected_recovered_digest(&|| Ok(()))
            .expect("original projection digest"),
        replayed
            .expected_recovered_digest(&|| Ok(()))
            .expect("replayed projection digest")
    );
}

/// A graph build interrupted mid-stream answers the typed interruption and
/// publishes nothing, and the same seal then builds in full: the build reads
/// its segments item by item, so an expired request stops it between reads.
#[test]
fn an_interrupted_graph_build_fails_typed_and_the_next_build_completes() {
    let store = SharedPublicationStore::default();
    let mut owner =
        CodeIndexProductionOwnerV1::new(config(), store.clone()).expect("production owner");
    let generation = owner
        .build_and_publish(request("file.graph-interrupt", 1_260_000), &ActiveControl)
        .expect("generation publishes");
    let generation = store.generation(&generation);
    let projector_revision =
        GraphProjectorRevision::try_from(CODE_GRAPH_PROJECTOR_REVISION.to_owned())
            .expect("projector revision");
    let projection = code_graph_projection_identity(
        GraphNamespace::new("code-graph-interrupt").expect("namespace"),
    )
    .expect("projection identity");
    let sealed = PartitionedSealV1::of(&generation);

    let checks = Cell::new(0usize);
    let interrupted = sealed
        .graph_manifest_checked(projection.clone(), &projector_revision, &|| {
            checks.set(checks.get() + 1);
            if checks.get() > 3 {
                Err(GraphDbError::DeadlineExceeded)
            } else {
                Ok(())
            }
        })
        .expect_err("a deadline mid-build fails the build");
    assert!(
        matches!(
            interrupted,
            SealedCodeGraphRowsError::Projection(CodeGraphProjectionError::DeadlineExceeded)
        ),
        "unexpected interruption: {interrupted:?}"
    );

    let complete_checks = Cell::new(0usize);
    let complete = sealed
        .graph_manifest_checked(projection, &projector_revision, &|| {
            complete_checks.set(complete_checks.get() + 1);
            Ok(())
        })
        .expect("an uninterrupted build completes");
    assert_eq!(
        complete
            .entities
            .iter()
            .filter(|entity| entity
                .labels
                .iter()
                .any(|label| label.as_str() == "CodeFile"))
            .count(),
        generation.snapshot().files.len()
    );
    assert!(
        complete_checks.get() > complete.entities.len(),
        "a build checks for interruption per row ({} checks over {} entities)",
        complete_checks.get(),
        complete.entities.len()
    );
}

#[test]
fn sealed_generation_validation_is_memoized_but_decode_stays_fail_closed() {
    let store = SharedPublicationStore::default();
    let mut owner =
        CodeIndexProductionOwnerV1::new(config(), store.clone()).expect("production owner");
    let generation = owner
        .build_and_publish(request("file.project-binding", 1_200_000), &ActiveControl)
        .expect("valid generation publishes");
    let generation = store.generation(&generation);
    let sealed = PartitionedSealV1::of(&generation);
    assert_eq!(PartitionedSealV1::of(&generation).manifest, sealed.manifest);

    let restored = sealed.restored();
    assert_eq!(restored.manifest().project_id, config().project_id);
    assert_eq!(PartitionedSealV1::of(&restored).manifest, sealed.manifest);

    // A segment's project comes from the manifest that names it, so a segment
    // that tries to carry its own is refused rather than rebound.
    let forged = sealed.with_tampered_file_segment(0, |file| {
        file["authority"]["project_id"] = serde_json::Value::String("project.foreign".to_owned());
    });
    let error = forged
        .restore(&forged.manifest)
        .expect_err("foreign file authority must fail sealed restoration");
    assert!(
        error.to_string().contains("unknown field `project_id`"),
        "unexpected project mismatch error: {error}"
    );
}

#[test]
fn verified_sealed_lexical_pages_are_bounded_exact_and_resumable_after_cancellation() {
    let store = SharedPublicationStore::default();
    let mut owner =
        CodeIndexProductionOwnerV1::new(config(), store.clone()).expect("production owner");
    let request = request_with_source(
        "file.lexical-pages",
        1_250_000,
        "commit.lexical-pages",
        "tree.lexical-pages",
        "fn alpha() -> u32 { 1 }\nfn beta() -> u32 { alpha() + 1 }\nfn gamma() -> u32 { beta() + 1 }\n",
    );
    let operation = request.resident_memory.begin_operation();
    let generation = owner
        .build_and_publish(request, &ActiveControl)
        .expect("generation publishes");
    let generation = store.generation(&generation);
    let sealed = PartitionedSealV1::of(&generation);
    let expected_state_digest = sealed.state_digest();
    let control = MutableCancellationControl::default();
    let mut source = sealed
        .lexical_source(1, 1024 * 1024, &operation)
        .expect("verified page source opens");
    let mut read_pack = source.begin_read_pass(&control).expect("begin source read");

    let first = match source
        .next_page(&control, read_pack.as_mut())
        .expect("first page")
    {
        VerifiedSealedLexicalPageReadV1::Page(page) => page,
        VerifiedSealedLexicalPageReadV1::Complete(_) => {
            panic!("fixture must emit at least one lexical page")
        }
    };
    assert_eq!(first.page_ordinal(), 0);
    assert_eq!(first.chunk_count(), 1);
    assert_eq!(first.chunks().len(), 1);
    assert!(first.payload_bytes() > 0);
    assert!(first.payload_bytes() <= 1024 * 1024);

    control.cancel();
    let cursor_before_cancel = source.cursor().clone();
    let error = source
        .next_page(&control, read_pack.as_mut())
        .expect_err("cancellation must interrupt before another page is admitted");
    assert!(matches!(
        error,
        CodeIndexProductionErrorV1::Interrupted(CodeIndexInterruptionV1::Cancelled)
    ));
    assert_eq!(source.cursor(), &cursor_before_cancel);
    drop(read_pack);
    control.resume();
    let mut read_pack = source
        .begin_read_pass(&control)
        .expect("resume source read");

    let mut observed = first
        .chunks()
        .iter()
        .map(|chunk| chunk.chunk().clone())
        .collect::<Vec<_>>();
    let mut observed_clone_bodies = first.clone_bodies().len();
    let mut final_page_digest = first.cumulative_digest().clone();
    let receipt = loop {
        match source
            .next_page(&control, read_pack.as_mut())
            .expect("resumed page read")
        {
            VerifiedSealedLexicalPageReadV1::Page(page) => {
                assert!(
                    page.chunks()
                        .len()
                        .saturating_add(page.imports().len())
                        .saturating_add(page.clone_bodies().len())
                        <= 1
                );
                assert!(page.payload_bytes() <= 1024 * 1024);
                final_page_digest = page.cumulative_digest().clone();
                observed.extend(page.chunks().iter().map(|chunk| chunk.chunk().clone()));
                observed_clone_bodies =
                    observed_clone_bodies.saturating_add(page.clone_bodies().len());
            }
            VerifiedSealedLexicalPageReadV1::Complete(receipt) => break receipt,
        }
    };

    let mut expected = generation
        .admitted_chunks()
        .expect("published exact chunks")
        .iter()
        .map(|chunk| chunk.chunk().clone())
        .collect::<Vec<_>>();
    observed.sort_by(|left, right| left.id.cmp(&right.id));
    expected.sort_by(|left, right| left.id.cmp(&right.id));
    assert_eq!(observed, expected);
    assert_eq!(receipt.total_chunks(), expected.len() as u64);
    assert!(receipt.page_count() >= expected.len() as u64);
    assert_eq!(receipt.total_clone_bodies(), observed_clone_bodies as u64);
    assert_eq!(observed_clone_bodies, 3);
    assert_eq!(receipt.cumulative_digest(), &final_page_digest);
    assert_eq!(receipt.source_state_digest(), &expected_state_digest);
    assert_eq!(
        receipt.format_revision(),
        SEALED_GENERATION_FORMAT_REVISION_V1
    );
}

#[test]
fn verified_content_addressed_lexical_source_resumes_from_a_persisted_cursor() {
    let first_source = "import type { Beta } from \"./beta\";\nexport function alpha(value: Beta) { return value; }\n";
    let second_source = "export type Beta = number;\nexport function beta() { return 2; }\n";
    let mut request = request_with_source(
        "file.lexical-resume.alpha",
        1_255_000,
        "commit.lexical-resume",
        "tree.lexical-resume",
        first_source,
    );
    request.snapshot.files[0].logical_path = "src/alpha.ts".to_owned();
    request.snapshot.files[0].language = Some(id::<LanguageId>("typescript"));
    let second_file = SanitizedCodeFileV1 {
        file_occurrence_id: id::<FileOccurrenceId>("file.lexical-resume.beta"),
        logical_path: "src/beta.ts".to_owned(),
        language: Some(id::<LanguageId>("typescript")),
        content_digest: content_digest(second_source.as_bytes()),
        disposition: SnapshotFileDispositionV1::Present,
    };
    request.snapshot.files.push(second_file.clone());
    request.snapshot.content_identity =
        content_digest(format!("{first_source}{second_source}").as_bytes());
    request.captured_files.push(CodeIndexCapturedFileV1 {
        file_occurrence_id: second_file.file_occurrence_id.clone(),
        sanitized_bytes: Arc::from(second_source.as_bytes()),
        sensitivity_level: tracedecay_domain::SensitivityLevelV1::Public,
    });
    request.changed_files.clear();
    request.changed_files.insert("src/alpha.ts".to_owned());
    request.changed_files.insert("src/beta.ts".to_owned());
    request
        .snapshot
        .validate()
        .expect("two-file TypeScript snapshot is canonical");

    let store = SharedPublicationStore::default();
    let mut owner =
        CodeIndexProductionOwnerV1::new(config(), store.clone()).expect("production owner");
    let operation = request.resident_memory.begin_operation();
    let generation = owner
        .build_and_publish(request, &ActiveControl)
        .expect("generation publishes");
    let generation = store.generation(&generation);
    let sealed = PartitionedSealV1::of(&generation);

    let mut initial = sealed
        .lexical_source(64, 1024 * 1024, &operation)
        .expect("content-addressed source opens");
    let mut initial_read_pack = initial
        .begin_read_pass(&ActiveControl)
        .expect("begin initial read");
    let retained_layout_bytes = initial.retained_layout_bytes();
    assert!(
        retained_layout_bytes > std::mem::size_of::<u64>() * 4
            && retained_layout_bytes < sealed.byte_len() / 7,
        "source layout must count retained file positions while staying compact"
    );
    let first = match initial
        .next_page(&ActiveControl, initial_read_pack.as_mut())
        .expect("first page")
    {
        VerifiedSealedLexicalPageReadV1::Page(page) => page,
        VerifiedSealedLexicalPageReadV1::Complete(_) => panic!("fixture must emit a first page"),
    };
    assert_eq!(first.page_ordinal(), 0);
    assert_eq!(
        first.chunks()[0].chunk().anchor.file_occurrence_id,
        id::<FileOccurrenceId>("file.lexical-resume.alpha")
    );
    let persisted = first
        .next_cursor()
        .persisted_bytes()
        .expect("accepted cursor persists");
    let cursor =
        tracedecay_code_index::production::VerifiedSealedLexicalCursorV1::restore_persisted(
            &persisted,
        )
        .expect("persisted cursor restores");
    drop(initial_read_pack);

    let mut resumed = sealed
        .lexical_source(64, 1024 * 1024, &operation)
        .expect("source reopens");
    let mut resumed_read_pack = resumed
        .begin_read_pass(&ActiveControl)
        .expect("begin resumed read");
    resumed
        .restore_cursor(&cursor, &ActiveControl, resumed_read_pack.as_mut())
        .expect("persisted cursor reopens the source");
    let resumed_page = match resumed
        .next_page(&ActiveControl, resumed_read_pack.as_mut())
        .expect("resumed page")
    {
        VerifiedSealedLexicalPageReadV1::Page(page) => page,
        VerifiedSealedLexicalPageReadV1::Complete(_) => panic!("fixture must emit a resumed page"),
    };
    assert_eq!(resumed_page.page_ordinal(), 1);
    resumed_page
        .verify_transition(Some(&cursor))
        .expect("resumed page must continue the persisted cursor");
    assert_eq!(
        resumed_page.chunks()[0].chunk().anchor.file_occurrence_id,
        id::<FileOccurrenceId>("file.lexical-resume.beta"),
        "resuming must begin at the next file instead of emitting the accepted prefix"
    );
    drop(resumed_read_pack);

    let mut corrupted: serde_json::Value =
        serde_json::from_slice(&persisted).expect("cursor serialization is JSON");
    corrupted[1] = serde_json::Value::from(99_u64);
    let corrupted = serde_json::to_vec(&corrupted).expect("corrupted cursor serializes");
    assert!(
        tracedecay_code_index::production::VerifiedSealedLexicalCursorV1::restore_persisted(
            &corrupted
        )
        .is_err(),
        "altering a persisted cursor must fail before it can direct a source"
    );

    let foreign_request = request_with_source(
        "file.lexical-resume.foreign",
        1_255_100,
        "commit.lexical-resume.foreign",
        "tree.lexical-resume.foreign",
        "export function foreign() { return 3; }\n",
    );
    let foreign_operation = foreign_request.resident_memory.begin_operation();
    let foreign = owner
        .build_and_publish(foreign_request, &ActiveControl)
        .expect("foreign generation publishes");
    let foreign = store.generation(&foreign);
    let foreign = PartitionedSealV1::of(&foreign);
    let mut foreign_source = foreign
        .lexical_source(64, 1024 * 1024, &foreign_operation)
        .expect("one-file content-addressed source opens");
    let mut foreign_read_pack = foreign_source
        .begin_read_pass(&ActiveControl)
        .expect("begin foreign read");
    assert!(
        foreign_source.retained_layout_bytes() > std::mem::size_of::<u64>() * 4
            && foreign_source.retained_layout_bytes() <= retained_layout_bytes,
        "the one-file source must account for its positions within the two-file allocation bound"
    );
    let error = foreign_source
        .restore_cursor(&cursor, &ActiveControl, foreign_read_pack.as_mut())
        .expect_err("a cursor minted for another source must fail closed");
    assert!(
        error.to_string().contains("cursor") && error.to_string().contains("source"),
        "unexpected foreign cursor error: {error}"
    );
}

#[test]
fn verified_lexical_source_pages_a_large_file_and_resumes_after_cancellation() {
    // Exceed the authenticated segment and page bounds without making
    // parser throughput part of the cancellation and resume contract.
    let mut source_text = String::with_capacity(128 * 1024);
    for ordinal in 0..2_048_u32 {
        source_text.push_str(&format!(
            "pub fn bounded_item_{ordinal}() -> u32 {{ {ordinal} }}\n"
        ));
    }
    let store = SharedPublicationStore::default();
    let mut owner =
        CodeIndexProductionOwnerV1::new(config(), store.clone()).expect("production owner");
    let request = request_with_source(
        "file.lexical-large-page",
        1_257_500,
        "commit.lexical-large-page",
        "tree.lexical-large-page",
        &source_text,
    );
    let operation = request.resident_memory.begin_operation();
    let generation = owner
        .build_and_publish(request, &ActiveControl)
        .expect("large generation publishes");
    let generation = store.generation(&generation);
    let expected_chunks = generation
        .admitted_chunks()
        .expect("published generation retains exact chunks")
        .len() as u64;
    assert!(expected_chunks > 64, "fixture must require multiple pages");
    let sealed = PartitionedSealV1::of(&generation);
    let control = MutableCancellationControl::default();
    let mut source = sealed
        .lexical_source(32, 64 * 1024, &operation)
        .expect("a valid large file must not be rejected by its page bound");
    let mut read_pack = source
        .begin_read_pass(&control)
        .expect("begin large source read");
    let largest_file_segment = sealed.envelope()["generation"]["file_segments"]
        .as_array()
        .expect("file segment descriptors")
        .iter()
        .map(|segment| {
            segment["decoded_size_bytes"]
                .as_u64()
                .expect("decoded size")
        })
        .max()
        .expect("one file segment");
    assert!(
        largest_file_segment > 64 * 1024,
        "the one-file segment must exceed the page byte bound"
    );
    assert!(
        source.staging_window_bytes()
            >= usize::try_from(largest_file_segment).expect("segment size fits usize"),
        "the staging window must admit the whole authenticated file segment"
    );

    let mut emitted_chunks = 0_u64;
    let mut emitted_pages = 0_u64;
    let persisted = loop {
        let page = match source
            .next_page(&control, read_pack.as_mut())
            .expect("bounded page")
        {
            VerifiedSealedLexicalPageReadV1::Page(page) => page,
            VerifiedSealedLexicalPageReadV1::Complete(_) => {
                panic!("large fixture must have more than three pages")
            }
        };
        assert!(page.chunk_count() <= 32);
        assert!(page.payload_bytes() <= 64 * 1024);
        emitted_chunks += page.chunk_count();
        emitted_pages += 1;
        if emitted_pages == 3 {
            break page
                .next_cursor()
                .persisted_bytes()
                .expect("accepted progress persists");
        }
    };
    control.cancel();
    let error = source
        .next_page(&control, read_pack.as_mut())
        .expect_err("cancellation must not admit another page");
    assert!(matches!(
        error,
        CodeIndexProductionErrorV1::Interrupted(CodeIndexInterruptionV1::Cancelled)
    ));
    drop(read_pack);
    control.resume();
    let cursor =
        tracedecay_code_index::production::VerifiedSealedLexicalCursorV1::restore_persisted(
            &persisted,
        )
        .expect("progress cursor restores");
    let mut resumed = sealed
        .lexical_source(32, 64 * 1024, &operation)
        .expect("resumed large source opens");
    let mut resumed_read_pack = resumed
        .begin_read_pass(&control)
        .expect("begin resumed large read");
    resumed
        .restore_cursor(&cursor, &control, resumed_read_pack.as_mut())
        .expect("progress cursor restores onto the source");
    let receipt = loop {
        match resumed
            .next_page(&control, resumed_read_pack.as_mut())
            .expect("resumed bounded page")
        {
            VerifiedSealedLexicalPageReadV1::Page(page) => {
                assert!(page.chunk_count() <= 32);
                assert!(page.payload_bytes() <= 64 * 1024);
                emitted_chunks += page.chunk_count();
                emitted_pages += 1;
            }
            VerifiedSealedLexicalPageReadV1::Complete(receipt) => break receipt,
        }
    };
    assert_eq!(emitted_chunks, expected_chunks);
    assert_eq!(receipt.total_chunks(), expected_chunks);
    assert_eq!(receipt.page_count(), emitted_pages);
}

#[test]
fn verified_sealed_lexical_imports_are_exact_once_and_fold_their_pages() {
    let store = SharedPublicationStore::default();
    let mut owner =
        CodeIndexProductionOwnerV1::new(config(), store.clone()).expect("production owner");
    let mut request = request_with_source(
        "file.lexical-imports",
        1_265_000,
        "commit.lexical-imports",
        "tree.lexical-imports",
        "import type { Widget } from \"widget-kit\";\nexport function render(value: Widget) { return value; }\n",
    );
    request.snapshot.files[0].logical_path = "src/imports.ts".to_owned();
    request.snapshot.files[0].language = Some(id::<LanguageId>("typescript"));
    request.changed_files.clear();
    request.changed_files.insert("src/imports.ts".to_owned());
    request
        .snapshot
        .validate()
        .expect("TypeScript import snapshot is canonical");
    let operation = request.resident_memory.begin_operation();
    let generation = owner
        .build_and_publish(request, &ActiveControl)
        .expect("generation publishes");
    let generation = store.generation(&generation);
    assert!(
        !generation.imports().is_empty(),
        "the fixture must contain parser-backed import evidence"
    );
    let sealed = PartitionedSealV1::of(&generation);

    let read = |maximum_page_chunks| {
        let mut source = sealed
            .lexical_source(maximum_page_chunks, 1024 * 1024, &operation)
            .expect("verified import page source opens");
        let mut read_pack = source
            .begin_read_pass(&ActiveControl)
            .expect("begin import page read");
        let mut imports = Vec::new();
        let mut folded = initial_import_dictionary_digest().expect("initial import dictionary");
        let receipt = loop {
            match source
                .next_page(&ActiveControl, read_pack.as_mut())
                .expect("verified import page")
            {
                VerifiedSealedLexicalPageReadV1::Page(page) => {
                    assert_eq!(page.import_count(), page.imports().len() as u64);
                    assert!(
                        page.payload_bytes() + page.import_payload_bytes() <= 1024 * 1024,
                        "chunks and imports share one page byte bound"
                    );
                    if page.import_count() > 0 {
                        assert!(page.import_payload_bytes() > 0);
                    }
                    imports.extend(page.imports().iter().cloned());
                    folded = advance_import_dictionary_digest(&folded, page.import_digest())
                        .expect("fold page import digest");
                }
                VerifiedSealedLexicalPageReadV1::Complete(receipt) => break receipt,
            }
        };
        (imports, receipt, folded)
    };

    let (split_imports, split_receipt, split_folded) = read(1);
    let (wide_imports, wide_receipt, wide_folded) = read(64);
    assert_eq!(split_imports, generation.imports());
    assert_eq!(wide_imports, generation.imports());
    assert_eq!(
        split_receipt.total_imports(),
        generation.imports().len() as u64
    );
    assert!(split_receipt.import_payload_bytes() > 0);
    // The dictionary is the page-order fold of the emitted pages' own
    // import digests, which is what a lexical artifact re-derives from its
    // stored pages.
    assert_eq!(split_receipt.import_dictionary_digest(), &split_folded);
    assert_eq!(wide_receipt.import_dictionary_digest(), &wide_folded);
    assert_eq!(
        split_receipt.import_payload_bytes(),
        wide_receipt.import_payload_bytes()
    );
}

#[test]
fn verified_sealed_lexical_page_transition_is_canonical_across_importing_files() {
    let first_source = "import type { Beta } from \"./beta\";\nexport type Alpha = Beta;\n";
    let second_source = "import type { Alpha } from \"./alpha\";\nexport type Beta = Alpha;\n";
    let mut request = request_with_source(
        "file.lexical-order.alpha",
        1_266_000,
        "commit.lexical-order",
        "tree.lexical-order",
        first_source,
    );
    request.snapshot.files[0].logical_path = "src/alpha.ts".to_owned();
    request.snapshot.files[0].language = Some(id::<LanguageId>("typescript"));
    let second_file = SanitizedCodeFileV1 {
        file_occurrence_id: id::<FileOccurrenceId>("file.lexical-order.beta"),
        logical_path: "src/beta.ts".to_owned(),
        language: Some(id::<LanguageId>("typescript")),
        content_digest: content_digest(second_source.as_bytes()),
        disposition: SnapshotFileDispositionV1::Present,
    };
    request.snapshot.files.push(second_file.clone());
    request.snapshot.content_identity =
        content_digest(format!("{first_source}{second_source}").as_bytes());
    request.captured_files.push(CodeIndexCapturedFileV1 {
        file_occurrence_id: second_file.file_occurrence_id.clone(),
        sanitized_bytes: Arc::from(second_source.as_bytes()),
        sensitivity_level: tracedecay_domain::SensitivityLevelV1::Public,
    });
    request.changed_files.clear();
    request.changed_files.insert("src/alpha.ts".to_owned());
    request.changed_files.insert("src/beta.ts".to_owned());
    request
        .snapshot
        .validate()
        .expect("two-file TypeScript snapshot is canonical");

    let store = SharedPublicationStore::default();
    let mut owner =
        CodeIndexProductionOwnerV1::new(config(), store.clone()).expect("production owner");
    let operation = request.resident_memory.begin_operation();
    let generation = owner
        .build_and_publish(request, &ActiveControl)
        .expect("generation publishes");
    let generation = store.generation(&generation);
    let import_files = generation
        .imports()
        .iter()
        .map(|evidence| evidence.file_occurrence_id.clone())
        .collect::<BTreeSet<_>>();
    assert_eq!(
        import_files.len(),
        2,
        "both files must contribute parser-backed import evidence"
    );

    let sealed = PartitionedSealV1::of(&generation);
    let mut source = sealed
        .lexical_source(usize::MAX, 1024 * 1024, &operation)
        .expect("verified page source opens");
    let mut read_pack = source
        .begin_read_pass(&ActiveControl)
        .expect("begin transition read");
    let mut previous_cursor = None;
    let mut observed_chunks = Vec::new();
    let mut observed_imports = Vec::new();
    let receipt = loop {
        match source
            .next_page(&ActiveControl, read_pack.as_mut())
            .expect("verified page")
        {
            VerifiedSealedLexicalPageReadV1::Page(page) => {
                assert!(page.payload_bytes() + page.import_payload_bytes() <= 1024 * 1024);
                page.verify_transition(previous_cursor.as_ref())
                    .expect("a source-minted cross-file page must verify");
                previous_cursor = Some(page.next_cursor().clone());
                observed_chunks.extend(page.chunks().iter().map(|chunk| chunk.chunk().clone()));
                observed_imports.extend(page.imports().iter().cloned());
            }
            VerifiedSealedLexicalPageReadV1::Complete(receipt) => break receipt,
        }
    };
    receipt
        .verify_completion(previous_cursor.as_ref())
        .expect("all verified pages must complete the source receipt");

    let chunk_files = observed_chunks
        .iter()
        .map(|chunk| chunk.anchor.file_occurrence_id.clone())
        .collect::<BTreeSet<_>>();
    let page_import_files = observed_imports
        .iter()
        .map(|evidence| evidence.file_occurrence_id.clone())
        .collect::<BTreeSet<_>>();
    assert_eq!(chunk_files.len(), 2, "pages must retain both files' chunks");
    assert_eq!(page_import_files, import_files);
    let mut expected_chunks = generation
        .admitted_chunks()
        .expect("generation admits exact chunks")
        .iter()
        .map(|chunk| chunk.chunk().clone())
        .collect::<Vec<_>>();
    observed_chunks.sort_by(|left, right| left.id.cmp(&right.id));
    expected_chunks.sort_by(|left, right| left.id.cmp(&right.id));
    assert_eq!(observed_chunks, expected_chunks);
    assert_eq!(observed_imports, generation.imports());
}

#[test]
fn rejected_sealed_lexical_page_admission_does_not_advance_the_source() {
    let store = SharedPublicationStore::default();
    let mut owner =
        CodeIndexProductionOwnerV1::new(config(), store.clone()).expect("production owner");
    let request = request("file.lexical-admission", 1_266_500);
    let operation = request.resident_memory.begin_operation();
    let generation = owner
        .build_and_publish(request, &ActiveControl)
        .expect("generation publishes");
    let generation = store.generation(&generation);
    let sealed = PartitionedSealV1::of(&generation);
    let mut source = sealed
        .lexical_source(usize::MAX, 1024 * 1024, &operation)
        .expect("verified page source opens");
    let mut read_pack = source
        .begin_read_pass(&ActiveControl)
        .expect("begin admission read");
    let cursor_before = source
        .cursor()
        .persisted_bytes()
        .expect("initial cursor persists");
    let mut rejected_page_bytes = None;
    let rejected = source
        .next_page_if(&ActiveControl, read_pack.as_mut(), |page| {
            page.verify_transition(None)
                .expect("source-minted page verifies before admission");
            rejected_page_bytes = Some(sealed_lexical_page_bytes(page));
            Err::<(), _>("builder memory budget exhausted")
        })
        .expect("source read succeeds");
    assert_eq!(
        rejected.expect_err("caller admission must reject the page"),
        "builder memory budget exhausted"
    );
    assert_eq!(
        source
            .cursor()
            .persisted_bytes()
            .expect("rejected cursor persists"),
        cursor_before,
        "caller rejection must not advance any persisted source authority"
    );
    drop(read_pack);
    let mut read_pack = source
        .begin_read_pass(&ActiveControl)
        .expect("begin retried read");

    let mut accepted_page_bytes = None;
    let accepted = source
        .next_page_if(&ActiveControl, read_pack.as_mut(), |page| {
            page.verify_transition(None)
                .expect("retried source-minted page verifies");
            accepted_page_bytes = Some(sealed_lexical_page_bytes(page));
            Ok::<(), &str>(())
        })
        .expect("retried source read succeeds")
        .expect("caller admits the retried page");
    let VerifiedSealedLexicalPageReadV1::Page(page) = accepted else {
        panic!("the first admitted read must be a page")
    };
    assert_eq!(rejected_page_bytes, accepted_page_bytes);
    assert_eq!(page.next_cursor().next_page_ordinal(), 1);
    assert_eq!(source.cursor(), page.next_cursor());
    assert_eq!(source.cursor().emitted_chunks(), page.chunk_count());
    assert_eq!(
        source.cursor().emitted_payload_bytes(),
        page.payload_bytes()
    );
}

fn sealed_lexical_page_bytes(page: &VerifiedSealedLexicalPageV1) -> Vec<u8> {
    let chunks = page
        .chunks()
        .iter()
        .map(|chunk| chunk.chunk())
        .collect::<Vec<_>>();
    serde_json::to_vec(&(
        page.page_ordinal(),
        page.chunk_count(),
        page.payload_bytes(),
        page.import_count(),
        page.import_payload_bytes(),
        page.page_digest().as_str(),
        page.cumulative_digest().as_str(),
        page.next_cursor()
            .persisted_bytes()
            .expect("page cursor persists"),
        chunks,
        page.imports(),
    ))
    .expect("page observation serializes")
}

#[test]
fn verified_sealed_lexical_page_retained_bytes_include_real_owned_capacities() {
    let store = SharedPublicationStore::default();
    let mut owner =
        CodeIndexProductionOwnerV1::new(config(), store.clone()).expect("production owner");
    let mut request = request_with_source(
        "file.lexical-import-capacity",
        1_267_000,
        "commit.lexical-import-capacity",
        "tree.lexical-import-capacity",
        "import type { Widget } from \"widget-kit\";\nexport function render(value: Widget) { return value; }\n",
    );
    request.snapshot.files[0].logical_path = "src/imports.ts".to_owned();
    request.snapshot.files[0].language = Some(id::<LanguageId>("typescript"));
    request.changed_files.clear();
    request.changed_files.insert("src/imports.ts".to_owned());
    request
        .snapshot
        .validate()
        .expect("TypeScript import snapshot is canonical");
    let operation = request.resident_memory.begin_operation();
    let generation = owner
        .build_and_publish(request, &ActiveControl)
        .expect("generation publishes");
    let generation = store.generation(&generation);
    let sealed = PartitionedSealV1::of(&generation);
    let mut source = sealed
        .lexical_source(usize::MAX, 1024 * 1024, &operation)
        .expect("verified page source opens");
    let mut read_pack = source
        .begin_read_pass(&ActiveControl)
        .expect("begin retained-page read");
    let page = match source
        .next_page(&ActiveControl, read_pack.as_mut())
        .expect("verified page")
    {
        VerifiedSealedLexicalPageReadV1::Page(page) => page,
        VerifiedSealedLexicalPageReadV1::Complete(_) => panic!("fixture must emit a page"),
    };
    assert!(
        page.chunks()
            .iter()
            .all(|chunk| chunk.chunk().anchor.file_occurrence_id.as_str()
                == "file.lexical-import-capacity"),
        "every chunk belongs to the fixture file"
    );
    assert!(
        page.symbol_displays()
            .iter()
            .flatten()
            .any(|display| display.qualified_name() == "src/imports.ts::render"),
        "the page carries the fixture function under its logical path"
    );
    assert_eq!(page.imports().len(), 1);
    assert_eq!(page.imports()[0].module_specifier, "widget-kit");
    assert_eq!(page.imports()[0].logical_path, "src/imports.ts");

    let vector_and_module_capacity_floor = page
        .chunk_capacity()
        .saturating_mul(std::mem::size_of::<ExtractionAdmittedCodeSearchChunkV1>())
        .saturating_add(
            page.import_capacity()
                .saturating_mul(std::mem::size_of::<CodeIndexImportEvidenceV1>()),
        )
        .saturating_add(page.imports()[0].module_specifier.capacity());
    assert!(
        page.retained_owned_bytes() >= vector_and_module_capacity_floor,
        "real source page accounting must include its actual vector and string capacities"
    );
}

/// The published-generation integrity gate is an amortized load-time check.
/// Verifying once per loaded generation must reach exactly the verdict a fresh
/// verification reaches, and must stay fail-closed for a generation that has
/// never validated.
#[test]
fn published_generation_validation_is_amortized_per_loaded_generation() {
    let store = SharedPublicationStore::default();
    let mut owner =
        CodeIndexProductionOwnerV1::new(config(), store.clone()).expect("production owner");
    let generation = owner
        .build_and_publish(request("file.validation.memo", 1_300_000), &ActiveControl)
        .expect("valid generation publishes");
    let generation = store.generation(&generation);

    // Publication already ran the full gate, so the generation carries a
    // verified mark and later seals reuse it instead of re-verifying.
    assert!(
        generation.is_validated(),
        "publishing a generation must run its integrity gate"
    );
    let sealed = PartitionedSealV1::of(&generation);
    let resealed = PartitionedSealV1::of(&generation);
    assert_eq!(
        sealed.manifest, resealed.manifest,
        "the memoized gate must reach the same verdict and payload as the first check"
    );

    // Restoring re-reads bytes from the sealed store, so it must verify fresh
    // rather than trust any carried mark.
    let restored = sealed.restored();
    assert!(
        restored.is_validated(),
        "a restored generation must be fully verified before it can serve"
    );
    assert_eq!(restored.manifest(), generation.manifest());
    assert_eq!(
        PartitionedSealV1::of(&restored).manifest,
        sealed.manifest,
        "a restored generation must reseal to identical bytes"
    );

    // Repeat exact admission is memoized and must stay byte-identical.
    let first_admitted = restored
        .admitted_chunks()
        .expect("parser-backed exact authority");
    let second_admitted = restored
        .admitted_chunks()
        .expect("repeat exact admission is amortized");
    assert!(!first_admitted.is_empty());
    assert_eq!(first_admitted.len(), second_admitted.len());
    assert!(
        first_admitted
            .iter()
            .zip(second_admitted.iter())
            .all(|(first, second)| first.chunk() == second.chunk()),
        "amortized admission must return the same chunks as the first admission"
    );
}

#[test]
fn sealed_manifest_authenticates_source_commitments() {
    let store = SharedPublicationStore::default();
    let mut owner =
        CodeIndexProductionOwnerV1::new(config(), store.clone()).expect("production owner");
    let generation = owner
        .build_and_publish(
            request("file.source-commitments", 1_350_000),
            &ActiveControl,
        )
        .expect("valid generation publishes");
    let generation = store.generation(&generation);
    let sealed = PartitionedSealV1::of(&generation);
    let envelope = sealed.envelope();

    let mut tampered = envelope;
    tampered["generation"]["manifest"]["source_commitments"]["full_replay_digest"] =
        serde_json::json!(format!("sha256:{}", "f".repeat(64)));
    assert!(
        sealed
            .restore(&reseal_manifest(tampered))
            .expect_err("the authenticated source commitment must reject tampering")
            .to_string()
            .contains("seal")
    );
}

/// Corruption of chunk evidence must still be caught by the very first
/// validation of a generation. Memoizing a verdict must never let a generation
/// that has not validated serve.
#[test]
fn corrupted_chunk_evidence_fails_the_first_validation_of_a_restored_generation() {
    let store = SharedPublicationStore::default();
    let mut owner =
        CodeIndexProductionOwnerV1::new(config(), store.clone()).expect("production owner");
    let generation = owner
        .build_and_publish(
            request("file.validation.corrupt", 1_400_000),
            &ActiveControl,
        )
        .expect("valid generation publishes");
    let generation = store.generation(&generation);
    // Break the chunk's canonical identity so it no longer matches the document
    // membership its file artifact claims, then re-address the segment and
    // reseal the manifest so neither digest can be what rejects it.
    let forged = PartitionedSealV1::of(&generation).with_tampered_file_segment(0, |file| {
        let chunk = &mut file["artifacts"]["chunks"]["chunks"][0];
        assert!(
            !chunk.is_null(),
            "the fixture generation must contain at least one chunk"
        );
        chunk["id"] = serde_json::Value::String("chunk.tampered".to_owned());
    });

    let error = forged
        .restore(&forged.manifest)
        .expect_err("corrupted chunk evidence must fail the first validation");
    let message = error.to_string();
    assert!(
        message.contains("chunk") || message.contains("digest") || message.contains("canonical"),
        "unexpected corrupted-chunk error: {message}"
    );
}

#[test]
fn linked_worktrees_share_one_repository_store_but_isolate_active_generations() {
    let store = SharedPublicationStore::default();
    let primary_store = store.clone();
    let linked_store = store.clone();
    assert!(primary_store.shares_repository_store(&linked_store));

    let mut owner =
        CodeIndexProductionOwnerV1::new(config(), store.clone()).expect("production owner");
    let primary_request = request_in_scope(
        "file.primary.1",
        1_100_000,
        "refs/heads/main",
        None,
        "commit.main.1",
    );
    let primary_scope = CodeIndexGenerationScopeV1::for_snapshot(&primary_request.snapshot);
    let primary = owner
        .build_and_publish(primary_request, &ActiveControl)
        .expect("primary generation publishes");
    let primary = store.generation(&primary);

    let linked_request = request_in_scope(
        "file.linked.1",
        1_200_000,
        "refs/heads/feature",
        Some("worktree.feature"),
        "commit.feature.1",
    );
    let linked_scope = CodeIndexGenerationScopeV1::for_snapshot(&linked_request.snapshot);
    let linked = owner
        .build_and_publish(linked_request, &ActiveControl)
        .expect("linked-worktree generation publishes");
    let linked = store.generation(&linked);

    assert_ne!(primary_scope, linked_scope);
    assert_ne!(
        primary.manifest().generation_id,
        linked.manifest().generation_id
    );
    assert!(linked.manifest().parent_generation.is_none());
    assert_eq!(store.scope_count(), 2);
    assert_eq!(
        store
            .load_active(&primary_scope)
            .expect("primary scope read")
            .expect("primary remains active")
            .metadata()
            .expect("sealed manifest parses")
            .manifest(),
        primary.manifest()
    );
    assert_eq!(
        store
            .load_active(&linked_scope)
            .expect("linked scope read")
            .expect("linked remains active")
            .metadata()
            .expect("sealed manifest parses")
            .manifest(),
        linked.manifest()
    );
}

#[test]
fn linked_worktree_no_op_reuses_only_its_compatible_generation() {
    let store = SharedPublicationStore::default();
    let mut owner =
        CodeIndexProductionOwnerV1::new(config(), store.clone()).expect("production owner");
    let first = owner
        .build_and_publish(
            request_in_scope(
                "file.linked.1",
                1_100_000,
                "refs/heads/feature",
                Some("worktree.feature"),
                "commit.feature.1",
            ),
            &ActiveControl,
        )
        .expect("first linked-worktree generation");
    let first = store.generation(&first);
    let second = owner
        .build_and_publish(
            request_in_scope(
                "file.linked.1",
                1_200_000,
                "refs/heads/feature",
                Some("worktree.feature"),
                "commit.feature.1",
            ),
            &ActiveControl,
        )
        .expect("no-op linked-worktree generation");
    let second = store.generation(&second);

    assert_eq!(
        second.manifest().parent_generation,
        Some(first.manifest().generation_id.clone())
    );
    assert!(
        second
            .projection()
            .request()
            .changes
            .added_or_changed
            .is_empty()
    );
    assert!(second.projection().request().changes.deleted.is_empty());
    assert!(second.projection().request().changes.reused_count > 0);
    assert_eq!(store.scope_count(), 1);
}

/// A checkout misclassified as "not a git repository" resolves a scope
/// without a reference or worktree while the store still answers with the
/// sealed git-identified generation. That answer must be one terminal typed
/// reset state, never the generic contract error callers can only retry on
/// a one-second cadence, and the sealed generation's git identity must
/// survive the refusal untouched.
#[test]
fn misclassified_non_git_scope_reaches_a_terminal_reset_state_instead_of_retrying() {
    let store = PartialKeyPublicationStore::default();
    let mut owner =
        CodeIndexProductionOwnerV1::new(config(), store.clone()).expect("production owner");
    let hawk_request = request_in_scope(
        "file.identity.hawk",
        1_100_000,
        "refs/heads/hawk",
        Some("worktree.primary"),
        "commit.hawk.1",
    );
    let hawk_scope = CodeIndexGenerationScopeV1::for_snapshot(&hawk_request.snapshot);
    let sealed = owner
        .build_and_publish(hawk_request, &ActiveControl)
        .expect("git-identified generation publishes");
    let sealed = cold_generation(&sealed);

    let non_git = request("file.identity.non-git", 1_200_000);
    let non_git_scope = CodeIndexGenerationScopeV1::for_snapshot(&non_git.snapshot);
    assert_eq!(non_git_scope.reference, None);
    assert_eq!(non_git_scope.worktree, None);

    let read = owner
        .active_generation(&non_git_scope, &non_git.resident_memory.begin_operation())
        .expect_err("a git-identified generation never dispatches onto a non-git scope");
    assert!(
        matches!(
            &read,
            CodeIndexProductionErrorV1::Publication(
                CodeIndexPublicationStoreErrorV1::CorruptionResetRequired(_)
            )
        ),
        "the refusal must be the terminal reset state, not a retryable error: {read}"
    );

    let rebuild = owner
        .build_and_publish(non_git, &ActiveControl)
        .expect_err("a reconcile under the misclassified identity refuses terminally");
    assert!(
        matches!(
            &rebuild,
            CodeIndexProductionErrorV1::Publication(
                CodeIndexPublicationStoreErrorV1::CorruptionResetRequired(_)
            )
        ),
        "repeat reconciles reach the same terminal state instead of spinning: {rebuild}"
    );

    // The sealed generation and its real git identity survive the refusal.
    let retained = store
        .load_active(&hawk_scope)
        .expect("read publication state")
        .expect("the sealed generation is never dropped by the refusal");
    let retained = retained.metadata().expect("sealed manifest parses");
    assert_eq!(retained.manifest(), sealed.manifest());
    assert_eq!(retained.sealed_scope(), hawk_scope);
}

/// The complement of the terminal refusal: a genuinely non-git snapshot is a
/// first-class terminal outcome. It indexes as its own genesis slot beside
/// git-identified generations instead of erroring or adopting one of them.
#[test]
fn non_git_scope_stays_independently_active_beside_git_identified_generations() {
    let store = SharedPublicationStore::default();
    let mut owner =
        CodeIndexProductionOwnerV1::new(config(), store.clone()).expect("production owner");
    let hawk_request = request_in_scope(
        "file.terminal.hawk",
        1_100_000,
        "refs/heads/hawk",
        Some("worktree.primary"),
        "commit.hawk.1",
    );
    let hawk_scope = CodeIndexGenerationScopeV1::for_snapshot(&hawk_request.snapshot);
    let hawk_memory = Arc::clone(&hawk_request.resident_memory);
    let hawk = owner
        .build_and_publish(hawk_request, &ActiveControl)
        .expect("git-identified generation publishes");
    let hawk = store.generation(&hawk);

    let non_git_request = request("file.terminal.non-git", 1_200_000);
    let non_git_scope = CodeIndexGenerationScopeV1::for_snapshot(&non_git_request.snapshot);
    let non_git_memory = Arc::clone(&non_git_request.resident_memory);
    let non_git = owner
        .build_and_publish(non_git_request, &ActiveControl)
        .expect("a non-git snapshot indexes as its own terminal outcome");
    let non_git = store.generation(&non_git);

    assert!(non_git.manifest().parent_generation.is_none());
    assert_eq!(store.scope_count(), 2);
    assert_eq!(
        owner
            .active_generation(&hawk_scope, &hawk_memory.begin_operation())
            .expect("hawk scope read")
            .expect("hawk stays active")
            .metadata()
            .expect("sealed manifest parses")
            .manifest(),
        hawk.manifest()
    );
    assert_eq!(
        owner
            .active_generation(&non_git_scope, &non_git_memory.begin_operation())
            .expect("non-git scope read")
            .expect("non-git stays active")
            .metadata()
            .expect("sealed manifest parses")
            .manifest(),
        non_git.manifest()
    );
}

/// Config dispatch is full-scope exact for reuse. A store matching on a
/// partial key (repository-only pointer) must never adopt a generation
/// sealed for another checkout. A same-checkout label move is a rebuild
/// that still names the incumbent as the compare-and-swap expected token
/// (`active_generation` stays `Option<Published>`, reuse denied is
/// `Ok(None)`; CAS is proven by a successful publish against the slot).
#[test]
fn config_dispatch_refuses_a_generation_sealed_for_another_full_scope() {
    let store = PartialKeyPublicationStore::default();
    let mut owner =
        CodeIndexProductionOwnerV1::new(config(), store.clone()).expect("production owner");
    let hawk_request = request_in_scope(
        "file.dispatch.hawk",
        1_100_000,
        "refs/heads/hawk",
        Some("worktree.hawk"),
        "commit.hawk.1",
    );
    let hawk_scope = CodeIndexGenerationScopeV1::for_snapshot(&hawk_request.snapshot);
    let hawk_memory = Arc::clone(&hawk_request.resident_memory);
    let hawk = owner
        .build_and_publish(hawk_request, &ActiveControl)
        .expect("hawk generation publishes");
    let hawk = cold_generation(&hawk);

    let pr_worktree_scope = CodeIndexGenerationScopeV1 {
        repository: hawk_scope.repository.clone(),
        reference: Some(id::<RefId>("refs/heads/pr-1234")),
        worktree: Some(id::<WorktreeId>("worktree.pr")),
    };
    let moved_label_scope = CodeIndexGenerationScopeV1 {
        repository: hawk_scope.repository.clone(),
        reference: Some(id::<RefId>("refs/heads/pr-1234")),
        worktree: hawk_scope.worktree.clone(),
    };
    let refused = owner
        .active_generation(&pr_worktree_scope, &hawk_memory.begin_operation())
        .expect_err("a generation sealed for hawk never dispatches onto a foreign checkout");
    assert!(
        matches!(
            &refused,
            CodeIndexProductionErrorV1::Publication(
                CodeIndexPublicationStoreErrorV1::CorruptionResetRequired(_)
            )
        ),
        "foreign-checkout dispatch mismatch must be the terminal reset state: {refused}"
    );

    assert!(
        owner
            .active_generation(&moved_label_scope, &hawk_memory.begin_operation())
            .expect("same-checkout label move rebuilds instead of resetting")
            .is_none(),
        "a label move must not reuse the previous label's generation"
    );

    // The exact sealed full scope still dispatches while the incumbent sits
    // in the slot, before the label-move publish replaces it.
    assert_eq!(
        owner
            .active_generation(&hawk_scope, &hawk_memory.begin_operation())
            .expect("exact scope read")
            .expect("hawk stays active for its own scope")
            .metadata()
            .expect("sealed manifest parses")
            .manifest(),
        hawk.manifest()
    );

    let mut competing = store.clone();
    assert!(
        matches!(
            competing.prepare(&moved_label_scope, None, &hawk_memory.begin_operation()),
            Err(CodeIndexPublicationStoreErrorV1::CompareAndSwap)
        ),
        "a label move must name the occupied physical slot's incumbent"
    );
    let mut stale_preparation = competing
        .prepare(
            &moved_label_scope,
            Some(&hawk.manifest().generation_id),
            &hawk_memory.begin_operation(),
        )
        .expect("competing label move prepares against the same incumbent");

    let moved_request = request_in_scope(
        "file.dispatch.moved",
        1_200_000,
        "refs/heads/pr-1234",
        Some("worktree.hawk"),
        "commit.pr.1",
    );
    let moved_memory = Arc::clone(&moved_request.resident_memory);
    let moved = owner
        .build_and_publish(moved_request, &ActiveControl)
        .expect("label-move publish must CAS against the prior-label incumbent");
    assert!(
        matches!(
            competing.commit(&mut stale_preparation, moved.publication()),
            Err(CodeIndexPublicationStoreErrorV1::CompareAndSwap)
        ),
        "the losing label move must not commit against its superseded incumbent"
    );
    stale_preparation.abort().expect("abort losing label move");
    let moved = cold_generation(&moved);
    assert_ne!(
        moved.manifest().generation_id,
        hawk.manifest().generation_id,
        "the rebuilt generation is a new publication, not the reused hawk seal"
    );
    let selected = store
        .load_active(&moved_label_scope)
        .expect("physical slot reads")
        .expect("moved generation remains selected")
        .metadata()
        .expect("selected manifest verifies");
    assert_eq!(selected.manifest(), moved.manifest());
    assert!(
        matches!(
            owner.active_generation(&pr_worktree_scope, &moved_memory.begin_operation()),
            Err(CodeIndexProductionErrorV1::Publication(
                CodeIndexPublicationStoreErrorV1::CorruptionResetRequired(_)
            ))
        ),
        "the label move must preserve foreign-checkout corruption detection"
    );
}

/// The code shard/slot key is the sealed branch label inside the full scope,
/// never a filesystem path (the scope carries none) and never the generation
/// id: successive generations share their branch's slot while a second branch
/// on the same worktree splits into its own independently active slot.
#[test]
fn code_shard_slot_key_is_the_sealed_branch_label_not_a_generation_id() {
    let store = SharedPublicationStore::default();
    let mut owner =
        CodeIndexProductionOwnerV1::new(config(), store.clone()).expect("production owner");
    let first = owner
        .build_and_publish(
            request_in_scope(
                "file.shard.hawk.1",
                1_100_000,
                "refs/heads/hawk",
                Some("worktree.shared"),
                "commit.hawk.1",
            ),
            &ActiveControl,
        )
        .expect("first hawk generation publishes");
    let first = store.generation(&first);
    let second_request = request_in_scope(
        "file.shard.hawk.2",
        1_200_000,
        "refs/heads/hawk",
        Some("worktree.shared"),
        "commit.hawk.1",
    );
    let second_memory = Arc::clone(&second_request.resident_memory);
    let second = owner
        .build_and_publish(second_request, &ActiveControl)
        .expect("second hawk generation publishes");
    let second = store.generation(&second);

    // A new generation id under the same sealed branch label reuses the slot.
    assert_ne!(
        first.manifest().generation_id,
        second.manifest().generation_id
    );
    assert_eq!(second.sealed_scope(), first.sealed_scope());
    assert_eq!(store.scope_count(), 1);

    // The same worktree under another sealed branch label is its own slot.
    let pr = owner
        .build_and_publish(
            request_in_scope(
                "file.shard.pr.1",
                1_300_000,
                "refs/heads/pr-1234",
                Some("worktree.shared"),
                "commit.pr.1",
            ),
            &ActiveControl,
        )
        .expect("pr generation publishes");
    let pr = store.generation(&pr);
    assert_eq!(pr.sealed_scope().worktree, first.sealed_scope().worktree);
    assert_ne!(pr.sealed_scope(), first.sealed_scope());
    assert_eq!(
        pr.sealed_scope().reference,
        Some(id::<RefId>("refs/heads/pr-1234"))
    );
    assert!(pr.manifest().parent_generation.is_none());
    assert_eq!(store.scope_count(), 2);
    assert_eq!(
        owner
            .active_generation(&second.sealed_scope(), &second_memory.begin_operation())
            .expect("hawk slot read")
            .expect("hawk slot stays active")
            .metadata()
            .expect("sealed manifest parses")
            .manifest(),
        second.manifest()
    );

    // The sealed branch label is durable through the sealed codec, so a
    // restored generation still names the exact slot it was sealed for.
    let restored = PartitionedSealV1::of(&pr).restored();
    assert_eq!(restored.sealed_scope(), pr.sealed_scope());
}

#[test]
fn production_owner_abstains_without_publication_on_cancellation_or_deadline() {
    let store = SharedPublicationStore::default();
    let mut owner =
        CodeIndexProductionOwnerV1::new(config(), store.clone()).expect("production owner");

    let cancelled = owner
        .build_and_publish(
            request("file.production.cancelled", 1_100_000),
            &CancelledControl,
        )
        .expect_err("cancelled run must not publish");
    assert!(matches!(
        cancelled,
        CodeIndexProductionErrorV1::Interrupted(CodeIndexInterruptionV1::Cancelled)
    ));
    assert!(
        store
            .load_active(&CodeIndexGenerationScopeV1::for_snapshot(
                &request("file.production.cancelled.scope", 1_100_000).snapshot,
            ))
            .expect("read publication state")
            .is_none()
    );

    let expired = owner
        .build_and_publish(
            request("file.production.expired", 1_100_000),
            &ExpiredControl,
        )
        .expect_err("expired run must not publish");
    assert!(matches!(
        expired,
        CodeIndexProductionErrorV1::Interrupted(CodeIndexInterruptionV1::DeadlineExceeded)
    ));
    assert!(
        store
            .load_active(&CodeIndexGenerationScopeV1::for_snapshot(
                &request("file.production.expired.scope", 1_100_000).snapshot,
            ))
            .expect("read publication state")
            .is_none()
    );
}

/// Width is sizing policy, never semantics. A generation built with the
/// per-file sweep running inline must be byte-identical to one built at full
/// machine width, same manifest, same chunks, same digests, same order.
#[test]
fn parallel_and_sequential_generations_are_byte_identical() {
    parallel_equivalence::assert_parallel_and_sequential_generations_are_byte_identical();
}

/// Restoring a sealed generation fans each file's exact-extraction authority
/// out across the indexing pool, so width must not change what comes back:
/// a decode with that sweep inline and a decode at full machine width must
/// restore the same rows in the same order, re-encoding to the same bytes.
#[test]
fn parallel_and_sequential_decodes_are_byte_identical() {
    parallel_equivalence::assert_parallel_and_sequential_decodes_are_byte_identical();
}

/// Sealing resolves each file's retained cross-file references against the
/// whole staged file set, one ordered fan-out over the indexing pool. Width
/// must not change which references bind or where the resulting edges sort.
#[test]
fn cross_file_resolution_is_width_invariant() {
    parallel_equivalence::assert_cross_file_resolution_is_width_invariant();
}

/// A build request over `(file_occurrence, logical_path, source)` Rust files
/// for the partitioned-codec fixtures; `changed_files` names the paths the
/// increment re-extracts.
fn partitioned_request(
    sources: &[(&str, &str, &str)],
    changed_files: BTreeSet<String>,
    sealed_at: i64,
) -> CodeIndexBuildRequestV1 {
    let mut identity = Sha256::new();
    let mut files = Vec::new();
    let mut captured_files = Vec::new();
    let mut receipts = Vec::new();
    for (index, &(occurrence, logical_path, source)) in sources.iter().enumerate() {
        identity.update(logical_path.as_bytes());
        identity.update([0]);
        identity.update(source.as_bytes());
        let file_occurrence_id = id::<FileOccurrenceId>(occurrence);
        files.push(SanitizedCodeFileV1 {
            file_occurrence_id: file_occurrence_id.clone(),
            logical_path: logical_path.to_owned(),
            language: Some(id::<LanguageId>("rust")),
            content_digest: content_digest(source.as_bytes()),
            disposition: SnapshotFileDispositionV1::Present,
        });
        captured_files.push(CodeIndexCapturedFileV1 {
            file_occurrence_id,
            sanitized_bytes: Arc::from(source.as_bytes()),
            sensitivity_level: tracedecay_domain::SensitivityLevelV1::Public,
        });
        receipts.push(id::<SanitizationReceiptId>(&format!(
            "receipt.partitioned.{index}"
        )));
    }
    CodeIndexBuildRequestV1 {
        resident_memory: std::sync::Arc::new(ProcessResidentMemoryV1::new(
            detected_process_resident_memory_limit_v1(),
        )),
        snapshot: SanitizedCodeSnapshotV1 {
            repository: id::<RepositoryId>("repository.production"),
            worktree: None,
            reference: None,
            source_revision: None,
            sanitizer_revision: id::<SanitizerRevision>("sanitizer.v1"),
            sanitization_receipts: receipts,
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

fn partitioned_codec_request(beta_value: u64, sealed_at: i64) -> CodeIndexBuildRequestV1 {
    let mut sources = vec![
        (
            "file.partitioned.alpha",
            "src/alpha.rs",
            "pub struct Alpha;\nimpl Alpha { pub fn call(&self) -> u64 { crate::beta::beta() } }\n",
        ),
        (
            "file.partitioned.beta",
            "src/beta.rs",
            if beta_value == 1 {
                "pub fn beta() -> u64 { 1 }\n"
            } else {
                "pub fn beta() -> u64 { 2 }\n"
            },
        ),
        (
            "file.partitioned.unresolved",
            "src/unresolved.rs",
            "pub fn unresolved() { missing_external(); }\n",
        ),
    ];
    sources.extend(SPARSE_FILLERS);
    sources.sort_by_key(|&(_, path, _)| path);
    let changed_files = if beta_value == 1 {
        BTreeSet::new()
    } else {
        BTreeSet::from(["src/beta.rs".to_owned()])
    };
    partitioned_request(&sources, changed_files, sealed_at)
}

/// Observe logical writes while the canonical store owns packing and parent binding.
struct ObservedPreparation<F> {
    inner: MemoryCodeIndexPreparationV1,
    observe: F,
    operation: ResidentMemoryOperationV1,
}

impl<F: FnMut(SealedGenerationSegmentPublicationV1<'_>)> CodeIndexPreparationPort
    for ObservedPreparation<F>
{
    fn bind_parent(
        &mut self,
        parent: &CodeIndexSealedGenerationV1,
    ) -> Result<(), CodeIndexPublicationStoreErrorV1> {
        self.inner.bind_parent(parent)
    }

    fn write_segment(
        &mut self,
        publication: SealedGenerationSegmentPublicationV1<'_>,
    ) -> Result<(), CodeIndexPublicationStoreErrorV1> {
        self.inner.write_segment(publication)?;
        (self.observe)(publication);
        Ok(())
    }

    fn segment_reader(&self) -> Arc<SealedSegmentReaderV1> {
        self.inner.segment_reader()
    }

    fn finalize_content_pack(
        &mut self,
        segments: &[SealedGenerationSegmentIdentityV1],
    ) -> Result<SealedGenerationContentRosterV1, CodeIndexPublicationStoreErrorV1> {
        self.inner.finalize_content_pack(segments)
    }

    fn pack_reader(&self) -> Arc<SealedSegmentReaderV1> {
        self.inner.pack_reader()
    }

    fn read_pass_factory(&self) -> Arc<SealedGenerationPackReadFactoryV1> {
        self.inner.read_pass_factory()
    }

    fn abort(self) -> Result<(), CodeIndexPublicationStoreErrorV1> {
        self.inner.abort()
    }
}

fn observed_preparation<F: FnMut(SealedGenerationSegmentPublicationV1<'_>)>(
    store: &mut MemorySealedPublicationStoreV1,
    generation: &CodeIndexPublishedGenerationV1,
    observe: F,
) -> ObservedPreparation<F> {
    let scope = generation.sealed_scope();
    let incumbent = store
        .load_active(&scope)
        .expect("load fixture incumbent")
        .map(|sealed| {
            sealed
                .metadata()
                .expect("incumbent metadata")
                .manifest()
                .generation_id
                .clone()
        });
    let operation = memory_operation();
    ObservedPreparation {
        inner: store
            .prepare(&scope, incumbent.as_ref(), &operation)
            .expect("prepare observed seal"),
        observe,
        operation,
    }
}

fn publish_fixture_parent(
    store: &mut MemorySealedPublicationStoreV1,
    generation: &CodeIndexPublishedGenerationV1,
    observe: impl FnMut(SealedGenerationSegmentPublicationV1<'_>),
) -> (PartitionedSealV1, CodeIndexSealedGenerationV1) {
    let mut preparation = observed_preparation(store, generation, observe);
    let operation = preparation.operation.clone();
    let publication = generation
        .stage_publication(&mut preparation, &operation)
        .expect("stage fixture parent");
    let sealed =
        PartitionedSealV1::from_preparation(publication.manifest_bytes().to_vec(), &preparation);
    store
        .commit(&mut preparation.inner, &publication)
        .expect("commit fixture parent");
    let parent = store
        .load_active(&generation.sealed_scope())
        .expect("load fixture parent")
        .expect("parent is active");
    (sealed, parent)
}

fn encode_fixture_child(
    store: &mut MemorySealedPublicationStoreV1,
    generation: &CodeIndexPublishedGenerationV1,
    parent: Option<&CodeIndexSealedGenerationV1>,
    observe: impl FnMut(SealedGenerationSegmentPublicationV1<'_>),
) -> PartitionedSealV1 {
    let mut preparation = observed_preparation(store, generation, observe);
    let manifest = generation
        .encode_partitioned_sealed_with_parent(parent, &mut preparation)
        .expect("encode fixture child");
    let sealed = PartitionedSealV1::from_preparation(manifest, &preparation);
    preparation.abort().expect("release observed staging");
    sealed
}

fn partitioned_codec_fixture() -> (
    CodeIndexPublishedGenerationV1,
    Vec<u8>,
    BTreeMap<String, Vec<u8>>,
) {
    let (child, _, manifest, segments) = partitioned_codec_fixture_with_parent();
    (child, manifest, segments)
}

/// The child fixture together with the parent generation its seal inherits
/// unchanged extents from. Re-encoding the child byte-exactly requires the
/// same parent, because pack inheritance is part of the sealed layout.
fn partitioned_codec_fixture_with_parent() -> (
    CodeIndexPublishedGenerationV1,
    CodeIndexPublishedGenerationV1,
    Vec<u8>,
    BTreeMap<String, Vec<u8>>,
) {
    let store = SharedPublicationStore::default();
    let mut owner = CodeIndexProductionOwnerV1::new(config(), store.clone())
        .expect("partitioned fixture owner");
    let first = owner
        .build_and_publish(partitioned_codec_request(1, 1_100_000), &ActiveControl)
        .expect("partitioned parent generation");
    let first = store.generation(&first);
    let mut encoding_store = MemorySealedPublicationStoreV1::default();
    let (_, parent) = publish_fixture_parent(&mut encoding_store, &first, |_| {});
    let second = owner
        .build_and_publish(partitioned_codec_request(2, 1_200_000), &ActiveControl)
        .expect("partitioned child generation");
    let second = store.generation(&second);
    let mut child_file_segments = 0;
    let sealed = encode_fixture_child(&mut encoding_store, &second, Some(&parent), |publication| {
        if matches!(
            publication,
            SealedGenerationSegmentPublicationV1::File { .. }
        ) {
            child_file_segments += 1;
        }
    });
    assert!(
        child_file_segments < second.snapshot().files.len(),
        "the child fixture must reuse at least one parent file segment"
    );
    assert!(
        !second.lineage().is_empty(),
        "the child fixture needs lineage"
    );
    assert!(
        !second.edges().is_empty(),
        "the child fixture needs edge evidence"
    );
    (
        second.as_ref().clone(),
        first.as_ref().clone(),
        sealed.manifest,
        sealed.segments,
    )
}

// The sealed generation revision is part of the authenticated manifest payload.
const PARTITIONED_FORMAT_STATE_DIGEST: &str =
    "sha256:8630148b857baea8d3c5fd4bc12b49be2a58547c7d51597c5f96c3a5d54f8aac";

#[test]
fn admitted_partitioned_source_refuses_before_decode_and_releases_parse_workspace() {
    let refused = SealedGenerationFileWindowsV1::open_admitted(b"not a JSON manifest", &mut |_| {
        Err(CodeIndexProductionErrorV1::Publication(
            CodeIndexPublicationStoreErrorV1::ResidentMemoryRefused(
                "fixture manifest admission".to_owned(),
            ),
        ))
    })
    .expect_err("admission must refuse before the decoder examines the input");
    assert!(matches!(
        refused,
        CodeIndexProductionErrorV1::Publication(
            CodeIndexPublicationStoreErrorV1::ResidentMemoryRefused(_)
        )
    ));

    let (expected, manifest, packs) = partitioned_codec_fixture();
    let admission_calls = Cell::new(0_usize);
    let payload_reads = Cell::new(0_usize);
    let refused = CodeIndexPublishedGenerationV1::decode_partitioned_sealed(
        &manifest,
        &SharedDecodedContentPoolV1::default(),
        |request, buffer| {
            payload_reads.set(payload_reads.get() + 1);
            read_pack_bytes(&packs, request, buffer)
        },
        &mut |_| {
            admission_calls.set(admission_calls.get() + 1);
            if admission_calls.get() == 1 {
                // Admit the envelope, then refuse the canonical DTO's first growth.
                Ok(())
            } else {
                Err(CodeIndexProductionErrorV1::Publication(
                    CodeIndexPublicationStoreErrorV1::ResidentMemoryRefused(
                        "fixture full manifest growth".to_owned(),
                    ),
                ))
            }
        },
    )
    .expect_err("full restoration must honor manifest admission before reading packs");
    assert!(matches!(
        refused,
        CodeIndexProductionErrorV1::Publication(
            CodeIndexPublicationStoreErrorV1::ResidentMemoryRefused(reason)
        ) if reason == "fixture full manifest growth"
    ));
    assert_eq!(admission_calls.get(), 2);
    assert_eq!(payload_reads.get(), 0);

    let admitted_manifest = Cell::new(0_usize);
    let restored = CodeIndexPublishedGenerationV1::decode_partitioned_sealed(
        &manifest,
        &SharedDecodedContentPoolV1::default(),
        |request, buffer| {
            assert!(
                admitted_manifest.get() > 0,
                "the manifest charge must remain held throughout payload restoration"
            );
            payload_reads.set(payload_reads.get() + 1);
            read_pack_bytes(&packs, request, buffer)
        },
        &mut |bytes| {
            admitted_manifest.set(bytes);
            Ok(())
        },
    )
    .expect("admitted full restoration succeeds");
    assert_eq!(
        restored.manifest().generation_id,
        expected.manifest().generation_id
    );
    assert!(payload_reads.get() > 0);
    assert!(
        admitted_manifest.get() > 0,
        "the caller releases its reservation only after the decoded result returns"
    );

    let mut required = Vec::new();
    let source = SealedGenerationFileWindowsV1::open_admitted(&manifest, &mut |bytes| {
        required.push(bytes);
        Ok(())
    })
    .expect("the admitted canonical source opens");
    assert_eq!(source.generation_id(), &expected.manifest().generation_id);
    let retained = required
        .pop()
        .expect("the final callback retains the source");
    assert_eq!(retained, source.retained_bytes());
    assert!(
        required
            .into_iter()
            .max()
            .expect("decode is admitted first")
            > retained
    );

    let mut largest_read = 0_u64;
    source
        .verify_segments(
            |_, _| false,
            |request, buffer| {
                let length = match request {
                    SealedGenerationSegmentReadV1::Whole { size_bytes, .. } => size_bytes,
                    SealedGenerationSegmentReadV1::Range { length, .. } => length,
                };
                largest_read = largest_read.max(length);
                read_pack_bytes(&packs, request, buffer)
            },
        )
        .expect("the same parsed source authenticates its physical and logical payloads");
    assert!(largest_read > 0 && largest_read <= source.verification_scratch_bytes() as u64);
}
const PARTITIONED_FORMAT_SEGMENTS: &[(&str, u64)] = &[
    (
        "sha256:49ac89476728e3983d94d2fa74f2844144dd800e6df4a82fe24484c5a7369518",
        1_769,
    ),
    (
        "sha256:6e4c2eb41590c8242bc01fa3a5e40a1deffd63151fd4dfab2d974ce1b776df9d",
        1_308,
    ),
    (
        "sha256:62d26b27c3923c9949db2f7e26747775a3bd1ebe926b86455c4e1ffd3f31e49f",
        1_087,
    ),
    (
        "sha256:ef62d426ea92910ad2ae2d7cb9bc6d584fdd0debde5a30918d8cd4a00ed12bef",
        1_088,
    ),
    (
        "sha256:c0a5aa353e56f3317dfb5d38a175c3f25a8fd08c066b2b9d315ec3bde9370ea3",
        1_089,
    ),
    (
        "sha256:abee205208fa97920822e3bb48bd3616d24b2e4534b28e7c0ab6455f6dd43777",
        1_084,
    ),
    (
        "sha256:05b2b5cacb27a7fe29f8917866421bd55346a0bc1747188fbb2c4412aa6f182f",
        1_087,
    ),
    (
        "sha256:4cfeb59ee222720d5ba08c1887a5cc5871ccf180193dedec51ebd2ed997b9ff1",
        1_089,
    ),
    (
        "sha256:f632d3a40d11ea6a9f92de9a140b6946e831963659dc0b89bfd3a7d388a4e185",
        1_088,
    ),
    (
        "sha256:463463a69b6779bd781c1f1e16107acdd17d699eebadc08780119b7273552bb3",
        1_364,
    ),
    (
        "sha256:165f48c378905b4ce90684ece5cab75ed183f64fb6dc297685e2971efc2c3cf8",
        121,
    ),
    (
        "sha256:c533708b147f5e43f09a12ee3127bbd64e534941e5cf073cf67ab3f4822fdb42",
        465,
    ),
    (
        "sha256:cfac493dd3ca30c60f7279e72b8d5db400dc22e47b405927954db971576dddf1",
        1_858,
    ),
    (
        "sha256:d9a3da7c730fc4958e219d5e7921b645f7e6731c6ce9d22dc9f3f622fe768ea1",
        3_984,
    ),
    (
        "sha256:0a5746563e2465439f54069e2dccc4972170d206bd5420a8955a3ebb863e9a51",
        1_329,
    ),
    (
        "sha256:273097cb57adc4f92277d3e1238825105adf9a23bd4494a43d5cda0bee510e51",
        1_338,
    ),
    (
        "sha256:40e0101a2244ae4d1a6232d909356b8577bb3606b95575dee2639fd65eb6213e",
        1_338,
    ),
    (
        "sha256:82df89e24eb0771ca1c6c31d05c262d1b971356e2ab26bf876eefc1c501edca8",
        1_338,
    ),
    (
        "sha256:84ad00e4dd24d6f67d4a2fa8379aefdeaf94c5fe3b525d7e4e0048e4e9ac700b",
        1_338,
    ),
    (
        "sha256:ffe8998ec315fd8954d2f0e5c05f56e6e5403afbb7c2a02882a60a9ffd3dcce2",
        1_338,
    ),
    (
        "sha256:f4ccf95c125276ed143d69c9d478f91ceb4107d8fb5c8bb1801cda81d8e4eaf1",
        1_338,
    ),
    (
        "sha256:a45cee5d0ac5b5e2da64db826421b5b414d7c96a75a18f68b71dc1a9fcbc2f04",
        1_338,
    ),
    (
        "sha256:e303343adb9c31758c787fe148e8e88cff01d183e26650d682a7013dbd042187",
        1_370,
    ),
    (
        "sha256:4ae2068fdf1dc444f1c34af2f270d0ce1313e6acef3a4c4cc2e797469796be7a",
        2_565,
    ),
    (
        "sha256:a222088a3f8a3b846e44eb924fe09389f047fe4fcb6957d31a1b5d308426661f",
        84,
    ),
    (
        "sha256:4e28da181f8c91d90cd5eccd0899f0bdf35c00e2591f2d342afb7428da3ceeac",
        4,
    ),
];

/// A sealed file segment stores each identity once: chunk ids, symbol
/// identities, file identities, symbol content digests, and WholeSymbol term
/// occurrences that the segment already determines are omitted (restore
/// rebuilds them; the round trip above proves it exactly).
#[test]
fn partitioned_file_segments_omit_the_identities_they_determine() {
    let (_, manifest, segments) = partitioned_codec_fixture();
    let sealed = PartitionedSealV1 { manifest, segments };
    let identities =
        CodeIndexPublishedGenerationV1::partitioned_segment_identities(&sealed.manifest)
            .expect("partitioned segment identities parse");
    let envelope: serde_json::Value =
        serde_json::from_slice(&sealed.manifest).expect("partitioned manifest JSON");
    let file_segment_count = envelope["generation"]["file_segments"]
        .as_array()
        .expect("file segment descriptors")
        .len();
    let files = &identities[..file_segment_count];
    let mut chunks = 0;
    let mut explicit_ids = 0;
    let mut whole_symbol_terms = 0;
    for identity in files {
        let encoded = sealed.logical_segment_bytes(&identity.digest, identity.size_bytes);
        let mut decoded = Vec::new();
        flate2::read::DeflateDecoder::new(encoded.as_slice())
            .read_to_end(&mut decoded)
            .expect("file segment inflates");
        let segment: serde_json::Value =
            serde_json::from_slice(&decoded).expect("file segment JSON");
        let artifacts = &segment["file"]["artifacts"];
        for symbol in artifacts["symbols"].as_array().expect("symbol rows") {
            for field in ["identity", "file_identity", "content_digest"] {
                assert!(
                    symbol.get(field).is_none(),
                    "a symbol row repeats its derivable {field}: {symbol}"
                );
            }
        }
        for chunk in artifacts["chunks"]["chunks"]
            .as_array()
            .expect("chunk rows")
        {
            chunks += 1;
            explicit_ids += usize::from(chunk.get("id").is_some());
            for term in chunk["exact_terms"].as_array().expect("exact term rows") {
                if term["kind"] == "whole_symbol" {
                    whole_symbol_terms += 1;
                    assert!(
                        term.get("symbol_occurrence_id").is_none(),
                        "a WholeSymbol term repeats its chunk's occurrence: {chunk}"
                    );
                }
            }
        }
    }
    assert!(
        chunks > 0 && whole_symbol_terms > 0,
        "the fixture must exercise both rules"
    );
    assert!(
        explicit_ids < chunks,
        "symbol chunks must omit their derivable ids ({explicit_ids} of {chunks} explicit)"
    );
}

#[test]
fn partitioned_codec_has_stable_bytes_and_round_trips() {
    let operation = memory_operation();
    let (expected, parent, manifest, segments) = partitioned_codec_fixture_with_parent();
    let layout = SealedGenerationPackLayoutV1::open(&manifest).expect("canonical pack layout");
    let envelope: serde_json::Value =
        serde_json::from_slice(&manifest).expect("partitioned manifest JSON");
    assert_eq!(
        envelope["generation"]["format_revision"], SEALED_GENERATION_FORMAT_REVISION_V1,
        "the canonical fixture pins the sealed generation revision"
    );
    assert_eq!(
        envelope["state_digest"], PARTITIONED_FORMAT_STATE_DIGEST,
        "the canonical manifest payload bytes changed"
    );
    let identities = CodeIndexPublishedGenerationV1::partitioned_segment_identities(&manifest)
        .expect("partitioned segment identities parse");
    let graph_page_digests = envelope["generation"]["code_graph_pages"]
        .as_array()
        .expect("code graph page descriptors")
        .iter()
        .map(|page| {
            page["page_digest"]
                .as_str()
                .expect("code graph page digest")
                .to_owned()
        })
        .collect::<BTreeSet<_>>();
    let index = &envelope["generation"]["resolution_index"];
    let resolution_index_digests = index["definitions"]
        .as_array()
        .expect("definition page descriptors")
        .iter()
        .chain(
            index["references"]
                .as_array()
                .expect("reference page descriptors"),
        )
        .chain([&index["import_aliases"]])
        .map(|page| {
            page["segment_digest"]
                .as_str()
                .expect("resolution index page digest")
                .to_owned()
        })
        .collect::<BTreeSet<_>>();
    assert!(!resolution_index_digests.is_empty());
    assert_eq!(
        identities
            .iter()
            .map(|identity| (identity.digest.as_str(), identity.size_bytes))
            .collect::<Vec<_>>(),
        PARTITIONED_FORMAT_SEGMENTS,
        "a file or evidence segment changed bytes"
    );
    assert_eq!(
        CodeIndexPublishedGenerationV1::partitioned_text_metadata(&manifest)
            .expect("partitioned text metadata parses")
            .generation_statistics(),
        &expected.generation_statistics().expect("fixture census"),
        "a sealed manifest carries the generation's own census"
    );

    // The census is a required field of this revision, not an optional one:
    // these same bytes minus that field are a decode failure naming it, so no
    // reader can serve a manifest whose census was never written.
    let mut censusless: serde_json::Value =
        serde_json::from_slice(&manifest).expect("partitioned manifest JSON");
    censusless["generation"]
        .as_object_mut()
        .expect("generation payload")
        .remove("statistics")
        .expect("a sealed manifest carries a census to remove");
    censusless["state_digest"] = serde_json::json!(format!(
        "sha256:{}",
        hex::encode(Sha256::digest(
            serde_json::to_vec(&censusless["generation"]).expect("census-less payload bytes")
        ))
    ));
    let censusless = serde_json::to_vec(&censusless).expect("census-less manifest bytes");
    let error = CodeIndexPublishedGenerationV1::partitioned_text_metadata(&censusless)
        .expect_err("a manifest without a census must not decode at this revision");
    assert!(
        error.to_string().contains("missing field `statistics`"),
        "a census-less manifest reached the wrong rejection: {error}"
    );

    // Decode at width two with three file segments: the third file read must
    // reuse a slot from the first window, so the bound below covers cross-window
    // buffer reuse and not just a single window. Width is sizing policy only.
    struct ForcedDecodeWidth;
    impl Drop for ForcedDecodeWidth {
        fn drop(&mut self) {
            tracedecay_code_index::parallelism::clear_forced_indexing_workers_for_test();
        }
    }
    tracedecay_code_index::parallelism::force_indexing_workers_for_test(2);
    let _forced_width = ForcedDecodeWidth;
    let window = CodeIndexPublishedGenerationV1::partitioned_decode_window_files();
    let file_segment_count = envelope["generation"]["file_segments"]
        .as_array()
        .expect("file segment descriptors")
        .len();
    assert!(
        window == 2 && file_segment_count > window,
        "the fixture must span more file segments than one decode window"
    );

    let file_evidence_digests = envelope["generation"]["file_evidence"]
        .as_array()
        .expect("file evidence descriptors")
        .iter()
        .map(|evidence| {
            evidence["segment_digest"]
                .as_str()
                .expect("file evidence digest")
                .to_owned()
        })
        .collect::<BTreeSet<_>>();
    assert!(
        !file_evidence_digests.is_empty(),
        "the fixture must seal file evidence"
    );
    // This revision requires each evidence descriptor's authenticated target
    // filter. A missing filter is not a permissive legacy manifest.
    let evidence_descriptors = envelope["generation"]["file_evidence"]
        .as_array()
        .expect("file evidence descriptors");
    for descriptor in evidence_descriptors {
        assert_eq!(
            descriptor["target_filter"].as_array().map(Vec::len),
            Some(4),
            "each sealed evidence descriptor has four target-filter words"
        );
    }
    let mut filterless = envelope.clone();
    filterless["generation"]["file_evidence"]
        .as_array_mut()
        .expect("file evidence descriptors")
        .first_mut()
        .expect("fixture has evidence")
        .as_object_mut()
        .expect("typed evidence descriptor")
        .remove("target_filter")
        .expect("filter must be present");
    let error =
        CodeIndexPublishedGenerationV1::partitioned_text_metadata(&reseal_manifest(filterless))
            .expect_err("a current-revision manifest without a target filter must be refused");
    assert!(
        error.to_string().contains("missing field `target_filter`"),
        "filterless manifest reached the wrong refusal: {error}"
    );
    // Buffer address -> its capacity after the last read it served.
    let mut file_buffers = BTreeMap::new();
    let mut file_evidence_buffers = BTreeMap::new();
    let largest_file_evidence = Cell::new(0_usize);
    let evidence_buffer_address = Cell::new(None);
    let segment_reads = RefCell::new(BTreeSet::new());
    let largest_file_segment = Cell::new(0_usize);
    let largest_evidence_page = Cell::new(0_usize);
    let evidence_buffer_capacity = Cell::new(0_usize);
    let restored = CodeIndexPublishedGenerationV1::decode_partitioned_sealed(
        &manifest,
        &SharedDecodedContentPoolV1::default(),
        |request, buffer| {
            let address = buffer as *const Vec<u8> as usize;
            let (pack_digest, pack_size, offset, length) = match request {
                SealedGenerationSegmentReadV1::Whole { digest, size_bytes } => {
                    (digest, size_bytes, 0, size_bytes)
                }
                SealedGenerationSegmentReadV1::Range {
                    digest,
                    size_bytes,
                    offset,
                    length,
                } => (digest, size_bytes, offset, length),
            };
            let content_pack = layout
                .content_packs()
                .packs
                .iter()
                .find(|pack| pack.digest == *pack_digest);
            let reading_content = content_pack.is_some();
            let digest = if let Some(pack) = content_pack {
                assert_eq!(pack_size, pack.size_bytes);
                &pack
                    .extents
                    .iter()
                    .find(|extent| extent.offset == offset && extent.size_bytes == length)
                    .expect("text decode reads one complete logical content extent")
                    .digest
            } else {
                assert_eq!(pack_digest, &layout.evidence_pack().digest);
                assert_eq!(pack_size, layout.evidence_pack().size_bytes);
                &layout.evidence_pack().digest
            };
            let length = usize::try_from(length).expect("segment range length");
            buffer.clear();
            // Exact growth, so a buffer's capacity records the largest read
            // it served rather than the allocator's amortized doubling.
            buffer.reserve_exact(length);
            read_pack_bytes(&segments, request, buffer)?;
            if reading_content && file_evidence_digests.contains(digest.as_str()) {
                largest_file_evidence.set(largest_file_evidence.get().max(length));
                file_evidence_buffers.insert(address, buffer.capacity());
            } else if reading_content {
                largest_file_segment.set(largest_file_segment.get().max(length));
                file_buffers.insert(address, buffer.capacity());
            } else {
                if let Some(first_address) = evidence_buffer_address.get() {
                    assert_eq!(
                        address, first_address,
                        "the evidence phase must reuse one Vec"
                    );
                } else {
                    evidence_buffer_address.set(Some(address));
                }
                largest_evidence_page.set(largest_evidence_page.get().max(length));
                evidence_buffer_capacity.set(buffer.capacity());
            }
            segment_reads
                .borrow_mut()
                .insert(digest.as_str().to_owned());
            Ok(())
        },
        // Buffer-reuse accounting excludes the independent admission policy.
        &mut |_| Ok(()),
    )
    .expect("partitioned bytes decode");
    assert!(
        segment_reads.borrow().is_disjoint(&graph_page_digests),
        "text decode must leave independently served graph pages untouched"
    );
    assert!(
        segment_reads
            .borrow()
            .is_disjoint(&resolution_index_digests),
        "text decode must leave the resolution index to successor builds"
    );
    let eagerly_decoded_digests = identities
        .iter()
        .map(|identity| identity.digest.as_str().to_owned())
        .filter(|digest| {
            !graph_page_digests.contains(digest) && !resolution_index_digests.contains(digest)
        })
        .collect::<BTreeSet<_>>();
    assert_eq!(
        *segment_reads.borrow(),
        eagerly_decoded_digests,
        "decode must read every segment but graph pages and resolution index pages"
    );
    let largest_file_segment = largest_file_segment.get();
    assert_eq!(
        file_buffers.len(),
        window,
        "file reads must cycle through exactly one buffer per decode window slot"
    );
    assert!(
        file_buffers.values().max() >= Some(&largest_file_segment)
            && file_buffers
                .values()
                .all(|&capacity| capacity <= largest_file_segment.next_power_of_two()),
        "each file buffer must be bounded by the largest file segment"
    );
    assert!(
        file_buffers.values().sum::<usize>() <= window * largest_file_segment.next_power_of_two(),
        "the file allocation must be bounded by {window} decode slots x the largest file segment"
    );
    let largest_file_evidence = largest_file_evidence.get();
    assert!(
        file_evidence_buffers.len() <= window
            && file_evidence_buffers
                .values()
                .all(|&capacity| capacity <= largest_file_evidence.next_power_of_two()),
        "file evidence reads must reuse one buffer per decode window slot, bounded by the largest file evidence segment"
    );
    assert!(
        evidence_buffer_capacity.get() >= largest_evidence_page.get()
            && evidence_buffer_capacity.get() <= largest_evidence_page.get().next_power_of_two(),
        "the evidence allocation must be bounded by the largest evidence page"
    );
    assert_eq!(
        sealed_clone_bindings(&restored, &operation),
        sealed_clone_bindings(&expected, &operation),
        "decode must restore every file's clone bodies"
    );
    let restored_seal = PartitionedSealV1::of(&restored);
    let expected_seal = PartitionedSealV1::of(&expected);
    assert_eq!(
        restored_seal, expected_seal,
        "decode must restore the same typed generation"
    );

    // Segment authentication without decoding, which graph replay verifies a
    // retained generation through: intact segments verify, and one flipped
    // byte in any of them is refused. Text decode authenticates only the file
    // and evidence segments it consumes; graph pages stay lazy and authenticate
    // when the graph store reads them.
    let read = |request: SealedGenerationSegmentReadV1<'_>, buffer: &mut Vec<u8>| {
        read_pack_bytes(&segments, request, buffer)
    };
    CodeIndexPublishedGenerationV1::verify_partitioned_sealed(&manifest, |_, _| false, read)
        .expect("the fixture's own segments must verify against its manifest");
    for (corrupted, size_bytes) in PARTITIONED_FORMAT_SEGMENTS {
        let logical_digest = id::<ManifestDigest>(corrupted);
        let physical = layout
            .resolve(SealedGenerationSegmentReadV1::Whole {
                digest: &logical_digest,
                size_bytes: *size_bytes,
            })
            .expect("golden logical segment maps to its physical extent");
        let (corrupted_pack, corrupted_offset) = match physical {
            SealedGenerationSegmentReadV1::Whole { digest, .. } => (digest, 0),
            SealedGenerationSegmentReadV1::Range { digest, offset, .. } => (digest, offset),
        };
        let flip = |request: SealedGenerationSegmentReadV1<'_>, buffer: &mut Vec<u8>| {
            let (digest, offset, length) = match request {
                SealedGenerationSegmentReadV1::Whole { digest, size_bytes } => {
                    (digest, 0, size_bytes)
                }
                SealedGenerationSegmentReadV1::Range {
                    digest,
                    offset,
                    length,
                    ..
                } => (digest, offset, length),
            };
            read(request, buffer)?;
            if digest == corrupted_pack
                && corrupted_offset >= offset
                && corrupted_offset - offset < length
            {
                let index = usize::try_from(corrupted_offset - offset)
                    .expect("corrupt byte lies inside the returned extent");
                buffer[index] ^= 1;
            }
            Ok(())
        };
        assert!(
            CodeIndexPublishedGenerationV1::verify_partitioned_sealed(
                &manifest,
                |_, _| false,
                flip
            )
            .is_err(),
            "one flipped byte in segment {corrupted} must fail authentication"
        );
        let decoded = CodeIndexPublishedGenerationV1::decode_partitioned_sealed(
            &manifest,
            &SharedDecodedContentPoolV1::default(),
            flip,
            &mut |_| Ok(()),
        );
        if graph_page_digests.contains(*corrupted) || resolution_index_digests.contains(*corrupted)
        {
            decoded.expect("text decode must not read a graph or resolution index page");
        } else {
            decoded.expect_err("a consumed corrupt segment must fail text decode");
        }
    }

    // Pack inheritance is part of the sealed layout, so a byte-exact re-seal
    // must bind the same parent the fixture bound rather than seal cold.
    let mut encoding_store = MemorySealedPublicationStoreV1::default();
    let (_, parent) = publish_fixture_parent(&mut encoding_store, &parent, |_| {});
    let reencoded = encode_fixture_child(&mut encoding_store, &restored, Some(&parent), |_| {});
    assert_eq!(reencoded.manifest, manifest);
    assert_eq!(
        reencoded.segments, segments,
        "round-trip physical packs changed bytes"
    );
    let original = PartitionedSealV1 { manifest, segments };
    for (digest, size_bytes) in PARTITIONED_FORMAT_SEGMENTS {
        let digest = id::<ManifestDigest>(digest);
        assert_eq!(
            reencoded.logical_segment_bytes(&digest, *size_bytes),
            original.logical_segment_bytes(&digest, *size_bytes),
            "round-trip segment {digest} changed bytes"
        );
    }
}

#[test]
fn partitioned_text_metadata_exposes_commitments_without_payload_reads() {
    let (expected, manifest, _) = partitioned_codec_fixture();
    let metadata = CodeIndexPublishedGenerationV1::partitioned_text_metadata(&manifest)
        .expect("authenticated text metadata");
    assert_eq!(
        metadata
            .source_commitments()
            .expect("verified source commitments"),
        expected
            .manifest()
            .source_commitments
            .as_ref()
            .expect("published generation commitments")
    );

    let error = CodeIndexPublishedGenerationV1::decode_partitioned_sealed(
        &manifest,
        &SharedDecodedContentPoolV1::default(),
        |_, _| {
            Err(CodeIndexProductionErrorV1::Contract(
                "payload segment requested".to_owned(),
            ))
        },
        &mut |_| Ok(()),
    )
    .expect_err("full decode must request payload segments");
    assert_eq!(
        error.to_string(),
        "code-index contract failed: payload segment requested"
    );
}

/// Live encoder bytes relabelled to a retired manifest revision, resealed
/// so they pass outer authentication and reach the revision gate.
fn relabel_to_revision(manifest: &[u8], revision: u32) -> Vec<u8> {
    let mut retired: serde_json::Value =
        serde_json::from_slice(manifest).expect("partitioned manifest JSON");
    retired["generation"]
        .as_object_mut()
        .expect("generation payload")
        .insert("format_revision".to_owned(), serde_json::json!(revision));
    retired["state_digest"] = serde_json::json!(format!(
        "sha256:{}",
        hex::encode(Sha256::digest(
            serde_json::to_vec(&retired["generation"]).expect("retired payload bytes")
        ))
    ));
    serde_json::to_vec(&retired).expect("retired manifest bytes")
}

/// Every reader that authenticates or decodes a manifest refuses a retired
/// revision with the typed rebuild error, before reading a single segment
/// byte. Only retention's descriptor projection abstains, because a store that
/// still holds a retired generation must stay plannable while the daemon
/// rebuilds past it.
#[test]
fn retired_partitioned_revision_is_refused_by_every_manifest_reader() {
    let (_, current, _) = partitioned_codec_fixture();
    for retired in [22, 23] {
        let manifest = relabel_to_revision(&current, retired);

        let segment_reads = Cell::new(0_usize);
        let read = |_: SealedGenerationSegmentReadV1<'_>, _: &mut Vec<u8>| {
            segment_reads.set(segment_reads.get() + 1);
            Err(CodeIndexProductionErrorV1::Contract(
                "a retired manifest must not request segments".to_owned(),
            ))
        };

        for refusal in [
            CodeIndexPublishedGenerationV1::partitioned_segment_identities(&manifest).err(),
            CodeIndexPublishedGenerationV1::partitioned_text_metadata(&manifest).err(),
            CodeIndexPublishedGenerationV1::verify_partitioned_sealed(
                &manifest,
                |_, _| false,
                read,
            )
            .err(),
            CodeIndexPublishedGenerationV1::decode_partitioned_sealed(
                &manifest,
                &SharedDecodedContentPoolV1::default(),
                read,
                &mut |_| Ok(()),
            )
            .err(),
        ] {
            let error =
                refusal.expect("a retired manifest revision must be refused, never migrated");
            assert!(
                matches!(
                    error,
                    CodeIndexProductionErrorV1::SupersededSealedGenerationRevision(revision)
                        if revision == retired
                ),
                "retired carrier reached the wrong rejection: {error}"
            );
            assert!(
                error.to_string().contains("will be rebuilt from source"),
                "a retired revision must tell the operator it rebuilds: {error}"
            );
        }
        assert_eq!(
            segment_reads.get(),
            0,
            "a retired manifest revision must be refused before any segment read"
        );

        // Retention's projection abstains instead, so the sweep that would
        // reclaim this generation's now-unreferenced segments still runs.
        assert_eq!(
            CodeIndexPublishedGenerationV1::partitioned_pack_identities_from_reader(
                manifest.as_slice(),
            )
            .expect("retention reader projects a retired manifest"),
            None,
        );
    }
}

/// Segment reuse is an optimization over a readable parent, never a
/// precondition for publishing: a parent sealed at a revision this build has
/// retired offers nothing to reuse, so the child re-encodes every one of its
/// own segments and still verifies and decodes completely. Refusing the
/// encoding instead would leave a store that holds a retired generation
/// unable to publish the rebuild meant to replace it.
#[test]
fn a_retired_parent_manifest_yields_no_reuse_instead_of_refusing_the_child() {
    let store = SharedPublicationStore::default();
    let mut owner = CodeIndexProductionOwnerV1::new(config(), store.clone())
        .expect("retired-parent fixture owner");
    let parent = owner
        .build_and_publish(partitioned_codec_request(1, 1_100_000), &ActiveControl)
        .expect("parent generation");
    let parent = store.generation(&parent);
    let mut encoding_store = MemorySealedPublicationStoreV1::default();
    let (parent_seal, parent) = publish_fixture_parent(&mut encoding_store, &parent, |_| {});
    let child = owner
        .build_and_publish(partitioned_codec_request(2, 1_200_000), &ActiveControl)
        .expect("child generation");
    let child = store.generation(&child);

    let mut encode = |parent: Option<&CodeIndexSealedGenerationV1>| {
        let mut file_segments = 0_usize;
        let sealed = encode_fixture_child(&mut encoding_store, &child, parent, |publication| {
            if matches!(
                publication,
                SealedGenerationSegmentPublicationV1::File { .. }
            ) {
                file_segments += 1;
            }
        });
        (sealed, file_segments)
    };
    let (reusing, reused_file_segments) = encode(Some(&parent));
    assert!(
        reused_file_segments < child.snapshot().files.len(),
        "the fixture child must reuse a segment from its readable parent"
    );

    let retired_parent = CodeIndexSealedGenerationV1::new(
        Arc::from(relabel_to_revision(
            &parent_seal.manifest,
            SEALED_GENERATION_FORMAT_REVISION_V1 - 1,
        )),
        Arc::new(move || parent.begin_read_pass()),
    );
    let (sealed, published_file_segments) = encode(Some(&retired_parent));
    assert_eq!(
        published_file_segments,
        child.snapshot().files.len(),
        "a retired parent offers no reuse, so every file segment is re-encoded"
    );
    // Pack inheritance is part of the sealed layout, so a child that reuses
    // its parent's packs addresses a different roster than one that encodes
    // cold. Both must still verify and decode to the same typed generation.
    assert_ne!(
        sealed.manifest, reusing.manifest,
        "a child that inherits its parent's packs addresses a different roster"
    );
    let cold_roster = SealedGenerationPackLayoutV1::open(&sealed.manifest)
        .expect("cold child layout")
        .content_packs()
        .clone();
    let reusing_roster = SealedGenerationPackLayoutV1::open(&reusing.manifest)
        .expect("reusing child layout")
        .content_packs()
        .clone();
    assert_eq!(
        cold_roster.packs.len(),
        1,
        "a child with no parent to inherit from writes one pack"
    );
    assert!(
        reusing_roster.packs.len() > 1,
        "a child that inherits from its parent addresses more than one pack"
    );

    CodeIndexPublishedGenerationV1::verify_partitioned_sealed(
        &sealed.manifest,
        |_, _| false,
        |request, buffer| sealed.read_pack(request, buffer),
    )
    .expect("a child encoded without reuse must be self-sufficient");
    assert_eq!(
        sealed
            .restore(&sealed.manifest)
            .map(|restored| PartitionedSealV1::of(&restored))
            .expect("the child decodes from its own segments"),
        PartitionedSealV1::of(&child),
        "no reuse must restore the same typed generation"
    );
}

/// Both public descriptor readers share one layout validator, so every
/// malformed descriptor mutation, including a descriptor without a page
/// table, must be refused by both. Only the outer authentication differs:
/// the full reader verifies the state digest itself, the retention
/// projection leaves that to its caller.
#[test]
fn partitioned_descriptor_readers_share_validation_without_sharing_authentication() {
    let (_, manifest, _) = partitioned_codec_fixture();
    let authenticated = CodeIndexPublishedGenerationV1::partitioned_pack_identities(&manifest)
        .expect("authenticate current manifest");
    assert_eq!(
        CodeIndexPublishedGenerationV1::partitioned_pack_identities_from_reader(
            manifest.as_slice(),
        )
        .expect("read caller-authenticated descriptors"),
        Some(authenticated.clone()),
    );
    let original: serde_json::Value = serde_json::from_slice(&manifest).expect("fixture envelope");

    // A missing page table is the retired pre-paging descriptor; a current
    // manifest revision carrying it is malformed for both readers.
    let mut historical = original.clone();
    historical["generation"]["generation_evidence"]
        .as_object_mut()
        .unwrap()
        .remove("pages")
        .expect("current descriptor carries evidence pages");
    let historical_bytes = reseal_manifest(historical);
    assert!(
        CodeIndexPublishedGenerationV1::partitioned_pack_identities(&historical_bytes).is_err(),
        "the full reader refuses an unpaged descriptor"
    );
    assert!(
        CodeIndexPublishedGenerationV1::partitioned_pack_identities_from_reader(
            historical_bytes.as_slice(),
        )
        .is_err(),
        "the retention reader refuses an unpaged descriptor"
    );

    for mutation in [
        "empty_pages",
        "null_pages",
        "duplicate_ordinal",
        "out_of_order",
        "zero_page",
        "oversized_page",
        "aggregate_mismatch",
        "aggregate_maximum",
        "missing_file",
        "wrong_file_key",
        "wrong_file_binding",
    ] {
        let mut envelope = original.clone();
        let generation = &mut envelope["generation"];
        match mutation {
            "empty_pages" => generation["generation_evidence"]["pages"] = serde_json::json!([]),
            "null_pages" => generation["generation_evidence"]["pages"] = serde_json::Value::Null,
            "duplicate_ordinal" => {
                let pages = generation["generation_evidence"]["pages"]
                    .as_array_mut()
                    .unwrap();
                pages.push(pages[0].clone());
            }
            "out_of_order" => {
                generation["generation_evidence"]["pages"][0]["page_ordinal"] = serde_json::json!(1)
            }
            "zero_page" => {
                generation["generation_evidence"]["pages"][0]["page_size_bytes"] =
                    serde_json::json!(0)
            }
            "oversized_page" => {
                generation["generation_evidence"]["pages"][0]["page_size_bytes"] =
                    serde_json::json!(256 * 1024 + 1)
            }
            "aggregate_mismatch" => {
                generation["generation_evidence"]["segment_size_bytes"] = serde_json::json!(1)
            }
            "aggregate_maximum" => {
                generation["generation_evidence"]["segment_size_bytes"] =
                    serde_json::json!(u64::MAX)
            }
            "missing_file" => {
                generation["file_segments"].as_array_mut().unwrap().pop();
            }
            "wrong_file_key" => generation["file_segments"][0]["file_key"] = serde_json::json!(1),
            "wrong_file_binding" => {
                generation["file_segments"][0]["file_occurrence_id"] =
                    serde_json::json!("file.foreign")
            }
            _ => unreachable!(),
        }
        // Authenticate the mutation so refusal exercises descriptors rather
        // than being masked by the full reader's outer digest check.
        let bytes = reseal_manifest(envelope);
        assert!(
            CodeIndexPublishedGenerationV1::partitioned_pack_identities(&bytes).is_err(),
            "full reader accepted {mutation}"
        );
        assert!(
            CodeIndexPublishedGenerationV1::partitioned_pack_identities_from_reader(
                bytes.as_slice()
            )
            .is_err(),
            "retention reader accepted {mutation}"
        );
    }

    let mut unauthenticated = original;
    unauthenticated["state_digest"] = serde_json::json!(format!("sha256:{}", "0".repeat(64)));
    let bytes = serde_json::to_vec(&unauthenticated).expect("unauthenticated envelope");
    assert!(
        matches!(
            CodeIndexPublishedGenerationV1::partitioned_pack_identities(&bytes),
            Err(CodeIndexProductionErrorV1::Contract(message))
                if message == "sealed generation manifest state digest does not match its payload"
        ),
        "an unauthenticated envelope must be refused as a digest mismatch"
    );
    assert_eq!(
        CodeIndexPublishedGenerationV1::partitioned_pack_identities_from_reader(bytes.as_slice())
            .expect("retention leaves outer authentication to its caller"),
        Some(authenticated),
    );
}

/// A different extractor revision invalidates every parent file segment,
/// including source files whose bytes are unchanged.
#[test]
fn partitioned_encode_rewrites_file_segments_across_extractor_revisions() {
    let store = SharedPublicationStore::default();
    let mut owner =
        CodeIndexProductionOwnerV1::new(config(), store.clone()).expect("revision fixture owner");
    let parent = owner
        .build_and_publish(partitioned_codec_request(1, 1_100_000), &ActiveControl)
        .expect("revision parent generation");
    let parent = store.generation(&parent);
    let parent_seal = PartitionedSealV1::of(&parent);
    let mut parent_envelope: serde_json::Value =
        serde_json::from_slice(&parent_seal.manifest).expect("parent manifest JSON");
    let mut historical_manifest: CodeGenerationManifestV1 =
        serde_json::from_value(parent_envelope["generation"]["manifest"].clone())
            .expect("parent generation manifest");
    let (_, revision) = historical_manifest
        .extractor_revisions
        .iter_mut()
        .find(|(language, _)| language.as_str() == "rust")
        .expect("Rust extractor revision");
    *revision = ExtractorRevision::new("extractor.rust.v3").expect("historical extractor revision");
    historical_manifest.seal.expected_digest =
        expected_seal_digest(&historical_manifest).expect("historical manifest seal");
    parent_envelope["generation"]["manifest"] =
        serde_json::to_value(&historical_manifest).expect("historical manifest JSON");
    let historical_parent = reseal_manifest(parent_envelope);
    let historical = parent_seal
        .restore(&historical_parent)
        .expect("historical extractor manifest restores its authenticated parent packs");
    assert_eq!(historical.manifest(), &historical_manifest);
    let mut encoding_store = MemorySealedPublicationStoreV1::default();
    let (_, historical_parent) = publish_fixture_parent(&mut encoding_store, &historical, |_| {});

    let child = owner
        .build_and_publish(partitioned_codec_request(2, 1_200_000), &ActiveControl)
        .expect("revision child generation");
    let child = store.generation(&child);
    let mut published_files = 0;
    encode_fixture_child(
        &mut encoding_store,
        &child,
        Some(&historical_parent),
        |publication| {
            if matches!(
                publication,
                SealedGenerationSegmentPublicationV1::File { .. }
            ) {
                published_files += 1;
            }
        },
    );

    assert_eq!(
        published_files,
        child.snapshot().files.len(),
        "no file segment may cross an extractor revision"
    );
}

fn assert_reused_segment_descriptors_stable(parent_manifest: &[u8], child_manifest: &[u8]) {
    let parent: serde_json::Value =
        serde_json::from_slice(parent_manifest).expect("parent manifest JSON");
    let child: serde_json::Value =
        serde_json::from_slice(child_manifest).expect("child manifest JSON");
    let parent_segments = parent["generation"]["file_segments"]
        .as_array()
        .expect("parent file segments");
    let child_segments = child["generation"]["file_segments"]
        .as_array()
        .expect("child file segments");
    for child_segment in child_segments {
        let Some(parent_segment) = parent_segments.iter().find(|parent_segment| {
            parent_segment["segment_digest"] == child_segment["segment_digest"]
        }) else {
            continue;
        };
        assert_eq!(
            child_segment, parent_segment,
            "a reused content-addressed segment must keep a generation-independent descriptor"
        );
    }
}

fn file_segment_digests_by_path(manifest: &[u8]) -> BTreeMap<String, String> {
    let manifest: serde_json::Value =
        serde_json::from_slice(manifest).expect("partitioned manifest JSON");
    let files = manifest["generation"]["snapshot"]["files"]
        .as_array()
        .expect("snapshot files");
    manifest["generation"]["file_segments"]
        .as_array()
        .expect("file segment descriptors")
        .iter()
        .map(|segment| {
            let file_key = usize::try_from(segment["file_key"].as_u64().expect("file segment key"))
                .expect("file segment key fits usize");
            let path = files[file_key]["logical_path"]
                .as_str()
                .expect("snapshot logical path")
                .to_owned();
            let digest = segment["segment_digest"]
                .as_str()
                .expect("file segment digest")
                .to_owned();
            (path, digest)
        })
        .collect()
}

/// Only the edited file emits a newly encoded logical segment. Unchanged
/// segments keep their exact bytes while the writer assembles a self-contained
/// content pack; generation evidence is published and committed separately.
#[test]
fn partitioned_encode_publishes_only_the_edited_file_segment() {
    let store = SharedPublicationStore::default();
    let mut owner =
        CodeIndexProductionOwnerV1::new(config(), store.clone()).expect("delta fixture owner");
    let parent = owner
        .build_and_publish(partitioned_codec_request(1, 1_100_000), &ActiveControl)
        .expect("delta parent generation");
    let parent = store.generation(&parent);
    let mut encoding_store = MemorySealedPublicationStoreV1::default();
    let (parent_seal, parent_sealed) = publish_fixture_parent(&mut encoding_store, &parent, |_| {});
    let parent_manifest = parent_seal.manifest;
    let child = owner
        .build_and_publish(partitioned_codec_request(2, 1_200_000), &ActiveControl)
        .expect("delta child generation");
    let child = store.generation(&child);

    let mut published_files = Vec::new();
    let mut published_evidence_pages = BTreeSet::new();
    let mut committed_evidence_pages = None;
    let child_seal = encode_fixture_child(
        &mut encoding_store,
        &child,
        Some(&parent_sealed),
        |publication| match publication {
            SealedGenerationSegmentPublicationV1::File { digest, bytes } => {
                published_files.push((digest.as_str().to_owned(), bytes.len()));
            }
            SealedGenerationSegmentPublicationV1::FileEvidence { .. }
            | SealedGenerationSegmentPublicationV1::ResolutionIndex { .. }
            | SealedGenerationSegmentPublicationV1::CodeGraphPage { .. } => {}
            SealedGenerationSegmentPublicationV1::GenerationEvidencePage {
                page_ordinal, ..
            } => {
                published_evidence_pages.insert(page_ordinal);
            }
            SealedGenerationSegmentPublicationV1::GenerationEvidenceCommit {
                page_count, ..
            } => {
                assert!(
                    committed_evidence_pages.replace(page_count).is_none(),
                    "generation evidence must commit exactly once"
                );
            }
        },
    );
    let child_manifest = child_seal.manifest;

    assert!(
        child.snapshot().files.len() > published_files.len(),
        "the fixture must carry unchanged files beside the edited one"
    );
    let parent_file_digests = file_segment_digests_by_path(&parent_manifest);
    let child_file_digests = file_segment_digests_by_path(&child_manifest);
    assert_eq!(
        child_file_digests.get("src/alpha.rs"),
        parent_file_digests.get("src/alpha.rs"),
        "the unchanged caller must reuse its file segment"
    );
    assert_eq!(
        child_file_digests.get("src/unresolved.rs"),
        parent_file_digests.get("src/unresolved.rs"),
        "the unchanged unresolved fixture must reuse its file segment"
    );
    assert_ne!(
        child_file_digests.get("src/beta.rs"),
        parent_file_digests.get("src/beta.rs"),
        "the edited file must replace its file segment"
    );
    let replaced_file_digests = child_file_digests
        .iter()
        .filter_map(|(path, digest)| {
            (parent_file_digests.get(path) != Some(digest)).then_some(digest.clone())
        })
        .collect::<BTreeSet<_>>();
    assert_eq!(
        published_files
            .iter()
            .map(|(digest, _)| digest.clone())
            .collect::<BTreeSet<_>>(),
        replaced_file_digests,
        "the encoder must publish exactly the replaced file segments"
    );
    assert_eq!(
        committed_evidence_pages,
        Some(
            u32::try_from(published_evidence_pages.len())
                .expect("published evidence page count fits u32")
        ),
        "the commit must cover every published evidence page"
    );

    assert_reused_segment_descriptors_stable(&parent_manifest, &child_manifest);
}

/// The carried-forward file of the increment wedge: several clone bodies whose
/// sorted-by-id order differs from source order, with `walk_one` above
/// `MIN_AUTOMATIC_CLONE_BODY_TOKENS_V1` (eligible) and the rest below it
/// (excluded as too small), so both eligibility classes ride the reused segment.
const INCREMENT_WEDGE_CARRIED_SOURCE: &str = concat!(
    "pub fn walk_one(items: &[u32]) -> u32 {\n",
    "    let mut total = 0;\n",
    "    for item in items.iter().copied() {\n",
    "        if item % 2 == 0 { total += item; } else { total += item * 3 + 1; }\n",
    "    }\n",
    "    total.wrapping_mul(7).wrapping_add(11)\n",
    "}\n",
    "pub fn walk_two(items: &[u32]) -> u32 { items.iter().copied().filter(|i| i % 3 == 0).sum() }\n",
    "pub fn walk_three(items: &[u32]) -> u32 { items.iter().copied().filter(|i| i % 5 == 0).sum() }\n",
    "pub fn walk_four(items: &[u32]) -> u32 { items.iter().copied().filter(|i| i % 7 == 0).sum() }\n",
    "pub fn walk_five(items: &[u32]) -> u32 { items.iter().copied().filter(|i| i % 11 == 0).sum() }\n",
);

/// The one-edit increment the daemon publishes: one re-extracted file beside
/// a carried-forward file whose segment the child reuses from the parent.
fn increment_wedge_request(edited_value: u64, sealed_at: i64) -> CodeIndexBuildRequestV1 {
    let edited = if edited_value == 1 {
        "pub fn edited() -> u64 { 1 }\n"
    } else {
        "pub fn edited() -> u64 { 2 }\npub fn appended_marker() -> u64 { 1103 }\n"
    };
    let sources = [
        (
            "file.wedge.carried",
            "src/carried.rs",
            INCREMENT_WEDGE_CARRIED_SOURCE,
        ),
        ("file.wedge.edited", "src/edited.rs", edited),
    ];
    let changed_files = if edited_value == 1 {
        BTreeSet::new()
    } else {
        BTreeSet::from(["src/edited.rs".to_owned()])
    };
    partitioned_request(&sources, changed_files, sealed_at)
}

/// Every clone body occurrence per file path, in the order the file carries
/// them, read back through the generation's sealed lexical page source.
fn sealed_clone_bindings(
    generation: &CodeIndexPublishedGenerationV1,
    operation: &ResidentMemoryOperationV1,
) -> BTreeMap<String, Vec<CloneBodyOccurrenceV1>> {
    let mut source = PartitionedSealV1::of(generation)
        .lexical_source(64, 1 << 20, operation)
        .expect("sealed generation opens as a lexical source");
    let mut read_pack = source
        .begin_read_pass(&ActiveControl)
        .expect("begin clone-body read");
    let mut bindings: BTreeMap<String, Vec<CloneBodyOccurrenceV1>> = BTreeMap::new();
    loop {
        match source
            .next_page(&ActiveControl, read_pack.as_mut())
            .expect("sealed generation pages")
        {
            VerifiedSealedLexicalPageReadV1::Page(page) => {
                for body in page.clone_bodies() {
                    bindings
                        .entry(body.occurrence.path.clone())
                        .or_default()
                        .push(body.occurrence.clone());
                }
            }
            VerifiedSealedLexicalPageReadV1::Complete(_) => return bindings,
        }
    }
}

/// The daemon publishes a one-file increment with parent-segment reuse and
/// then projects its text through `open_partitioned_sealed`, admitting every
/// restored file under `CodeFileIndexArtifactsV1::validate`. A carried-forward
/// file's clone bodies must come back through that sealed path bound to the
/// same file symbols, in the same strict order, with the same payload digests
/// the in-memory generation published; otherwise the text projection refuses
/// the generation and the index never serves the edit.
#[test]
fn carried_forward_clone_bodies_admit_through_the_reused_sealed_segment() {
    let store = SharedPublicationStore::default();
    let mut owner =
        CodeIndexProductionOwnerV1::new(config(), store.clone()).expect("increment owner");
    let parent_request = increment_wedge_request(1, 1_100_000);
    let parent_operation = parent_request.resident_memory.begin_operation();
    let parent = owner
        .build_and_publish(parent_request, &ActiveControl)
        .expect("parent generation");
    let parent = store.generation(&parent);
    let mut encoding_store = MemorySealedPublicationStoreV1::default();
    let mut parent_file_segments = 0;
    let (parent_seal, parent_sealed) =
        publish_fixture_parent(&mut encoding_store, &parent, |publication| {
            if matches!(
                publication,
                SealedGenerationSegmentPublicationV1::File { .. }
            ) {
                parent_file_segments += 1;
            }
        });
    let parent_manifest = parent_seal.manifest;
    assert_eq!(
        parent_file_segments,
        parent.snapshot().files.len(),
        "a parentless encoding publishes every file segment"
    );
    let child_request = increment_wedge_request(2, 1_200_000);
    let child_operation = child_request.resident_memory.begin_operation();
    let child = owner
        .build_and_publish(child_request, &ActiveControl)
        .expect("child generation");
    let child = store.generation(&child);
    let mut child_file_segments = 0;
    let child_seal = encode_fixture_child(
        &mut encoding_store,
        &child,
        Some(&parent_sealed),
        |publication| {
            if matches!(
                publication,
                SealedGenerationSegmentPublicationV1::File { .. }
            ) {
                child_file_segments += 1;
            }
        },
    );
    let child_manifest = child_seal.manifest;
    let segments = child_seal.segments;
    // Counted at the publisher, not inferred from store growth: a re-encoded
    // carried file hashes to its parent's digest (the encoder writes the
    // generation as a marker), so only the publication itself proves the
    // carried file took the `Reused(descriptor)` path this test exercises.
    let parent_file_digests = file_segment_digests_by_path(&parent_manifest);
    let child_file_digests = file_segment_digests_by_path(&child_manifest);
    let replaced_file_segments = child_file_digests
        .iter()
        .filter(|(path, digest)| parent_file_digests.get(*path) != Some(*digest))
        .count();
    assert_eq!(
        child_file_segments, replaced_file_segments,
        "only replaced file segments may be published"
    );
    assert_eq!(
        child_file_digests.get("src/carried.rs"),
        parent_file_digests.get("src/carried.rs"),
        "the carried file must keep its parent's content address"
    );
    assert_ne!(
        child_file_digests.get("src/edited.rs"),
        parent_file_digests.get("src/edited.rs"),
        "the edited file must replace its parent's content address"
    );

    let expected = sealed_clone_bindings(&child, &child_operation);
    let carried = expected
        .get("src/carried.rs")
        .expect("carried file is in the child generation");
    assert!(
        carried.len() >= 2,
        "the carried file needs several clone bodies to pin their order: {carried:#?}"
    );
    assert!(
        carried
            .iter()
            .any(|body| body.eligibility == CloneBodyEligibilityV1::Eligible),
        "the carried file needs an eligible clone body: {carried:#?}"
    );
    assert!(
        carried.iter().any(|body| matches!(
            body.eligibility,
            CloneBodyEligibilityV1::ExcludedTooSmall { .. }
        )),
        "the carried file needs a too-small clone body: {carried:#?}"
    );

    let envelope: serde_json::Value =
        serde_json::from_slice(&child_manifest).expect("child manifest JSON");
    let state_digest = id::<ManifestDigest>(
        envelope["state_digest"]
            .as_str()
            .expect("child state digest"),
    );
    let segments = Arc::new(segments);
    let mut source = VerifiedSealedLexicalPageSourceV1::open_partitioned_sealed(
        &child_manifest,
        state_digest,
        move |_control, _layout| {
            let segments = Arc::clone(&segments);
            let read_pack: Box<SealedGenerationPackReadPassV1> =
                Box::new(move |request, buffer, _control| {
                    read_pack_bytes(&segments, request, buffer)
                });
            Ok(read_pack)
        },
        64,
        1 << 20,
        &child_operation,
    )
    .expect("child manifest opens through the daemon's text projection path");
    let mut read_pack = source
        .begin_read_pass(&ActiveControl)
        .expect("begin carried clone-body read");

    let mut restored: BTreeMap<String, Vec<CloneBodyOccurrenceV1>> = BTreeMap::new();
    let receipt = loop {
        match source
            .next_page(&ActiveControl, read_pack.as_mut())
            .expect("every carried and re-extracted file admits under sealed validation")
        {
            VerifiedSealedLexicalPageReadV1::Page(page) => {
                for body in page.clone_bodies() {
                    restored
                        .entry(body.occurrence.path.clone())
                        .or_default()
                        .push(body.occurrence.clone());
                }
            }
            VerifiedSealedLexicalPageReadV1::Complete(receipt) => break receipt,
        }
    };
    let expected_total = expected.values().map(Vec::len).sum::<usize>();
    assert_eq!(receipt.total_clone_bodies(), expected_total as u64);
    assert_eq!(
        restored, expected,
        "sealed decode must yield the clone binding the in-memory generation published"
    );
    // Segment reuse is sound only because a carried-forward file's clone
    // binding is generation-independent: the parent's segment bytes restore
    // under the child's manifest to exactly the child's in-memory binding,
    // which differs from the parent's only in the generation it now serves.
    let rebound_from_parent = sealed_clone_bindings(&parent, &parent_operation)
        .remove("src/carried.rs")
        .expect("carried file is in the parent generation")
        .into_iter()
        .map(|mut occurrence| {
            occurrence.source_generation = child.manifest().generation_id.clone();
            occurrence.snapshot_digest = child.manifest().snapshot_digest.clone();
            occurrence
        })
        .collect::<Vec<_>>();
    assert_eq!(
        &rebound_from_parent, carried,
        "a carried-forward file keeps its parent clone binding across generations"
    );
}

/// A Python suite that is empty or only comments is a missing clone
/// candidate. Emitting its zero-width span used to fail chunk identity
/// (`clone_body_empty_span`) and refuse the whole generation (#3401). The
/// stub stays a symbol; the neighboring function still publishes.
#[test]
fn empty_python_clone_bodies_do_not_refuse_the_generation() {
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
    request.captured_files[0].sanitized_bytes = Arc::from(PYTHON_SOURCE.as_bytes());

    let operation = request.resident_memory.begin_operation();
    let generation = applying_owner()
        .build_and_publish(request, &ActiveControl)
        .expect("one empty Python suite must not refuse the generation");
    let generation = cold_generation(&generation);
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
    let bindings = sealed_clone_bindings(&generation, &operation);
    assert!(
        bindings
            .values()
            .flatten()
            .all(|body| !body.body_span.is_empty()),
        "published clone bodies must stay non-empty: {bindings:?}"
    );
}

/// Every function body keeps a conservative and a rename clone-token stream
/// for the life of the generation, so their resident form bounds what one
/// index holds. On this 500-file fixture the generation retains 12,203,554
/// bytes with compact streams; one 48-byte enum per token, with the rename
/// stream repeated in full, held another 6.9 MB of token streams on top.
#[test]
fn a_500_file_generation_holds_its_clone_streams_within_the_resident_budget() {
    const RESIDENT_BUDGET_BYTES: u64 = 13_500_000;

    let mut request = request("file.resident.seed", 1_100_000);
    request.snapshot.files.clear();
    request.snapshot.sanitization_receipts.clear();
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
        request.snapshot.files.push(SanitizedCodeFileV1 {
            file_occurrence_id: file_occurrence_id.clone(),
            logical_path: path,
            language: Some(id::<LanguageId>("rust")),
            content_digest: content_digest(source.as_bytes()),
            disposition: SnapshotFileDispositionV1::Present,
        });
        request
            .snapshot
            .sanitization_receipts
            .push(id::<SanitizationReceiptId>(&format!(
                "receipt.resident.{ordinal:03}"
            )));
        request.captured_files.push(CodeIndexCapturedFileV1 {
            file_occurrence_id,
            sanitized_bytes: Arc::from(source.as_bytes()),
            sensitivity_level: tracedecay_domain::SensitivityLevelV1::Public,
        });
    }
    request.snapshot.content_identity = content_digest(&identity.finalize());

    let generation = applying_owner()
        .build_and_publish(request, &ActiveControl)
        .expect("generation publishes");
    let generation = cold_generation(&generation);

    assert_eq!(generation.symbols().symbols.len(), 1_000);
    let retained = generation.retained_bytes();
    assert!(
        retained <= RESIDENT_BUDGET_BYTES,
        "a 500-file generation retains {retained} bytes, over its {RESIDENT_BUDGET_BYTES}-byte budget"
    );
}
