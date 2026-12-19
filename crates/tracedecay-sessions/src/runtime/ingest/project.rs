use std::future::Future;
use std::path::{Path, PathBuf};
use tracedecay_runtime_core::erase_send;

use super::authority::{IngestAdmissionBinding, SessionIngestAuthority};
use crate::observation::ObservationCancellation;
use crate::repository_provenance::RepositoryProvenanceAdmissionContext;
use crate::runtime::SessionProvider;
use crate::runtime::shared::TranscriptIngestStats;
use tracedecay_domain::{BrainId, ObservationScopeV1, ProjectId, UserProfileId};
use tracedecay_runtime_core::config::ProfileRoot;
use tracedecay_store::StoreShardScopeV1;

use super::failure::{
    IngestPassBounds, IngestPassOutcome, RoundRobinAdmission, TranscriptCatchUpFailure,
    plan_round_robin_admission, warn_transcript_catch_up_failure,
};
use super::project_provider::{PROJECT_CATCH_UP_PROVIDERS, ProjectProviderRun};
use super::scheduler::{
    PROJECT_INGEST_PROVIDER_FRONTIER_KEY, default_ingest_pass_bounds,
    plan_provider_rotation_admission, read_ingest_frontier, run_provider_pass,
};
use super::startup::TranscriptIngestOutcome;
use super::user::provider_selected;

tokio::task_local! {
    static TRANSCRIPT_SOURCE_PROFILE: Option<ProfileRoot>;
}

/// Runs `future` with `profile` as the owner whose agent-host transcripts and
/// scratch space every source inside it reads. Ingestion never consults the
/// process environment: outside a scope there is no transcript home.
pub async fn with_transcript_source_profile<F>(profile: ProfileRoot, future: F) -> F::Output
where
    F: Future,
{
    TRANSCRIPT_SOURCE_PROFILE.scope(Some(profile), future).await
}

/// Restores the source's captured authority for synchronous blocking work.
/// An absent capture masks any enclosing scope rather than adopting its owner.
pub(crate) fn with_transcript_source_profile_sync<R>(
    profile: Option<ProfileRoot>,
    work: impl FnOnce() -> R,
) -> R {
    TRANSCRIPT_SOURCE_PROFILE.sync_scope(profile, work)
}

/// The profile of the enclosing [`with_transcript_source_profile`] scope.
pub fn transcript_source_profile() -> Option<ProfileRoot> {
    TRANSCRIPT_SOURCE_PROFILE
        .try_with(Clone::clone)
        .ok()
        .flatten()
}

/// The user home of the enclosing transcript source profile.
pub fn home_dir() -> Option<PathBuf> {
    transcript_source_profile().and_then(|profile| profile.home().map(Path::to_path_buf))
}

/// Project-store half of catch-up. Cross-project search runs user ingestion
/// once, then calls this per destination.
///
/// `project_id` must already be the typed registry or repository-marker identity.
pub async fn ingest_project_sources_for_provider<A: SessionIngestAuthority>(
    brain_id: &BrainId,
    profile_id: &UserProfileId,
    registered: &A,
    project_root: &Path,
    project_id: Option<ProjectId>,
    provider: Option<SessionProvider>,
) -> TranscriptIngestOutcome {
    ingest_project_sources_for_provider_inner(
        (brain_id, profile_id, registered),
        project_root,
        project_id,
        provider,
        &ObservationCancellation::default(),
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn ingest_project_sources_for_provider_with_cancellation_and_codex_state<
    A: SessionIngestAuthority,
>(
    brain_id: &BrainId,
    profile_id: &UserProfileId,
    registered: &A,
    project_root: &Path,
    project_id: Option<ProjectId>,
    provider: Option<SessionProvider>,
    cancellation: &ObservationCancellation,
    codex_discovery: &crate::runtime::hosts::codex::CodexDiscoveryHub,
    codex_consumer: &str,
) -> TranscriptIngestOutcome {
    ingest_project_sources_for_provider_inner(
        (brain_id, profile_id, registered),
        project_root,
        project_id,
        provider,
        cancellation,
        Some((codex_discovery, codex_consumer)),
    )
    .await
}

/// Bounded project catch-up pass with caller-supplied bounds, so tests can
/// drive rotation and byte-budget behavior deterministically. Production
/// callers go through the wrappers above, which use the default pass bounds.
#[cfg(any(test, feature = "test-helpers"))]
pub async fn ingest_project_sources_for_provider_bounded<A: SessionIngestAuthority>(
    registered: (&BrainId, &UserProfileId, &A),
    project_root: &Path,
    project_id: Option<ProjectId>,
    provider: Option<SessionProvider>,
    bounds: IngestPassBounds,
    cancellation: &ObservationCancellation,
) -> TranscriptIngestOutcome {
    ingest_project_sources_for_provider_bounded_inner(
        registered,
        project_root,
        project_id,
        provider,
        bounds,
        cancellation,
        None,
    )
    .await
}

async fn ingest_project_sources_for_provider_inner<A: SessionIngestAuthority>(
    registered: (&BrainId, &UserProfileId, &A),
    project_root: &Path,
    project_id: Option<ProjectId>,
    provider: Option<SessionProvider>,
    cancellation: &ObservationCancellation,
    codex_discovery: Option<(&crate::runtime::hosts::codex::CodexDiscoveryHub, &str)>,
) -> TranscriptIngestOutcome {
    ingest_project_sources_for_provider_bounded_inner(
        registered,
        project_root,
        project_id,
        provider,
        default_ingest_pass_bounds(),
        cancellation,
        codex_discovery,
    )
    .await
}

/// Plans which providers one bounded pass may attempt.
///
/// The full catch-up sweep (`provider == None`) rotates through the provider
/// ring from the durable frontier so consecutive passes, including passes
/// separated by a daemon restart, cover every provider without restarting at
/// the first one. Single-provider calls are hook-driven and run directly.
#[tracing::instrument(
    name = "sessions.ingest.project.rotation_plan",
    level = "trace",
    skip_all
)]
async fn plan_project_provider_rotation<S: crate::runtime::store_port::TranscriptIngestStore>(
    transcript_store: &S,
    provider: Option<SessionProvider>,
    selected_count: usize,
    bounds: IngestPassBounds,
) -> Result<(Option<u64>, RoundRobinAdmission), TranscriptCatchUpFailure> {
    if provider.is_some() {
        return Ok((
            None,
            plan_round_robin_admission(selected_count, 0, selected_count.max(1)),
        ));
    }
    let Some(frontier) =
        read_ingest_frontier(transcript_store, PROJECT_INGEST_PROVIDER_FRONTIER_KEY).await
    else {
        return Err(TranscriptCatchUpFailure::pass_frontier_unavailable());
    };
    Ok((
        Some(frontier),
        plan_provider_rotation_admission(selected_count, frontier, bounds),
    ))
}

