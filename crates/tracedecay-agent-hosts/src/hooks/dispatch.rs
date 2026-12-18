use std::path::Path;
use std::time::{Duration, Instant};

use serde::Deserialize;
use sha2::{Digest, Sha256};
use tracedecay_contracts::ResolvedScope;
use tracedecay_contracts::context_scout::{
    ContextScoutAddressV1, ContextScoutDeliveryOutcomeV1, ContextScoutDeliveryReceiptV1,
};
use tracedecay_contracts::retrieval::{
    HookRuntimeDispositionV1, HookRuntimeResultV1, HookRuntimeSurfaceRequestV1,
    HookV2ProfileAdmissionResultV1,
};
use tracedecay_domain::git::GitHeadStateV1;
use tracedecay_domain::{HostIntegrationIdV1, NativeHostIdentityV1, sha256_prefix16};
use tracedecay_domain::{ProjectId, UtcMicros};
#[cfg(test)]
use tracedecay_hooks::HookImmediateAdmissionStateV1;
use tracedecay_hooks::{
    AsyncHookFeedbackDeliveryPortV1, HookConfigurationFileReaderV1, HookConfigurationReadOutcomeV1,
    HookConfigurationSnapshotV1, HookConfigurationSubscriberV1, HookEventEnvelopeV2,
    HookFeedbackDeliveryV1, HookFeedbackRollbackSwitchV1, HookGuidanceStateV1,
    HookImmediateAdmissionV1, HookRuntimeControlV1, HookScopeBindingV1, HookSpoolConfigV1,
    HookSpoolError, HookSpoolV1, HookSynchronousDeadlineV1, HookTransportDispositionV1,
    NativeContextScoutLifecycleV1, NativeEnvelopeMaterialV1, NativeHookDecodeError,
    SpoolAppendOutcomeV1, admit_async_exact_scope, deliver_hook_feedback, envelope_identity_hash16,
    finish_synchronous_hook,
};

use crate::agents::context_scout::{
    ContextScoutDeliveryReceiptHookV1, context_scout_delivery_receipt_id,
};
use crate::ports::hook_runtime::HookRuntimeV1;
use tracedecay_runtime_core::git_repository::GitRepositoryAuthority;
use tracedecay_runtime_core::lifecycle_lease::{
    LifecycleLease, SharedLeaseAttempt, try_acquire_shared_for_profile,
};
use tracedecay_sessions::admission::{HostAdmissionStatus, HostAdmissionTelemetryDisposition};

use super::analytics::{HookTimingSpan, elapsed_us};
use super::daemon_ports::{
    DaemonAdmissionPort, DaemonDeliveryReceiptPort, DaemonFeedbackNoticeDeliveryPort, now_utc,
};

pub(crate) enum HookDispatch {
    NotApplicable,
    /// The native dispatcher recognised the event but nothing admitted or
    /// spooled it: an unreadable store layout, an envelope it could not
    /// decode, or an unbound worktree whose daemon notification failed. The
    /// event is dropped, and no later replay retries it.
    Unavailable(HookTransportDispositionV1),
    Handled {
        guidance: Option<String>,
        disposition: HookTransportDispositionV1,
    },
}

impl HookDispatch {
    pub(crate) fn into_recorded_guidance(
        self,
        telemetry: &HookTimingSpan,
    ) -> Option<Option<String>> {
        match self {
            Self::NotApplicable => None,
            Self::Unavailable(disposition) => {
                telemetry.note_native_dispatch_disposition(disposition);
                None
            }
            Self::Handled {
                guidance,
                disposition,
            } => {
                telemetry.note_native_dispatch_disposition(disposition);
                Some(guidance)
            }
        }
    }
}

pub const NATIVE_HOOK_HOSTS: &[NativeHostIdentityV1] = &[
    NativeHostIdentityV1::ClaudeCode,
    NativeHostIdentityV1::Codex,
    NativeHostIdentityV1::CursorDesktop,
    NativeHostIdentityV1::Hermes,
    NativeHostIdentityV1::Kiro,
    NativeHostIdentityV1::KimiCode,
    NativeHostIdentityV1::OpenCode,
    NativeHostIdentityV1::Pi,
    NativeHostIdentityV1::FactoryDroid,
];

pub fn project_id_for_layout(
    layout: &tracedecay_runtime_core::storage::StoreLayout,
) -> Option<[u8; 16]> {
    layout
        .identity
        .project_id
        .as_deref()
        .map(|project_id| envelope_identity_hash16("project", project_id))
}

/// Resolves the repository/worktree scope behind a store layout. Linked
/// worktrees share their project's `data_root`, so this is what separates one
/// worktree's hook publication and admission authority from its siblings'.
fn resolve_hook_scope(
    runtime: &HookRuntimeV1,
    layout: &tracedecay_runtime_core::storage::StoreLayout,
) -> tracedecay_domain::errors::Result<ResolvedScope> {
    let project_key = layout.identity.project_id.as_deref().ok_or_else(|| {
        tracedecay_domain::errors::TraceDecayError::Config {
            message: "cannot resolve Hook scope without typed project identity".to_owned(),
        }
    })?;
    let project_id = ProjectId::new(project_key.to_owned()).map_err(|error| {
        tracedecay_domain::errors::TraceDecayError::Config {
            message: format!("cannot validate Hook project identity: {error}"),
        }
    })?;
    (runtime.scope_resolver)(&layout.project_root, &project_id).map_err(|error| {
        tracedecay_domain::errors::TraceDecayError::Config {
            message: format!("cannot resolve Hook repository/worktree scope: {error}"),
        }
    })
}

