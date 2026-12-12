//! Daemon-owned session retrieval service: retrieval-root
//! resolution, scope authorization, request-context construction, LCM
//! describe/expand execution, and result filtering for application-admitted
//! retrieval.

use std::path::Path;
use std::sync::Arc;

use serde_json::json;
use sha2::{Digest, Sha256};
use tracedecay_contracts::RequestContext;
use tracedecay_contracts::retained_surfaces::TemporalWatermarksV1;
use tracedecay_domain::{
    ActorId, ContextOmissionReasonV1, HydrationStateV1, ProjectId, RetrievalGrainV1, SessionId,
    TemporalCoverageCountsV1, TemporalModeV1,
};
use tracedecay_session_memory::context::{
    BranchId, ProfileId, ResolvedGitRoute, ResolvedSessionIdentity, SessionRootId, SessionStoreId,
};
use tracedecay_session_memory::session::{
    AuthorizationGrantId, SessionAccess, SessionAuthorizationError, SessionAuthorizationGrant,
    SessionDataFreshness, SessionFreshnessPolicy, SessionRequestBinding,
    SessionRetrievalConfiguration, SessionRetrievalOutcome, SessionRetrievalScope,
    SessionRetrievalService, SessionRetrievalUnavailableCause, SessionScopeAuthorizationRequest,
    SessionScopeAuthorizer, SessionTemporalExecutionError, SessionTemporalQuery,
};
use tracedecay_sessions::serving::{RefreshWorkerMissing, SessionProjectionServingStatusPort};
use tracedecay_store::{StoreShardIdV1, StoreShardScopeV1};

use crate::session_temporal_refresh_scheduler::SessionTemporalRefreshWake;
use tracedecay_global_db::{
    ProjectRegistryContext, RegisteredGlobalDb, RegisteredGlobalDbLeaseV1, StoreInstanceRecord,
};
use tracedecay_session_temporal_store::{
    RegisteredGlobalDbSessionTemporalExecution, SessionPageReconstruction,
    SessionPageReconstructionRequest,
};
use tracedecay_sessions::runtime::SessionMessageSearchResult;
use tracedecay_temporal_query::context::{ContextError, TokenPolicy, VersionedTokenEstimator};
use tracedecay_temporal_query::execution::ExecutionLimits;
use tracedecay_temporal_query::execution::TemporalPortError;
use tracedecay_temporal_query::hydration::HydrationError;
use tracedecay_temporal_query::ranking::RankedCandidate;
use tracedecay_temporal_query::snapshot::{
    TemporalCandidatePopulationCount, TemporalExecutionSnapshot,
};
use tracedecay_temporal_query::{
    TemporalHydratedResult, TemporalKernelError, TemporalKernelResult,
};

const MESSAGE_SEARCH_SCHEMA_VERSION: u32 = 1;
const MESSAGE_SEARCH_RANKING_VERSION: u32 = 1;

mod serving_status;
const MESSAGE_SEARCH_MAX_BYTES: u64 = 16 * 1024 * 1024;

/// Byte ceiling for an admitted application's returned context and hydrated
/// payload. Candidate and temporal-record workspaces retain their separate,
/// finite kernel bounds.
pub const APPLICATION_RETRIEVAL_MAX_BYTES: u64 = 64 * 1024;

/// Execution limits an admitted application retrieval of `limit` items may ask
/// for.
///
/// The admitted binding checks the response context and hydrated payload
/// against [`APPLICATION_RETRIEVAL_MAX_BYTES`]. Candidate and temporal-record
/// bytes are bounded kernel workspaces; charging them to the response budget
/// makes a one-item request fail solely because its session has enough retained
/// records to fill the ranker's input pages.
///
/// Nothing else is narrowed. Candidate and record item counts are the pool the
/// ranker draws from, not the page it returns: clamping them to `limit` would
/// leave a ten-result search ranking ten candidates instead of the default
/// 256, silently trading recall for a budget the binding never asked about.
pub fn admitted_execution_limits(limit: usize) -> ExecutionLimits {
    let bytes = usize::try_from(APPLICATION_RETRIEVAL_MAX_BYTES).unwrap_or(usize::MAX);
    let defaults = ExecutionLimits::default();
    ExecutionLimits {
        hydration_total_bytes: bytes.min(defaults.hydration_total_bytes),
        hydration_limit: defaults.hydration_limit.max(limit),
        ..defaults
    }
}

pub(crate) const fn unavailable_reason(
    cause: SessionRetrievalUnavailableCause,
) -> SessionRetrievalUnavailableReason {
    match cause {
        SessionRetrievalUnavailableCause::AuthorityAbsent => {
            SessionRetrievalUnavailableReason::TemporalStoreUnavailable
        }
        SessionRetrievalUnavailableCause::ReadFailed => {
            SessionRetrievalUnavailableReason::TemporalStoreReadFailed
        }
        SessionRetrievalUnavailableCause::HydrationUnavailable => {
            SessionRetrievalUnavailableReason::HydrationUnavailable
        }
        SessionRetrievalUnavailableCause::KernelRefused => {
            SessionRetrievalUnavailableReason::TemporalKernelRefused
        }
    }
}

pub(crate) fn temporal_kernel_deadline(error: &TemporalKernelError) -> bool {
    matches!(
        error,
        TemporalKernelError::DeadlineExceeded
            | TemporalKernelError::Port(TemporalPortError::DeadlineExceeded)
            | TemporalKernelError::Hydration(HydrationError::Interrupted(
                TemporalPortError::DeadlineExceeded
            ))
            | TemporalKernelError::Context(ContextError::Interrupted(
                TemporalPortError::DeadlineExceeded
            ))
    )
}

