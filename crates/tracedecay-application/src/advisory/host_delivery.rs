//! Cross-host projection glue for a completed advisory publication.
//!
//! This module owns no feedback state, analyzer, suggestion channel, retry
//! loop, or host transport. It mounts the already-authoritative feedback read
//! owner/store and LSP factory, then emits only a content-free Hook V2 notice
//! that directs a host back to those canonical read surfaces.

use std::collections::{BTreeMap, VecDeque};
use std::sync::{Arc, Mutex, OnceLock, Weak};

use thiserror::Error;
use tracedecay_contracts::feedback::FeedbackHandleRequestV1;
use tracedecay_contracts::{ApplicationContractError, ResolvedScope};
use tracedecay_domain::feedback::{
    FeedbackContentIdentityV1, FeedbackCycleId, FeedbackDiagnosticClassificationV1,
    FeedbackFindingId, FeedbackResultId, FeedbackScopeV1,
};
use tracedecay_domain::{CodeGenerationId, DomainError, ManifestDigest, UtcMicros};
use tracedecay_global_db::configuration::contracts::ports::ConfigurationControlStore;
use tracedecay_hooks::{
    HookEventEnvelopeV2, HookFeedbackDeliveryOutcomeV1, HookFeedbackDeliveryPortV1,
    HookFeedbackRollbackSwitchV1, HookRuntimeErrorV1, HookScopedFeedbackV1,
    deliver_feedback_with_rollback, envelope_identity_hash16,
};
use tracedecay_lsp::DaemonLspProviderBundle;
use tracedecay_tool_catalog::ApplicationSurfaceOperation;

use crate::feedback::concrete::{ConcreteFeedbackOwner, ProjectFeedbackStore};
use crate::feedback::cycle_runtime::FeedbackCycleReadHandlesV1;
use crate::feedback::observations::FeedbackObservationEmitterV1;
use crate::lsp_runtime::DaemonLspSessionFactory;
use tracedecay_contracts::feedback::observations::{
    FeedbackDeliveryRouteV1, FeedbackHookScoutPhaseV1, FeedbackOperationV1, FeedbackOutcomeV1,
    FeedbackSourceEventV1,
};
use tracedecay_host_integration::{
    HostCapabilityStateV1, HostCapabilityUnavailableReasonV1, HostCapabilityV1, HostKindV1,
    HostRegistrationRouteV1, stock_host_registration_evidence,
};

use super::runtime::{
    AdvisoryCycleOutcome, AdvisoryDaemonRegistrationV1, AdvisoryProviderAuthoritiesV1,
    AdvisoryRuntimeOpenErrorV1, AdvisoryRuntimeOpenV1, open_advisory_daemon_registration,
};

/// A content-free notification for a host to perform its usual authorized
/// feedback lookup. Finding text, anchors, suggestions, and provider payloads
/// remain in the shared feedback publication store; `lookup` names the one
/// read call that returns them.
#[derive(Clone, Debug, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
pub struct AdvisoryHookLookupNoticeV1 {
    pub lookup: AdvisoryHookFeedbackLookupV1,
    pub scope: FeedbackScopeV1,
    pub result_id: FeedbackResultId,
    pub cycle_id: FeedbackCycleId,
    pub generation_id: CodeGenerationId,
    pub generation_digest: ManifestDigest,
    pub returned_findings: u64,
    pub omitted_findings: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pre_existing_findings: Option<u64>,
}

/// The read call an agent makes, verbatim, to list the announced findings: the
/// MCP tool name and the daemon-minted `request_handle` it accepts. The handle
/// was minted for the publication's own project scope and stops resolving at
/// `expires_at`.
#[derive(Clone, Debug, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
pub struct AdvisoryHookFeedbackLookupV1 {
    pub tool: String,
    pub request_handle: String,
    pub expires_at: UtcMicros,
}

impl AdvisoryHookFeedbackLookupV1 {
    fn list(handles: &FeedbackCycleReadHandlesV1) -> Self {
        Self {
            tool: ApplicationSurfaceOperation::FeedbackList
                .mcp_tool_name()
                .to_owned(),
            request_handle: handles.list_handle.clone(),
            expires_at: handles.expires_at,
        }
    }

    fn validate(&self) -> Result<(), DomainError> {
        if self.tool != ApplicationSurfaceOperation::FeedbackList.mcp_tool_name() {
            return Err(DomainError::NonCanonical {
                field: "advisory hook lookup tool",
            });
        }
        FeedbackHandleRequestV1::new(self.request_handle.as_str()).map_err(|_| {
            DomainError::NonCanonical {
                field: "advisory hook lookup request handle",
            }
        })?;
        Ok(())
    }
}

impl AdvisoryHookLookupNoticeV1 {
    pub fn validate(&self) -> Result<(), DomainError> {
        self.lookup.validate()?;
        self.scope.validate()?;
        self.result_id.validate()?;
        self.cycle_id.validate()?;
        self.generation_id.validate()?;
        self.generation_digest.validate()?;
        self.returned_findings
            .checked_add(self.omitted_findings)
            .ok_or(DomainError::NonCanonical {
                field: "advisory hook finding counts",
            })?;
        if self
            .pre_existing_findings
            .is_some_and(|count| count > self.returned_findings)
        {
            return Err(DomainError::NonCanonical {
                field: "advisory hook finding summary counts",
            });
        }
        Ok(())
    }
}

impl HookScopedFeedbackV1 for AdvisoryHookLookupNoticeV1 {
    fn matches_envelope(&self, envelope: &HookEventEnvelopeV2) -> bool {
        self.validate().is_ok()
            && envelope_identity_hash16("project", self.scope.project_id.as_str())
                == envelope.project_id
            && envelope_identity_hash16("repository", self.scope.repository_id.as_str())
                == envelope.repository_id
            && envelope_identity_hash16("worktree", self.scope.worktree_id.as_str())
                == envelope.worktree_id
    }
}

pub type AdvisoryHookNoticeSinkV1 =
    dyn Fn(&AdvisoryHookLookupNoticeV1) -> HookFeedbackDeliveryOutcomeV1 + Send + Sync;