/// The worktree locator that keys this layout's hook configuration publication.
/// It is the same value [`project_and_worktree_locators_for_scope`] registers
/// the Context Scout lifecycle authority under, so a hook that reads this path
/// resolves the authority its own worktree registered.
pub fn worktree_id_for_layout(
    runtime: &HookRuntimeV1,
    layout: &tracedecay_runtime_core::storage::StoreLayout,
) -> tracedecay_domain::errors::Result<[u8; 16]> {
    let scope = resolve_hook_scope(runtime, layout)?;
    Ok(project_and_worktree_locators_for_scope(&scope).1)
}

pub fn publish_daemon_bindings(
    runtime: &HookRuntimeV1,
    layout: &tracedecay_runtime_core::storage::StoreLayout,
) -> tracedecay_domain::errors::Result<()> {
    let project_key = layout.identity.project_id.as_deref().ok_or_else(|| {
        tracedecay_domain::errors::TraceDecayError::Config {
            message: "cannot publish Hook binding without typed project identity".to_owned(),
        }
    })?;
    let scope = resolve_hook_scope(runtime, layout)?;
    let now = now_utc();
    let revision = now.0.max(1) as u64;
    let (project_id, repository_id, worktree_id, worktree_epoch) =
        binding_identity_from_scope(&scope, revision);
    for host in NATIVE_HOOK_HOSTS {
        // Publish a binding only after its transport is ready. Otherwise the
        // first live callback initializes the shared host spool while holding
        // its writer lease, and sibling callbacks can exhaust their bounded
        // admission waits behind that cold filesystem work. A live callback
        // already appending to a prepared spool is a legitimate peer writer.
        // Publication is not bound by the hook's synchronous budget, so like
        // the replay drain it waits out that writer for at most its lease. A
        // callback descheduled on a loaded host can hold the lease past the
        // hook budget, and failing here fails the project open.
        let config = tracedecay_hooks::HookSpoolConfigV1::stock(*host);
        let (capture, _) = tracedecay_hooks::HookSpoolV1::open_within(
            tracedecay_hooks::hook_v2_spool_root(&layout.data_root, *host),
            config,
            now,
            config.writer_lease(),
        )
        .map_err(|error| tracedecay_domain::errors::TraceDecayError::Config {
            message: format!(
                "failed to prepare {} Hook capture spool: {error}",
                host.hook_key()
            ),
        })?;
        capture
            .prepare()
            .map_err(|error| tracedecay_domain::errors::TraceDecayError::Config {
                message: format!(
                    "failed to prepare {} Hook capture durability: {error}",
                    host.hook_key()
                ),
            })?;
        drop(
            tracedecay_hooks::HookDeliveryReceiptWriterV1::open_within(
                tracedecay_hooks::hook_delivery_receipt_spool_root(&layout.data_root, *host),
                tracedecay_hooks::HOOK_SYNCHRONOUS_BUDGET,
            )
            .map_err(|error| tracedecay_domain::errors::TraceDecayError::Config {
                message: format!(
                    "failed to prepare {} Hook delivery spool: {error}",
                    host.hook_key()
                ),
            })?,
        );
        let capabilities = [
            tracedecay_hooks::HookEventFamily::SessionBoundary,
            tracedecay_hooks::HookEventFamily::PromptBoundary,
            tracedecay_hooks::HookEventFamily::ToolLifecycle,
            tracedecay_hooks::HookEventFamily::SavedEdit,
            tracedecay_hooks::HookEventFamily::TestLifecycle,
        ]
        .into_iter()
        .map(|family| tracedecay_hooks::HookCapabilityV1 {
            family,
            support: tracedecay_hooks::stock_event_support(*host, family),
        })
        .collect();
        let mut binding = HookScopeBindingV1 {
            host: *host,
            project_id,
            repository_id,
            worktree_id,
            worktree_epoch,
            binding_token: domain_hash32(project_key, host.hook_key()),
            capabilities,
        };
        let writer = tracedecay_hooks::HookConfigurationFileWriterV1::new(
            tracedecay_hooks::hook_configuration_path(&layout.data_root, worktree_id, *host),
        );
        // Spooled envelopes are replayed only against an equal epoch, so
        // republishing an unchanged scope (every daemon restart and project
        // reopen) must not mint a new one: that would tombstone every event a
        // hook captured while the daemon was away.
        if let Ok(Some(published)) = writer.reader().load(*host) {
            let republished = HookScopeBindingV1 {
                worktree_epoch: published.binding.worktree_epoch,
                ..binding.clone()
            };
            if republished == published.binding {
                binding = republished;
            }
        }
        let snapshot = tracedecay_hooks::HookConfigurationSnapshotV1 {
            schema_version: tracedecay_hooks::HOOK_CONFIGURATION_SCHEMA_VERSION,
            revision,
            published_at: now,
            expires_at: UtcMicros(now.0.saturating_add(24 * 60 * 60 * 1_000_000)),
            binding,
        };
        tracedecay_hooks::HookConfigurationPublisherV1::new(writer)
            .publish(snapshot)
            .map_err(|error| tracedecay_domain::errors::TraceDecayError::Config {
                message: format!(
                    "failed to publish {} Hook binding: {error}",
                    host.hook_key()
                ),
            })?;
    }
    Ok(())
}

fn binding_identity_from_scope(
    scope: &ResolvedScope,
    binding_revision: u64,
) -> ([u8; 16], [u8; 16], [u8; 16], u64) {
    let (project_id, worktree_id) = project_and_worktree_locators_for_scope(scope);
    (
        project_id,
        envelope_identity_hash16("repository", scope.repository_id.as_str()),
        worktree_id,
        binding_revision.max(1),
    )
}

pub fn project_and_worktree_locators_for_scope(scope: &ResolvedScope) -> ([u8; 16], [u8; 16]) {
    (
        envelope_identity_hash16("project", scope.project_id.as_str()),
        envelope_identity_hash16("worktree", scope.worktree_id.as_str()),
    )
}

