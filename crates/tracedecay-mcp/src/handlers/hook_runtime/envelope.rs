use serde_json::Value;
use sha2::{Digest, Sha256};
use tracedecay_automation_runtime::automation::config_error;
use tracedecay_domain::errors::Result;
use tracedecay_domain::{ObservationSourceRangeV1, SessionId, UtcMicros};
use tracedecay_hooks::{HookEventEnvelopeV2, envelope_identity_hash16};
use tracedecay_project::project::TraceDecay;
use tracedecay_runtime_core::{scope_identity, worktree};

pub(super) fn hook_now() -> UtcMicros {
    tracedecay_runtime_core::tracedecay::utc_now_or_one()
}

pub(super) fn hook_v2_envelope(envelope: Value) -> Result<tracedecay_hooks::HookEventEnvelopeV2> {
    serde_json::from_value::<tracedecay_hooks::HookEventEnvelopeV2>(envelope)
        .map_err(|error| config_error(format!("invalid Hook V2 envelope: {error}")))
}

pub(super) fn hook_v2_native_session_id(
    native_session_id: Option<&str>,
    envelope: &tracedecay_hooks::HookEventEnvelopeV2,
) -> Option<SessionId> {
    let session = SessionId::new(native_session_id?.to_owned()).ok()?;
    (tracedecay_agent_hosts::hooks::protected_native_session_id(session.as_str())
        == envelope.protected_session_id)
        .then_some(session)
}

pub(super) fn hook_v2_requires_producer_work(
    envelope: &tracedecay_hooks::HookEventEnvelopeV2,
) -> bool {
    matches!(
        &envelope.event,
        tracedecay_hooks::HookEventV2::SavedEdit { .. }
            | tracedecay_hooks::HookEventV2::PromptBoundary
            | tracedecay_hooks::HookEventV2::ToolLifecycle {
                phase: tracedecay_hooks::HookLifecyclePhaseV1::Completed
                    | tracedecay_hooks::HookLifecyclePhaseV1::Failed,
                ..
            }
            | tracedecay_hooks::HookEventV2::SessionBoundary {
                boundary: tracedecay_hooks::HookBoundaryV1::End
                    | tracedecay_hooks::HookBoundaryV1::TurnComplete
            }
    )
}

/// Whether this checkout's hook orchestrator can ever mount. The daemon
/// registers one per open project only once a complete code-index generation
/// exists, and a linked worktree without the `sync.watch_linked_worktrees`
/// opt-in never publishes one (`code_index=linked_worktree_disabled`). This
/// is the same rule the daemon applies when it builds that worktree's
/// code-index activation, so hook admission and the mount agree on it.
pub(super) fn hook_v2_orchestrator_can_mount(
    cg: &TraceDecay,
    envelope: &HookEventEnvelopeV2,
) -> bool {
    if cg.get_config().sync.watch_linked_worktrees {
        return true;
    }
    // Replay can run under a sibling's graph because the spools are shared.
    // The checkout that owns the envelope determines its indexing admission.
    let root = cg.project_root();
    let primary = if worktree::is_linked_worktree(root) {
        worktree::repository_identity_root(root)
    } else {
        Some(root.to_path_buf())
    };
    primary
        .and_then(|root| scope_identity::worktree_id_for(&root).ok())
        .is_some_and(|id| envelope.worktree_id == envelope_identity_hash16("worktree", id.as_str()))
}

pub(super) fn hook_v2_lifecycle_range(
    envelope: &tracedecay_hooks::HookEventEnvelopeV2,
    receipt: tracedecay_hooks::HookAdmissionLedgerReceiptV1,
) -> Option<ObservationSourceRangeV1> {
    let start = match envelope.ordering {
        tracedecay_hooks::HookOrderingV1::ProviderSequence(sequence) if sequence > 0 => sequence,
        tracedecay_hooks::HookOrderingV1::ProviderSequence(_) => return None,
        tracedecay_hooks::HookOrderingV1::Unknown => receipt.order.checked_add(1)?,
    };
    ObservationSourceRangeV1::new(start, start.checked_add(1)?).ok()
}

fn daemon_mint_hook_v2_id(
    envelope: &tracedecay_hooks::HookEventEnvelopeV2,
    domain: &[u8],
    native_id: [u8; 16],
) -> [u8; 16] {
    let producer = envelope.producer.hook_key().as_bytes();
    let mut hasher = Sha256::new();
    hasher.update(b"tracedecay.hook-v2.daemon-id.v1");
    hasher.update(envelope.binding_token);
    hasher.update(envelope.project_id);
    hasher.update(envelope.repository_id);
    hasher.update(envelope.worktree_id);
    hasher.update(envelope.worktree_epoch.to_le_bytes());
    hasher.update(envelope.protected_session_id);
    hasher.update((producer.len() as u64).to_le_bytes());
    hasher.update(producer);
    hasher.update((domain.len() as u64).to_le_bytes());
    hasher.update(domain);
    hasher.update(native_id);
    let digest = hasher.finalize();
    let mut canonical_id = [0; 16];
    canonical_id.copy_from_slice(&digest[..16]);
    canonical_id
}