mod admitted;
mod contract;
mod primitive;
pub use admitted::{
    LcmRawStoreIdsFutureV1, LcmSessionRawStatsFutureV1, SessionApplicationRetrievalFutureV1,
    SessionApplicationRetrievalPortV1, UnavailableSessionApplicationRetrievalV1,
};
pub use contract::{
    LcmDescribeServiceCommand, LcmDescribeServiceFuture, LcmDescribeServiceOutcome,
    LcmExpandServiceCommand, LcmExpandServiceFuture, LcmExpandServiceOutcome,
    SessionRetrievalCommand, SessionRetrievalCoverageOmissionView, SessionRetrievalExplanationView,
    SessionRetrievalFilters, SessionRetrievalOmissionView, SessionRetrievalPageView,
    SessionRetrievalServiceOutcome, SessionRetrievalStoreScope, SessionRetrievalUnavailable,
    SessionRetrievalUnavailableReason, SessionTemporalMetadataView,
};
pub(crate) use contract::{temporal_message_type, temporal_session_scope};
pub use primitive::DaemonSessionLookupPrimitiveV1;

/// Serving identity of the store the daemon currently serves, extracted
/// from the composition root's aggregate at the call site.
#[derive(Clone)]
pub struct SessionRetrievalServingIdentityV1 {
    pub project_id: Option<ProjectId>,
    pub profile_id: ProfileId,
    pub store_id: SessionStoreId,
    pub root_id: SessionRootId,
    pub expected_runtime_shard: StoreShardIdV1,
    pub serving_db: std::path::PathBuf,
    pub project_root: std::path::PathBuf,
}

impl SessionRetrievalServingIdentityV1 {
    pub async fn resolve_project(
        project_id: &str,
        serving_db: &Path,
        serving_branch: Option<&str>,
        project_root: &Path,
        profile_id: &tracedecay_domain::UserProfileId,
        expected_runtime_shard: &StoreShardIdV1,
        registry: &RegisteredGlobalDb,
    ) -> Option<Self> {
        let project_id = ProjectId::new(project_id.to_owned()).ok()?;
        let profile_id = ProfileId::new(profile_id.as_str().to_owned()).ok()?;
        let (store_id, root_id) =
            project_store_and_root(registry, &project_id, serving_db, serving_branch).await?;
        let serving = Self {
            project_id: Some(project_id),
            profile_id,
            store_id,
            root_id,
            expected_runtime_shard: expected_runtime_shard.clone(),
            serving_db: serving_db.to_path_buf(),
            project_root: project_root.to_path_buf(),
        };
        serving.valid_project_shard().then_some(serving)
    }

    pub fn profile(
        profile_id: ProfileId,
        store_id: SessionStoreId,
        root_id: SessionRootId,
        expected_runtime_shard: &StoreShardIdV1,
        serving_db: &Path,
        profile_root: &Path,
    ) -> Option<Self> {
        if profile_id.as_str() != expected_runtime_shard.profile_id.as_str()
            || !matches!(
                expected_runtime_shard.scope,
                StoreShardScopeV1::ProfileSessions
            )
        {
            return None;
        }
        let suffix = profile_id.as_str().strip_prefix("profile.")?;
        if suffix.is_empty() {
            return None;
        }
        if store_id.as_str() != format!("store.profile.{suffix}")
            || root_id.as_str() != format!("root.profile.{suffix}")
        {
            return None;
        }
        Some(Self {
            project_id: None,
            profile_id,
            store_id,
            root_id,
            expected_runtime_shard: expected_runtime_shard.clone(),
            serving_db: serving_db.to_path_buf(),
            project_root: profile_root.to_path_buf(),
        })
    }

    fn valid_project_shard(&self) -> bool {
        let Some(project_id) = self.project_id.as_ref() else {
            return false;
        };
        self.profile_id.as_str() == self.expected_runtime_shard.profile_id.as_str()
            && matches!(
                &self.expected_runtime_shard.scope,
                StoreShardScopeV1::ProjectSessions {
                    project_id: shard_project_id,
                } if shard_project_id == project_id
            )
    }
}

#[derive(Clone)]
pub struct DaemonSessionRetrievalRoot {
    store_scope: SessionRetrievalStoreScope,
    identity: ResolvedSessionIdentity,
    project_id: Option<String>,
    authorized_root: Option<String>,
    expected_runtime_shard: Option<StoreShardIdV1>,
}

impl DaemonSessionRetrievalRoot {
    pub fn identity(&self) -> &ResolvedSessionIdentity {
        &self.identity
    }

    pub fn expected_runtime_shard(&self) -> Option<&StoreShardIdV1> {
        self.expected_runtime_shard.as_ref()
    }

    fn bind_runtime_shard(&mut self, shard: &StoreShardIdV1) -> bool {
        if self.identity.profile_id().as_str() != shard.profile_id.as_str() {
            return false;
        }
        if let Some(expected) = self.expected_runtime_shard.as_ref() {
            if expected != shard {
                return false;
            }
        } else if self.project_id.is_some() {
            return false;
        } else {
            let Some(suffix) = self.identity.profile_id().as_str().strip_prefix("profile.") else {
                return false;
            };
            if suffix.is_empty()
                || self.identity.store_id().as_str() != format!("store.profile.{suffix}")
                || self.identity.root_id().as_str() != format!("root.profile.{suffix}")
            {
                return false;
            }
            self.expected_runtime_shard = Some(shard.clone());
        }
        match (&self.project_id, &shard.scope) {
            (None, StoreShardScopeV1::ProfileSessions) => self.identity.project_id().is_none(),
            (
                Some(project_id),
                StoreShardScopeV1::ProjectSessions {
                    project_id: shard_project_id,
                },
            ) => {
                self.identity.project_id().map(ProjectId::as_str) == Some(project_id.as_str())
                    && shard_project_id.as_str() == project_id
            }
            _ => false,
        }
    }

