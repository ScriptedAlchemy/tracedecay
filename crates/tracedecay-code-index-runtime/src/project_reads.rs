//! Exact-scope code-index read bridges for daemon project owners.

mod ignored_dependency_admission;
pub use ignored_dependency_admission::project_code_index_ignored_dependency_admission_port;
#[cfg(test)]
mod scope_admission_tests;

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use tracedecay_code_index::graph_projection::{
    CodeGraphProjectionStore, InteractiveCatalogReaderLeaseV1,
};
use tracedecay_code_index::source_walk::submodules::LiveSourceBoundaries;
use tracedecay_contracts::{Deadline, ResolvedScope, now_micros};
use tracedecay_domain::{SanitizedCodeFileV1, SnapshotFileDispositionV1};
use tracedecay_graph_query::{
    CodeGraphOpenPolicy, CodeGraphReadError, CodeGraphReadRequest, VerifiedCodeGraphRead,
};
use tracedecay_query::retrieval::RetrievalPortError;
use tracedecay_runtime_core::native_runtime;

use crate::code_index_scheduler::{
    CodeIndexAutomaticAdmissionV1, CodeIndexSchedulerRegistryV1, LatestCodeTextGenerationV1,
    LatestCompleteCodeIndexV1, ServingReadLeaseV1, read_sealed_source_bytes,
};

const VERIFIED_SOURCE_MAX_BYTES: usize = 256 * 1024;

fn checkout_source(
    project_root: &std::path::Path,
    file: SanitizedCodeFileV1,
) -> Result<String, CodeGraphReadError> {
    let language = file
        .language
        .as_ref()
        .filter(|_| file.disposition == SnapshotFileDispositionV1::Present)
        .ok_or_else(|| CodeGraphReadError::Refused {
            detail: "the verified generation does not cover source for this file".to_owned(),
        })?;
    let boundaries = LiveSourceBoundaries::open(project_root, false).map_err(|_| {
        CodeGraphReadError::Unavailable {
            detail: "the registered checkout source boundary could not be opened".to_owned(),
        }
    })?;
    let source = read_sealed_source_bytes(
        &boundaries,
        &file.logical_path,
        language,
        &file.content_digest,
        Some(VERIFIED_SOURCE_MAX_BYTES),
    )
    .map_err(|error| CodeGraphReadError::Unavailable {
        detail: error.to_string(),
    })?
    .ok_or_else(|| CodeGraphReadError::Stale {
        detail: "the checkout no longer supplies this occurrence's sealed source".to_owned(),
    })?;
    String::from_utf8(source).map_err(|_| CodeGraphReadError::Corrupt {
        detail: "verified sanitized source is not UTF-8".to_owned(),
    })
}

/// Whether this route's code index is disabled by contract, so no generation
/// will ever be published for it.
///
/// A disabled linked-worktree route serves but never indexes. Deferred owners
/// must not wait on global publication signals for a generation this scope can
/// never seat, because each wake would contend on the shared project writer.
pub fn code_index_disabled_for_scope(
    schedulers: &CodeIndexSchedulerRegistryV1,
    scope: &ResolvedScope,
) -> bool {
    schedulers.automatic_admission_for_scope(scope)
        == Some(CodeIndexAutomaticAdmissionV1::LinkedWorktreeDisabled)
}

fn refuse_projection_wait(request: &CodeGraphReadRequest<'_>) -> Result<(), CodeGraphReadError> {
    if request.cancellation.is_cancelled()
        || request
            .live_cancellation
            .is_some_and(tracedecay_contracts::CancellationSignal::is_cancelled)
    {
        return Err(CodeGraphReadError::Cancelled);
    }
    let observed_at = now_micros();
    if request
        .deadline
        .as_ref()
        .is_some_and(|deadline| deadline.is_elapsed_at(observed_at))
    {
        return Err(CodeGraphReadError::TimedOut);
    }
    match request.context.admission_at(observed_at) {
        tracedecay_contracts::RequestAdmission::Admitted => Ok(()),
        tracedecay_contracts::RequestAdmission::Cancelled => Err(CodeGraphReadError::Cancelled),
        tracedecay_contracts::RequestAdmission::TimedOut => Err(CodeGraphReadError::TimedOut),
        tracedecay_contracts::RequestAdmission::GrantExpired => Err(CodeGraphReadError::Denied),
    }
}