const MAX_PENDING_ADVISORY_HOOK_NOTICES_V1: usize = 32;

/// Stable finding identities the agent has already read in this checkout.
/// The hook queue keeps only the bounded identity set needed to suppress
/// unchanged re-announcements; durable publication history remains the
/// canonical finding authority.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct AdvisoryHookSeenFindingsV1 {
    identities: VecDeque<FeedbackFindingId>,
}

const MAX_SEEN_ADVISORY_HOOK_FINDINGS_V1: usize = 256;

impl AdvisoryHookSeenFindingsV1 {
    pub fn is_seen(&self, finding_id: &FeedbackFindingId) -> bool {
        self.identities.contains(finding_id)
    }

    pub fn mark_read(&mut self, finding_id: FeedbackFindingId) {
        if self.identities.contains(&finding_id) {
            return;
        }
        if self.identities.len() >= MAX_SEEN_ADVISORY_HOOK_FINDINGS_V1 {
            self.identities.pop_front();
        }
        self.identities.push_back(finding_id);
    }
}

/// Bounded daemon-owned handoff between asynchronous advisory publication and
/// the next synchronous Hook V2 lookup. The queue stores only content-free
/// publication identities and rejects scope drift instead of acknowledging a
/// notice that no host can consume. The owner rebinds it when the checkout's
/// head moves, so the queue always serves the scope feedback is computed for.
pub struct AdvisoryHookNoticeQueueV1 {
    scope: Mutex<FeedbackScopeV1>,
    pending: Mutex<VecDeque<AdvisoryHookLookupNoticeV1>>,
    recent_results: Mutex<VecDeque<String>>,
    seen_findings: Mutex<AdvisoryHookSeenFindingsV1>,
    notice_findings: Mutex<BTreeMap<String, Vec<FeedbackFindingId>>>,
}

impl AdvisoryHookNoticeQueueV1 {
    pub fn new(scope: FeedbackScopeV1) -> Arc<Self> {
        Arc::new(Self {
            scope: Mutex::new(scope),
            pending: Mutex::new(VecDeque::new()),
            recent_results: Mutex::new(VecDeque::new()),
            seen_findings: Mutex::new(AdvisoryHookSeenFindingsV1::default()),
            notice_findings: Mutex::new(BTreeMap::new()),
        })
    }

    pub fn sink(self: &Arc<Self>) -> Arc<AdvisoryHookNoticeSinkV1> {
        let queue = Arc::clone(self);
        Arc::new(move |notice| queue.enqueue(notice))
    }

    /// Moves the queue to the checkout's current scope. Pending notices for
    /// any other scope describe a commit that is no longer checked out, so
    /// they are dropped rather than handed to the next hook. Seen identities
    /// are checkout-local and remain useful across branch labels in the same
    /// worktree; the canonical finding ID converges unchanged diagnostics.
    pub fn rebind(&self, scope: FeedbackScopeV1) -> bool {
        let (Ok(mut current), Ok(mut pending)) = (self.scope.lock(), self.pending.lock()) else {
            return false;
        };
        pending.retain(|notice| notice.scope == scope);
        *current = scope;
        true
    }

    fn enqueue(&self, notice: &AdvisoryHookLookupNoticeV1) -> HookFeedbackDeliveryOutcomeV1 {
        let Ok(scope) = self.scope.lock() else {
            return HookFeedbackDeliveryOutcomeV1::Unavailable;
        };
        if notice.validate().is_err() || *scope != notice.scope {
            return HookFeedbackDeliveryOutcomeV1::Unavailable;
        }
        let key = notice.result_id.as_str().to_owned();
        let Ok(mut recent_results) = self.recent_results.lock() else {
            return HookFeedbackDeliveryOutcomeV1::Unavailable;
        };
        if recent_results.contains(&key) {
            return HookFeedbackDeliveryOutcomeV1::Duplicate;
        }
        let Ok(mut pending) = self.pending.lock() else {
            return HookFeedbackDeliveryOutcomeV1::Unavailable;
        };
        if pending.len() >= MAX_PENDING_ADVISORY_HOOK_NOTICES_V1 {
            return HookFeedbackDeliveryOutcomeV1::Unavailable;
        }
        if recent_results.len() >= MAX_PENDING_ADVISORY_HOOK_NOTICES_V1 {
            recent_results.pop_front();
        }
        recent_results.push_back(key);
        pending.push_back(notice.clone());
        HookFeedbackDeliveryOutcomeV1::Delivered
    }

    /// Returns the oldest notice whose lookup handle still resolves at
    /// `observed_at`. Notices whose handle expired can never be read, so they
    /// are dropped instead of announced. A notice consisting entirely of
    /// already-read unchanged findings is suppressed; partial overlap is
    /// retained with its seen count so the agent can ignore the old items.
    pub fn peek(&self, observed_at: UtcMicros) -> Option<AdvisoryHookLookupNoticeV1> {
        let notice = {
            let Ok(mut pending) = self.pending.lock() else {
                return None;
            };
            pending.retain(|notice| notice.lookup.expires_at > observed_at);
            pending.front().cloned()?
        };
        let all_read = {
            let Ok(seen) = self.seen_findings.lock() else {
                return Some(notice);
            };
            let Ok(notice_findings) = self.notice_findings.lock() else {
                return Some(notice);
            };
            notice_findings
                .get(notice.result_id.as_str())
                .is_some_and(|ids| !ids.is_empty() && ids.iter().all(|id| seen.is_seen(id)))
        };
        if all_read {
            if let Ok(mut pending) = self.pending.lock() {
                pending.retain(|stored| stored.result_id != notice.result_id);
            }
            return None;
        }
        Some(notice)
    }

    pub fn acknowledge(&self, notice: &AdvisoryHookLookupNoticeV1) -> bool {
        let Ok(mut pending) = self.pending.lock() else {
            return false;
        };
        let Some(index) = pending
            .iter()
            .position(|pending| pending.result_id == notice.result_id)
        else {
            return false;
        };
        pending.remove(index);
        true
    }