    pub async fn project(
        serving: SessionRetrievalServingIdentityV1,
        registry: &RegisteredGlobalDb,
    ) -> Option<Self> {
        if !serving.valid_project_shard() {
            return None;
        }
        let project_id = serving.project_id.as_ref()?;
        let context = registry
            .project_registry_context_by_id(project_id.as_str())
            .await
            .ok()??;
        Self::from_project_context(&serving, registry, context)
    }

    fn from_project_context(
        serving: &SessionRetrievalServingIdentityV1,
        registry: &RegisteredGlobalDb,
        context: ProjectRegistryContext,
    ) -> Option<Self> {
        let profile_root = registry.db_path().parent()?;
        let mut selected = None;
        for store in &context.stores {
            if !store_serves_graph(profile_root, &store.store, &serving.serving_db) {
                continue;
            }
            for scope in &store.graph_scopes {
                if scope.writable
                    && scope.project_id == context.project.project_id
                    && scope.store_id == store.store.store_id
                    && scope.store_id == serving.store_id.as_str()
                    && scope.graph_scope_id == serving.root_id.as_str()
                {
                    if selected.is_some() {
                        return None;
                    }
                    selected = Some((
                        store.store.store_id.clone(),
                        scope.graph_scope_id.clone(),
                        scope.branch_name.clone(),
                    ));
                }
            }
        }
        let (store_id, graph_scope_id, branch_name) = selected?;
        if store_id != serving.store_id.as_str() || graph_scope_id != serving.root_id.as_str() {
            return None;
        }

        let project_key = ProjectId::new(context.project.project_id.clone()).ok()?;
        let repository_id =
            tracedecay_code_index_runtime::code_index_scheduler::identity::repository_id_for(
                &serving.project_root,
            )
            .ok()?;
        let worktree_id =
            tracedecay_code_index_runtime::code_index_scheduler::identity::worktree_id_for(
                &serving.project_root,
            )
            .ok()?;
        let identity = ResolvedSessionIdentity::for_project(
            serving.profile_id.clone(),
            project_key,
            serving.store_id.clone(),
            serving.root_id.clone(),
            ResolvedGitRoute::new(repository_id, worktree_id, BranchId::new(branch_name).ok()?),
        );
        Some(Self {
            store_scope: SessionRetrievalStoreScope::Project,
            identity,
            project_id: Some(context.project.project_id),
            authorized_root: Some(context.project.display_root),
            expected_runtime_shard: Some(serving.expected_runtime_shard.clone()),
        })
    }

    #[cfg(any(test, feature = "test-helpers"))]
    pub fn project_identity_for_test(
        profile_id: ProfileId,
        store_id: SessionStoreId,
        root_id: SessionRootId,
        expected_runtime_shard: StoreShardIdV1,
        project_id: ProjectId,
        git_route: ResolvedGitRoute,
        authorized_root: String,
    ) -> Self {
        let identity = ResolvedSessionIdentity::for_project(
            profile_id,
            project_id.clone(),
            store_id,
            root_id,
            git_route,
        );
        Self {
            store_scope: SessionRetrievalStoreScope::Project,
            identity,
            project_id: Some(project_id.as_str().to_owned()),
            authorized_root: Some(authorized_root),
            expected_runtime_shard: Some(expected_runtime_shard),
        }
    }

    pub fn profile(serving: SessionRetrievalServingIdentityV1) -> Option<Self> {
        if serving.project_id.is_some()
            || serving.profile_id.as_str() != serving.expected_runtime_shard.profile_id.as_str()
            || !matches!(
                serving.expected_runtime_shard.scope,
                StoreShardScopeV1::ProfileSessions
            )
        {
            return None;
        }
        let suffix = serving.profile_id.as_str().strip_prefix("profile.")?;
        if suffix.is_empty()
            || serving.store_id.as_str() != format!("store.profile.{suffix}")
            || serving.root_id.as_str() != format!("root.profile.{suffix}")
        {
            return None;
        }
        Some(Self {
            store_scope: SessionRetrievalStoreScope::Profile,
            identity: ResolvedSessionIdentity::for_profile(
                serving.profile_id,
                serving.store_id,
                serving.root_id,
            ),
            project_id: None,
            authorized_root: None,
            expected_runtime_shard: Some(serving.expected_runtime_shard),
        })
    }
}

async fn project_store_and_root(
    registry: &RegisteredGlobalDb,
    project_id: &ProjectId,
    serving_db: &Path,
    serving_branch: Option<&str>,
) -> Option<(SessionStoreId, SessionRootId)> {
    let context = registry
        .project_registry_context_by_id(project_id.as_str())
        .await
        .ok()??;
    let profile_root = registry.db_path().parent()?;
    let mut selected = None;
    for store in &context.stores {
        if !store_serves_graph(profile_root, &store.store, serving_db) {
            continue;
        }
        for scope in &store.graph_scopes {
            if scope.writable
                && scope.project_id == context.project.project_id
                && scope.store_id == store.store.store_id
                // Branches share a physical graph; the serving branch owns the root.
                && serving_branch.is_none_or(|branch| scope.branch_name == branch)
            {
                if selected.is_some() {
                    return None;
                }
                selected = Some((
                    SessionStoreId::new(store.store.store_id.clone()).ok()?,
                    SessionRootId::new(scope.graph_scope_id.clone()).ok()?,
                ));
            }
        }
    }
    selected
}