#[derive(Default, Deserialize)]
struct NativeIdentityFields {
    id: Option<String>,
    /// Present only on OpenCode's `execute.after` tool hook, where the
    /// top-level `id` is the tool call rather than a stream event.
    tool: Option<String>,
    #[serde(alias = "sessionID")]
    session_id: Option<String>,
    conversation_id: Option<String>,
    generation_id: Option<String>,
    #[serde(alias = "filePath")]
    file_path: Option<String>,
    prompt_id: Option<String>,
    turn_id: Option<String>,
    #[serde(alias = "toolUseID")]
    tool_use_id: Option<String>,
    #[serde(alias = "toolCallID")]
    tool_call_id: Option<String>,
    #[serde(alias = "callID")]
    call_id: Option<String>,
    edits: Option<Vec<serde_json::Value>>,
    data: Option<NativeIdentityData>,
    input: Option<NativeIdentityInput>,
    tool_input: Option<NativeIdentityToolInput>,
    output: Option<NativeIdentityOutput>,
    extra: Option<NativeIdentityExtra>,
    route: Option<NativeIdentityRoute>,
    receipt: Option<NativeIdentityReceipt>,
}

/// OpenCode's V2 stream envelope keeps the session under `data`.
#[derive(Default, Deserialize)]
struct NativeIdentityData {
    #[serde(alias = "sessionID")]
    session_id: Option<String>,
}

/// OpenCode's V2 tool hook carries the tool's own input; edit and write name
/// their target as `path`.
#[derive(Default, Deserialize)]
struct NativeIdentityInput {
    path: Option<String>,
}

#[derive(Default, Deserialize)]
struct NativeIdentityToolInput {
    #[serde(alias = "filePath")]
    file_path: Option<String>,
    path: Option<String>,
}

#[derive(Default, Deserialize)]
struct NativeIdentityOutput {
    metadata: Option<NativeIdentityOutputMetadata>,
}

#[derive(Default, Deserialize)]
struct NativeIdentityOutputMetadata {
    files: Option<Vec<NativeIdentityOutputFile>>,
}

#[derive(Default, Deserialize)]
struct NativeIdentityOutputFile {
    #[serde(alias = "filePath")]
    file_path: Option<String>,
}

#[derive(Default, Deserialize)]
struct NativeIdentityExtra {
    tool_call_id: Option<String>,
}

#[derive(Default, Deserialize)]
struct NativeIdentityRoute {
    session_id: Option<String>,
}

#[derive(Default, Deserialize)]
struct NativeIdentityReceipt {
    tool_call_id: Option<String>,
}

impl NativeIdentityFields {
    fn session_id(&self) -> Option<&str> {
        self.session_id
            .as_deref()
            .or(self.conversation_id.as_deref())
            .or_else(|| {
                self.data
                    .as_ref()
                    .and_then(|data| data.session_id.as_deref())
            })
            .or_else(|| {
                self.route
                    .as_ref()
                    .and_then(|route| route.session_id.as_deref())
            })
    }

    fn event_key(&self) -> Option<&str> {
        self.tool_use_id
            .as_deref()
            .or(self.tool_call_id.as_deref())
            .or(self.call_id.as_deref())
            .or_else(|| {
                self.extra
                    .as_ref()
                    .and_then(|extra| extra.tool_call_id.as_deref())
            })
            .or_else(|| {
                self.receipt
                    .as_ref()
                    .and_then(|receipt| receipt.tool_call_id.as_deref())
            })
            .or(self.generation_id.as_deref())
            .or(self.prompt_id.as_deref())
            .or(self.turn_id.as_deref())
            .or(self.id.as_deref())
    }

    fn call_id(&self) -> Option<&str> {
        self.tool_use_id
            .as_deref()
            .or(self.tool_call_id.as_deref())
            .or(self.call_id.as_deref())
            .or_else(|| self.tool.as_ref().and(self.id.as_deref()))
            .or_else(|| {
                self.extra
                    .as_ref()
                    .and_then(|extra| extra.tool_call_id.as_deref())
            })
            .or_else(|| {
                self.receipt
                    .as_ref()
                    .and_then(|receipt| receipt.tool_call_id.as_deref())
            })
    }

    fn file_path(&self) -> Option<&str> {
        self.file_path
            .as_deref()
            .or_else(|| self.input.as_ref()?.path.as_deref())
            .or_else(|| {
                let tool_input = self.tool_input.as_ref()?;
                tool_input
                    .file_path
                    .as_deref()
                    .or(tool_input.path.as_deref())
            })
            .or_else(|| {
                let files = self.output.as_ref()?.metadata.as_ref()?.files.as_ref()?;
                (files.len() == 1)
                    .then(|| files[0].file_path.as_deref())
                    .flatten()
            })
            .filter(|path| !path.is_empty())
    }
}

fn native_context_scout_lifecycle(
    host: NativeHostIdentityV1,
    fields: &NativeIdentityFields,
    event_id: [u8; 16],
) -> Option<NativeContextScoutLifecycleV1> {
    NativeContextScoutLifecycleV1::host_mounts_lifecycle(host)
        .then(|| {
            NativeContextScoutLifecycleV1::new(fields.session_id()?, fields.call_id()?, event_id)
        })
        .flatten()
}

const HOOK_ADMISSION_ACK_BUDGET_MICROS: u64 = 25_000;

fn admission_window_after_elapsed(elapsed: u64) -> Option<(HookSynchronousDeadlineV1, Duration)> {
    let deadline = HookSynchronousDeadlineV1::after_elapsed(elapsed)?;
    let admission_remaining = HOOK_ADMISSION_ACK_BUDGET_MICROS.checked_sub(elapsed)?;
    if admission_remaining == 0 || deadline.remaining_micros() == 0 {
        return None;
    }
    Some((
        deadline,
        Duration::from_micros(admission_remaining.min(deadline.remaining_micros())),
    ))
}