/// A released graph starts warming on the first read. A caller's deadline
/// also covers response delivery, so spending all of it waiting on the warm
/// would turn a retryable warming state into a generic transport timeout.
/// Wait only while the measured warm is likely to fit with time to answer.
pub(crate) fn rewarm_wait_budget(remaining: Duration, predicted: Duration) -> Option<Duration> {
    let wait = remaining / 2;
    (wait > Duration::ZERO && predicted < wait).then_some(wait)
}

/// A graph whose engine or catalog was released re-warms in the background.
/// Serve a read if re-warming fits within its remaining request budget;
/// otherwise return a typed warming result before the transport times out.
#[tracing::instrument(
    name = "daemon.code_index.read.await_rewarm",
    level = "trace",
    skip_all,
    fields(readiness = ?request.readiness)
)]
async fn await_rewarm(
    store: &Arc<CodeGraphProjectionStore>,
    request: &CodeGraphReadRequest<'_>,
) -> Result<Arc<InteractiveCatalogReaderLeaseV1>, CodeGraphReadError> {
    // The zero-budget probe starts the background re-warm and returns its
    // measured remaining time without parking the request.
    let requirement = request.readiness;
    let probing = Arc::clone(store);
    let pending = match native_runtime::spawn_blocking(move || {
        probing.await_rewarm_and_retain_for(Duration::ZERO, requirement)
    })
    .await
    {
        Ok(Ok(retain)) => return Ok(retain),
        Ok(Err(pending)) => pending,
        Err(error) => {
            return Err(CodeGraphReadError::Unavailable {
                detail: format!("the code graph re-warm probe did not finish: {error}"),
            });
        }
    };
    let now = now_micros();
    let expires_at =
        request
            .deadline
            .as_ref()
            .map_or(request.context.deadline().expires_at, |deadline| {
                deadline
                    .expires_at
                    .min(request.context.deadline().expires_at)
            });
    let remaining =
        Duration::from_micros(u64::try_from(expires_at.0.saturating_sub(now.0)).unwrap_or(0));
    let Some(budget) = rewarm_wait_budget(remaining, pending.retry_after) else {
        return Err(CodeGraphReadError::Rewarming {
            retry_after_millis: u64::try_from(pending.retry_after.as_millis()).unwrap_or(u64::MAX),
        });
    };
    let waiting = Arc::clone(store);
    let wait = native_runtime::spawn_blocking(move || {
        waiting.await_rewarm_and_retain_for(budget, requirement)
    });
    let settled = match request.live_cancellation {
        Some(signal) => tokio::select! {
            biased;
            () = signal.cancelled() => return Err(CodeGraphReadError::Cancelled),
            settled = wait => settled,
        },
        None => wait.await,
    };
    match settled {
        Ok(Ok(retain)) => Ok(retain),
        Ok(Err(pending)) => Err(CodeGraphReadError::Rewarming {
            retry_after_millis: u64::try_from(pending.retry_after.as_millis()).unwrap_or(u64::MAX),
        }),
        Err(error) => Err(CodeGraphReadError::Unavailable {
            detail: format!("the code graph re-warm wait did not finish: {error}"),
        }),
    }
}

#[cfg(test)]
mod rewarm_budget_tests {
    use std::time::Duration;

    use super::rewarm_wait_budget;

    #[test]
    fn a_slow_graph_warm_does_not_consume_the_tool_dispatch_deadline() {
        assert_eq!(
            rewarm_wait_budget(Duration::from_secs(10), Duration::from_secs(17)),
            None,
        );
        assert_eq!(
            rewarm_wait_budget(Duration::from_secs(10), Duration::from_secs(5)),
            None,
        );
        assert_eq!(
            rewarm_wait_budget(Duration::from_secs(10), Duration::from_secs(3)),
            Some(Duration::from_secs(5)),
        );
    }

    #[test]
    fn short_deadlines_refuse_waiting_without_extending_admission() {
        assert_eq!(
            rewarm_wait_budget(Duration::ZERO, Duration::from_millis(1)),
            None,
        );
        assert_eq!(
            rewarm_wait_budget(Duration::from_nanos(1), Duration::from_millis(1)),
            None,
        );
        assert_eq!(
            rewarm_wait_budget(Duration::from_secs(30), Duration::from_millis(1)),
            Some(Duration::from_secs(15)),
        );
    }
}