fn store_serves_graph(profile_root: &Path, store: &StoreInstanceRecord, serving_db: &Path) -> bool {
    // The registry's profile root has been through `canonicalize` while the
    // serving path is the one its caller built, so the two name one file in
    // two spellings wherever an ancestor is an alias (macOS `/var` ->
    // `/private/var`, Windows `\\?\`).
    tracedecay_runtime_core::path_safety::same_canonical_path(
        &profile_root
            .join(&store.store_relpath)
            .join(tracedecay_runtime_core::config::DB_FILENAME),
        serving_db,
    )
}

#[derive(Clone, Copy)]
struct MessageSearchWordEstimator;

impl VersionedTokenEstimator for MessageSearchWordEstimator {
    fn version(&self) -> &'static str {
        "words-v1"
    }

    fn token_policy(&self) -> TokenPolicy {
        TokenPolicy::Whitespace
    }
}

struct DaemonSessionRetrievalAuthorizer {
    actor: ActorId,
    identity: ResolvedSessionIdentity,
    session_id: SessionId,
    retrieval_scope: SessionRetrievalScope,
    temporal_mode: TemporalModeV1,
    grain: RetrievalGrainV1,
    provider: Option<String>,
    grant_id: &'static str,
}

impl SessionScopeAuthorizer for DaemonSessionRetrievalAuthorizer {
    fn authorize(
        &self,
        context: &RequestContext,
        binding: &SessionRequestBinding,
        request: &SessionScopeAuthorizationRequest,
    ) -> std::result::Result<SessionAuthorizationGrant, SessionAuthorizationError> {
        if context.actor() != &self.actor
            || request.actor_id() != context.actor()
            || binding.identity() != &self.identity
            || request.identity() != &self.identity
        {
            return Err(SessionAuthorizationError::WrongContext);
        }
        if request.session_id() != &self.session_id
            || request.retrieval_scope() != &self.retrieval_scope
            || request.provider_scope() != self.provider.as_deref()
            || request.temporal_mode() != self.temporal_mode
            || request.grain() != self.grain
            || request.access() != SessionAccess::Hydrate
        {
            return Err(SessionAuthorizationError::WrongScope);
        }
        SessionAuthorizationGrant::issue(
            AuthorizationGrantId::new(self.grant_id)?,
            1,
            context,
            binding,
            request,
        )
    }
}

const fn requires_refresh_worker(freshness_policy: SessionFreshnessPolicy) -> bool {
    matches!(freshness_policy, SessionFreshnessPolicy::RequireFresh)
}

pub struct DaemonSessionRetrievalService {
    database: RegisteredGlobalDbLeaseV1,
    root: DaemonSessionRetrievalRoot,
    configuration: SessionRetrievalConfiguration,
    /// Where the projection's currency is read from. A service mounted with no
    /// refresh worker carries [`RefreshWorkerMissing`], so `RequireFresh` is
    /// refused with that reason instead of being served as fresh.
    refresh_status: Arc<dyn SessionProjectionServingStatusPort>,
}

impl DaemonSessionRetrievalService {
    pub fn new(
        database: RegisteredGlobalDbLeaseV1,
        root: DaemonSessionRetrievalRoot,
        refresh_status: SessionTemporalRefreshWake,
    ) -> Option<Self> {
        Self::new_with_serving_port(database, root, Arc::new(refresh_status))
    }

    /// A service for a store that has no refresh worker mounted. Reads that
    /// accept stored data are served; `RequireFresh` is refused as
    /// `RefreshWorkerMissing`.
    pub fn new_without_refresh_worker(
        database: RegisteredGlobalDbLeaseV1,
        root: DaemonSessionRetrievalRoot,
    ) -> Option<Self> {
        Self::new_with_serving_port(database, root, Arc::new(RefreshWorkerMissing))
    }

    pub fn new_with_serving_port(
        database: RegisteredGlobalDbLeaseV1,
        mut root: DaemonSessionRetrievalRoot,
        refresh_status: Arc<dyn SessionProjectionServingStatusPort>,
    ) -> Option<Self> {
        if !root.bind_runtime_shard(&database.binding().shard_id) {
            return None;
        }
        Some(Self {
            database,
            root,
            configuration: SessionRetrievalConfiguration::new(
                MESSAGE_SEARCH_SCHEMA_VERSION,
                MESSAGE_SEARCH_RANKING_VERSION,
            )
            .ok()?,
            refresh_status,
        })
    }

    fn refresh_not_current(&self) -> Option<SessionRetrievalUnavailable> {
        serving_status::not_current_unavailable(self.refresh_status.as_ref())
    }

    fn registered_execution(
        &self,
    ) -> Result<
        RegisteredGlobalDbSessionTemporalExecution<'_, RegisteredGlobalDb>,
        SessionTemporalExecutionError,
    > {
        Ok(RegisteredGlobalDbSessionTemporalExecution::new(
            self.database.as_ref(),
        ))
    }