#[tracing::instrument(name = "hosts.hooks.dispatch", level = "trace", skip_all)]
pub(crate) async fn dispatch(
    runtime: &HookRuntimeV1,
    host: NativeHostIdentityV1,
    event_json: &str,
    project_root: &Path,
    telemetry: Option<&HookTimingSpan>,
    started: Instant,
) -> HookDispatch {
    let decoded = match tracedecay_hooks::decode_native_hook_event(host, event_json.as_bytes()) {
        Ok(decoded) => decoded,
        Err(
            NativeHookDecodeError::UnsupportedNativeEvent
            | NativeHookDecodeError::UnsupportedNativeFamily,
        ) => {
            return HookDispatch::NotApplicable;
        }
        Err(_) => return unavailable(),
    };
    dispatch_project_event(
        runtime,
        decoded,
        event_json,
        project_root,
        telemetry,
        started,
    )
    .await
}

pub(super) async fn dispatch_project_event(
    runtime: &HookRuntimeV1,
    decoded: tracedecay_hooks::DecodedNativeHookEventV1,
    event_json: &str,
    project_root: &Path,
    telemetry: Option<&HookTimingSpan>,
    started: Instant,
) -> HookDispatch {
    let host = decoded.host;
    let prepared = match prepare_bound_hook(runtime, host, event_json, project_root, decoded) {
        Ok(prepared) => prepared,
        Err(Unprepared::Unbound) => {
            return notify_unbound_worktree(runtime, host, event_json, project_root, telemetry)
                .await;
        }
        Err(Unprepared::Unavailable) => return unavailable(),
    };
    let native_session_id = prepared.native_session_id.clone();
    let native_lifecycle = prepared.native_lifecycle.clone();
    let admission = DaemonAdmissionPort::new(
        runtime,
        project_root,
        native_session_id.as_deref(),
        native_lifecycle.as_ref(),
        telemetry,
    );
    let delivery = DaemonFeedbackNoticeDeliveryPort::new(runtime, project_root);
    dispatch_decoded(
        runtime,
        prepared,
        project_root,
        started,
        &admission,
        &delivery,
    )
    .await
}

/// Dispatches a native event through its exact project binding when one is
/// known, or through the authenticated daemon profile when the host has no
/// project identity. Both paths send only the closed event material.
pub(crate) async fn dispatch_for_scope(
    runtime: &HookRuntimeV1,
    host: NativeHostIdentityV1,
    event_json: &str,
    project_root: Option<&Path>,
    telemetry: Option<&HookTimingSpan>,
    started: Instant,
) -> HookDispatch {
    match project_root {
        Some(project_root) => {
            dispatch(runtime, host, event_json, project_root, telemetry, started).await
        }
        None => dispatch_profile_scoped(runtime, host, event_json, telemetry, started).await,
    }
}

async fn dispatch_profile_scoped(
    runtime: &HookRuntimeV1,
    host: NativeHostIdentityV1,
    event_json: &str,
    telemetry: Option<&HookTimingSpan>,
    started: Instant,
) -> HookDispatch {
    let decoded = match tracedecay_hooks::decode_native_hook_event(host, event_json.as_bytes()) {
        Ok(decoded) => decoded,
        Err(
            NativeHookDecodeError::UnsupportedNativeEvent
            | NativeHookDecodeError::UnsupportedNativeFamily,
        ) => return HookDispatch::NotApplicable,
        Err(_) => return unavailable(),
    };
    let Ok(fields) = serde_json::from_str::<NativeIdentityFields>(event_json) else {
        return unavailable();
    };
    let Some(material) =
        native_material(&fields, decoded.family(), event_json.as_bytes(), now_utc())
    else {
        return unavailable();
    };
    let Some((_, timeout)) = admission_window_after_elapsed(elapsed_us(started)) else {
        return unavailable();
    };
    let response = tokio::time::timeout(
        timeout,
        super::daemon_hook_action(
            runtime,
            None,
            HookRuntimeSurfaceRequestV1::HookV2ProfileAdmit {
                admission: match serde_json::to_value(
                    tracedecay_hooks::ProfileScopedNativeHookAdmissionV1 { decoded, material },
                ) {
                    Ok(admission) => admission,
                    Err(_) => return unavailable(),
                },
            },
            telemetry,
        ),
    )
    .await;
    let Ok(Ok(response)) = response else {
        return unavailable();
    };
    match HookRuntimeResultV1::deserialize(&response) {
        Ok(HookRuntimeResultV1::HookV2ProfileAdmit(
            HookV2ProfileAdmissionResultV1::Accepted {
                disposition: HookRuntimeDispositionV1::Accepted,
            }
            | HookV2ProfileAdmissionResultV1::ExactDuplicate {
                disposition: HookRuntimeDispositionV1::Accepted,
            },
        )) => HookDispatch::Handled {
            guidance: None,
            disposition: HookTransportDispositionV1::Accepted,
        },
        Ok(HookRuntimeResultV1::HookV2ProfileAdmit(
            HookV2ProfileAdmissionResultV1::Unavailable {},
        )) => {
            if let Some(span) = telemetry {
                span.note_disposition(HostAdmissionTelemetryDisposition::from_parts(
                    HostAdmissionStatus::Degraded,
                    Some(false),
                    Some("hook_v2_profile_admission_unavailable".to_owned()),
                ));
            }
            unavailable()
        }
        _ => unavailable(),
    }
}

