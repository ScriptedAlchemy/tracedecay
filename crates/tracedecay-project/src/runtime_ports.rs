//! Runtime-port wiring for the capabilities the extracted crates invert.
//!
//! The automation host-I/O bundle and the daemon client are
//! process-global `OnceLock` slots that must be filled before any transcript
//! ingest, host installer, or branch lock runs. [`register_runtime_ports`] is
//! the complete, idempotent wiring call that fills them. Every underlying
//! `register` is `OnceLock::set`, so repeated calls are safe and the first
//! registration wins.
//!
//! The hook runtime handle ([`HookRuntimeV1`]) is composed here from this
//! crate's adapters plus the one capability this crate cannot build: the
//! daemon client ([`DaemonClientPortsV1`], the tool invoker and the hook
//! event notifier that talk to the daemon over its socket). The composition
//! root owns that client and hands it to [`register_runtime_ports`]; a root
//! that wants an explicit handle for a hook entry point builds it with
//! [`hook_runtime_with`] and never touches the slot. Project open reads the
//! registered client through [`hook_runtime`], which is a typed refusal in a
//! process whose composition root never registered.

use std::future::Future;
use std::path::Path;

use std::pin::Pin;
use std::sync::OnceLock;
use tracedecay_runtime_core::config::ProfileRoot;

use serde_json::Value;

use tracedecay_agent_hosts::ports::hook_runtime::{
    DaemonToolInvoker, HookEventNotifier, HookRuntimeV1,
};
use tracedecay_domain::errors::{Result, TraceDecayError};

/// The daemon-client half of the hook runtime handle: the two adapters that
/// need a daemon connection, handshake, and wire preamble, which only the
/// composition root composes.
#[derive(Clone, Copy)]
pub struct DaemonClientPortsV1 {
    pub daemon_tool: DaemonToolInvoker,
    pub event_notifier: HookEventNotifier,
}

static DAEMON_CLIENT_PORTS: OnceLock<DaemonClientPortsV1> = OnceLock::new();

/// Installs every runtime port. Idempotent; first call wins.
///
/// Call this as early as possible in a process: the slots below are read by
/// transcript ingest, agent-host installers, hooks, branch locking, and
/// project open, all of which fail closed when nothing registered.
#[tracing::instrument(name = "runtime_ports.register", level = "trace", skip_all)]
pub fn register_runtime_ports(daemon_client: DaemonClientPortsV1) -> Result<()> {
    register_agent_host_ports();
    // First registration wins, like every slot below.
    let _ = DAEMON_CLIENT_PORTS.set(daemon_client);
    Ok(())
}

/// Typed refusal for a process that reaches project open before its
/// composition root registered the runtime ports.
pub(crate) fn require_runtime_ports() -> Result<DaemonClientPortsV1> {
    DAEMON_CLIENT_PORTS
        .get()
        .copied()
        .ok_or_else(|| TraceDecayError::Config {
            message: "runtime ports are not registered: the composition root must call \
                      register_runtime_ports before a project opens"
                .to_owned(),
        })
}

// tracedecay_agent_hosts::ports

fn register_agent_host_ports() {
    use tracedecay_automation_runtime::ports as automation_ports;

    automation_ports::codex_app_server::register(run_codex_app_server_prompt);
}

/// The hook runtime handle for the registered daemon client, or a typed
/// refusal when no composition root registered one.
///
/// Project open publishes hook bindings through this handle. Hook entry
/// points hold an explicit handle from [`hook_runtime_with`] instead.
pub fn hook_runtime(profile: ProfileRoot) -> Result<HookRuntimeV1> {
    Ok(hook_runtime_with(profile, require_runtime_ports()?))
}