    #[tracing::instrument(name = "daemon.session_retrieval.search", level = "trace", skip_all)]
    async fn execute_temporal_query_with_context(
        &self,
        context: &RequestContext,
        binding: &SessionRequestBinding,
        query: SessionTemporalQuery,
        grant_id: &'static str,
    ) -> SessionRetrievalOutcome<TemporalKernelResult> {
        let authorizer = DaemonSessionRetrievalAuthorizer {
            actor: context.actor().clone(),
            identity: self.root.identity.clone(),
            session_id: query.session_id().clone(),
            retrieval_scope: query.retrieval_scope().clone(),
            temporal_mode: query.temporal_mode(),
            grain: query.grain(),
            provider: query.provider().map(str::to_owned),
            grant_id,
        };
        let Ok(execution) = self.registered_execution() else {
            return SessionRetrievalOutcome::Unavailable(
                SessionRetrievalUnavailableCause::AuthorityAbsent,
            );
        };
        SessionRetrievalService::new(
            authorizer,
            execution,
            MessageSearchWordEstimator,
            self.configuration,
        )
        .retrieve(context, binding, query)
        .await
    }

    async fn public_outcome(
        &self,
        outcome: SessionRetrievalOutcome<TemporalKernelResult>,
    ) -> SessionRetrievalServiceOutcome {
        match outcome {
            SessionRetrievalOutcome::Complete { items, freshness } => {
                match self.page(items).await {
                    Ok((page, skipped, _)) => complete_page_outcome(page, freshness, skipped),
                    Err(error) => self.rendering_error(error),
                }
            }
            SessionRetrievalOutcome::CompleteZero { freshness } => {
                SessionRetrievalServiceOutcome::CompleteZero {
                    temporal: self.empty_temporal(),
                    freshness,
                }
            }
            SessionRetrievalOutcome::Stale { freshness } => SessionRetrievalServiceOutcome::Stale {
                temporal: self.empty_temporal(),
                freshness,
            },
            SessionRetrievalOutcome::CursorStale => SessionRetrievalServiceOutcome::CursorStale,
            SessionRetrievalOutcome::CursorRefused(mismatch) => {
                SessionRetrievalServiceOutcome::CursorRefused(mismatch)
            }
            SessionRetrievalOutcome::Partial {
                items,
                freshness,
                omitted,
                record_omitted,
            } => match self.page(items).await {
                Ok((page, _, rendering_omitted)) => SessionRetrievalServiceOutcome::Partial {
                    page,
                    freshness,
                    omitted: omitted.saturating_add(rendering_omitted),
                    record_omitted: record_omitted.saturating_add(rendering_omitted),
                },
                Err(error) => self.rendering_error(error),
            },
            SessionRetrievalOutcome::WrongScope => SessionRetrievalServiceOutcome::WrongScope,
            SessionRetrievalOutcome::Locked => SessionRetrievalServiceOutcome::Locked,
            SessionRetrievalOutcome::Redacted => SessionRetrievalServiceOutcome::Redacted,
            SessionRetrievalOutcome::Deleted => SessionRetrievalServiceOutcome::Deleted,
            SessionRetrievalOutcome::Denied => SessionRetrievalServiceOutcome::Denied,
            SessionRetrievalOutcome::ResetRequired => {
                SessionRetrievalServiceOutcome::ResetRequired {
                    store_scope: self.root.store_scope,
                }
            }
            SessionRetrievalOutcome::Unavailable(cause) => {
                SessionRetrievalServiceOutcome::Unavailable(
                    SessionRetrievalUnavailable::without_worker(unavailable_reason(cause)),
                )
            }
            SessionRetrievalOutcome::CursorManifestLimitExceeded {
                kind,
                observed,
                maximum,
            } => SessionRetrievalServiceOutcome::CursorManifestLimitExceeded {
                kind,
                observed,
                maximum,
            },
            SessionRetrievalOutcome::BudgetExhausted { stage, accounting } => {
                SessionRetrievalServiceOutcome::BudgetExhausted { stage, accounting }
            }
            SessionRetrievalOutcome::TimedOut => SessionRetrievalServiceOutcome::TimedOut,
            SessionRetrievalOutcome::Cancelled => SessionRetrievalServiceOutcome::Cancelled,
        }
    }

    fn empty_temporal(&self) -> SessionTemporalMetadataView {
        SessionTemporalMetadataView {
            authorized_root: self.root.authorized_root.clone(),
            ..SessionTemporalMetadataView::default()
        }
    }