    /// Records that the authoritative feedback list returned the supplied
    /// findings. The queue is intentionally session/checkout-local memory:
    /// durable read receipts are not duplicated into a second store.
    pub fn remember_notice_findings(
        &self,
        result_id: &FeedbackResultId,
        finding_ids: Vec<FeedbackFindingId>,
    ) {
        let Ok(mut notice_findings) = self.notice_findings.lock() else {
            return;
        };
        if notice_findings.len() >= MAX_PENDING_ADVISORY_HOOK_NOTICES_V1 {
            let oldest = notice_findings.keys().next().cloned();
            if let Some(oldest) = oldest {
                notice_findings.remove(&oldest);
            }
        }
        notice_findings.insert(result_id.as_str().to_owned(), finding_ids);
    }

    pub fn mark_findings_read(&self, finding_ids: impl IntoIterator<Item = FeedbackFindingId>) {
        let ids = finding_ids.into_iter().collect::<Vec<_>>();
        let Ok(mut seen) = self.seen_findings.lock() else {
            return;
        };
        for finding_id in ids {
            seen.mark_read(finding_id);
        }
        let Ok(notice_findings) = self.notice_findings.lock() else {
            return;
        };
        let read_results: Vec<String> = notice_findings
            .iter()
            .filter(|(_, finding_ids)| {
                !finding_ids.is_empty() && finding_ids.iter().all(|id| seen.is_seen(id))
            })
            .map(|(result_id, _)| result_id.clone())
            .collect();
        drop(seen);
        drop(notice_findings);
        if read_results.is_empty() {
            return;
        }
        let Ok(mut pending) = self.pending.lock() else {
            return;
        };
        pending.retain(|notice| {
            !read_results
                .iter()
                .any(|result_id| result_id == notice.result_id.as_str())
        });
    }
}

/// Counts pre-existing classifications in the canonical publication.
pub fn pre_existing_finding_count(
    findings: &[tracedecay_domain::feedback::FeedbackFindingV1],
) -> u64 {
    findings
        .iter()
        .filter(|finding| finding.classification == FeedbackDiagnosticClassificationV1::PreExisting)
        .count() as u64
}

type AdvisoryHookNoticeQueueMapV1 = BTreeMap<([u8; 16], [u8; 16]), Weak<AdvisoryHookNoticeQueueV1>>;
type AdvisoryHookNoticeQueuesLockV1 = Mutex<AdvisoryHookNoticeQueueMapV1>;

fn registered_hook_notice_queues() -> &'static AdvisoryHookNoticeQueuesLockV1 {
    static QUEUES: OnceLock<AdvisoryHookNoticeQueuesLockV1> = OnceLock::new();
    QUEUES.get_or_init(|| Mutex::new(BTreeMap::new()))
}

pub fn register_advisory_hook_notice_queue(
    project_id: [u8; 16],
    worktree_id: [u8; 16],
    queue: &Arc<AdvisoryHookNoticeQueueV1>,
) -> bool {
    if project_id == [0; 16] || worktree_id == [0; 16] {
        return false;
    }
    let Ok(mut queues) = registered_hook_notice_queues().lock() else {
        return false;
    };
    let key = (project_id, worktree_id);
    if let Some(existing) = queues.get(&key).and_then(Weak::upgrade) {
        return Arc::ptr_eq(&existing, queue);
    }
    queues.retain(|_, queue| queue.strong_count() > 0);
    queues.insert(key, Arc::downgrade(queue));
    true
}

/// Removes exactly the given queue's registration; a different live queue
/// under the same locator pair is left untouched so a failed or rolled-back
/// setup can never unregister its successor.
pub fn unregister_advisory_hook_notice_queue(
    project_id: [u8; 16],
    worktree_id: [u8; 16],
    queue: &Arc<AdvisoryHookNoticeQueueV1>,
) -> bool {
    let Ok(mut queues) = registered_hook_notice_queues().lock() else {
        return false;
    };
    let key = (project_id, worktree_id);
    if !queues
        .get(&key)
        .and_then(Weak::upgrade)
        .is_some_and(|registered| Arc::ptr_eq(&registered, queue))
    {
        return false;
    }
    queues.remove(&key).is_some()
}

pub fn peek_advisory_hook_notice(
    project_id: [u8; 16],
    worktree_id: [u8; 16],
    observed_at: UtcMicros,
) -> Option<AdvisoryHookLookupNoticeV1> {
    let queue = registered_hook_notice_queues()
        .lock()
        .ok()?
        .get(&(project_id, worktree_id))?
        .upgrade()?;
    queue.peek(observed_at)
}

pub fn acknowledge_advisory_hook_notice(
    project_id: [u8; 16],
    worktree_id: [u8; 16],
    notice: &AdvisoryHookLookupNoticeV1,
) -> bool {
    let Some(queue) = registered_hook_notice_queues()
        .lock()
        .ok()
        .and_then(|queues| {
            queues
                .get(&(project_id, worktree_id))
                .and_then(Weak::upgrade)
        })
    else {
        return false;
    };
    queue.acknowledge(notice)
}

/// Marks the exact finding IDs an authorized feedback list returned as read.
/// The next unchanged publication/notice can suppress or summarize them.
pub fn mark_advisory_hook_findings_read(
    project_id: [u8; 16],
    worktree_id: [u8; 16],
    finding_ids: impl IntoIterator<Item = FeedbackFindingId>,
) -> bool {
    let Some(queue) = registered_hook_notice_queues()
        .lock()
        .ok()
        .and_then(|queues| {
            queues
                .get(&(project_id, worktree_id))
                .and_then(Weak::upgrade)
        })
    else {
        return false;
    };
    queue.mark_findings_read(finding_ids);
    true
}

pub fn remember_advisory_hook_notice_findings(
    project_id: [u8; 16],
    worktree_id: [u8; 16],
    result_id: &FeedbackResultId,
    finding_ids: Vec<FeedbackFindingId>,
) {
    if let Some(queue) = registered_hook_notice_queues()
        .lock()
        .ok()
        .and_then(|queues| {
            queues
                .get(&(project_id, worktree_id))
                .and_then(Weak::upgrade)
        })
    {
        queue.remember_notice_findings(result_id, finding_ids);
    }
}