/// The hook runtime handle: every capability a hook path needs, as one `Copy`
/// value of this crate's adapters plus the supplied daemon client.
///
/// Built wherever a hook entry point starts rather than stored: the struct is
/// plain function pointers, so constructing it is free and there is no slot
/// for a second composition to lose. Two former slots are absent by design:
/// the memory-injection gate and the Cursor ingest ceiling were agent-hosts'
/// own function and constant round-tripped through the root, and their
/// readers now call them directly.
#[must_use]
pub fn hook_runtime_with(
    profile: ProfileRoot,
    daemon_client: DaemonClientPortsV1,
) -> HookRuntimeV1 {
    HookRuntimeV1 {
        profile,
        daemon_tool: daemon_client.daemon_tool,
        project_root_resolver: resolve_project_root_with_identity,
        scope_resolver: resolve_hook_scope,
        event_notifier: daemon_client.event_notifier,
        timing_gate: hook_timings_enabled,
        project_initialization_gate: crate::project::TraceDecay::is_initialized_in_profile,
    }
}

/// The daemon client a test process registers in place of a composition
/// root: the daemon tool answers a typed unavailable state and the event
/// notifier delivers nothing, because no daemon socket exists behind it.
///
/// Invariant: a test process only ever registers this fixture client or the
/// root's real one, and project open reads the handle solely to publish hook
/// bindings, which consults the scope resolver alone.
#[cfg(any(test, feature = "test-helpers"))]
#[must_use]
pub fn fixture_daemon_client_ports() -> DaemonClientPortsV1 {
    DaemonClientPortsV1 {
        daemon_tool: fixture_daemon_tool,
        event_notifier: fixture_notify_hook_event,
    }
}

#[cfg(any(test, feature = "test-helpers"))]
fn fixture_daemon_tool<'a>(
    _profile: &'a ProfileRoot,
    _project_root: Option<&'a Path>,
    tool_name: &'a str,
    _arguments: Value,
    _require_project_identity: bool,
) -> Pin<Box<dyn Future<Output = Result<Value>> + Send + 'a>> {
    Box::pin(async move {
        Err(TraceDecayError::Config {
            message: format!(
                "fixture daemon client: daemon tool '{tool_name}' has no daemon behind it"
            ),
        })
    })
}

#[cfg(any(test, feature = "test-helpers"))]
fn fixture_notify_hook_event<'a>(
    _profile: &'a ProfileRoot,
    _project_root: &'a Path,
    _event: tracedecay_hooks::DaemonHookEvent,
) -> Pin<Box<dyn Future<Output = tracedecay_hooks::HookEventNotifyOutcomeV1> + Send + 'a>> {
    Box::pin(async { tracedecay_hooks::HookEventNotifyOutcomeV1::Unavailable })
}

#[tracing::instrument(name = "runtime_ports.codex_app_server", level = "trace", skip_all)]
fn run_codex_app_server_prompt(
    prompt: &str,
    config: &tracedecay_automation_runtime::ports::codex_app_server::SummaryConfig,
    thread_source: &str,
    response_schema: Option<&Value>,
) -> std::result::Result<
    tracedecay_automation_runtime::ports::codex_app_server::Summary,
    tracedecay_automation_runtime::automation::backend::AgentTaskError,
> {
    let config =
        tracedecay_sessions::runtime::hosts::codex_app_server::CodexAppServerSummaryConfig {
            codex_bin: config.codex_bin.to_string_lossy().into_owned(),
            model: config.model.clone(),
            timeout: config.timeout,
        };
    let result = if let Some(response_schema) = response_schema {
        tracedecay_sessions::runtime::hosts::codex_app_server::run_prompt_with_codex_app_server_response_schema(
            prompt,
            &config,
            thread_source,
            response_schema,
        )
    } else {
        tracedecay_sessions::runtime::hosts::codex_app_server::run_prompt_with_codex_app_server(
            prompt,
            &config,
            thread_source,
        )
    };
    result
        .map(
            |summary| tracedecay_automation_runtime::ports::codex_app_server::Summary {
                text: summary.text,
                model: summary.model,
            },
        )
        .map_err(|error| {
            tracedecay_automation_runtime::automation::backend::AgentTaskError::new(
                error.class,
                error.message,
            )
        })
}

fn resolve_project_root_with_identity<'a>(
    profile: &'a ProfileRoot,
    start: &'a Path,
) -> Pin<Box<dyn Future<Output = Option<std::path::PathBuf>> + Send + 'a>> {
    crate::config::discover_project_root_with_identity(profile, start)
}