/// Derive a daemon-owned saved-file identity from the opaque native material.
/// This is shared with the feedback owner so it can resolve an indexed file
/// without retaining the provider path in a hook envelope.
pub fn daemon_mint_hook_v2_file_id(
    envelope: &tracedecay_hooks::HookEventEnvelopeV2,
    native_file_id: [u8; 16],
) -> [u8; 16] {
    daemon_mint_hook_v2_id(envelope, b"file", native_file_id)
}

fn hook_v2_event_identity_domain(event: &tracedecay_hooks::HookEventV2) -> &'static [u8] {
    use tracedecay_hooks::{HookBoundaryV1, HookEventV2, HookLifecyclePhaseV1};

    match event {
        HookEventV2::SessionBoundary {
            boundary: HookBoundaryV1::Start,
        } => b"event.session.start",
        HookEventV2::SessionBoundary {
            boundary: HookBoundaryV1::End,
        } => b"event.session.end",
        HookEventV2::SessionBoundary {
            boundary: HookBoundaryV1::TurnComplete,
        } => b"event.session.turn-complete",
        HookEventV2::PromptBoundary => b"event.prompt",
        HookEventV2::ToolLifecycle {
            phase: HookLifecyclePhaseV1::Started,
            ..
        } => b"event.tool.started",
        HookEventV2::ToolLifecycle {
            phase: HookLifecyclePhaseV1::Completed,
            ..
        } => b"event.tool.completed",
        HookEventV2::ToolLifecycle {
            phase: HookLifecyclePhaseV1::Failed,
            ..
        } => b"event.tool.failed",
        HookEventV2::ToolLifecycle {
            phase: HookLifecyclePhaseV1::Cancelled,
            ..
        } => b"event.tool.cancelled",
        HookEventV2::SavedEdit { .. } => b"event.saved-edit",
        HookEventV2::TestLifecycle {
            phase: HookLifecyclePhaseV1::Started,
            ..
        } => b"event.test.started",
        HookEventV2::TestLifecycle {
            phase: HookLifecyclePhaseV1::Completed,
            ..
        } => b"event.test.completed",
        HookEventV2::TestLifecycle {
            phase: HookLifecyclePhaseV1::Failed,
            ..
        } => b"event.test.failed",
        HookEventV2::TestLifecycle {
            phase: HookLifecyclePhaseV1::Cancelled,
            ..
        } => b"event.test.cancelled",
    }
}

/// Mint canonical daemon-owned identities only after binding validation.
/// Hook-provided fixed-size values are typed native identity material, never
/// canonical ledger or orchestration identities.
pub fn daemon_mint_hook_v2_envelope(
    envelope: &tracedecay_hooks::HookEventEnvelopeV2,
) -> tracedecay_hooks::HookEventEnvelopeV2 {
    let mut canonical = envelope.clone();
    canonical.event_id = daemon_mint_hook_v2_id(
        envelope,
        hook_v2_event_identity_domain(&envelope.event),
        envelope.event_id,
    );
    canonical.event = match &envelope.event {
        tracedecay_hooks::HookEventV2::SessionBoundary { boundary } => {
            tracedecay_hooks::HookEventV2::SessionBoundary {
                boundary: *boundary,
            }
        }
        tracedecay_hooks::HookEventV2::PromptBoundary => {
            tracedecay_hooks::HookEventV2::PromptBoundary
        }
        tracedecay_hooks::HookEventV2::ToolLifecycle {
            tool_id,
            phase,
            effect_receipt_id,
        } => tracedecay_hooks::HookEventV2::ToolLifecycle {
            tool_id: daemon_mint_hook_v2_id(envelope, b"tool", *tool_id),
            phase: *phase,
            effect_receipt_id: effect_receipt_id
                .map(|id| daemon_mint_hook_v2_id(envelope, b"effect-receipt", id)),
        },
        tracedecay_hooks::HookEventV2::SavedEdit {
            file_id,
            changed_range_count,
        } => tracedecay_hooks::HookEventV2::SavedEdit {
            file_id: daemon_mint_hook_v2_file_id(envelope, *file_id),
            changed_range_count: *changed_range_count,
        },
        tracedecay_hooks::HookEventV2::TestLifecycle {
            test_run_id,
            test_count,
            phase,
            receipt_id,
        } => tracedecay_hooks::HookEventV2::TestLifecycle {
            test_run_id: daemon_mint_hook_v2_id(envelope, b"test-run", *test_run_id),
            test_count: *test_count,
            phase: *phase,
            receipt_id: receipt_id.map(|id| daemon_mint_hook_v2_id(envelope, b"test-receipt", id)),
        },
    };
    canonical
}

/// Short, stable label for the dashboard's activity payload. Kept here rather
/// than on the domain type: it is a display detail of the live tap, not part of
/// the hook contract.
pub(super) const fn hook_v2_family_label(
    family: tracedecay_hooks::HookEventFamily,
) -> &'static str {
    match family {
        tracedecay_hooks::HookEventFamily::SessionBoundary => "session_boundary",
        tracedecay_hooks::HookEventFamily::PromptBoundary => "prompt_boundary",
        tracedecay_hooks::HookEventFamily::ToolLifecycle => "tool_lifecycle",
        tracedecay_hooks::HookEventFamily::SavedEdit => "saved_edit",
        tracedecay_hooks::HookEventFamily::TestLifecycle => "test_lifecycle",
    }
}

#[cfg(test)]
mod tests;
