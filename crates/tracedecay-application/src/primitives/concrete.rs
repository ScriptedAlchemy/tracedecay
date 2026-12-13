use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;

use tracedecay_contracts::retrieval::{
    PrimitiveFailure, PrimitiveFailureKind, SourceReadModeV1, SourceReadPortContext,
    SourceReadPortFuture, SourceReadPortOutcome, SourceReadPrimitivePort,
    SourceReadPrimitiveRequest,
};
use tracedecay_contracts::{
    ApplicationContractError, OpaqueCursor, OperationBudgetUsage, RequestAdmission, RequestContext,
    ResolvedScope,
};
use tracedecay_domain::{CodeGenerationId, CursorBindingMismatchV1, CursorBindingV1, UtcMicros};
use tracedecay_runtime_core::db::Database;
use tracedecay_runtime_core::path_safety::plain_host_path;

use super::symbol_graph::{SymbolGraphCursorFuture, SymbolGraphCursorPort, SymbolGraphPageClaim};
use tracedecay_graph_query::SourceReadContext;
use tracedecay_graph_query::context::read_modes::{LineRange, ReadMode};
use tracedecay_graph_query::context::source_read::{SourceReadRequest, read_source};
use tracedecay_temporal_query::cursor::SessionCursorAuthenticator;
use tracedecay_temporal_query::cursor::{CursorError, StableSortKey, encode_cursor, verify_cursor};
use tracedecay_temporal_query::snapshot::TemporalExecutionSnapshot;

/// Production source-read adapter bound to one admitted project root.
///
/// Construction validates the runtime's project and root identities before
/// capturing its filesystem/cache authority. Reads never consult the runtime
/// facade again, so it cannot later redirect a graph read or its cache key.
pub struct SourceReadAdapter {
    project_root: PathBuf,
    database: Database,
    read_only: bool,
    code_graph: Arc<dyn tracedecay_graph_query::CodeGraphProjectionReadPort>,
    scope: ResolvedScope,
}

impl SourceReadAdapter {
    #[cfg(any(test, feature = "test-helpers"))]
    pub fn new(
        source_runtime: Arc<SourceReadContext>,
        code_graph: Arc<dyn tracedecay_graph_query::CodeGraphProjectionReadPort>,
        scope: ResolvedScope,
    ) -> Result<Self, ApplicationContractError> {
        let admitted_project_root = plain_host_path(source_runtime.project_root());
        Self::new_bound(source_runtime, code_graph, scope, &admitted_project_root)
    }

    pub fn new_bound(
        source_runtime: Arc<SourceReadContext>,
        code_graph: Arc<dyn tracedecay_graph_query::CodeGraphProjectionReadPort>,
        scope: ResolvedScope,
        admitted_project_root: &Path,
    ) -> Result<Self, ApplicationContractError> {
        scope.validate()?;
        if source_runtime.project_id() != scope.project_id.as_str() {
            return Err(source_binding_error());
        }
        let project_root = source_runtime.project_root();
        // The admitted root arrives through a file URL, which cannot carry the
        // Windows `\\?\` verbatim prefix `canonicalize` gives the runtime root,
        // so the runtime root is compared in the spelling a URL can publish.
        if plain_host_path(project_root) != admitted_project_root {
            return Err(source_binding_error());
        }
        Ok(Self {
            project_root: project_root.to_path_buf(),
            database: source_runtime.db().clone(),
            read_only: source_runtime.is_read_only(),
            code_graph,
            scope,
        })
    }
}

impl SourceReadPrimitivePort for SourceReadAdapter {
    fn source_read<'a>(
        &'a self,
        context: SourceReadPortContext<'a>,
        request: &'a SourceReadPrimitiveRequest,
    ) -> SourceReadPortFuture<'a> {
        Box::pin(tracing::Instrument::instrument(
            async move {
                if context.request.scope() != &self.scope || request.validate().is_err() {
                    return source_read_failed(context.observed_at);
                }
                match self.read(context, request).await {
                    Ok(result) => SourceReadPortOutcome::Completed {
                        result,
                        finished_at: context.observed_at,
                        budget: OperationBudgetUsage::default(),
                    },
                    Err(()) => source_read_failed(context.observed_at),
                }
            },
            tracing::trace_span!("usecases.primitives.source_read"),
        ))
    }
}