#[tracing::instrument(name = "runtime_ports.resolve_hook_scope", level = "trace", skip_all)]
fn resolve_hook_scope(
    project_root: &Path,
    project_id: &tracedecay_domain::ProjectId,
) -> std::result::Result<tracedecay_contracts::ResolvedScope, String> {
    // Hook binding locators depend only on structural identity. Resolving HEAD
    // opens a repository on every callback and cannot change either locator.
    let repository_id = tracedecay_runtime_core::scope_identity::repository_id_for(project_root)
        .map_err(|error| error.to_string())?;
    let worktree_id = tracedecay_runtime_core::scope_identity::worktree_id_for(project_root)
        .map_err(|error| error.to_string())?;
    tracedecay_contracts::ResolvedScope::new(project_id.clone(), repository_id, worktree_id, None)
        .map_err(|error| error.to_string())
}

fn hook_timings_enabled(profile: &ProfileRoot, project_root: &Path) -> Option<bool> {
    crate::config::cached_runtime_configuration(profile.data_dir(), project_root)
        .ok()
        .map(|configuration| configuration.config().telemetry.timings)
}

#[cfg(test)]
mod tests {
    use std::process::Command;

    use super::*;

    #[test]
    fn hook_scope_preserves_binding_identity_across_head_changes() {
        let checkout = tempfile::tempdir().unwrap();
        let root = checkout.path().canonicalize().unwrap();
        let project = tracedecay_domain::ProjectId::new("project.hook-scope").unwrap();
        let git = |args: &[&str]| {
            assert!(
                Command::new("git")
                    .args(args)
                    .current_dir(&root)
                    .status()
                    .unwrap()
                    .success()
            );
        };
        git(&["init", "-q"]);
        let mut previous = None;
        for branch in ["refs/heads/first", "refs/heads/second"] {
            git(&["symbolic-ref", "HEAD", branch]);
            let hook = resolve_hook_scope(&root, &project).unwrap();
            let indexed =
                tracedecay_code_index_runtime::resolved_scope_for_project(&root, &project).unwrap();
            assert_eq!(indexed.reference.as_ref().unwrap().as_str(), branch);
            assert_eq!(hook.repository_id, indexed.repository_id);
            let locators = tracedecay_agent_hosts::hooks::hook_scope_locators(&hook);
            assert_eq!(
                locators,
                tracedecay_agent_hosts::hooks::hook_scope_locators(&indexed)
            );
            if let Some(previous) = previous {
                assert_eq!(locators, previous);
            }
            previous = Some(locators);
        }
        let other = tempfile::tempdir().unwrap();
        let other_scope = resolve_hook_scope(other.path(), &project).unwrap();
        assert_ne!(
            resolve_hook_scope(&root, &project).unwrap().worktree_id,
            other_scope.worktree_id
        );
        assert!(resolve_hook_scope(&root.join("missing"), &project).is_err());
    }

    /// Registration is process-global and every slot is a `OnceLock`, so the
    /// whole suite shares one installation. Doing it once here keeps the
    /// assertions below independent of test order.
    fn registered() {
        static ONCE: std::sync::Once = std::sync::Once::new();
        ONCE.call_once(|| {
            register_runtime_ports(fixture_daemon_client_ports())
                .expect("runtime port registration");
        });
    }

    /// The hook runtime is one explicit handle of adapters, so this is the
    /// single check that every hook capability this crate composes answers
    /// through it (here: the registered-identity gates for an unregistered
    /// checkout) instead of through a slot that may be empty.
    #[tokio::test]
    async fn the_hook_runtime_handle_answers_through_project_adapters() {
        registered();
        let profile_home = tempfile::tempdir().expect("profile home");
        let profile = ProfileRoot::under_home(profile_home.path());
        let runtime = hook_runtime(profile.clone()).expect("registered daemon client");
        let unregistered = tempfile::tempdir().expect("tempdir");
        let checkout = unregistered.path();

        assert!(!(runtime.project_initialization_gate)(&profile, checkout));
        assert!(
            (runtime.project_root_resolver)(&profile, checkout)
                .await
                .is_none()
        );
        assert!(
            (runtime.timing_gate)(&profile, checkout).is_none(),
            "an unregistered checkout has no published telemetry override"
        );
    }
}