pub(crate) async fn sleep_until_deadline(deadline: &Deadline) {
    let now = now_micros();
    if deadline.is_elapsed_at(now) {
        return;
    }
    let remaining = Duration::from_micros(deadline.expires_at.0.saturating_sub(now.0) as u64);
    // Without a timer the deadline cannot be watched, so it counts as elapsed.
    if let Err(error) = native_runtime::sleep_until(std::time::Instant::now() + remaining).await {
        tracing::warn!(%error, "request deadline treated as elapsed");
    }
}

struct ProjectCodeGraphProjectionReadPortV1 {
    authority: ProjectCodeGraphServingAuthorityV1,
}

#[derive(Clone)]
struct ProjectCodeGraphServingAuthorityV1 {
    schedulers: CodeIndexSchedulerRegistryV1,
    project_root: PathBuf,
    scope: ResolvedScope,
}

struct ProjectCodeGraphServingProjectionV1 {
    generation_id: tracedecay_domain::CodeGenerationId,
    statistics: Option<tracedecay_code_index::production::CodeIndexGenerationStatisticsV1>,
    store: Arc<CodeGraphProjectionStore>,
    freshness: tracedecay_graph_query::CodeGraphReadFreshnessV1,
}

impl ProjectCodeGraphServingAuthorityV1 {
    /// `lease` is [`ServingReadLeaseV1::Renew`] for a graph read and
    /// [`ServingReadLeaseV1::Observe`] for the census, which reports on the
    /// seat without needing it resident.
    async fn project(
        &self,
        lease: ServingReadLeaseV1,
    ) -> Result<ProjectCodeGraphServingProjectionV1, CodeGraphReadError> {
        // The predecessor goes first. A decoded successor is seated while its
        // catalog still warms, and serving it then fails name lookups the
        // outgoing warm graph answers.
        let retained = self
            .schedulers
            .retained_text_owner_freshness_for_scope(&self.scope)
            .await;
        let graph_activation_enabled = self
            .schedulers
            .graph_activation_enabled_for_scope(&self.scope)
            .await;
        if let Some(predecessor) = retained
            .as_ref()
            .and_then(|(text, _)| text.graph_predecessor(graph_activation_enabled))
        {
            let freshness = self
                .last_complete_stale(predecessor.metadata().manifest().seal.sealed_at)
                .await;
            return Self::text_projection(predecessor, freshness);
        }
        if let Some(latest) = self
            .schedulers
            .latest_complete_ready_decoded_for_root_scope_with(
                &self.project_root,
                &self.scope,
                lease,
            )
            .await
        {
            return Self::complete_projection(
                latest,
                tracedecay_graph_query::CodeGraphReadFreshnessV1::Current,
            );
        }
        // The owner's native graph store is the only thing this route reads
        // from it, and the guard below proves that store is ready. Requiring
        // exact/lexical readiness as well made a restart that resumed an
        // unfinished ngram index refuse every graph read for the duration of
        // that build, with a recovered verified head already seated.
        if let Some((text, current)) = retained {
            if text.interactive_graph_store().is_ok() {
                let freshness = if current {
                    tracedecay_graph_query::CodeGraphReadFreshnessV1::Current
                } else {
                    self.last_complete_stale(text.metadata().manifest().seal.sealed_at)
                        .await
                };
                return Self::text_projection(text, freshness);
            }
            // Park may have dropped the decode seat. A refused generation
            // still answers that typed refusal from the text owner; it must
            // not collapse to "graph is not ready".
            if let Some(reason) = text.generation_graph_refusal() {
                return Err(CodeGraphReadError::Refused {
                    detail: reason.to_owned(),
                });
            }
        }
        let Some(seated) = self
            .schedulers
            .latest_complete_serving_for_root_scope(&self.project_root, &self.scope, lease)
            .await
        else {
            return Err(self.unseated_graph_error().await);
        };
        let freshness = self
            .last_complete_stale(seated.generation().manifest().seal.sealed_at)
            .await;
        Self::complete_projection(seated, freshness)
    }

    async fn last_complete_stale(
        &self,
        sealed_at: tracedecay_domain::UtcMicros,
    ) -> tracedecay_graph_query::CodeGraphReadFreshnessV1 {
        tracedecay_graph_query::CodeGraphReadFreshnessV1::LastCompleteStale {
            sealed_at,
            rebuild_in_flight: self
                .schedulers
                .rebuild_pass_in_flight_for_root_scope(&self.project_root, &self.scope)
                .await,
        }
    }