impl SourceReadAdapter {
    async fn read(
        &self,
        context: SourceReadPortContext<'_>,
        request: &SourceReadPrimitiveRequest,
    ) -> Result<tracedecay_contracts::retrieval::SourceReadResultV1, ()> {
        let mode = source_read_mode(request.mode);
        let line_range = match request.mode {
            SourceReadModeV1::Lines => Some(
                request
                    .lines
                    .as_deref()
                    .and_then(LineRange::parse)
                    .ok_or(())?,
            ),
            SourceReadModeV1::Full | SourceReadModeV1::Map | SourceReadModeV1::Signatures => None,
        };
        let cancellation = tracedecay_graph_query::request_graph_cancellation(context.request);
        let verified = self
            .code_graph
            .open(tracedecay_graph_query::CodeGraphReadRequest::new(
                context.request,
                context.observed_at,
                Arc::clone(&cancellation),
            ))
            .await
            .map_err(|_| ())?;
        let reader = verified
            .reader_with_cancellation(
                context.request,
                context.observed_at,
                Arc::clone(&cancellation),
            )
            .map_err(|_| ())?;
        let output = read_source(
            &self.project_root,
            &self.database,
            self.read_only,
            &reader,
            cancellation,
            SourceReadRequest {
                file: &request.file,
                mode,
                line_range,
                raw_lines: request.lines.as_deref(),
                include_symbols: request.include_symbols,
                project_id: self.scope.project_id.as_str(),
            },
        )
        .await
        .map_err(|_| ())?;
        Ok(tracedecay_contracts::retrieval::SourceReadResultV1 {
            file: output.file,
            mode: request.mode,
            mtime_ns: u64::try_from(output.mtime_ns).map_err(|_| ())?,
            digest: output.digest,
            token_count: output.token_count as usize,
            unchanged: output.unchanged,
            body: output.body,
            context: output.context,
        })
    }
}

fn source_binding_error() -> ApplicationContractError {
    ApplicationContractError::Inconsistent {
        field: "source read admitted project authority",
    }
}

const fn source_read_mode(mode: SourceReadModeV1) -> ReadMode {
    match mode {
        SourceReadModeV1::Full => ReadMode::Full,
        SourceReadModeV1::Lines => ReadMode::Lines,
        SourceReadModeV1::Map => ReadMode::Map,
        SourceReadModeV1::Signatures => ReadMode::Signatures,
    }
}