/// Concrete Hook V2 delivery port. Finding content remains in the canonical
/// feedback publication store; this port only validates scope and forwards to
/// the registered host-response sink.
pub struct AdvisoryHookDeliveryPortV1 {
    scope: FeedbackScopeV1,
    hook_v2: Arc<AdvisoryHookNoticeSinkV1>,
}

impl HookFeedbackDeliveryPortV1<AdvisoryHookLookupNoticeV1> for AdvisoryHookDeliveryPortV1 {
    fn deliver_hook(&self, notice: &AdvisoryHookLookupNoticeV1) -> HookFeedbackDeliveryOutcomeV1 {
        if self.scope != notice.scope {
            return HookFeedbackDeliveryOutcomeV1::Unavailable;
        }
        (self.hook_v2)(notice)
    }
}

pub fn new_advisory_hook_delivery_port(
    scope: FeedbackScopeV1,
    hook_v2: Arc<AdvisoryHookNoticeSinkV1>,
) -> Arc<dyn HookFeedbackDeliveryPortV1<AdvisoryHookLookupNoticeV1> + Send + Sync> {
    Arc::new(AdvisoryHookDeliveryPortV1 { scope, hook_v2 })
}

/// Host-visible routes assembled only from checked-in registration evidence.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AdvisoryHostDeliveryPathV1 {
    HookV2,
    CustomLsp,
    CursorNativeDiagnostics,
    McpFeedbackRead,
    CliFeedbackRead,
}

/// One truthful per-host route. `state` is the canonical capability state of
/// the capability the registration route proves.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
pub struct AdvisoryHostDeliveryRouteV1 {
    pub path: AdvisoryHostDeliveryPathV1,
    pub capability: HostCapabilityV1,
    pub registration: HostRegistrationRouteV1,
    pub state: HostCapabilityStateV1,
}

/// An existing LSP provider bundle plus its truthful host route state.
///
/// The wrapped publication-store factory owns the established snapshot behavior, including
/// monotone diagnostic clear/re-publish. This glue only selects that existing
/// mount; it never creates an analyzer or a competing diagnostic channel.
pub struct AdvisoryCompletedDeliveryV1 {
    pub lsp_providers: DaemonLspProviderBundle,
    pub hook: AdvisoryHookDeliveryV1,
}

/// The result of one Hook V2 lookup-notice attempt. The `Unavailable` branch
/// is reserved for a route the checked-in host matrix actually marks
/// unavailable; there is no retry or synthetic fallback.
pub enum AdvisoryHookDeliveryV1 {
    Delivered {
        state: HostCapabilityStateV1,
        outcome: HookFeedbackDeliveryOutcomeV1,
    },
    SinkUnavailable,
    /// The publication has no findings, so there is nothing for a host to
    /// read and no notice is enqueued.
    NoFindings,
    /// The cycle returned a publication an earlier cycle recorded and
    /// announced, so no second notice is enqueued for it.
    Reused,
    Unavailable(HostCapabilityUnavailableReasonV1),
}