    /// Why no graph is seated. A park no wake retries is why it never seats;
    /// reporting that as not-ready-yet invites a retry that cannot change.
    async fn unseated_graph_error(&self) -> CodeGraphReadError {
        match self
            .schedulers
            .convergence_park(&self.project_root)
            .await
            .filter(|parked| !parked.retries_on_wake)
        {
            Some(parked) => CodeGraphReadError::Parked {
                cause: parked.reason,
                remedy: parked.remediation,
                retries_on_wake: parked.retries_on_wake,
            },
            None => CodeGraphReadError::Unavailable {
                detail: "the verified code graph is not ready for the exact project root"
                    .to_owned(),
            },
        }
    }

    fn complete_projection(
        latest: LatestCompleteCodeIndexV1,
        freshness: tracedecay_graph_query::CodeGraphReadFreshnessV1,
    ) -> Result<ProjectCodeGraphServingProjectionV1, CodeGraphReadError> {
        let store = latest
            .interactive_graph_store()
            .map_err(|error| graph_store_read_error(latest.generation_graph_refusal(), &error))?;
        Ok(ProjectCodeGraphServingProjectionV1 {
            generation_id: latest.generation().manifest().generation_id.clone(),
            statistics: latest.generation().generation_statistics().ok(),
            store,
            freshness,
        })
    }

    fn text_projection(
        latest: LatestCodeTextGenerationV1,
        freshness: tracedecay_graph_query::CodeGraphReadFreshnessV1,
    ) -> Result<ProjectCodeGraphServingProjectionV1, CodeGraphReadError> {
        let store = latest
            .interactive_graph_store()
            .map_err(|error| graph_store_read_error(latest.generation_graph_refusal(), &error))?;
        Ok(ProjectCodeGraphServingProjectionV1 {
            generation_id: latest.metadata().manifest().generation_id.clone(),
            statistics: Some(latest.metadata().generation_statistics().clone()),
            store,
            freshness,
        })
    }
}

/// A generation whose graph is refused for its lifetime answers that typed
/// refusal; any other store miss is the retryable not-yet-serving state.
fn graph_store_read_error(
    refusal: Option<&'static str>,
    error: &RetrievalPortError,
) -> CodeGraphReadError {
    match refusal {
        Some(reason) => CodeGraphReadError::Refused {
            detail: reason.to_owned(),
        },
        None => CodeGraphReadError::Unavailable {
            detail: error.to_string(),
        },
    }
}

impl tracedecay_graph_query::CodeGraphProjectionReadPort for ProjectCodeGraphProjectionReadPortV1 {
    fn open<'a>(
        &'a self,
        request: tracedecay_graph_query::CodeGraphReadRequest<'a>,
    ) -> tracedecay_graph_query::CodeGraphReadFuture<'a> {
        Box::pin(async move {
            request
                .context
                .validate()
                .map_err(|error| CodeGraphReadError::InvalidRequest {
                    detail: error.to_string(),
                })?;
            // Checkout identity, not label equality: the retained route scope
            // pins the branch label that was live at project open, while a
            // request scope is resolved against live HEAD. Full-struct
            // equality (reference + scope digest) denied the route's own
            // checkout after every ordinary `git switch`. A genuinely
            // different project, repository, or worktree stays denied.
            if !request
                .context
                .scope()
                .identifies_same_checkout(&self.authority.scope)
            {
                return Err(CodeGraphReadError::Denied);
            }
            refuse_projection_wait(&request)?;
            let wait = self.authority.project(ServingReadLeaseV1::Renew);
            let projection = match (request.deadline.as_ref(), request.live_cancellation) {
                (None, None) => wait.await,
                (deadline, live_cancellation) => {
                    tokio::select! {
                        biased;
                        () = async {
                            if let Some(signal) = live_cancellation {
                                signal.cancelled().await;
                            } else {
                                std::future::pending::<()>().await;
                            }
                        } => return Err(CodeGraphReadError::Cancelled),
                        () = async {
                            if let Some(deadline) = deadline {
                                sleep_until_deadline(deadline).await;
                            } else {
                                std::future::pending::<()>().await;
                            }
                        } => return Err(CodeGraphReadError::TimedOut),
                        projection = wait => projection,
                    }
                }
            }?;
            refuse_projection_wait(&request)?;
            let catalog_retain = match request.open_policy {
                CodeGraphOpenPolicy::AwaitRewarm => {
                    await_rewarm(&projection.store, &request).await?
                }
                CodeGraphOpenPolicy::ResidentOnly => projection
                    .store
                    .try_retain_resident_for(request.readiness)
                    .map_err(tracedecay_graph_query::map_projection_error)?,
            };
            refuse_projection_wait(&request)?;
            let root = self.authority.project_root.clone();
            VerifiedCodeGraphRead::new(
                self.authority.scope.clone(),
                projection.store,
                projection.freshness,
                Some(catalog_retain),
            )
            .map(|read| {
                read.with_sanitized_source(Arc::new(move |file| {
                    let root = root.clone();
                    Box::pin(async move {
                        native_runtime::spawn_blocking(move || checkout_source(&root, file))
                            .await
                            .map_err(|error| CodeGraphReadError::Unavailable {
                                detail: format!("verified source read could not run: {error}"),
                            })?
                    })
                }))
            })
        })
    }
}