#[tracing::instrument(
    name = "hosts.hooks.opencode.dispatch_tool_after",
    level = "trace",
    skip_all
)]
pub(crate) async fn dispatch_opencode_tool_after(
    runtime: &HookRuntimeV1,
    event_json: &str,
    project_root: &Path,
    telemetry: Option<&HookTimingSpan>,
    started: Instant,
) -> HookDispatch {
    let decoded = match tracedecay_hooks::decode_opencode_plugin_event(
        tracedecay_hooks::OpenCodePluginSurfaceV1::ToolExecuteAfter,
        event_json.as_bytes(),
    ) {
        Ok(decoded) => decoded,
        Err(
            NativeHookDecodeError::UnsupportedNativeEvent
            | NativeHookDecodeError::UnsupportedNativeFamily,
        ) => {
            return HookDispatch::NotApplicable;
        }
        Err(_) => return unavailable(),
    };
    let prepared = match prepare_bound_hook(
        runtime,
        NativeHostIdentityV1::OpenCode,
        event_json,
        project_root,
        decoded,
    ) {
        Ok(prepared) => prepared,
        Err(Unprepared::Unbound) => {
            return notify_unbound_worktree(
                runtime,
                NativeHostIdentityV1::OpenCode,
                event_json,
                project_root,
                telemetry,
            )
            .await;
        }
        Err(Unprepared::Unavailable) => return unavailable(),
    };
    let native_session_id = prepared.native_session_id.clone();
    let native_lifecycle = prepared.native_lifecycle.clone();
    let admission = DaemonAdmissionPort::new(
        runtime,
        project_root,
        native_session_id.as_deref(),
        native_lifecycle.as_ref(),
        telemetry,
    );
    let delivery = DaemonFeedbackNoticeDeliveryPort::new(runtime, project_root);
    dispatch_decoded(
        runtime,
        prepared,
        project_root,
        started,
        &admission,
        &delivery,
    )
    .await
}

struct PreparedBoundHook {
    lease: LifecycleLease,
    host: NativeHostIdentityV1,
    layout: tracedecay_runtime_core::storage::StoreLayout,
    snapshot: HookConfigurationSnapshotV1,
    envelope: HookEventEnvelopeV2,
    native_session_id: Option<String>,
    native_lifecycle: Option<NativeContextScoutLifecycleV1>,
    prepared_at: UtcMicros,
}

#[derive(Debug)]
enum Unprepared {
    /// The checkout belongs to a registered project, but the daemon has not
    /// opened it, so no binding was published for its worktree. A linked
    /// worktree an agent was just placed in starts here.
    Unbound,
    Unavailable,
}

/// An envelope cannot be built without the worktree's binding, and only the
/// daemon publishes one, when it opens the checkout. The daemon notification
/// opens it through the ordinary project route, publishing the bindings every
/// later hook admits through, and queues the saved path for a targeted sync.
async fn notify_unbound_worktree(
    runtime: &HookRuntimeV1,
    host: NativeHostIdentityV1,
    event_json: &str,
    project_root: &Path,
    telemetry: Option<&HookTimingSpan>,
) -> HookDispatch {
    let agent = match host {
        NativeHostIdentityV1::ClaudeCode => HostIntegrationIdV1::Claude,
        NativeHostIdentityV1::Codex => HostIntegrationIdV1::Codex,
        NativeHostIdentityV1::CursorDesktop | NativeHostIdentityV1::CursorCloud => {
            HostIntegrationIdV1::Cursor
        }
        NativeHostIdentityV1::Hermes => HostIntegrationIdV1::Hermes,
        NativeHostIdentityV1::Kiro => HostIntegrationIdV1::Kiro,
        NativeHostIdentityV1::Pi => HostIntegrationIdV1::Pi,
        // ponytail: the notification wire names only these integrations;
        // hosts outside it keep dropping edits in unbound worktrees until
        // their first other daemon contact opens the checkout.
        _ => return unavailable(),
    };
    // Only an edit owes the index a change; other events wait for the first
    // edit to bind the worktree.
    let Some(rel_path) = serde_json::from_str::<NativeIdentityFields>(event_json)
        .ok()
        .and_then(|fields| {
            let path = Path::new(fields.file_path()?);
            path.strip_prefix(project_root)
                .ok()
                .or_else(|| path.is_relative().then_some(path))?
                .to_str()
                .map(str::to_owned)
        })
    else {
        return unavailable();
    };
    let event = tracedecay_hooks::DaemonHookEvent::post_tool_use_edit(
        agent,
        vec![rel_path],
        project_root.to_path_buf(),
    );
    let outcome = match telemetry {
        Some(telemetry) => {
            super::notify_hook_event_with_telemetry(runtime, project_root, event, telemetry).await
        }
        None => (runtime.event_notifier)(&runtime.profile, project_root, event).await,
    };
    match outcome {
        tracedecay_hooks::HookEventNotifyOutcomeV1::Delivered => HookDispatch::Handled {
            guidance: None,
            disposition: HookTransportDispositionV1::Accepted,
        },
        tracedecay_hooks::HookEventNotifyOutcomeV1::Unavailable
        | tracedecay_hooks::HookEventNotifyOutcomeV1::Malformed => unavailable(),
    }
}

