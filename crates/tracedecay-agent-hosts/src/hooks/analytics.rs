use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::Value;

use crate::ports::hook_runtime::HookRuntimeV1;
use tracedecay_domain::errors::TraceDecayError;
use tracedecay_hooks::HookTransportDispositionV1;
use tracedecay_runtime_core::lifecycle_lease::{
    SharedLeaseAttempt, try_acquire_shared_for_profile,
};
use tracedecay_sessions::admission::{
    HostAdmissionDispositionClass as HookDispositionClass, HostAdmissionStatus,
    HostAdmissionTelemetryDisposition as HookDispositionTelemetry,
};

use super::tool_hints::ToolHint;
use super::{HookWorkspaceStatus, claude, prompt_like_text};
use tracedecay_domain::{HostIntegrationIdV1, NativeHostIdentityV1};

pub(crate) const HOOK_ANALYTICS_FILENAME: &str = "hook_analytics.jsonl";

const HOST_HOOK_TELEMETRY_SCHEMA_VERSION: u32 = 1;
const STORE_RESET_REQUIRED: &str = "store_reset_required";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum HostHookTelemetryCoverage {
    HostMeasured,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
struct HookTimeoutTelemetry {
    budget_ms: Option<u64>,
    timed_out: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
struct HookCompletedTelemetry {
    agent: String,
    hook_wall_time_us: Option<u64>,
    daemon_rtt_us: Option<u64>,
    payload_bytes: Option<u64>,
    daemon_ipc_payload_bytes: Option<u64>,
    timeout: HookTimeoutTelemetry,
    disposition: HookDispositionTelemetry,
}

impl HookCompletedTelemetry {
    fn from_row(row: &Value) -> Option<(Self, bool)> {
        if row.get("event").and_then(Value::as_str) != Some("hook_completed") {
            return None;
        }

        let (disposition, disposition_folded_to_unknown) =
            HookDispositionTelemetry::from_telemetry_wire(row.get("disposition"));

        let timeout = row.get("timeout").and_then(Value::as_object);
        let telemetry = Self {
            agent: row
                .get("agent")
                .and_then(Value::as_str)
                .map_or_else(|| "unknown".to_owned(), bounded_identifier),
            hook_wall_time_us: optional_u64_field(row, "hook_wall_time_us"),
            daemon_rtt_us: optional_u64_field(row, "daemon_rtt_us"),
            payload_bytes: optional_u64_field(row, "payload_bytes"),
            daemon_ipc_payload_bytes: optional_u64_field(row, "daemon_ipc_payload_bytes"),
            timeout: HookTimeoutTelemetry {
                budget_ms: timeout
                    .and_then(|value| value.get("budget_ms"))
                    .and_then(|value| {
                        value
                            .is_number()
                            .then(|| value.as_u64().unwrap_or_default())
                    }),
                timed_out: timeout
                    .and_then(|value| value.get("timed_out"))
                    .and_then(Value::as_bool),
            },
            disposition,
        };
        Some((telemetry, disposition_folded_to_unknown))
    }
}

fn optional_u64_field(value: &Value, field: &str) -> Option<u64> {
    value.get(field).and_then(Value::as_u64)
}

#[derive(Clone, Default)]
struct HookTimingState {
    daemon_rtt_us: Option<u64>,
    daemon_ipc_payload_bytes: Option<u64>,
    daemon_call_count: u64,
    timeout_budget_ms: Option<u64>,
    timed_out: Option<bool>,
    disposition: Option<HookDispositionTelemetry>,
}

pub(crate) struct HookTimingSpan {
    profile_root: PathBuf,
    root: Option<PathBuf>,
    agent: &'static str,
    hook_name: String,
    session_id: Option<String>,
    prompt_category: Option<&'static str>,
    started: Instant,
    enabled: bool,
    payload_bytes: Option<u64>,
    state: Mutex<HookTimingState>,
}

impl HookTimingSpan {
    #[cfg(test)]
    fn new(
        runtime: &HookRuntimeV1,
        root: Option<&Path>,
        agent: HostIntegrationIdV1,
        hook_name: &str,
        prompt_category: Option<&'static str>,
        payload_bytes: Option<u64>,
    ) -> Self {
        Self::new_named(
            runtime,
            root,
            agent.as_key(),
            hook_name,
            None,
            prompt_category,
            payload_bytes,
        )
    }

    fn new_named(
        runtime: &HookRuntimeV1,
        root: Option<&Path>,
        agent: &'static str,
        hook_name: &str,
        session_id: Option<String>,
        prompt_category: Option<&'static str>,
        payload_bytes: Option<u64>,
    ) -> Self {
        // Hooks must not synchronously open a store, contact the daemon, or
        // parse legacy configuration, so a daemon-published snapshot is the
        // only authority consulted here. A hook subprocess starts with an
        // empty snapshot cache, so treating "no authority" as "off" silenced
        // every `hook_completed` row in production while `hook_invoked`, the
        // other half of the same span, written by the same unconditional
        // recorder, kept flowing. That renders every real hook as invoked but
        // never finished. Only an authority that explicitly says timings are
        // off suppresses the completion row.
        let enabled = root
            .and_then(|root| (runtime.timing_gate)(&runtime.profile, root))
            .unwrap_or(true);
        Self {
            profile_root: runtime.profile.data_dir().to_path_buf(),
            root: root.map(Path::to_path_buf),
            agent,
            hook_name: bounded_identifier(hook_name),
            session_id,
            prompt_category,
            started: Instant::now(),
            enabled,
            payload_bytes,
            state: Mutex::new(HookTimingState::default()),
        }
    }

    pub(super) fn note_timeout_budget(&self, budget: Duration) {
        self.state().timeout_budget_ms = Some(duration_as_millis_u64(budget));
    }

    pub(crate) fn note_timed_out(&self, timed_out: bool) {
        if timed_out {
            self.note_disposition(HookDispositionTelemetry::timeout("hook_timeout"));
        } else {
            self.state().timed_out.get_or_insert(false);
        }
    }

    #[cfg(test)]
    pub(crate) fn note_daemon_result(&self, result: &Result<Value, TraceDecayError>) {
        note_result(&mut self.state(), result);
    }

    pub(crate) fn note_completed_daemon_call(
        &self,
        payload_bytes: Option<u64>,
        rtt_us: u64,
        result: &Result<Value, TraceDecayError>,
    ) {
        let mut state = self.state();
        note_daemon_sample(&mut state, payload_bytes, rtt_us);
        note_result(&mut state, result);
    }

    pub(crate) fn note_completed_daemon_notification(&self, payload_bytes: Option<u64>) {
        let mut state = self.state();
        note_daemon_payload(&mut state, payload_bytes);
        merge_disposition(
            &mut state.disposition,
            HookDispositionTelemetry::unknown("notify_outcome_unavailable"),
        );
    }

    pub(crate) fn note_native_dispatch_disposition(&self, disposition: HookTransportDispositionV1) {
        self.note_disposition(disposition_from_native_dispatch(disposition));
    }

    pub(crate) fn note_disposition(&self, disposition: HookDispositionTelemetry) {
        let mut state = self.state();
        if disposition.class == HookDispositionClass::Timeout {
            state.timed_out = Some(true);
        }
        merge_disposition(&mut state.disposition, disposition);
    }

    fn state(&self) -> std::sync::MutexGuard<'_, HookTimingState> {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

fn note_daemon_sample(state: &mut HookTimingState, payload_bytes: Option<u64>, rtt_us: u64) {
    state.daemon_rtt_us = Some(
        state
            .daemon_rtt_us
            .unwrap_or_default()
            .saturating_add(rtt_us),
    );
    state.daemon_call_count = state.daemon_call_count.saturating_add(1);
    note_daemon_payload(state, payload_bytes);
}

fn note_daemon_payload(state: &mut HookTimingState, payload_bytes: Option<u64>) {
    if let Some(bytes) = payload_bytes {
        state.daemon_ipc_payload_bytes = Some(
            state
                .daemon_ipc_payload_bytes
                .unwrap_or_default()
                .saturating_add(bytes),
        );
    }
}

impl Drop for HookTimingSpan {
    fn drop(&mut self) {
        if !self.enabled {
            return;
        }
        let elapsed_us = elapsed_us(self.started);
        let state = self.state().clone();
        let timeout = HookTimeoutTelemetry {
            budget_ms: state.timeout_budget_ms,
            timed_out: state.timed_out,
        };
        // Reject default-success: an unobserved disposition is typed unknown,
        // never invented Supported.
        let disposition = state
            .disposition
            .unwrap_or_else(|| HookDispositionTelemetry::unknown("disposition_absent"));
        record_hook_analytics(
            &self.profile_root,
            self.root.as_deref(),
            "hook_completed",
            serde_json::json!({
                "schema_version": HOST_HOOK_TELEMETRY_SCHEMA_VERSION,
                "coverage": HostHookTelemetryCoverage::HostMeasured,
                "agent": self.agent,
                "hook_name": self.hook_name.as_str(),
                "session_id": self.session_id,
                "prompt_category": self.prompt_category,
                "duration_us": elapsed_us,
                "duration_ms": elapsed_us / 1000,
                "hook_wall_time_us": elapsed_us,
                "hook_wall_time_ms": elapsed_us / 1000,
                "daemon_rtt_us": state.daemon_rtt_us,
                "daemon_call_count": state.daemon_call_count,
                "payload_bytes": self.payload_bytes,
                "daemon_ipc_payload_bytes": state.daemon_ipc_payload_bytes,
                "timeout": timeout,
                "disposition": disposition,
            }),
        );
    }
}

fn note_result(state: &mut HookTimingState, result: &Result<Value, TraceDecayError>) {
    match result {
        Ok(value) => {
            if let Some(candidate) = disposition_from_daemon_output(value) {
                merge_disposition(&mut state.disposition, candidate);
            }
            // Reject default-success: Ok without a typed admission status must
            // not invent Supported. Leave disposition unset so Drop emits
            // disposition_absent, and so a later typed failure still sticks.
        }
        Err(error) => {
            merge_disposition(&mut state.disposition, disposition_from_daemon_error(error));
        }
    }
}

fn disposition_from_native_dispatch(
    disposition: HookTransportDispositionV1,
) -> HookDispositionTelemetry {
    match disposition {
        HookTransportDispositionV1::Accepted => HookDispositionTelemetry::from_parts(
            HostAdmissionStatus::Supported,
            Some(false),
            Some("hook_v2_accepted".to_owned()),
        ),
        HookTransportDispositionV1::AcceptedForReplay => HookDispositionTelemetry::from_parts(
            HostAdmissionStatus::AcceptedForReplay,
            Some(true),
            Some("hook_v2_spooled".to_owned()),
        ),
        // Nothing spooled the event, so no replay retries it.
        HookTransportDispositionV1::CatchupRequired => HookDispositionTelemetry::from_parts(
            HostAdmissionStatus::Degraded,
            Some(false),
            Some("hook_v2_catchup_required".to_owned()),
        ),
    }
}

// Precedence: later typed replaces Unknown; sticky among typed failures and
// timeout/cancellation (higher severity wins). Unknown never overwrites typed.
fn merge_disposition(
    current: &mut Option<HookDispositionTelemetry>,
    candidate: HookDispositionTelemetry,
) {
    if current
        .as_ref()
        .is_none_or(|existing| disposition_severity(&candidate) > disposition_severity(existing))
    {
        *current = Some(candidate);
    }
}

fn disposition_severity(disposition: &HookDispositionTelemetry) -> u8 {
    match disposition.class {
        HookDispositionClass::Timeout => 7,
        HookDispositionClass::Cancellation => 6,
        HookDispositionClass::Transport => 5,
        HookDispositionClass::Application
            if disposition.reason_code.as_deref() == Some(STORE_RESET_REQUIRED) =>
        {
            4
        }
        HookDispositionClass::Application
            if matches!(
                disposition.status,
                HostAdmissionStatus::Degraded
                    | HostAdmissionStatus::Unavailable
                    | HostAdmissionStatus::Backpressured
            ) =>
        {
            3
        }
        // Native success also carries a reason. A later refusal still wins.
        HookDispositionClass::Application if disposition.reason_code.is_some() => 2,
        // Typed success outranks provisional Unknown so later Supported wins.
        HookDispositionClass::Application => 1,
        HookDispositionClass::Unknown => 0,
    }
}

/// Every analytics `agent` key a hook row can carry: the fixture-backed
/// integrations, the other native hook hosts, then the bounded `other`.
fn telemetry_host_keys() -> Vec<&'static str> {
    let mut hosts = tracedecay_domain::HostIntegrationIdV1::ALL
        .into_iter()
        .map(tracedecay_domain::HostIntegrationIdV1::as_str)
        .collect::<Vec<_>>();
    for host in super::NATIVE_HOOK_HOSTS {
        let key = native_host_agent_key(*host);
        if !hosts.contains(&key) {
            hosts.push(key);
        }
    }
    hosts.push("other");
    hosts
}

pub fn host_hook_telemetry_contract() -> Value {
    let hosts = telemetry_host_keys();
    let provider_coverage = tracedecay_domain::HostIntegrationIdV1::ALL.map(|host| {
        serde_json::json!({
            "host": host.as_str(),
            "status": if host == tracedecay_domain::HostIntegrationIdV1::Hermes {
                "partial"
            } else {
                "instrumented"
            },
        })
    });
    serde_json::json!({
        "schema_version": HOST_HOOK_TELEMETRY_SCHEMA_VERSION,
        "metrics": {
            "hook_wall_time": ["hook_wall_time_us", "hook_wall_time_ms"],
            "daemon_rtt": ["daemon_rtt_us", "daemon_call_count"],
            "payload_bytes": ["payload_bytes", "daemon_ipc_payload_bytes"],
            "timeout": ["timeout.budget_ms", "timeout.timed_out"],
            "disposition": [
                "disposition.status",
                "disposition.retryable",
                "disposition.reason_code",
                "disposition.class",
            ],
        },
        // daemon_rtt_us is host-measured end-to-end IPC RTT, not daemon-internal
        // processing. Daemon processing duration is not emitted on hook_completed.
        "latency_semantics": {
            "hook_wall_time": {
                "role": "host_measured_hook_span",
                "fields": ["hook_wall_time_us", "hook_wall_time_ms"],
            },
            "host_ipc_rtt": {
                "role": "true_host_ipc_rtt",
                "event_field": "daemon_rtt_us",
                "aliases": ["daemon_rtt"],
            },
            "daemon_processing_duration": {
                "status": "unavailable",
                "blocker": "hook_completed_does_not_emit_daemon_processing_duration",
            },
        },
        "aggregation_dimensions": {
            "host": hosts,
            "disposition_class": [
                "application", "transport", "timeout", "cancellation", "unknown"
            ],
            "disposition_status": [
                "supported", "degraded", "unavailable", "unknown", "backpressured",
                "accepted_for_replay", "committed", "exact_duplicate"
            ],
            "retryable": [true, false, null],
            "excluded_untrusted_dimensions": ["hook_name", "disposition.reason_code"],
        },
        "provider_coverage": provider_coverage,
    })
}

/// Length-only host-event size. The bytes themselves are never retained.
pub fn measure_host_event_payload_bytes(event_json: &str) -> Option<u64> {
    u64::try_from(event_json.len()).ok()
}

/// Length-only JSON wire size. Serialization streams into a counting sink so
/// the measurement never materializes a second copy of the payload bytes.
pub(crate) fn measure_json_payload_bytes<T: Serialize + ?Sized>(value: &T) -> Option<u64> {
    struct CountingSink(u64);

    impl std::io::Write for CountingSink {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0 = self.0.saturating_add(buf.len() as u64);
            Ok(buf.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    let mut sink = CountingSink(0);
    serde_json::to_writer(&mut sink, value).ok()?;
    Some(sink.0)
}

pub(crate) fn elapsed_us(started: Instant) -> u64 {
    tracedecay_runtime_core::tracedecay::saturating_duration_micros(started.elapsed())
}

fn duration_as_millis_u64(budget: Duration) -> u64 {
    tracedecay_runtime_core::tracedecay::saturating_duration_millis(budget)
}

fn bounded_identifier(value: &str) -> String {
    const MAX_IDENTIFIER_BYTES: usize = 64;
    if value.is_empty()
        || value.len() > MAX_IDENTIFIER_BYTES
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.'))
    {
        return "unknown".to_string();
    }
    value.to_string()
}

fn disposition_from_daemon_output(output: &Value) -> Option<HookDispositionTelemetry> {
    if let Some(admission) = output.get("admission") {
        return HookDispositionTelemetry::from_daemon_wire(admission);
    }
    if output.get("status").and_then(Value::as_str).is_some() {
        return HookDispositionTelemetry::from_daemon_wire(output);
    }
    None
}

fn disposition_from_daemon_error(error: &TraceDecayError) -> HookDispositionTelemetry {
    if error.is_store_reset_required()
        || matches!(
            error.project_route_typed_detail(),
            Some(tracedecay_contracts::ApplicationProblemDetailV1::ResetRequired { .. })
        )
    {
        tracing::warn!(
            "A store refused hook capture. Run `tracedecay doctor` to inspect the required reset."
        );
        return HookDispositionTelemetry::from_parts(
            HostAdmissionStatus::Degraded,
            Some(false),
            Some(STORE_RESET_REQUIRED.to_owned()),
        );
    }
    if let Some((reason_code, retryable, _)) = error.hook_runtime_context() {
        return HookDispositionTelemetry::from_hook_runtime_error(reason_code, retryable);
    }
    match error {
        TraceDecayError::Config { .. } | TraceDecayError::Io(_) => {
            HookDispositionTelemetry::daemon_unavailable()
        }
        _ => HookDispositionTelemetry::unknown("daemon_error"),
    }
}

/// Analytics `agent` key for the host that fired a hook. Cursor's desktop and
/// cloud surfaces share one key; every other host records under its own hook
/// key, which equals the [`HostIntegrationIdV1`] wire name where one exists.
pub(crate) const fn native_host_agent_key(host: NativeHostIdentityV1) -> &'static str {
    match host {
        NativeHostIdentityV1::CursorDesktop | NativeHostIdentityV1::CursorCloud => {
            HostIntegrationIdV1::Cursor.as_key()
        }
        host => host.hook_key(),
    }
}

/// Shared implementation of every `hook_invoked` recorder.
fn record_hook_invoked_named(
    runtime: &HookRuntimeV1,
    root: Option<&Path>,
    agent_key: &'static str,
    hook_name: &str,
    event_json: &str,
    parsed: &Value,
) -> HookTimingSpan {
    // Length only, never persist event content, prompts, tools, credentials, or paths here.
    record_invocation(
        runtime,
        root,
        agent_key,
        hook_name,
        payload_session_id(parsed),
        inferred_prompt_category(parsed),
        measure_host_event_payload_bytes(event_json),
    )
}

/// The session a hook payload names: a top-level session or conversation key
/// (Claude, Codex, Cursor, Kimi, Pi, OpenCode's tool hook), else the nested
/// session OpenCode's event stream (`data`) and Hermes (`route`) carry.
fn payload_session_id(parsed: &Value) -> Option<String> {
    const NESTED_SESSION_KEYS: &[&str] = &["sessionID", "session_id", "sessionId"];
    super::event_session_id(parsed)
        .or_else(|| super::text_field(parsed, &["sessionID"]))
        .or_else(|| {
            ["data", "route"].into_iter().find_map(|container| {
                super::text_field(parsed.get(container)?, NESTED_SESSION_KEYS)
            })
        })
}

fn record_invocation(
    runtime: &HookRuntimeV1,
    root: Option<&Path>,
    agent_key: &'static str,
    hook_name: &str,
    session_id: Option<String>,
    prompt_category: Option<&'static str>,
    payload_bytes: Option<u64>,
) -> HookTimingSpan {
    record_hook_analytics(
        runtime.profile.data_dir(),
        root,
        "hook_invoked",
        serde_json::json!({
            "schema_version": HOST_HOOK_TELEMETRY_SCHEMA_VERSION,
            "coverage": HostHookTelemetryCoverage::HostMeasured,
            "agent": agent_key,
            "hook_name": bounded_identifier(hook_name),
            "session_id": session_id,
            "prompt_category": prompt_category,
            "payload_bytes": payload_bytes,
        }),
    );
    HookTimingSpan::new_named(
        runtime,
        root,
        agent_key,
        hook_name,
        session_id,
        prompt_category,
        payload_bytes,
    )
}

/// Why a hook's stdin was refused before its event could be parsed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum HookStdinRefusal {
    /// Stdin exceeded [`tracedecay_framing::MAX_WIRE_MESSAGE_BYTES`].
    Oversized,
    Unreadable,
}

/// Records the `hook_invoked`/`hook_completed` pair for an invocation whose
/// stdin was refused. No payload was admitted, so the rows carry no session,
/// prompt category, or payload size, only the host, the event the subcommand
/// names, and the typed refusal.
pub(crate) fn record_hook_stdin_refused(
    runtime: &HookRuntimeV1,
    root: Option<&Path>,
    host: NativeHostIdentityV1,
    hook_name: &str,
    refusal: HookStdinRefusal,
) {
    let span = record_invocation(
        runtime,
        root,
        native_host_agent_key(host),
        hook_name,
        None,
        None,
        None,
    );
    span.note_disposition(HookDispositionTelemetry::from_parts(
        HostAdmissionStatus::Unavailable,
        Some(false),
        Some(
            match refusal {
                HookStdinRefusal::Oversized => "hook_stdin_oversized",
                HookStdinRefusal::Unreadable => "hook_stdin_unreadable",
            }
            .to_owned(),
        ),
    ));
}

/// Records `hook_invoked` for a handler that has not parsed the event itself.
pub(crate) fn record_hook_invoked(
    runtime: &HookRuntimeV1,
    root: Option<&Path>,
    agent: HostIntegrationIdV1,
    hook_name: &str,
    event_json: &str,
) -> HookTimingSpan {
    let parsed: Value = serde_json::from_str(event_json).unwrap_or(Value::Null);
    record_hook_invoked_named(
        runtime,
        root,
        agent.as_key(),
        hook_name,
        event_json,
        &parsed,
    )
}

/// [`record_hook_invoked`] for handlers that already hold the parsed event.
/// Hooks run on every agent event, so a handler that has parsed the payload
/// once must not pay for a second parse just to classify the prompt.
pub(crate) fn record_hook_invoked_parsed(
    runtime: &HookRuntimeV1,
    root: Option<&Path>,
    agent: HostIntegrationIdV1,
    hook_name: &str,
    event_json: &str,
    parsed: &Value,
) -> HookTimingSpan {
    record_hook_invoked_named(runtime, root, agent.as_key(), hook_name, event_json, parsed)
}

/// [`record_hook_invoked_parsed`] keyed by the native host that fired the hook.
pub(crate) fn record_native_hook_invoked_parsed(
    runtime: &HookRuntimeV1,
    root: Option<&Path>,
    host: NativeHostIdentityV1,
    hook_name: &str,
    event_json: &str,
    parsed: &Value,
) -> HookTimingSpan {
    record_hook_invoked_named(
        runtime,
        root,
        native_host_agent_key(host),
        hook_name,
        event_json,
        parsed,
    )
}

pub(super) fn mint_hint_id() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
    format!(
        "h-{:x}-{:x}-{:x}",
        now_unix_millis(),
        std::process::id(),
        seq
    )
}

pub(super) fn record_hint_analytics(
    profile_root: &Path,
    root: Option<&Path>,
    event: &str,
    agent: HostIntegrationIdV1,
    session_id: Option<&str>,
    hint_id: &str,
    hint: &ToolHint,
) {
    record_hook_analytics(
        profile_root,
        root,
        event,
        serde_json::json!({
            "agent": agent.as_key(),
            "session_id": session_id,
            "category": hint.category.as_key(),
            "hint_id": hint_id,
        }),
    );
}

pub(super) fn record_workspace_status_analytics(
    profile_root: &Path,
    root: Option<&Path>,
    status: HookWorkspaceStatus,
    session_id: Option<&str>,
) {
    record_hook_analytics(
        profile_root,
        root,
        "workspace_status",
        serde_json::json!({
            "agent": HostIntegrationIdV1::Codex.as_key(),
            "session_id": session_id,
            "workspace_status": status.as_key(),
        }),
    );
}

pub(super) fn record_hint_emitted(
    profile_root: &Path,
    root: Option<&Path>,
    agent: HostIntegrationIdV1,
    session_id: Option<&str>,
    hint_id: &str,
    hint: &ToolHint,
) {
    let event = if session_id.is_none() {
        "missing_session"
    } else {
        "hint_emitted"
    };
    record_hint_analytics(profile_root, root, event, agent, session_id, hint_id, hint);
}

fn inferred_prompt_category(parsed: &Value) -> Option<&'static str> {
    let text = prompt_like_text(parsed)
        .unwrap_or_default()
        .to_ascii_lowercase();
    if text.is_empty() {
        return None;
    }
    if claude::is_code_research_prompt(&text) {
        Some("code_research")
    } else if text.contains("test") || text.contains("failing") || text.contains("ci") {
        Some("test_or_ci")
    } else if text.contains("dashboard") || text.contains("ui") || text.contains("frontend") {
        Some("dashboard_or_ui")
    } else if text.contains("bug") || text.contains("fix") || text.contains("error") {
        Some("debug_or_fix")
    } else {
        Some("general")
    }
}