pub fn project_code_graph_projection_read_port(
    schedulers: CodeIndexSchedulerRegistryV1,
    project_root: PathBuf,
    scope: ResolvedScope,
) -> Arc<dyn tracedecay_graph_query::CodeGraphProjectionReadPort> {
    Arc::new(ProjectCodeGraphProjectionReadPortV1 {
        authority: ProjectCodeGraphServingAuthorityV1 {
            schedulers,
            project_root,
            scope,
        },
    })
}

/// Bind runtime generation telemetry to this daemon route's exact project
/// root and resolved scope through the same serving projection that graph
/// queries open. A missing graph seat is an explicit unavailable census; it
/// never falls back to the runtime database.
pub fn project_code_index_generation_census_reader(
    schedulers: CodeIndexSchedulerRegistryV1,
    project_root: PathBuf,
    scope: ResolvedScope,
) -> tracedecay_runtime_core::runtime_telemetry::GenerationCensusReader {
    let authority = ProjectCodeGraphServingAuthorityV1 {
        schedulers,
        project_root,
        scope,
    };
    Arc::new(move || {
        let authority = authority.clone();
        Box::pin(async move {
            let Ok(projection) = authority.project(ServingReadLeaseV1::Observe).await else {
                return tracedecay_runtime_core::runtime_telemetry::GenerationCensusSnapshot::Unavailable {
                    reason: tracedecay_runtime_core::runtime_telemetry::GenerationCensusUnavailableReason::ExactScopeGenerationNotReady,
                };
            };
            match projection.statistics {
                Some(statistics) => {
                    let freshness = match projection.freshness {
                        tracedecay_graph_query::CodeGraphReadFreshnessV1::Current => {
                            tracedecay_runtime_core::runtime_telemetry::GenerationCensusServingFreshness::Current
                        }
                        tracedecay_graph_query::CodeGraphReadFreshnessV1::LastCompleteStale {
                            sealed_at,
                            rebuild_in_flight,
                        } => {
                            tracedecay_runtime_core::runtime_telemetry::GenerationCensusServingFreshness::LastCompleteStale {
                                sealed_at_micros: sealed_at.0,
                                rebuild_in_flight,
                            }
                        }
                    };
                    tracedecay_runtime_core::runtime_telemetry::GenerationCensusSnapshot::Observed {
                        generation_id: projection.generation_id.as_str().to_owned(),
                        freshness,
                        statistics:
                            tracedecay_runtime_core::runtime_telemetry::GenerationCensusStatistics {
                                source_total_bytes: statistics.source_total_bytes,
                                symbol_count: statistics.symbol_count,
                                edge_count: statistics.edge_count,
                                ambiguous_name_drops: statistics.ambiguous_name_drops,
                            },
                    }
                }
                None => tracedecay_runtime_core::runtime_telemetry::GenerationCensusSnapshot::Unavailable {
                    reason: tracedecay_runtime_core::runtime_telemetry::GenerationCensusUnavailableReason::SealedGenerationCensusInvalid,
                },
            }
        })
    })
}

#[cfg(test)]
mod ignored_dependency_admission_tests;