fn source_read_failed(observed_at: UtcMicros) -> SourceReadPortOutcome {
    SourceReadPortOutcome::Failed {
        finished_at: observed_at,
        budget: OperationBudgetUsage::default(),
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SymbolGraphCursorSnapshot {
    temporal: TemporalExecutionSnapshot,
    code_generation_id: CodeGenerationId,
}

impl SymbolGraphCursorSnapshot {
    pub fn new(temporal: TemporalExecutionSnapshot, code_generation_id: CodeGenerationId) -> Self {
        Self {
            temporal,
            code_generation_id,
        }
    }

    pub const fn temporal(&self) -> &TemporalExecutionSnapshot {
        &self.temporal
    }

    pub const fn code_generation_id(&self) -> &CodeGenerationId {
        &self.code_generation_id
    }

    /// Whether two observations of this authority name the same served generation.
    pub fn identifies_same_generation(&self, other: &Self) -> bool {
        self.temporal == other.temporal && self.code_generation_id == other.code_generation_id
    }
}

/// Supplies the authenticated query snapshot and its exact code generation.
pub type SymbolGraphCursorSnapshotFuture<'a> =
    Pin<Box<dyn Future<Output = Result<SymbolGraphCursorSnapshot, PrimitiveFailure>> + Send + 'a>>;

pub trait SymbolGraphCursorSnapshotAuthority: Send + Sync {
    /// Reads the identity that is live *now*. Resolving the current generation
    /// is an authority read rather than a cached field, so the returned
    /// snapshot changes the moment the code index publishes a new generation.
    /// Which is what makes a cursor minted under the old one refuse to verify.
    fn snapshot<'a>(
        &'a self,
        context: &'a RequestContext,
        lane: &'a str,
        observed_at: UtcMicros,
    ) -> SymbolGraphCursorSnapshotFuture<'a>;
}

/// Bridges symbol-graph paging to the existing authenticated query cursor.
///
/// No key material, MAC, wire format, expiry, scope identity, or watermark
/// logic is defined here. Those remain owned by the supplied temporal snapshot
/// authority and [`SessionCursorAuthenticator`].
pub struct AuthenticatedSymbolGraphCursorAdapter<S: ?Sized, A: ?Sized> {
    snapshots: Arc<S>,
    authenticator: Arc<A>,
}

impl<S: ?Sized, A: ?Sized> AuthenticatedSymbolGraphCursorAdapter<S, A> {
    pub fn new(snapshots: Arc<S>, authenticator: Arc<A>) -> Self {
        Self {
            snapshots,
            authenticator,
        }
    }
}

impl<S, A> SymbolGraphCursorPort for AuthenticatedSymbolGraphCursorAdapter<S, A>
where
    S: SymbolGraphCursorSnapshotAuthority + ?Sized,
    A: SessionCursorAuthenticator + Send + Sync + ?Sized,
{
    fn claim_page<'a>(
        &'a self,
        context: &'a RequestContext,
        binding: &'a CursorBindingV1,
        cursor: Option<&'a OpaqueCursor>,
        observed_at: UtcMicros,
    ) -> SymbolGraphCursorFuture<'a, SymbolGraphPageClaim> {
        Box::pin(tracing::Instrument::instrument(
            async move {
                reauthorize_cursor_context(context, observed_at)?;
                let lane = binding.operation();
                let snapshot = self.snapshots.snapshot(context, lane, observed_at).await?;
                validate_cursor_snapshot(context, snapshot.temporal())?;
                let offset = match cursor {
                    // Verification is against the snapshot just read, so a cursor
                    // minted under a superseded generation cannot resolve to an
                    // offset here at all: it fails as stale rather than silently
                    // indexing into a different generation's result set.
                    Some(cursor) => {
                        let sort_key = verify_cursor(
                            cursor.as_str(),
                            snapshot.temporal(),
                            binding,
                            self.authenticator.as_ref(),
                        )
                        .map_err(cursor_verification_failure)?;
                        if sort_key.stable_id != lane
                            || sort_key.normalized_score_micros
                                > u64::try_from(sort_key.knowledge_at_micros).unwrap_or_default()
                        {
                            return Err(invalid_cursor());
                        }
                        usize::try_from(sort_key.normalized_score_micros)
                            .map_err(|_| invalid_cursor())?
                    }
                    None => 0,
                };
                Ok(SymbolGraphPageClaim { snapshot, offset })
            },
            tracing::trace_span!("usecases.primitives.cursor.claim"),
        ))
    }

    fn finish_page<'a>(
        &'a self,
        context: &'a RequestContext,
        binding: &'a CursorBindingV1,
        claim: &'a SymbolGraphPageClaim,
        next_offset: usize,
        total: usize,
        has_more: bool,
        observed_at: UtcMicros,
    ) -> SymbolGraphCursorFuture<'a, Option<OpaqueCursor>> {
        Box::pin(tracing::Instrument::instrument(
            async move {
                reauthorize_cursor_context(context, observed_at)?;
                let lane = binding.operation();
                if next_offset > total || lane.is_empty() || lane.chars().any(char::is_control) {
                    return Err(invalid_cursor());
                }
                let snapshot = self.snapshots.snapshot(context, lane, observed_at).await?;
                validate_cursor_snapshot(context, snapshot.temporal())?;
                // The rows were gathered against `claim.snapshot`. If the live
                // identity has moved since, the page in hand belongs to a
                // generation that is no longer being served, so the caller is told
                // it is stale instead of being handed a page-set that silently
                // spans two generations.
                if !snapshot.identifies_same_generation(&claim.snapshot) {
                    return Err(primitive_failure(
                        PrimitiveFailureKind::Stale,
                        "application.symbol-graph.generation-changed",
                        "the symbol-graph generation changed while the page was read",
                    ));
                }
                if !has_more {
                    return Ok(None);
                }
                let sort_key = StableSortKey {
                    normalized_score_micros: u64::try_from(next_offset)
                        .map_err(|_| invalid_cursor())?,
                    knowledge_at_micros: i64::try_from(total).map_err(|_| invalid_cursor())?,
                    stable_id: lane.to_owned(),
                };
                // Minted against the claim rather than the freshly read snapshot:
                // the continuation names the generation the page-set came from.
                let encoded = encode_cursor(
                    claim.snapshot.temporal(),
                    binding,
                    &sort_key,
                    self.authenticator.as_ref(),
                )
                .map_err(cursor_issue_failure)?;
                OpaqueCursor::new(encoded)
                    .map_err(|_| {
                        primitive_failure(
                            PrimitiveFailureKind::Unavailable,
                            "application.symbol-graph.cursor-too-large",
                            "the authenticated cursor exceeded the application cursor bound",
                        )
                    })
                    .map(Some)
            },
            tracing::trace_span!("usecases.primitives.cursor.finish"),
        ))
    }
}