async fn ingest_project_sources_for_provider_bounded_inner<A: SessionIngestAuthority>(
    registered: (&BrainId, &UserProfileId, &A),
    project_root: &Path,
    project_id: Option<ProjectId>,
    provider: Option<SessionProvider>,
    bounds: IngestPassBounds,
    cancellation: &ObservationCancellation,
    codex_discovery: Option<(&crate::runtime::hosts::codex::CodexDiscoveryHub, &str)>,
) -> TranscriptIngestOutcome {
    let Some(canonical_project_id) = project_id else {
        return TranscriptIngestOutcome::new(
            TranscriptIngestStats::default(),
            vec![TranscriptCatchUpFailure::new(
                provider.map_or("all", SessionProvider::id),
                "project_identity",
                "project_identity_missing",
                false,
            )],
        );
    };
    let (brain_id, profile_id, registered) = registered;
    let shard = &registered.shard_id();
    if shard.brain_id != *brain_id
        || shard.profile_id != *profile_id
        || shard.scope
            != (StoreShardScopeV1::ProjectSessions {
                project_id: canonical_project_id.clone(),
            })
    {
        return TranscriptIngestOutcome::new(
            TranscriptIngestStats::default(),
            vec![TranscriptCatchUpFailure::new(
                provider.map_or("all", SessionProvider::id),
                "project_sessions_authority",
                "project_sessions_authority_mismatch",
                false,
            )],
        );
    }
    let scope = ObservationScopeV1::Project {
        project_id: canonical_project_id.clone(),
    };
    let repository_provenance =
        tracedecay_runtime_core::storage::read_repository_identity_marker(project_root)
            .ok()
            .flatten()
            .and_then(|marker| {
                RepositoryProvenanceAdmissionContext::from_authoritative_project_marker(
                    project_root,
                    &canonical_project_id,
                    &marker,
                )
            });
    let facade = registered.admission(IngestAdmissionBinding::Project {
        brain_id,
        profile_id,
        project_id: &canonical_project_id,
        project_root,
        repository_provenance,
    });
    let facade = facade.as_ref();
    let selected: Vec<SessionProvider> = PROJECT_CATCH_UP_PROVIDERS
        .iter()
        .copied()
        .filter(|candidate| provider_selected(provider, *candidate))
        .collect();
    let transcript_store = registered.transcript_store();
    let planned = erase_send!(
        plan_project_provider_rotation(&transcript_store, provider, selected.len(), bounds),
        Result<(Option<u64>, RoundRobinAdmission), TranscriptCatchUpFailure>
    );
    let (rotation_frontier, plan) = match planned.await {
        Ok(planned) => planned,
        Err(failure) => return IngestPassOutcome::failed(failure).into_transcript_outcome(),
    };
    let mut pass = run_provider_pass(
        &selected,
        &plan,
        bounds,
        cancellation,
        |candidate, max_new_bytes| {
            ProjectProviderRun {
                project_root,
                project_id: &canonical_project_id,
                facade,
                scope: &scope,
                candidate,
                max_new_bytes,
                cancellation,
                codex_discovery,
            }
            .run()
        },
    )
    .await;

    pass.drain_projection(facade, &scope, cancellation).await;
    if !cancellation.is_cancelled()
        && let Some(failure) = erase_send!(
            ingest_project_workflow_runs(registered, &canonical_project_id, project_root),
            Option<TranscriptCatchUpFailure>
        )
        .await
    {
        pass.runs.failures.push(failure);
    }
    erase_send!(
        pass.finish(
            &transcript_store,
            &scope,
            rotation_frontier,
            selected.len(),
            &plan,
            cancellation
        ),
        IngestPassOutcome
    )
    .await
    .into_transcript_outcome()
}

async fn ingest_project_workflow_runs<A: SessionIngestAuthority>(
    db: &A,
    project_id: &ProjectId,
    project_root: &Path,
) -> Option<TranscriptCatchUpFailure> {
    // Parent sessions must land first so workflow runs inherit their git spans.
    let home = super::home_dir()?;
    match crate::runtime::workflow_ingest::ingest_workflow_runs_with_sink(
        &db.workflow_sink(),
        project_id,
        project_root,
        &home.join(".claude").join("projects"),
    )
    .await
    {
        Ok(_) => None,
        Err(error) => Some(warn_transcript_catch_up_failure(
            "claude",
            "workflow_ingest",
            &error,
            "project workflow ingest failed",
        )),
    }
}