#[tracing::instrument(name = "hosts.hooks.prepare_bound", level = "trace", skip_all)]
fn prepare_bound_hook(
    runtime: &HookRuntimeV1,
    host: NativeHostIdentityV1,
    event_json: &str,
    project_root: &Path,
    decoded: tracedecay_hooks::DecodedNativeHookEventV1,
) -> Result<PreparedBoundHook, Unprepared> {
    if !runtime.profile.data_dir().is_dir() {
        return Err(Unprepared::Unavailable);
    }
    let lease = match try_acquire_shared_for_profile(runtime.profile.data_dir(), "hook dispatch") {
        Ok(SharedLeaseAttempt::Acquired(lease)) => lease,
        Ok(SharedLeaseAttempt::Busy) => return Err(Unprepared::Unavailable),
        Err(error) => {
            tracing::warn!(event = "hook_dispatch_lease_failed", %error);
            return Err(Unprepared::Unavailable);
        }
    };
    let layout = super::store_layout::layout(runtime.profile.data_dir(), project_root)
        .ok_or(Unprepared::Unavailable)?;
    let worktree_id =
        worktree_id_for_layout(runtime, &layout).map_err(|_| Unprepared::Unavailable)?;
    let config_path =
        tracedecay_hooks::hook_configuration_path(&layout.data_root, worktree_id, host);
    let subscriber =
        HookConfigurationSubscriberV1::new(HookConfigurationFileReaderV1::new(config_path));
    let now = now_utc();
    let snapshot = match subscriber.load_current(host, now) {
        HookConfigurationReadOutcomeV1::Bound(snapshot) => snapshot,
        HookConfigurationReadOutcomeV1::Missing | HookConfigurationReadOutcomeV1::Stale => {
            return Err(Unprepared::Unbound);
        }
        HookConfigurationReadOutcomeV1::Corrupted | HookConfigurationReadOutcomeV1::Unavailable => {
            return Err(Unprepared::Unavailable);
        }
    };
    let binding = &snapshot.binding;
    let native_fields = serde_json::from_str::<NativeIdentityFields>(event_json)
        .map_err(|_| Unprepared::Unavailable)?;
    let native_session_id = native_fields.session_id().map(str::to_owned);
    let material = native_material(&native_fields, decoded.family(), event_json.as_bytes(), now)
        .ok_or(Unprepared::Unavailable)?;
    let native_lifecycle = native_context_scout_lifecycle(host, &native_fields, material.event_id);
    let envelope = decoded
        .into_envelope(binding, material)
        .map_err(|_| Unprepared::Unavailable)?;
    let envelope =
        match replay_envelope_if_pending(&layout.data_root, host, binding, &envelope, now) {
            PendingEnvelopeV1::Missing => envelope,
            PendingEnvelopeV1::Exact(queued) => queued,
            PendingEnvelopeV1::Unavailable => return Err(Unprepared::Unavailable),
        };
    Ok(PreparedBoundHook {
        lease,
        host,
        layout,
        snapshot,
        envelope,
        native_session_id,
        native_lifecycle,
        prepared_at: now,
    })
}

#[tracing::instrument(name = "hosts.hooks.dispatch_decoded", level = "trace", skip_all)]
async fn dispatch_decoded(
    runtime: &HookRuntimeV1,
    prepared: PreparedBoundHook,
    project_root: &Path,
    started: Instant,
    admission: &DaemonAdmissionPort<'_>,
    delivery: &impl AsyncHookFeedbackDeliveryPortV1<
        tracedecay_application::advisory::AdvisoryHookLookupNoticeV1,
    >,
) -> HookDispatch {
    let PreparedBoundHook {
        lease: _lease,
        host,
        layout,
        snapshot,
        envelope,
        native_lifecycle,
        prepared_at,
        ..
    } = prepared;
    let binding = &snapshot.binding;
    let immediate = match admission_window_after_elapsed(elapsed_us(started)) {
        Some((deadline, timeout)) => match tokio::time::timeout(
            timeout,
            admit_async_exact_scope(&envelope, binding, deadline, admission),
        )
        .await
        {
            Ok(Ok(outcome)) => outcome,
            Ok(Err(_)) => HookImmediateAdmissionV1::Unavailable,
            Err(_) => HookImmediateAdmissionV1::TimedOut,
        },
        None => HookImmediateAdmissionV1::TimedOut,
    };
    let replay = match immediate {
        HookImmediateAdmissionV1::Accepted { .. } | HookImmediateAdmissionV1::CatchupRequired => {
            None
        }
        HookImmediateAdmissionV1::Unavailable
        | HookImmediateAdmissionV1::TimedOut
        | HookImmediateAdmissionV1::Backpressured => Some(append_for_replay(
            &layout.data_root,
            host,
            &envelope,
            native_lifecycle,
            binding,
            prepared_at,
        )),
    };
    let guidance_envelope_id = match &immediate {
        HookImmediateAdmissionV1::Accepted {
            ready_guidance: Some(guidance),
            ..
        } => Some(guidance.guidance_id),
        _ => None,
    };
    let control = HookRuntimeControlV1::from_configuration(&snapshot, HookGuidanceStateV1::Active);
    let completed = finish_synchronous_hook(
        &envelope,
        binding,
        control,
        immediate,
        replay,
        now_utc(),
        elapsed_us(started),
    );
    let Ok(context_scout_address) = admission.take_context_scout_address() else {
        return unavailable();
    };
    let feedback_notice = admission.take_feedback_notice();
    let github_stack_signal_available = admission.take_github_stack_signal_available();
    match completed {
        Ok(result) => {
            let rollback = HookFeedbackRollbackSwitchV1 {
                configuration_revision: snapshot.revision,
            };
            let deadline = HookSynchronousDeadlineV1::after_elapsed(elapsed_us(started));
            let scout_receipt = match (result.rendered_guidance.as_ref(), guidance_envelope_id) {
                (Some(_), Some(envelope_id)) => Some(ContextScoutDeliveryReceiptHookV1 {
                    receipt: ContextScoutDeliveryReceiptV1 {
                        receipt_id: context_scout_delivery_receipt_id(
                            envelope.event_id,
                            envelope_id,
                        ),
                        envelope_id,
                        delivered_at: now_utc(),
                        outcome: ContextScoutDeliveryOutcomeV1::Attempted,
                    },
                }),
                _ => None,
            };
            let receipts = DaemonDeliveryReceiptPort::new(runtime, project_root);
            // Scout receipt and advisory notice use independent ports; overlapping
            // them keeps both inside the leftover sync budget without combining
            // the two delivery contracts.
            let (_scout_delivery, notice_delivery) = tokio::join!(
                deliver_hook_feedback(
                    &envelope,
                    &result.receipt,
                    rollback,
                    scout_receipt,
                    deadline,
                    &receipts,
                ),
                deliver_hook_feedback(
                    &envelope,
                    &result.receipt,
                    rollback,
                    feedback_notice,
                    deadline,
                    delivery,
                ),
            );
            let delivered = notice_delivery.unwrap_or(HookFeedbackDeliveryV1 {
                feedback: None,
                outcome: None,
            });
            let guidance = match render_host_delivery(
                result.rendered_guidance,
                context_scout_address.as_ref(),
                delivered.feedback.as_ref(),
                github_stack_signal_available,
                project_root,
            ) {
                Ok(guidance) => guidance,
                Err(_) => return unavailable(),
            };
            HookDispatch::Handled {
                guidance,
                disposition: result.receipt.disposition,
            }
        }
        Err(_) => unavailable(),
    }
}