#[derive(Debug, Error)]
pub enum AdvisoryHostDeliveryErrorV1 {
    #[error("advisory cycle did not complete")]
    AdvisoryNotCompleted,
    #[error("advisory cycle has no recorded shared-store publication")]
    PublicationNotRecorded,
    #[error("completed advisory cycle does not match the shared publication")]
    PublicationMismatch,
    #[error("shared publication does not match the mounted project scope")]
    ScopeMismatch,
    #[error(transparent)]
    Contract(#[from] ApplicationContractError),
    #[error(transparent)]
    Hook(#[from] HookRuntimeErrorV1),
}

#[derive(Debug, Error)]
pub enum AdvisoryDaemonStartupErrorV1 {
    #[error(transparent)]
    Runtime(#[from] AdvisoryRuntimeOpenErrorV1),
    #[error(transparent)]
    Contract(#[from] ApplicationContractError),
}

/// A composition-only registration. It retains the one feedback publication
/// authority and the caller-created LSP factory so daemon and host startup can
/// mount their existing transports from one object.
pub struct AdvisoryHostDeliveryRegistrationV1 {
    pub scope: ResolvedScope,
    pub feedback_owner: Arc<ConcreteFeedbackOwner>,
    pub publication_store: ProjectFeedbackStore,
    pub lsp_session_factory: Arc<DaemonLspSessionFactory>,
    pub hook_delivery_port:
        Arc<dyn HookFeedbackDeliveryPortV1<AdvisoryHookLookupNoticeV1> + Send + Sync>,
    pub source_observations: Arc<dyn FeedbackObservationEmitterV1 + Send + Sync>,
}

/// One daemon-startup bundle for advisory execution and every existing delivery
/// surface. Both members retain handles to the same feedback owner/store.
pub struct AdvisoryDaemonStartupRegistrationV1<GR, GA, CS, CE, PE, PC> {
    pub advisory: AdvisoryDaemonRegistrationV1<GR, GA, CS, CE, PE, PC>,
    pub host_delivery: AdvisoryHostDeliveryRegistrationV1,
}

impl<GR, GA, CS, CE, PE, PC> AdvisoryDaemonStartupRegistrationV1<GR, GA, CS, CE, PE, PC>
where
    GR: super::GitHubCurrentBranchRemapper + Sync,
    GA: super::GitHubCanonicalReviewAnchorAuthorityV1 + Clone + Sync,
    CS: super::CiReadOnlyProviderArchiveV1 + Sync,
    CE: super::CiExactEvidenceAuthorityV1<CS::Record> + Sync,
    PE: super::CanonicalProximityEvidenceAuthorityV1 + Sync,
    PC: ConfigurationControlStore + Clone + Send + 'static,
{
    pub fn runtime(&self) -> &super::AdvisoryRuntime<GR, GA, CS, CE, PE, PC> {
        &self.advisory.advisory
    }

    /// Production handoff called with the exact outcome returned by
    /// `AdvisoryRuntime::run_once`.
    pub fn consume_completed_publication(
        &self,
        host: HostKindV1,
        outcome: &AdvisoryCycleOutcome,
        rollback: HookFeedbackRollbackSwitchV1,
    ) -> Result<AdvisoryCompletedDeliveryV1, AdvisoryHostDeliveryErrorV1> {
        self.host_delivery
            .consume_completed_publication(host, outcome, rollback)
    }
}

impl AdvisoryHostDeliveryRegistrationV1 {
    /// Returns one host's routes without assuming that an unavailable route is
    /// usable just because another host supports it.
    pub fn host_routes(&self, host: HostKindV1) -> Vec<AdvisoryHostDeliveryRouteV1> {
        stock_host_registration_evidence(host)
            .into_iter()
            .map(|evidence| AdvisoryHostDeliveryRouteV1 {
                path: path_for_registration(evidence.route),
                capability: evidence.route.capability(),
                registration: evidence.route,
                state: evidence.state,
            })
            .collect()
    }

    /// Validates a completed advisory outcome against one canonical feedback
    /// publication, then builds the bounded content-free Hook V2 lookup
    /// notice. The outcome exposes the publication only after the shared store
    /// committed it; this method never reconstructs, polls, or persists it.
    pub fn hook_lookup_notice(
        &self,
        outcome: &AdvisoryCycleOutcome,
    ) -> Result<AdvisoryHookLookupNoticeV1, AdvisoryHostDeliveryErrorV1> {
        let AdvisoryCycleOutcome::Completed {
            cycle,
            observation_input,
            ..
        } = outcome
        else {
            return Err(AdvisoryHostDeliveryErrorV1::AdvisoryNotCompleted);
        };
        let publication = outcome
            .publication()
            .ok_or(AdvisoryHostDeliveryErrorV1::PublicationNotRecorded)?;
        publication.validate()?;

        if cycle.dedupe_key.as_ref() != Some(&publication.dedupe_key)
            || cycle.cycle.result_id != publication.result.result_id
            || cycle.cycle.cycle_id != publication.result.cycle_id
            || cycle.cycle.scope != publication.result.scope
        {
            return Err(AdvisoryHostDeliveryErrorV1::PublicationMismatch);
        }
        if !resolved_scope_matches_feedback_scope(&self.scope, &publication.result.scope)
            || !resolved_scope_matches_feedback_scope(
                &publication.authorized_scope,
                &publication.result.scope,
            )
        {
            return Err(AdvisoryHostDeliveryErrorV1::ScopeMismatch);
        }
        let generation_id = publication
            .input
            .target
            .generation_id
            .clone()
            .ok_or(AdvisoryHostDeliveryErrorV1::PublicationMismatch)?;
        let FeedbackContentIdentityV1::SavedContent {
            generation_digest, ..
        } = &publication.input.request.content
        else {
            return Err(AdvisoryHostDeliveryErrorV1::PublicationMismatch);
        };
        let lookup = cycle
            .read_handles
            .as_ref()
            .map(AdvisoryHookFeedbackLookupV1::list)
            .ok_or(AdvisoryHostDeliveryErrorV1::PublicationMismatch)?;
        self.source_observations.observe_source_event(
            observation_input,
            FeedbackSourceEventV1::Truncation {
                operation: FeedbackOperationV1::FeedbackCycle,
                returned_count: publication
                    .result
                    .returned_findings
                    .try_into()
                    .unwrap_or(u32::MAX),
                omitted_count: publication
                    .result
                    .omitted_findings
                    .try_into()
                    .unwrap_or(u32::MAX),
            },
        );

        Ok(AdvisoryHookLookupNoticeV1 {
            lookup,
            scope: publication.result.scope.clone(),
            result_id: publication.result.result_id.clone(),
            cycle_id: publication.result.cycle_id.clone(),
            generation_id,
            generation_digest: generation_digest.clone(),
            returned_findings: publication.result.returned_findings,
            omitted_findings: publication.result.omitted_findings,
            pre_existing_findings: {
                let count = pre_existing_finding_count(&publication.result.findings);
                (count > 0).then_some(count)
            },
        })
    }

    /// Performs exactly one configured Hook V2 delivery. A delivery port owns
    /// the host transport; this composition layer only sends the canonical
    /// lookup notice and propagates its terminal outcome.
    #[tracing::instrument(name = "usecases.delivery.hook_notice", level = "trace", skip_all)]
    pub fn deliver_hook_lookup_notice<P>(
        &self,
        host: HostKindV1,
        outcome: &AdvisoryCycleOutcome,
        rollback: HookFeedbackRollbackSwitchV1,
        port: &P,
    ) -> Result<AdvisoryHookDeliveryV1, AdvisoryHostDeliveryErrorV1>
    where
        P: HookFeedbackDeliveryPortV1<AdvisoryHookLookupNoticeV1> + ?Sized,
    {
        let AdvisoryCycleOutcome::Completed {
            observation_input, ..
        } = outcome
        else {
            return Err(AdvisoryHostDeliveryErrorV1::AdvisoryNotCompleted);
        };
        let delivery_route = FeedbackDeliveryRouteV1::HookV2;
        let Some(route) = self
            .host_routes(host)
            .into_iter()
            .find(|route| route.path == AdvisoryHostDeliveryPathV1::HookV2)
        else {
            self.observe_hook_delivery(
                observation_input,
                delivery_route,
                FeedbackHookScoutPhaseV1::Admission,
                FeedbackOutcomeV1::Unavailable,
                false,
                0,
            );
            return Ok(AdvisoryHookDeliveryV1::Unavailable(
                HostCapabilityUnavailableReasonV1::HostRegistrationUnsupported,
            ));
        };
        if let HostCapabilityStateV1::Unavailable(reason) = route.state {
            self.observe_hook_delivery(
                observation_input,
                delivery_route,
                FeedbackHookScoutPhaseV1::Admission,
                FeedbackOutcomeV1::Unavailable,
                false,
                0,
            );
            return Ok(AdvisoryHookDeliveryV1::Unavailable(reason));
        }

        let notice = self.hook_lookup_notice(outcome)?;
        // A notice asks the agent to make one read call. With no findings
        // that call returns nothing, so the publication announces nothing.
        if notice.returned_findings == 0 && notice.omitted_findings == 0 {
            return Ok(AdvisoryHookDeliveryV1::NoFindings);
        }
        // A publication carries the exact input of the cycle that recorded
        // it. A cycle that got an earlier publication back (an unchanged
        // incomplete re-run) did not record it, and that publication's own
        // cycle already announced it.
        if outcome
            .publication()
            .is_some_and(|publication| publication.input != *observation_input)
        {
            return Ok(AdvisoryHookDeliveryV1::Reused);
        }
        if let Some(publication) = outcome.publication() {
            let (project_id, worktree_id) = (
                envelope_identity_hash16("project", self.scope.project_id.as_str()),
                envelope_identity_hash16("worktree", self.scope.worktree_id.as_str()),
            );
            remember_advisory_hook_notice_findings(
                project_id,
                worktree_id,
                &notice.result_id,
                publication
                    .result
                    .findings
                    .iter()
                    .map(|finding| finding.finding_id.clone())
                    .collect(),
            );
        }
        self.observe_hook_delivery(
            observation_input,
            delivery_route,
            FeedbackHookScoutPhaseV1::Admission,
            FeedbackOutcomeV1::Admitted,
            false,
            1,
        );
        let outcome = deliver_feedback_with_rollback(rollback, &notice, port)?;
        let observed_outcome = match outcome {
            HookFeedbackDeliveryOutcomeV1::Delivered => FeedbackOutcomeV1::Completed,
            HookFeedbackDeliveryOutcomeV1::Duplicate => FeedbackOutcomeV1::Duplicate,
            HookFeedbackDeliveryOutcomeV1::Unavailable => FeedbackOutcomeV1::Unavailable,
        };
        self.observe_hook_delivery(
            observation_input,
            delivery_route,
            FeedbackHookScoutPhaseV1::Delivery,
            observed_outcome,
            false,
            1,
        );
        self.observe_hook_delivery(
            observation_input,
            delivery_route,
            FeedbackHookScoutPhaseV1::FeedbackTerminal,
            observed_outcome,
            false,
            1,
        );
        match outcome {
            HookFeedbackDeliveryOutcomeV1::Delivered | HookFeedbackDeliveryOutcomeV1::Duplicate => {
                Ok(AdvisoryHookDeliveryV1::Delivered {
                    state: route.state,
                    outcome,
                })
            }
            HookFeedbackDeliveryOutcomeV1::Unavailable => {
                Ok(AdvisoryHookDeliveryV1::SinkUnavailable)
            }
        }
    }

    fn observe_hook_delivery(
        &self,
        input: &tracedecay_domain::feedback::FeedbackEvaluationInputV1,
        route: FeedbackDeliveryRouteV1,
        phase: FeedbackHookScoutPhaseV1,
        outcome: FeedbackOutcomeV1,
        rollback: bool,
        item_count: u32,
    ) {
        self.source_observations.observe_source_event(
            input,
            FeedbackSourceEventV1::HookScout {
                route,
                phase,
                outcome,
                item_count,
                duration_micros: None,
            },
        );
        if phase == FeedbackHookScoutPhaseV1::Delivery {
            self.source_observations.observe_source_event(
                input,
                FeedbackSourceEventV1::HostDelivery {
                    route,
                    outcome,
                    rollback,
                    item_count,
                    duration_micros: None,
                },
            );
        }
    }

    pub fn deliver_registered_hook_lookup_notice(
        &self,
        host: HostKindV1,
        outcome: &AdvisoryCycleOutcome,
        rollback: HookFeedbackRollbackSwitchV1,
    ) -> Result<AdvisoryHookDeliveryV1, AdvisoryHostDeliveryErrorV1> {
        self.deliver_hook_lookup_notice(host, outcome, rollback, self.hook_delivery_port.as_ref())
    }

    /// Consumes one recorded publication through both live delivery paths.
    /// Hook delivery executes immediately; the returned LSP provider bundle
    /// reads the same feedback publication store through its existing projection
    /// authority and is retained by the caller/session registry.
    pub fn consume_completed_publication(
        &self,
        host: HostKindV1,
        outcome: &AdvisoryCycleOutcome,
        rollback: HookFeedbackRollbackSwitchV1,
    ) -> Result<AdvisoryCompletedDeliveryV1, AdvisoryHostDeliveryErrorV1> {
        let hook = self.deliver_registered_hook_lookup_notice(host, outcome, rollback)?;
        Ok(AdvisoryCompletedDeliveryV1 {
            lsp_providers: self.lsp_session_factory.provider_bundle(),
            hook,
        })
    }
}

/// Builds the concrete host-delivery registration from the advisory daemon
/// registration's existing read owner/store. `scope` is passed explicitly
/// because it is the startup authority that admitted the daemon registration.
pub fn mount_advisory_host_delivery<GR, GA, CS, CE, PE, PC>(
    scope: ResolvedScope,
    registration: &AdvisoryDaemonRegistrationV1<GR, GA, CS, CE, PE, PC>,
    lsp_session_factory: Arc<DaemonLspSessionFactory>,
    hook_delivery_port: Arc<
        dyn HookFeedbackDeliveryPortV1<AdvisoryHookLookupNoticeV1> + Send + Sync,
    >,
) -> AdvisoryHostDeliveryRegistrationV1 {
    AdvisoryHostDeliveryRegistrationV1 {
        scope,
        feedback_owner: Arc::clone(&registration.feedback_owner),
        publication_store: registration.publication_store.clone(),
        lsp_session_factory,
        hook_delivery_port,
        source_observations: Arc::clone(&registration.source_observations),
    }
}

/// Exact daemon-startup composition call. The provider authorities are real
/// injected owners; this function adds no fallback fixture or duplicate store.
pub fn register_advisory_daemon_startup<GR, GA, CS, CE, PE, PC>(
    input: AdvisoryRuntimeOpenV1,
    providers: AdvisoryProviderAuthoritiesV1<GR, GA, CS, CE, PE, PC>,
    lsp_session_factory: Arc<DaemonLspSessionFactory>,
    hook_delivery_port: Arc<
        dyn HookFeedbackDeliveryPortV1<AdvisoryHookLookupNoticeV1> + Send + Sync,
    >,
) -> Result<AdvisoryDaemonStartupRegistrationV1<GR, GA, CS, CE, PE, PC>, AdvisoryDaemonStartupErrorV1>
where
    GR: super::GitHubCurrentBranchRemapper + Sync,
    GA: super::GitHubCanonicalReviewAnchorAuthorityV1 + Clone + Sync,
    CS: super::CiReadOnlyProviderArchiveV1 + Sync,
    CE: super::CiExactEvidenceAuthorityV1<CS::Record> + Sync,
    PE: super::CanonicalProximityEvidenceAuthorityV1 + Sync,
    PC: ConfigurationControlStore + Clone + Send + 'static,
{
    let scope = input.resolved_scope.clone();
    let advisory = open_advisory_daemon_registration(input, providers)?;
    let host_delivery =
        mount_advisory_host_delivery(scope, &advisory, lsp_session_factory, hook_delivery_port);
    Ok(AdvisoryDaemonStartupRegistrationV1 {
        advisory,
        host_delivery,
    })
}

fn path_for_registration(route: HostRegistrationRouteV1) -> AdvisoryHostDeliveryPathV1 {
    match route {
        HostRegistrationRouteV1::ClaudeConfiguredLanguageLsp => {
            AdvisoryHostDeliveryPathV1::CustomLsp
        }
        HostRegistrationRouteV1::CursorNativeDiagnostics => {
            AdvisoryHostDeliveryPathV1::CursorNativeDiagnostics
        }
        HostRegistrationRouteV1::Hook => AdvisoryHostDeliveryPathV1::HookV2,
        HostRegistrationRouteV1::Mcp => AdvisoryHostDeliveryPathV1::McpFeedbackRead,
        HostRegistrationRouteV1::Cli => AdvisoryHostDeliveryPathV1::CliFeedbackRead,
    }
}

fn resolved_scope_matches_feedback_scope(
    scope: &ResolvedScope,
    feedback_scope: &FeedbackScopeV1,
) -> bool {
    // The branch label is mutable HEAD state in one physical worktree. Scope
    // authority follows project/repository/worktree identity, matching
    // `ResolvedScope::identifies_same_checkout`.
    scope.identifies_same_checkout(
        &ResolvedScope::new(
            feedback_scope.project_id.clone(),
            feedback_scope.repository_id.clone(),
            feedback_scope.worktree_id.clone(),
            None,
        )
        .unwrap_or_else(|_| scope.clone()),
    )
}

#[cfg(test)]
#[path = "host_delivery_consume_tests.rs"]
mod consume_tests;

#[cfg(test)]
mod tests {
    use tracedecay_domain::{CommitId, ProjectId, RepositoryId, WorktreeId};

    use super::*;

    fn scope(branch: &str) -> FeedbackScopeV1 {
        FeedbackScopeV1 {
            project_id: ProjectId::new("project.notice-queue").unwrap(),
            repository_id: RepositoryId::new("repository.notice-queue").unwrap(),
            worktree_id: WorktreeId::new("worktree.notice-queue").unwrap(),
            branch_ref: branch.to_owned(),
            head_commit_id: CommitId::new("a".repeat(40)).unwrap(),
        }
    }

    const NOW: UtcMicros = UtcMicros(1_000);
    const HANDLE_EXPIRY: UtcMicros = UtcMicros(2_000);

    fn notice(scope: FeedbackScopeV1, suffix: &str) -> AdvisoryHookLookupNoticeV1 {
        AdvisoryHookLookupNoticeV1 {
            lookup: AdvisoryHookFeedbackLookupV1 {
                tool: "tracedecay_feedback_list".to_owned(),
                request_handle: format!("rh_{suffix}"),
                expires_at: HANDLE_EXPIRY,
            },
            scope,
            result_id: FeedbackResultId::new(format!("result.{suffix}")).unwrap(),
            cycle_id: FeedbackCycleId::new(format!("cycle.{suffix}")).unwrap(),
            generation_id: CodeGenerationId::new(format!("generation.{suffix}")).unwrap(),
            generation_digest: ManifestDigest::new(format!("sha256:{}", "a".repeat(64))).unwrap(),
            returned_findings: 1,
            omitted_findings: 0,
            pre_existing_findings: None,
        }
    }

    #[test]
    fn notice_queue_retries_after_timeout_until_authenticated_acknowledgement() {
        let expected = scope("refs/heads/main");
        let queue = AdvisoryHookNoticeQueueV1::new(expected.clone());
        let sink = queue.sink();
        let accepted = notice(expected, "accepted");

        assert_eq!(sink(&accepted), HookFeedbackDeliveryOutcomeV1::Delivered);
        assert_eq!(sink(&accepted), HookFeedbackDeliveryOutcomeV1::Duplicate);
        assert_eq!(queue.peek(NOW), Some(accepted.clone()));
        assert_eq!(queue.peek(NOW), Some(accepted.clone()));
        assert!(queue.acknowledge(&accepted));
        assert_eq!(queue.peek(NOW), None);
        assert!(!queue.acknowledge(&accepted));

        let wrong_scope = notice(scope("refs/heads/other"), "wrong-scope");
        assert_eq!(
            sink(&wrong_scope),
            HookFeedbackDeliveryOutcomeV1::Unavailable
        );

        for index in 0..MAX_PENDING_ADVISORY_HOOK_NOTICES_V1 {
            assert_eq!(
                sink(&notice(
                    scope("refs/heads/main"),
                    &format!("bounded-{index}")
                )),
                HookFeedbackDeliveryOutcomeV1::Delivered
            );
        }
        assert_eq!(
            sink(&notice(scope("refs/heads/main"), "over-capacity")),
            HookFeedbackDeliveryOutcomeV1::Unavailable
        );
    }

    #[test]
    fn notices_whose_lookup_handle_expired_are_dropped_not_announced() {
        let expected = scope("refs/heads/main");
        let queue = AdvisoryHookNoticeQueueV1::new(expected.clone());
        let sink = queue.sink();
        let readable = notice(expected, "readable");
        assert_eq!(sink(&readable), HookFeedbackDeliveryOutcomeV1::Delivered);

        assert_eq!(queue.peek(NOW), Some(readable.clone()));
        assert_eq!(queue.peek(HANDLE_EXPIRY), None);
        assert_eq!(
            queue.peek(NOW),
            None,
            "an expired notice is dropped, not held for a later hook"
        );
        assert!(!queue.acknowledge(&readable));
    }

    #[test]
    fn notices_must_name_the_list_tool_and_a_valid_handle() {
        let mut wrong_tool = notice(scope("refs/heads/main"), "wrong-tool");
        wrong_tool.lookup.tool = "tracedecay_feedback_get".to_owned();
        assert!(wrong_tool.validate().is_err());

        let mut blank_handle = notice(scope("refs/heads/main"), "blank-handle");
        blank_handle.lookup.request_handle = String::new();
        assert!(blank_handle.validate().is_err());

        let queue = AdvisoryHookNoticeQueueV1::new(scope("refs/heads/main"));
        assert_eq!(
            queue.sink()(&wrong_tool),
            HookFeedbackDeliveryOutcomeV1::Unavailable
        );
    }

    #[test]
    fn rebinding_to_a_moved_head_drops_notices_for_the_superseded_commit() {
        let opened = scope("refs/heads/main");
        let mut moved = opened.clone();
        moved.head_commit_id = CommitId::new("b".repeat(40)).unwrap();
        let queue = AdvisoryHookNoticeQueueV1::new(opened.clone());
        let sink = queue.sink();
        let superseded = notice(opened.clone(), "superseded");
        assert_eq!(sink(&superseded), HookFeedbackDeliveryOutcomeV1::Delivered);

        assert!(queue.rebind(moved.clone()));
        assert_eq!(queue.peek(NOW), None);
        assert_eq!(
            sink(&notice(opened, "late-old-head")),
            HookFeedbackDeliveryOutcomeV1::Unavailable
        );
        let current = notice(moved, "current");
        assert_eq!(sink(&current), HookFeedbackDeliveryOutcomeV1::Delivered);
        assert_eq!(queue.peek(NOW), Some(current));
    }

    #[test]
    fn unchanged_findings_read_through_the_canonical_list_are_not_announced_again() {
        let scope = scope("refs/heads/main");
        let queue = AdvisoryHookNoticeQueueV1::new(scope.clone());
        let sink = queue.sink();
        let mut first_notice = notice(scope.clone(), "read-once");
        first_notice.returned_findings = 1;
        first_notice.pre_existing_findings = Some(1);
        let finding_id = FeedbackFindingId::new("feedback.finding.read-once").expect("finding");
        queue.remember_notice_findings(&first_notice.result_id, vec![finding_id.clone()]);
        assert_eq!(
            sink(&first_notice),
            HookFeedbackDeliveryOutcomeV1::Delivered
        );
        queue.mark_findings_read([finding_id.clone()]);
        assert_eq!(queue.peek(NOW), None);

        // A later cycle with a fresh result ID but the same stable finding is
        // also suppressed because identity is unchanged.
        let mut later_notice = notice(scope, "later-cycle");
        later_notice.returned_findings = 1;
        later_notice.pre_existing_findings = Some(1);
        queue.remember_notice_findings(&later_notice.result_id, vec![finding_id]);
        assert_eq!(
            sink(&later_notice),
            HookFeedbackDeliveryOutcomeV1::Delivered
        );
        assert_eq!(queue.peek(NOW), None);
    }

    #[test]
    fn branch_switch_keeps_the_same_checkout_queue_and_its_seen_findings() {
        let opened = scope("refs/heads/main");
        let switched = scope("refs/heads/feature");
        let queue = AdvisoryHookNoticeQueueV1::new(opened.clone());
        assert!(queue.rebind(switched.clone()));
        let mut notice = notice(switched, "switched");
        notice.returned_findings = 1;
        let finding_id = FeedbackFindingId::new("feedback.finding.branch-switch").expect("finding");
        queue.remember_notice_findings(&notice.result_id, vec![finding_id.clone()]);
        assert_eq!(
            queue.sink()(&notice),
            HookFeedbackDeliveryOutcomeV1::Delivered
        );
        queue.mark_findings_read([finding_id.clone()]);
        assert_eq!(queue.peek(NOW), None);
    }

    #[test]
    fn notice_registry_is_exact_per_worktree_and_rejects_live_rebinding() {
        let project = [1; 16];
        let first_worktree = [2; 16];
        let second_worktree = [3; 16];
        let first = AdvisoryHookNoticeQueueV1::new(scope("refs/heads/main"));
        let conflicting = AdvisoryHookNoticeQueueV1::new(scope("refs/heads/main"));
        let second = AdvisoryHookNoticeQueueV1::new(scope("refs/heads/other"));

        assert!(register_advisory_hook_notice_queue(
            project,
            first_worktree,
            &first
        ));
        assert!(register_advisory_hook_notice_queue(
            project,
            first_worktree,
            &first
        ));
        assert!(!register_advisory_hook_notice_queue(
            project,
            first_worktree,
            &conflicting
        ));
        assert!(register_advisory_hook_notice_queue(
            project,
            second_worktree,
            &second
        ));

        let first_notice = notice(scope("refs/heads/main"), "first-worktree");
        let second_notice = notice(scope("refs/heads/other"), "second-worktree");
        assert_eq!(
            first.sink()(&first_notice),
            HookFeedbackDeliveryOutcomeV1::Delivered
        );
        assert_eq!(
            second.sink()(&second_notice),
            HookFeedbackDeliveryOutcomeV1::Delivered
        );
        assert_eq!(
            peek_advisory_hook_notice(project, first_worktree, NOW),
            Some(first_notice.clone())
        );
        assert_eq!(
            peek_advisory_hook_notice(project, second_worktree, NOW),
            Some(second_notice.clone())
        );
        assert!(acknowledge_advisory_hook_notice(
            project,
            first_worktree,
            &first_notice
        ));
        assert_eq!(
            peek_advisory_hook_notice(project, first_worktree, NOW),
            None
        );
        assert_eq!(
            peek_advisory_hook_notice(project, second_worktree, NOW),
            Some(second_notice)
        );
    }
}