fn reauthorize_cursor_context(
    context: &RequestContext,
    observed_at: UtcMicros,
) -> Result<(), PrimitiveFailure> {
    if context.validate().is_err()
        || context.admission_at(observed_at) != RequestAdmission::Admitted
    {
        return Err(primitive_failure(
            PrimitiveFailureKind::NotFoundOrNotAuthorized,
            "application.symbol-graph.cursor-not-authorized",
            "the cursor is not available for this request",
        ));
    }
    Ok(())
}

fn validate_cursor_snapshot(
    context: &RequestContext,
    snapshot: &TemporalExecutionSnapshot,
) -> Result<(), PrimitiveFailure> {
    if snapshot.root_digest().as_str() != context.scope().scope_digest.as_str()
        || snapshot.access_digest().as_str() != context.grant().digest.as_str()
    {
        return Err(primitive_failure(
            PrimitiveFailureKind::NotFoundOrNotAuthorized,
            "application.symbol-graph.cursor-not-authorized",
            "the cursor is not available for this request",
        ));
    }
    Ok(())
}

fn cursor_verification_failure(error: CursorError) -> PrimitiveFailure {
    match error {
        CursorError::Binding(mismatch) => PrimitiveFailure::cursor_refused(&mismatch),
        CursorError::Malformed | CursorError::Tampered => {
            PrimitiveFailure::cursor_refused(&CursorBindingMismatchV1::Foreign)
        }
        CursorError::GenerationMismatch
        | CursorError::ParticipantManifestMismatch
        | CursorError::EpochMismatch
        | CursorError::CandidateCohortMismatch
        | CursorError::SourceWatermarkMismatch
        | CursorError::ProjectionWatermarkMismatch
        | CursorError::IndexWatermarkMismatch
        | CursorError::SummaryWatermarkMismatch => primitive_failure(
            PrimitiveFailureKind::Stale,
            "application.symbol-graph.cursor-stale",
            "the cursor snapshot is no longer current",
        ),
        CursorError::KeyUnavailable | CursorError::InvalidKeyMaterial => {
            cursor_issue_failure(error)
        }
        CursorError::Expired
        | CursorError::UnknownOrExpiredKey
        | CursorError::WrongRequest
        | CursorError::FilterMismatch
        | CursorError::RootMismatch
        | CursorError::SessionMismatch
        | CursorError::WrongAccess
        | CursorError::TemporalModeMismatch
        | CursorError::GrainMismatch
        | CursorError::SchemaMismatch
        | CursorError::RankingMismatch
        | CursorError::ConfigurationMismatch
        | CursorError::KeyIdMismatch
        | CursorError::KeyVersionMismatch
        | CursorError::SortKeyMismatch => primitive_failure(
            PrimitiveFailureKind::NotFoundOrNotAuthorized,
            "application.symbol-graph.cursor-not-authorized",
            "the cursor is not available for this request",
        ),
    }
}