    fn rendering_error(
        &self,
        error: SessionTemporalExecutionError,
    ) -> SessionRetrievalServiceOutcome {
        match error {
            SessionTemporalExecutionError::WrongScope => SessionRetrievalServiceOutcome::WrongScope,
            SessionTemporalExecutionError::Locked => SessionRetrievalServiceOutcome::Locked,
            SessionTemporalExecutionError::Redacted => SessionRetrievalServiceOutcome::Redacted,
            SessionTemporalExecutionError::Deleted => SessionRetrievalServiceOutcome::Deleted,
            SessionTemporalExecutionError::Denied => SessionRetrievalServiceOutcome::Denied,
            SessionTemporalExecutionError::ResetRequired => {
                SessionRetrievalServiceOutcome::ResetRequired {
                    store_scope: self.root.store_scope,
                }
            }
            SessionTemporalExecutionError::BudgetExhausted { stage, accounting } => {
                SessionRetrievalServiceOutcome::BudgetExhausted { stage, accounting }
            }
            SessionTemporalExecutionError::Cancelled => SessionRetrievalServiceOutcome::Cancelled,
            SessionTemporalExecutionError::DeadlineExceeded => {
                SessionRetrievalServiceOutcome::TimedOut
            }
            SessionTemporalExecutionError::Kernel(error) if temporal_kernel_deadline(&error) => {
                SessionRetrievalServiceOutcome::TimedOut
            }
            SessionTemporalExecutionError::Storage { .. } => {
                SessionRetrievalServiceOutcome::Unavailable(
                    SessionRetrievalUnavailable::without_worker(
                        SessionRetrievalUnavailableReason::TemporalStoreReadFailed,
                    ),
                )
            }
            SessionTemporalExecutionError::Stale { generation_lag } => {
                SessionRetrievalServiceOutcome::Stale {
                    temporal: self.empty_temporal(),
                    freshness: SessionDataFreshness::Stored { generation_lag },
                }
            }
            SessionTemporalExecutionError::Empty { freshness } => {
                SessionRetrievalServiceOutcome::CompleteZero {
                    temporal: self.empty_temporal(),
                    freshness,
                }
            }
            SessionTemporalExecutionError::Unavailable => {
                SessionRetrievalServiceOutcome::Unavailable(
                    SessionRetrievalUnavailable::without_worker(
                        SessionRetrievalUnavailableReason::TemporalStoreUnavailable,
                    ),
                )
            }
            SessionTemporalExecutionError::Kernel(_) => {
                SessionRetrievalServiceOutcome::Unavailable(
                    SessionRetrievalUnavailable::without_worker(
                        SessionRetrievalUnavailableReason::TemporalKernelRefused,
                    ),
                )
            }
        }
    }

    #[tracing::instrument(name = "daemon.session_retrieval.hydrate", level = "trace", skip_all)]
    async fn page(
        &self,
        items: Vec<TemporalKernelResult>,
    ) -> Result<(SessionRetrievalPageView, u64, u64), SessionTemporalExecutionError> {
        let mut results = Vec::new();
        let mut anchors = Vec::new();
        let mut explanations = Vec::new();
        let mut omissions = Vec::new();
        let mut coverage_omissions = Vec::new();
        let mut coverage = TemporalCoverageCountsV1::default();
        let mut source_coverage = Vec::new();
        let mut watermarks = TemporalWatermarksV1::default();
        let mut cursor = None;
        let mut skipped = 0u64;
        let mut rendering_omitted = 0u64;
        let mut batch = SessionPageReconstructionInputs::default();
        let mut queued_reconstruction = Vec::with_capacity(items.len());
        for item in &items {
            let item_watermarks = item.snapshot.watermarks();
            watermarks.generation = watermarks.generation.max(item_watermarks.generation);
            watermarks.source = watermarks.source.max(item_watermarks.source);
            watermarks.projection = watermarks.projection.max(item_watermarks.projection);
            watermarks.index = watermarks.index.max(item_watermarks.index);
            watermarks.summary = watermarks.summary.max(item_watermarks.summary);
            coverage.visible = coverage.visible.saturating_add(item.coverage.visible);
            coverage.hidden = coverage.hidden.saturating_add(item.coverage.hidden);
            coverage.unknown = coverage.unknown.saturating_add(item.coverage.unknown);
            coverage.redacted = coverage.redacted.saturating_add(item.coverage.redacted);
            if let Some(strict_population) = root_continuation_population(item) {
                coverage_omissions.push(
                    SessionRetrievalCoverageOmissionView::RootContinuationUnavailable {
                        strict_population,
                    },
                );
            }
            if let Ok(receipt) = item.snapshot.source_coverage() {
                source_coverage.extend(receipt.sources().iter().cloned());
            }
            if item.next_cursor.is_some() {
                cursor = item.next_cursor.clone();
            }
            let mut queued = Vec::with_capacity(item.ranked.len());
            for (rank, ranked) in item.ranked.iter().enumerate() {
                let queued_for_batch = page_hydration_slot(rank, ranked, &item.hydrated)
                    .ok()
                    .is_some_and(|hydrated| batch.push(&item.snapshot, ranked, hydrated));
                queued.push(queued_for_batch);
            }
            queued_reconstruction.push(queued);
        }
        let reconstructed = if batch.is_empty() {
            Vec::new()
        } else {
            let execution = self.registered_execution()?;
            execution
                .reconstruct_session_page(batch.into_requests())
                .await?
        };
        let mut reconstructed = reconstructed.into_iter();
        for (item, queued) in items.iter().zip(queued_reconstruction) {
            for (rank, ranked) in item.ranked.iter().enumerate() {
                let hydrated = match page_hydration_slot(rank, ranked, &item.hydrated) {
                    Ok(hydrated) => hydrated,
                    Err(omission) => {
                        skipped = skipped.saturating_add(1);
                        omissions.push(omission);
                        continue;
                    }
                };
                let reconstruction = if queued.get(rank).copied().unwrap_or(false) {
                    Some(
                        reconstructed
                            .next()
                            .ok_or(SessionTemporalExecutionError::Unavailable)?,
                    )
                } else {
                    None
                };
                let rendering = if ranked.evidence_role.as_deref() == Some("summary") {
                    self.hydrate_summary_result(ranked, hydrated, reconstruction)?
                } else if let Some(reconstruction) = reconstruction {
                    self.hydrate_non_summary_result(ranked, reconstruction)?
                } else {
                    PageRenderingResult::Omitted(HydrationStateV1::RetainedButUnavailable)
                };
                let result = match rendering {
                    PageRenderingResult::Rendered(result) => *result,
                    PageRenderingResult::Omitted(reason) => {
                        skipped = skipped.saturating_add(1);
                        rendering_omitted = rendering_omitted.saturating_add(1);
                        coverage.unknown = coverage.unknown.saturating_add(1);
                        omissions.push(SessionRetrievalOmissionView {
                            rank: hydrated.rank(),
                            anchor: ranked.anchor_id.clone(),
                            reason,
                        });
                        continue;
                    }
                };
                anchors.push(ranked.anchor_id.clone());
                explanations.push(SessionRetrievalExplanationView {
                    anchor: ranked.anchor_id.clone(),
                    summary: format!(
                        "temporal rank {} at {}",
                        ranked.normalized_score_micros, ranked.knowledge_at_micros
                    ),
                });
                results.push(result);
            }
        }
        if reconstructed.next().is_some() {
            return Err(SessionTemporalExecutionError::Unavailable);
        }
        source_coverage.sort_by(|left, right| left.source_id().cmp(right.source_id()));
        source_coverage.dedup_by(|left, right| left.source_id() == right.source_id());
        Ok((
            SessionRetrievalPageView {
                results,
                temporal: SessionTemporalMetadataView {
                    anchors,
                    watermarks,
                    coverage,
                    source_coverage,
                    cursor,
                    explanations,
                    omissions,
                    coverage_omissions,
                    authorized_root: self.root.authorized_root.clone(),
                },
            },
            skipped,
            rendering_omitted,
        ))
    }