/// Precedes the notice JSON in host-visible output. It names the notice
/// fields an agent copies, verbatim, into its one feedback read call.
const FEEDBACK_NOTICE_PREFIX: &str = "TraceDecay feedback ready; read it by calling lookup.tool with request_handle set to lookup.request_handle: ";

fn render_host_delivery(
    guidance: Option<String>,
    context_scout_address: Option<&ContextScoutAddressV1>,
    feedback_notice: Option<&tracedecay_application::advisory::AdvisoryHookLookupNoticeV1>,
    github_stack_signal_available: bool,
    checkout: &Path,
) -> Result<Option<String>, serde_json::Error> {
    let scout_address = context_scout_address
        .map(serde_json::to_string)
        .transpose()?
        .map(|address| {
            format!("TraceDecay Context Scout address for authorized operations: {address}")
        });
    let checkout_status = feedback_notice
        .and_then(|notice| {
            let head = GitRepositoryAuthority::discover(checkout).and_then(|repo| repo.head());
            let current = match head {
                Ok(GitHeadStateV1::Attached { branch, commit }) => {
                    let branch = format!("refs/heads/{branch}");
                    if notice.scope.branch_ref == branch
                        && notice.scope.head_commit_id.as_str() == commit.as_str()
                    {
                        return None;
                    }
                    format!("Current checkout is {branch} at {commit}")
                }
                Ok(GitHeadStateV1::Detached { commit }) => {
                    format!("Current checkout has detached HEAD at {commit}")
                }
                Ok(GitHeadStateV1::Unborn { branch }) => {
                    format!("Current checkout is refs/heads/{branch} with no commit")
                }
                Err(_) => return Some(
                    "TraceDecay feedback lookup withheld because the current checkout could not be verified."
                        .to_owned(),
                ),
            };
            Some(format!("{current}. TraceDecay feedback lookup withheld because it does not match this checkout."))
        });
    let feedback_notice = feedback_notice.filter(|_| checkout_status.is_none());
    let feedback_status = feedback_notice.and_then(|notice| {
        notice.pre_existing_findings.filter(|count| *count > 0).map(|count| {
            format!(
                "{count} of {total} finding(s) are classified pre-existing by the authoritative feedback baseline.",
                total = notice.returned_findings
            )
        })
    });
    let notice = feedback_notice
        .map(serde_json::to_string)
        .transpose()?
        .map(|notice| format!("{FEEDBACK_NOTICE_PREFIX}{notice}"));
    let stack_wakeup = github_stack_signal_available
        .then_some("TraceDecay GitHub stack update available for authenticated expansion.");
    Ok([
        guidance,
        scout_address,
        checkout_status,
        feedback_status,
        notice,
        stack_wakeup.map(str::to_owned),
    ]
    .into_iter()
    .flatten()
    .reduce(|mut rendered, next| {
        rendered.push_str("\n\n");
        rendered.push_str(&next);
        rendered
    }))
}

fn append_for_replay(
    data_root: &Path,
    host: NativeHostIdentityV1,
    envelope: &HookEventEnvelopeV2,
    native_lifecycle: Option<NativeContextScoutLifecycleV1>,
    binding: &HookScopeBindingV1,
    now: UtcMicros,
) -> SpoolAppendOutcomeV1 {
    match tracedecay_hooks::spool_hook_event(
        &tracedecay_hooks::hook_v2_spool_root(data_root, host),
        HookSpoolConfigV1::stock(host),
        envelope.clone(),
        native_lifecycle,
        binding,
        now,
    ) {
        Ok(()) => SpoolAppendOutcomeV1::Accepted,
        Err(HookSpoolError::SpoolFull) => SpoolAppendOutcomeV1::Full,
        Err(_) => SpoolAppendOutcomeV1::Unavailable,
    }
}

/// Reuse a timed-out attempt's exact envelope before retrying daemon admission.
/// The spool contains only typed, protected material; provider paths and
/// payloads are neither retained nor compared here.
#[derive(Debug, PartialEq, Eq)]
enum PendingEnvelopeV1 {
    Missing,
    Exact(HookEventEnvelopeV2),
    Unavailable,
}

#[tracing::instrument(name = "hosts.hooks.pending_envelope", level = "trace", skip_all)]
fn replay_envelope_if_pending(
    data_root: &Path,
    host: NativeHostIdentityV1,
    binding: &HookScopeBindingV1,
    retry: &HookEventEnvelopeV2,
    now: UtcMicros,
) -> PendingEnvelopeV1 {
    let root = tracedecay_hooks::hook_v2_spool_root(data_root, host);
    let mut spool = match HookSpoolV1::open_within(
        root,
        HookSpoolConfigV1::stock(host),
        now,
        tracedecay_hooks::HOOK_SYNCHRONOUS_BUDGET,
    ) {
        Ok((spool, _)) => spool,
        // A busy spool proves nothing queued. Admitting the fresh envelope
        // still lands the event once: a queued copy replays as a conflict.
        Err(HookSpoolError::AdmissionTimedOut) => return PendingEnvelopeV1::Missing,
        Err(_) => return PendingEnvelopeV1::Unavailable,
    };
    let queued = match spool.pending_envelope(retry.event_id) {
        Ok(Some(queued)) => queued,
        Ok(None) => return PendingEnvelopeV1::Missing,
        Err(_) => return PendingEnvelopeV1::Unavailable,
    };
    if queued.validate(binding).is_err() {
        return PendingEnvelopeV1::Unavailable;
    }
    let mut retry_identity = retry.clone();
    retry_identity.observed_at = queued.observed_at;
    if queued == retry_identity {
        PendingEnvelopeV1::Exact(queued)
    } else {
        PendingEnvelopeV1::Unavailable
    }
}