fn cursor_issue_failure(_error: CursorError) -> PrimitiveFailure {
    primitive_failure(
        PrimitiveFailureKind::Unavailable,
        "application.symbol-graph.cursor-unavailable",
        "the authenticated cursor authority is unavailable",
    )
}

fn invalid_cursor() -> PrimitiveFailure {
    primitive_failure(
        PrimitiveFailureKind::InvalidRequest,
        "application.symbol-graph.cursor-invalid",
        "the cursor continuation is invalid",
    )
}

fn primitive_failure(
    kind: PrimitiveFailureKind,
    code: &'static str,
    message: &'static str,
) -> PrimitiveFailure {
    PrimitiveFailure::new(kind, code, message)
        .unwrap_or_else(|_| panic!("static primitive failure is valid"))
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;
    use std::path::{Path, PathBuf};
    use std::sync::Arc;

    use tracedecay_contracts::{
        ApplicationOperation, CancellationContext, CapabilityGrantId, CapabilityGrantSnapshot,
        Deadline, DisclosureClass, RequestContext, RequestId, ResolvedScope, ResultContractRef,
    };
    use tracedecay_domain::{
        ActorId, CodeGenerationId, ManifestDigest, ProjectId, RefId, RepositoryId,
        RetrievalGrainV1, SessionCursorKeyIdV1, SessionCursorVersionV1, SessionId,
        SignedCursorKeyRefV1, TemporalModeV1, UtcMicros, WorktreeId, canonical_sha256,
    };
    use tracedecay_graph_query::{
        CodeGraphProjectionReadPort, CodeGraphReadFuture, CodeGraphReadRequest, SourceReadContext,
    };
    use tracedecay_runtime_core::db::{Database, DatabaseAuthority, TestDatabaseRuntimeMode};
    use tracedecay_tool_catalog::{CapabilityId, SchemaId, UseCaseId};

    use super::{
        AuthenticatedSymbolGraphCursorAdapter, SourceReadAdapter, SymbolGraphCursorSnapshot,
        SymbolGraphCursorSnapshotAuthority, source_binding_error,
    };
    use crate::primitives::SymbolGraphCursorPort;
    use tracedecay_contracts::retrieval::PrimitiveFailureKind;
    use tracedecay_temporal_query::cursor::InMemoryCursorAuthenticator;
    use tracedecay_temporal_query::execution::BindingDigest;
    use tracedecay_temporal_query::resolution::ValidatedAuthorization;
    use tracedecay_temporal_query::snapshot::{
        KernelVersions, TemporalExecutionSnapshot, TemporalRetrievalScope, TemporalSnapshotRequest,
        TemporalWatermarks,
    };

    const NOW: UtcMicros = UtcMicros(1_000);

    struct NeverOpenedProjection;

    impl CodeGraphProjectionReadPort for NeverOpenedProjection {
        fn open<'a>(&'a self, _request: CodeGraphReadRequest<'a>) -> CodeGraphReadFuture<'a> {
            Box::pin(async { panic!("source binding must not open the graph projection") })
        }
    }

    #[tokio::test]
    async fn source_read_binding_rejects_project_and_root_mismatches() {
        crate::register_test_schema_installer();
        let home = tempfile::tempdir().expect("temporary source binding root");
        let admitted_root = home.path().join("admitted");
        let foreign_root = home.path().join("foreign");
        std::fs::create_dir_all(&admitted_root).expect("admitted root");
        std::fs::create_dir_all(&foreign_root).expect("foreign root");
        let database_path = home.path().join("source-binding.db");
        let authority = DatabaseAuthority::acquire_test(&database_path, "source read binding")
            .expect("authority");
        let (database, _) = Database::publish_test_runtime(
            &database_path,
            &authority,
            TestDatabaseRuntimeMode::Initialize,
        )
        .await
        .expect("database");
        let (scope, _, _) = application_context("source-binding");
        let projection: Arc<dyn CodeGraphProjectionReadPort> = Arc::new(NeverOpenedProjection);

        let wrong_project = Arc::new(SourceReadContext::new(
            admitted_root.clone(),
            database.clone(),
            true,
            "project.retrieval-primitives.other".to_owned(),
            tracedecay_domain::IndexPathPolicyV1::new(Vec::new(), Vec::new())
                .expect("index path policy"),
        ));
        assert!(
            SourceReadAdapter::new_bound(
                wrong_project,
                Arc::clone(&projection),
                scope.clone(),
                &admitted_root,
            )
            .is_err()
        );

        let wrong_root = Arc::new(SourceReadContext::new(
            foreign_root,
            database.clone(),
            true,
            scope.project_id.as_str().to_owned(),
            tracedecay_domain::IndexPathPolicyV1::new(Vec::new(), Vec::new())
                .expect("index path policy"),
        ));
        assert!(
            SourceReadAdapter::new_bound(
                wrong_root,
                Arc::clone(&projection),
                scope.clone(),
                &admitted_root,
            )
            .is_err()
        );

        // A Windows runtime root is spelled `\\?\D:\...` by `canonicalize`,
        // while the root admitted through its file URL reads `D:\...`.
        let verbatim_root = |root: &str| {
            Arc::new(SourceReadContext::new(
                PathBuf::from(format!(r"\\?\{root}")),
                database.clone(),
                true,
                scope.project_id.as_str().to_owned(),
                tracedecay_domain::IndexPathPolicyV1::new(Vec::new(), Vec::new())
                    .expect("index path policy"),
            ))
        };
        let verbatim = SourceReadAdapter::new_bound(
            verbatim_root(r"D:\repo"),
            Arc::clone(&projection),
            scope.clone(),
            Path::new(r"D:\repo"),
        )
        .expect("a verbatim runtime root binds to its URL spelling");
        assert_eq!(verbatim.project_root, PathBuf::from(r"\\?\D:\repo"));
        assert_eq!(
            SourceReadAdapter::new_bound(
                verbatim_root(r"D:\foreign"),
                Arc::clone(&projection),
                scope.clone(),
                Path::new(r"D:\repo"),
            )
            .err(),
            Some(source_binding_error())
        );

        let matching = Arc::new(SourceReadContext::new(
            admitted_root.clone(),
            database,
            true,
            scope.project_id.as_str().to_owned(),
            tracedecay_domain::IndexPathPolicyV1::new(Vec::new(), Vec::new())
                .expect("index path policy"),
        ));
        assert!(SourceReadAdapter::new_bound(matching, projection, scope, &admitted_root,).is_ok());
    }

    fn lane(name: &'static str) -> tracedecay_domain::CursorBindingV1 {
        tracedecay_domain::CursorBindingV1::new(name, Vec::new()).expect("lane binding")
    }

    struct FixedSnapshotAuthority {
        snapshot: SymbolGraphCursorSnapshot,
    }

    impl SymbolGraphCursorSnapshotAuthority for FixedSnapshotAuthority {
        fn snapshot<'a>(
            &'a self,
            _context: &'a RequestContext,
            _lane: &'a str,
            _observed_at: UtcMicros,
        ) -> super::SymbolGraphCursorSnapshotFuture<'a> {
            let snapshot = self.snapshot.clone();
            Box::pin(async move { Ok(snapshot) })
        }
    }

    /// A generation that advances between the claim and the page's completion.
    /// The first read reports the generation the rows were gathered under; every
    /// later read reports its successor, which is exactly the shape of a
    /// publication landing mid-request.
    struct AdvancingSnapshotAuthority {
        claimed: SymbolGraphCursorSnapshot,
        superseded: SymbolGraphCursorSnapshot,
        reads: std::sync::atomic::AtomicUsize,
    }

    impl SymbolGraphCursorSnapshotAuthority for AdvancingSnapshotAuthority {
        fn snapshot<'a>(
            &'a self,
            _context: &'a RequestContext,
            _lane: &'a str,
            _observed_at: UtcMicros,
        ) -> super::SymbolGraphCursorSnapshotFuture<'a> {
            let first = self.reads.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0;
            let snapshot = if first {
                self.claimed.clone()
            } else {
                self.superseded.clone()
            };
            Box::pin(async move { Ok(snapshot) })
        }
    }

    #[tokio::test]
    async fn authenticated_cursor_rechecks_query_snapshot_bindings() {
        let (scope, context, _) = application_context("symbol-graph");
        let key = SignedCursorKeyRefV1 {
            key_id: SessionCursorKeyIdV1::new("cursor.symbol-graph").expect("key id"),
            version: SessionCursorVersionV1::new(1).expect("key version"),
        };
        let authenticator =
            InMemoryCursorAuthenticator::new(key.clone(), vec![7_u8; 32]).expect("authenticator");
        let snapshots = FixedSnapshotAuthority {
            snapshot: cursor_snapshot(&scope, &context, key, 11),
        };
        let snapshots = Arc::new(snapshots);
        let authenticator = Arc::new(authenticator);
        let adapter = AuthenticatedSymbolGraphCursorAdapter::new(
            Arc::clone(&snapshots),
            Arc::clone(&authenticator),
        );

        let claim = adapter
            .claim_page(&context, &lane("search"), None, NOW)
            .await
            .expect("claim page");
        assert_eq!(claim.offset(), 0, "a first page starts at the beginning");
        let cursor = adapter
            .finish_page(&context, &lane("search"), &claim, 3, 8, true, NOW)
            .await
            .expect("finish page")
            .expect("a page with more to serve mints a continuation");
        assert_eq!(
            adapter
                .claim_page(&context, &lane("search"), Some(&cursor), NOW)
                .await
                .expect("resume cursor")
                .offset(),
            3
        );
        assert!(
            adapter
                .finish_page(&context, &lane("search"), &claim, 8, 8, false, NOW)
                .await
                .expect("finish page")
                .is_none(),
            "an exhausted page must not mint a continuation"
        );

        let changed_snapshots = FixedSnapshotAuthority {
            snapshot: cursor_snapshot(
                &scope,
                &context,
                SignedCursorKeyRefV1 {
                    key_id: SessionCursorKeyIdV1::new("cursor.symbol-graph").expect("key id"),
                    version: SessionCursorVersionV1::new(1).expect("key version"),
                },
                12,
            ),
        };
        let changed = AuthenticatedSymbolGraphCursorAdapter::new(
            Arc::new(changed_snapshots),
            Arc::clone(&authenticator),
        );
        assert!(
            changed
                .claim_page(&context, &lane("search"), Some(&cursor), NOW)
                .await
                .is_err()
        );
        let (_, other_context, _) =
            application_context_for_project("symbol-graph", "project.retrieval-primitives.other");
        assert!(
            adapter
                .claim_page(&other_context, &lane("search"), Some(&cursor), NOW)
                .await
                .is_err()
        );
    }

    /// A page whose generation is superseded after the claim but before the
    /// page completes must be refused as stale. Serving it would hand back rows
    /// from one generation under a continuation naming another, which is the
    /// silently-different page-set this two-phase claim exists to prevent.
    #[tokio::test]
    async fn a_page_whose_generation_moved_mid_read_is_stale_not_served() {
        let (scope, context, _) = application_context("symbol-graph");
        let key = SignedCursorKeyRefV1 {
            key_id: SessionCursorKeyIdV1::new("cursor.symbol-graph").expect("key id"),
            version: SessionCursorVersionV1::new(1).expect("key version"),
        };
        let authenticator = Arc::new(
            InMemoryCursorAuthenticator::new(key.clone(), vec![7_u8; 32]).expect("authenticator"),
        );
        let adapter = AuthenticatedSymbolGraphCursorAdapter::new(
            Arc::new(AdvancingSnapshotAuthority {
                claimed: cursor_snapshot(&scope, &context, key.clone(), 11),
                superseded: cursor_snapshot(&scope, &context, key, 12),
                reads: std::sync::atomic::AtomicUsize::new(0),
            }),
            authenticator,
        );

        let claim = adapter
            .claim_page(&context, &lane("search"), None, NOW)
            .await
            .expect("claim page");
        let failure = adapter
            .finish_page(&context, &lane("search"), &claim, 3, 8, true, NOW)
            .await
            .expect_err("a superseded generation must refuse the page");
        assert_eq!(failure.kind, PrimitiveFailureKind::Stale);
        assert_eq!(failure.code, "application.symbol-graph.generation-changed");
    }

    fn cursor_snapshot(
        scope: &ResolvedScope,
        context: &RequestContext,
        key: SignedCursorKeyRefV1,
        watermark: u64,
    ) -> SymbolGraphCursorSnapshot {
        let code_generation_id =
            CodeGenerationId::new(format!("generation.symbol-graph.cursor.{watermark}"))
                .expect("generation");
        let request = TemporalSnapshotRequest::new(
            TemporalRetrievalScope::Session(
                SessionId::new("session.symbol-graph").expect("session"),
            ),
            scope.scope_digest.as_str(),
            format!("sha256:{}", "d".repeat(64)),
            context.grant().digest.as_str(),
            TemporalModeV1::Current,
            RetrievalGrainV1::Occurrence,
        )
        .expect("snapshot request");
        let temporal = TemporalExecutionSnapshot::new_authorized(
            request,
            TemporalWatermarks {
                generation: 1,
                source: watermark,
                projection: watermark,
                index: watermark,
                summary: watermark,
            },
            KernelVersions {
                schema: 1,
                ranking: 1,
                configuration_digest: BindingDigest::new(
                    "configuration_digest",
                    canonical_sha256(&(
                        "tracedecay.symbol-graph.cursor-test.v1",
                        code_generation_id.as_str(),
                    ))
                    .expect("configuration digest")
                    .as_str(),
                )
                .expect("configuration digest"),
            },
            Some(key),
            ValidatedAuthorization::Authorized,
            None,
        )
        .expect("execution snapshot");
        SymbolGraphCursorSnapshot::new(temporal, code_generation_id)
    }

    fn application_context(suffix: &str) -> (ResolvedScope, RequestContext, ApplicationOperation) {
        application_context_for_project(suffix, "project.retrieval-primitives")
    }

    fn application_context_for_project(
        suffix: &str,
        project_id: &str,
    ) -> (ResolvedScope, RequestContext, ApplicationOperation) {
        let scope = ResolvedScope::new(
            ProjectId::new(project_id).expect("project"),
            RepositoryId::new("repository.retrieval-primitives").expect("repository"),
            WorktreeId::new("worktree.retrieval-primitives").expect("worktree"),
            Some(RefId::new("refs/heads/retrieval-primitives").expect("reference")),
        )
        .expect("scope");
        let capability =
            CapabilityId::new(format!("capability.retrieval.{suffix}")).expect("capability");
        let use_case = UseCaseId::new(format!("use-case.retrieval.{suffix}")).expect("use case");
        let grant = CapabilityGrantSnapshot::new(
            CapabilityGrantId::new(format!("grant.retrieval.{suffix}")).expect("grant id"),
            1,
            ManifestDigest::new(format!("sha256:{}", "a".repeat(64))).expect("grant digest"),
            ActorId::new("actor.retrieval.issuer").expect("issuer"),
            UtcMicros(1),
            UtcMicros(10_000),
            scope.clone(),
            BTreeSet::from([capability.clone()]),
            BTreeSet::from([use_case.clone()]),
            DisclosureClass::Evidence,
        )
        .expect("grant");
        let context = RequestContext::new(
            ActorId::new("actor.retrieval.requester").expect("actor"),
            scope.clone(),
            grant,
            RequestId::new(format!("request.retrieval.{suffix}")).expect("request id"),
            Deadline::new(UtcMicros(10_000)).expect("deadline"),
            CancellationContext::active(format!("cancel.retrieval.{suffix}"))
                .expect("cancellation"),
        )
        .expect("request context");
        let operation = ApplicationOperation::new(
            capability,
            use_case,
            ResultContractRef::new(
                SchemaId::new(format!("schema.retrieval.{suffix}")).expect("schema"),
                1,
            )
            .expect("result contract"),
            true,
        );
        (scope, context, operation)
    }
}