    fn hydrate_summary_result(
        &self,
        ranked: &tracedecay_temporal_query::ranking::RankedCandidate,
        hydrated: &TemporalHydratedResult,
        reconstruction: Option<Result<SessionPageReconstruction, SessionTemporalExecutionError>>,
    ) -> Result<PageRenderingResult, SessionTemporalExecutionError> {
        let Some(content) = hydrated.content() else {
            return Ok(PageRenderingResult::Omitted(
                HydrationStateV1::RetainedButUnavailable,
            ));
        };
        let Some(reconstruction) = reconstruction else {
            return Ok(PageRenderingResult::Omitted(
                HydrationStateV1::RetainedButUnavailable,
            ));
        };
        let reconstruction = match reconstruction_or_omission(reconstruction)? {
            Ok(reconstruction) => reconstruction,
            Err(reason) => return Ok(PageRenderingResult::Omitted(reason)),
        };
        let SessionPageReconstruction::Summary { session } = reconstruction else {
            return Err(SessionTemporalExecutionError::Unavailable);
        };
        let Some(summary_id) = ranked
            .contributions
            .iter()
            .find(|contribution| {
                contribution.channel
                    == tracedecay_temporal_query::candidates::CandidateChannel::Summary
            })
            .map(|contribution| contribution.retriever_record_id.clone())
        else {
            return Ok(PageRenderingResult::Omitted(
                HydrationStateV1::RetainedButUnavailable,
            ));
        };
        let Ok(text) = std::str::from_utf8(content).map(str::to_owned) else {
            return Ok(PageRenderingResult::Omitted(
                HydrationStateV1::RetainedButUnavailable,
            ));
        };
        let Some(provider) = ranked.source.clone() else {
            return Ok(PageRenderingResult::Omitted(
                HydrationStateV1::RetainedButUnavailable,
            ));
        };
        let Some(session_id) = ranked.session.clone() else {
            return Ok(PageRenderingResult::Omitted(
                HydrationStateV1::RetainedButUnavailable,
            ));
        };
        Ok(PageRenderingResult::Rendered(Box::new(
            SessionMessageSearchResult {
                session,
                message: tracedecay_sessions::runtime::SessionMessageRecord {
                    provider,
                    message_id: summary_id,
                    session_id,
                    role: "summary".to_string(),
                    timestamp: Some(ranked.knowledge_at_micros),
                    ordinal: 0,
                    text,
                    kind: Some("summary".to_string()),
                    model: None,
                    tool_names: None,
                    source_path: None,
                    source_offset: None,
                    metadata_json: Some(
                        json!({
                            "retrieval_anchor_id": ranked.anchor_id,
                            "retrieval_kind": "summary_node",
                        })
                        .to_string(),
                    ),
                },
                score: ranked.normalized_score_micros as f64 / 1_000_000.0,
            },
        )))
    }

    fn hydrate_non_summary_result(
        &self,
        ranked: &tracedecay_temporal_query::ranking::RankedCandidate,
        reconstruction: Result<SessionPageReconstruction, SessionTemporalExecutionError>,
    ) -> Result<PageRenderingResult, SessionTemporalExecutionError> {
        let reconstruction = match reconstruction_or_omission(reconstruction)? {
            Ok(reconstruction) => reconstruction,
            Err(reason) => return Ok(PageRenderingResult::Omitted(reason)),
        };
        let SessionPageReconstruction::Occurrence { session, message } = reconstruction else {
            return Err(SessionTemporalExecutionError::Unavailable);
        };
        Ok(PageRenderingResult::Rendered(Box::new(
            SessionMessageSearchResult {
                session,
                message: *message,
                score: ranked.normalized_score_micros as f64 / 1_000_000.0,
            },
        )))
    }
}

enum PageRenderingResult {
    Rendered(Box<SessionMessageSearchResult>),
    Omitted(HydrationStateV1),
}

#[derive(Default)]
struct SessionPageReconstructionInputs<'a> {
    requests: Vec<SessionPageReconstructionRequest<'a>>,
}