pub fn native_capture_material(
    source: tracedecay_hooks::NativeHookCaptureSourceV1,
    payload: &[u8],
    observed_at: UtcMicros,
) -> Result<NativeEnvelopeMaterialV1, NativeHookDecodeError> {
    let decoded = match source {
        tracedecay_hooks::NativeHookCaptureSourceV1::Host(host) => {
            tracedecay_hooks::decode_native_hook_event(host, payload)?
        }
        tracedecay_hooks::NativeHookCaptureSourceV1::OpenCodeToolExecuteAfter => {
            tracedecay_hooks::decode_opencode_plugin_event(
                tracedecay_hooks::OpenCodePluginSurfaceV1::ToolExecuteAfter,
                payload,
            )?
        }
    };
    let fields = serde_json::from_slice::<NativeIdentityFields>(payload)
        .map_err(|_| NativeHookDecodeError::MalformedPayload)?;
    native_material(&fields, decoded.family(), payload, observed_at)
        .ok_or(NativeHookDecodeError::MissingOpaqueMaterial)
}

/// Builds the envelope material from the identity fields the caller already
/// decoded. `prepare_bound_hook` decodes them once for the native session id and
/// the context-scout lifecycle; re-decoding the same payload here was a second
/// full deserialization of every hook event.
fn native_material(
    fields: &NativeIdentityFields,
    family: tracedecay_hooks::HookEventFamily,
    event_material: &[u8],
    observed_at: UtcMicros,
) -> Option<NativeEnvelopeMaterialV1> {
    let session = fields.session_id()?;
    let event_id = fields.event_key().map_or_else(
        || native_event_digest(family, b"exact-event-material", event_material),
        |event_key| {
            if family == tracedecay_hooks::HookEventFamily::SavedEdit {
                fields.file_path().map_or_else(
                    || native_event_digest(family, b"provider-event-key", event_key.as_bytes()),
                    |file_path| saved_edit_event_id(event_key, file_path),
                )
            } else {
                native_event_digest(family, b"provider-event-key", event_key.as_bytes())
            }
        },
    );
    Some(NativeEnvelopeMaterialV1 {
        event_id,
        protected_session_id: protected_session_id_for_native(session),
        observed_at,
        tool_id: (family == tracedecay_hooks::HookEventFamily::ToolLifecycle).then_some(event_id),
        effect_receipt_id: fields
            .call_id()
            .map(|value| sha256_prefix16(value.as_bytes())),
        file_id: (family == tracedecay_hooks::HookEventFamily::SavedEdit).then(|| {
            fields
                .file_path()
                .map_or(event_id, |file_path| sha256_prefix16(file_path.as_bytes()))
        }),
        changed_range_count: fields
            .edits
            .as_ref()
            .map_or(1, |edits| edits.len().min(64) as u8),
    })
}

fn saved_edit_event_id(event_key: &str, file_path: &str) -> [u8; 16] {
    let mut material = Vec::with_capacity(event_key.len() + file_path.len() + 16);
    material.extend_from_slice(&(event_key.len() as u64).to_le_bytes());
    material.extend_from_slice(event_key.as_bytes());
    material.extend_from_slice(&(file_path.len() as u64).to_le_bytes());
    material.extend_from_slice(file_path.as_bytes());
    native_event_digest(
        tracedecay_hooks::HookEventFamily::SavedEdit,
        b"provider-event-key-and-file",
        &material,
    )
}

/// Hash native event identity in the event-family domain. Provider hook
/// surfaces legitimately reuse IDs across lifecycle families, while the spool
/// keys pending records only by this ID.
fn native_event_digest(
    family: tracedecay_hooks::HookEventFamily,
    source: &[u8],
    material: &[u8],
) -> [u8; 16] {
    let family_tag = match family {
        tracedecay_hooks::HookEventFamily::SessionBoundary => 1u8,
        tracedecay_hooks::HookEventFamily::PromptBoundary => 2,
        tracedecay_hooks::HookEventFamily::ToolLifecycle => 3,
        tracedecay_hooks::HookEventFamily::SavedEdit => 4,
        tracedecay_hooks::HookEventFamily::TestLifecycle => 5,
    };
    let mut digest_material = Vec::with_capacity(source.len() + material.len() + 49);
    digest_material.extend_from_slice(b"tracedecay.hook-v2.native-event.v2");
    digest_material.push(family_tag);
    digest_material.extend_from_slice(&(source.len() as u64).to_le_bytes());
    digest_material.extend_from_slice(source);
    digest_material.extend_from_slice(&(material.len() as u64).to_le_bytes());
    digest_material.extend_from_slice(material);
    sha256_prefix16(&digest_material)
}

fn hash32(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

pub fn protected_session_id_for_native(session_id: &str) -> [u8; 32] {
    hash32(session_id.as_bytes())
}

fn domain_hash32(value: &str, domain: &str) -> [u8; 32] {
    hash32(format!("{domain}:{value}").as_bytes())
}

fn unavailable() -> HookDispatch {
    HookDispatch::Unavailable(HookTransportDispositionV1::CatchupRequired)
}

#[cfg(test)]
mod tests;