pub(super) fn record_hook_analytics(
    profile_root: &Path,
    root: Option<&Path>,
    event: &str,
    mut fields: serde_json::Value,
) {
    if !profile_root.is_dir() {
        return;
    }
    // Hooks run outside the daemon's lifetime lease. Resolve the destination
    // under our own lease so offline maintenance cannot race an append.
    let _lease = match try_acquire_shared_for_profile(profile_root, "hook analytics") {
        Ok(SharedLeaseAttempt::Acquired(lease)) => lease,
        Ok(SharedLeaseAttempt::Busy) => {
            tracing::debug!(event = "hook_analytics_maintenance_busy");
            return;
        }
        Err(error) => {
            tracing::warn!(event = "hook_analytics_lease_failed", %error);
            return;
        }
    };
    let Some(path) = hook_analytics_path(profile_root, root) else {
        return;
    };
    let Some(fields) = fields.as_object_mut() else {
        return;
    };
    fields.insert(
        "event".to_string(),
        serde_json::Value::String(event.to_string()),
    );
    fields.insert(
        "ts_unix_ms".to_string(),
        serde_json::Value::Number(serde_json::Number::from(now_unix_millis())),
    );
    let Ok(line) = serde_json::to_string(&fields) else {
        return;
    };
    append_private_jsonl(&path, &line);
}