impl<'a> SessionPageReconstructionInputs<'a> {
    fn is_empty(&self) -> bool {
        self.requests.is_empty()
    }

    fn push(
        &mut self,
        snapshot: &'a TemporalExecutionSnapshot,
        ranked: &'a RankedCandidate,
        hydrated: &'a TemporalHydratedResult,
    ) -> bool {
        let Some(content) = hydrated.content() else {
            return false;
        };
        let Some(provider) = ranked.source.as_deref() else {
            return false;
        };
        let Some(session_id) = ranked.session.as_deref() else {
            return false;
        };
        let request = if ranked.evidence_role.as_deref() == Some("summary") {
            SessionPageReconstructionRequest::summary(snapshot, provider, session_id)
        } else {
            SessionPageReconstructionRequest::occurrence(
                snapshot,
                &ranked.anchor_id,
                provider,
                session_id,
                content,
            )
        };
        self.requests.push(request);
        true
    }

    fn into_requests(self) -> Vec<SessionPageReconstructionRequest<'a>> {
        self.requests
    }
}

fn root_continuation_population(
    item: &TemporalKernelResult,
) -> Option<TemporalCandidatePopulationCount> {
    if !item.context.bundle.omissions.iter().any(|omission| {
        omission.anchor_id.is_none()
            && omission.reason == ContextOmissionReasonV1::RootContinuationUnavailable
    }) {
        return None;
    }
    item.snapshot
        .prepared_candidate_cohort()
        .and_then(|cohort| cohort.strict_population())
}

fn reconstruction_or_omission(
    reconstruction: Result<SessionPageReconstruction, SessionTemporalExecutionError>,
) -> Result<Result<SessionPageReconstruction, HydrationStateV1>, SessionTemporalExecutionError> {
    match reconstruction {
        Ok(reconstruction) => Ok(Ok(reconstruction)),
        Err(SessionTemporalExecutionError::Unavailable) => {
            Ok(Err(HydrationStateV1::RetainedButUnavailable))
        }
        Err(SessionTemporalExecutionError::Locked) => Ok(Err(HydrationStateV1::Locked)),
        Err(SessionTemporalExecutionError::Redacted) => Ok(Err(HydrationStateV1::Redacted)),
        Err(SessionTemporalExecutionError::Deleted) => Ok(Err(HydrationStateV1::Deleted)),
        Err(SessionTemporalExecutionError::Denied) => Ok(Err(HydrationStateV1::Unauthorized)),
        Err(error) => Err(error),
    }
}

mod lcm;

#[cfg(test)]
use lcm::{describe_retrieval_outcome, expand_retrieval_outcome};

fn message_search_digest(
    domain: &[u8],
    identity: &ResolvedSessionIdentity,
    provider: Option<&str>,
) -> [u8; 32] {
    let mut digest = Sha256::new();
    digest.update(domain);
    digest.update(identity.profile_id().as_str().as_bytes());
    digest.update([0]);
    if let Some(project_id) = identity.project_id() {
        digest.update(project_id.as_str().as_bytes());
    }
    digest.update([0]);
    digest.update(identity.store_id().as_str().as_bytes());
    digest.update([0]);
    digest.update(identity.root_id().as_str().as_bytes());
    if let Some(route) = identity.git_route() {
        digest.update([0]);
        digest.update(route.repository_id().as_str().as_bytes());
        digest.update([0]);
        digest.update(route.worktree_id().as_str().as_bytes());
        digest.update([0]);
        digest.update(route.branch_id().as_str().as_bytes());
    }
    if let Some(provider) = provider {
        digest.update([0]);
        digest.update(provider.as_bytes());
    }
    digest.finalize().into()
}

fn complete_page_outcome(
    page: SessionRetrievalPageView,
    freshness: SessionDataFreshness,
    omitted: u64,
) -> SessionRetrievalServiceOutcome {
    if omitted == 0 {
        SessionRetrievalServiceOutcome::Complete { page, freshness }
    } else {
        SessionRetrievalServiceOutcome::Partial {
            page,
            freshness,
            omitted,
            // Every skipped hydration slot is a genuine missing record; the
            // lag flag never folds into this path's count.
            record_omitted: omitted,
        }
    }
}

fn page_hydration_slot<'a>(
    rank: usize,
    ranked: &RankedCandidate,
    hydrated: &'a [TemporalHydratedResult],
) -> Result<&'a TemporalHydratedResult, SessionRetrievalOmissionView> {
    let Ok(rank) = u32::try_from(rank) else {
        return Err(SessionRetrievalOmissionView {
            rank: u32::MAX,
            anchor: ranked.anchor_id.clone(),
            reason: HydrationStateV1::RetainedButUnavailable,
        });
    };
    let Some(hydrated) = hydrated.get(rank as usize).filter(|hydrated| {
        hydrated.rank() == rank
            && hydrated.stable_id() == ranked.stable_id
            && hydrated.anchor_id() == &ranked.anchor_id
    }) else {
        return Err(SessionRetrievalOmissionView {
            rank,
            anchor: ranked.anchor_id.clone(),
            reason: HydrationStateV1::RetainedButUnavailable,
        });
    };
    if hydrated.state() != HydrationStateV1::Available {
        return Err(SessionRetrievalOmissionView {
            rank,
            anchor: ranked.anchor_id.clone(),
            reason: hydrated.state(),
        });
    }
    Ok(hydrated)
}

#[cfg(test)]
mod tests;