/// Chooses the analytics file for a hook invocation.
///
/// A hook fires in whatever directory the agent happens to be in, so it must
/// not be the thing that decides a directory is a project. When no authority
/// already names this checkout, analytics go to the profile-wide file rather
/// than to a store shard minted from the path, writing here used to create
/// `projects/proj_<path hash>/` for directories that never became projects, and
/// those shards then outnumbered the real stores.
///
/// The profile-wide fallback is observer-only: if the operator has no
/// `TraceDecay` profile yet, skip the write instead of creating
/// `$HOME/.tracedecay` from a fail-open hook.
fn hook_analytics_path(profile_root: &Path, root: Option<&Path>) -> Option<PathBuf> {
    let enrolled_data_root = root
        .and_then(|root| super::store_layout::enrolled_layout(profile_root, root))
        // A shared Git marker can name a project owned by another profile.
        // Appending a log must never create its shard in this one.
        .filter(|layout| layout.data_root.is_dir())
        .map(|layout| layout.data_root);
    match enrolled_data_root {
        Some(data_root) => Some(data_root.join(HOOK_ANALYTICS_FILENAME)),
        None => profile_root
            .is_dir()
            .then(|| profile_root.join(HOOK_ANALYTICS_FILENAME)),
    }
}

fn append_private_jsonl(path: &Path, line: &str) {
    let _ = tracedecay_runtime_core::storage::PrivateStoreIo::append_line(path, line);
}

fn now_unix_millis() -> u64 {
    tracedecay_runtime_core::tracedecay::unix_millis()
}

mod readiness;

pub use readiness::{
    HookCompletedReadinessDistributions, aggregate_hook_completed_readiness,
    install_hook_readiness_projection,
};
#[cfg(test)]
use readiness::{
    LATENCY_BUCKET_UPPER_US, MAX_DISPOSITION_SERIES, MAX_READINESS_INPUT_ROWS, MetricAvailability,
    READINESS_HOST_BUCKETS,
};

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests;
