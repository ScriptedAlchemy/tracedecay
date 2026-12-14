#[cfg(unix)]
use std::os::unix::fs::FileTypeExt;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

#[cfg(unix)]
use tracedecay_daemon_identity::authority::{canonical_identity_path, current_record};
#[cfg(unix)]
use tracedecay_daemon_protocol::DaemonEndpoint;
use tracedecay_domain::errors::{Result, TraceDecayError};
use tracedecay_runtime_core::config::ProfileRoot;

use super::probe::{DaemonProtocolState, DaemonSocketState};
use super::{DaemonServiceState, restored_service_matches};

// The reported cold boot took about seven minutes. Only the same witnessed
// pre-bind incarnation gets this allowance, measured from the original wait.
const STARTUP_LIMIT: Duration = Duration::from_mins(10);

pub(super) struct ReadinessObservation {
    pub(super) service: DaemonServiceState,
    pub(super) socket_path: PathBuf,
    pub(super) socket: DaemonSocketState,
    pub(super) protocol: DaemonProtocolState,
    pub(super) startup: Option<StartupProcess>,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) struct StartupProcess {
    pub(super) pid: u32,
    pub(super) epoch: u64,
    pub(super) run_id: String,
}

/// The supervisor must corroborate this candidate with its owned running job.
#[cfg(unix)]
pub(super) fn startup_authority(
    profile: &ProfileRoot,
    socket_path: &Path,
    expected_version: &str,
) -> Option<StartupProcess> {
    let bound = match socket_path.symlink_metadata() {
        Ok(metadata) if metadata.file_type().is_socket() => true,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
        _ => return None,
    };
    let record = current_record(profile.data_dir()).ok()??;
    let DaemonEndpoint::Unix(endpoint) = record.endpoint else {
        return None;
    };
    if record.version != expected_version
        || (!bound && record.http_application_endpoint.is_some())
        || canonical_identity_path(profile.data_dir()).ok()? != record.profile_root
        || canonical_identity_path(socket_path).ok()? != endpoint
    {
        return None;
    }
    Some(StartupProcess {
        pid: record.pid,
        epoch: record.epoch,
        run_id: record.process_run_id,
    })
}

#[cfg(not(unix))]
pub(super) fn startup_authority(
    _profile: &ProfileRoot,
    _socket_path: &Path,
    _expected_version: &str,
) -> Option<StartupProcess> {
    None
}

pub(super) fn wait_for_readiness(
    expected: DaemonServiceState,
    ordinary_timeout: Duration,
    log_hint: &str,
    mut observe: impl FnMut(Instant) -> Result<ReadinessObservation>,
    now: impl Fn() -> Instant,
    mut sleep: impl FnMut(Duration),
) -> Result<()> {
    const POLL_INTERVAL: Duration = Duration::from_millis(500);
    const PROGRESS_INTERVAL: Duration = Duration::from_secs(20);

    let started = now();
    let ordinary_deadline = started + ordinary_timeout;
    let startup_deadline = started + STARTUP_LIMIT;
    let mut deadline = ordinary_deadline;
    let mut last_progress = started;
    let mut process = None;
    loop {
        let ReadinessObservation {
            service,
            socket_path,
            socket,
            protocol,
            startup,
        } = observe(deadline)?;
        let polled = now();
        if polled <= deadline && restored_service_matches(expected, service, socket, &protocol) {
            return Ok(());
        }
        // Only a missing socket can establish the startup allowance. If the
        // same process binds after the ordinary wait expired, let initialize
        // finish inside the original startup budget. Never restart that clock.
        let late_bind = deadline > ordinary_deadline
            && polled >= ordinary_deadline
            && socket == DaemonSocketState::Connectable
            && matches!(protocol, DaemonProtocolState::Unresponsive(_));
        let pid = startup
            .filter(|_| service == expected && (socket == DaemonSocketState::Missing || late_bind))
            .and_then(|candidate| {
                let pid = candidate.pid;
                if process.is_none() && polled < ordinary_deadline {
                    process = Some(candidate);
                    return Some(pid);
                }
                (process.as_ref() == Some(&candidate)).then_some(pid)
            });
        deadline = if pid.is_some() {
            startup_deadline.max(ordinary_deadline)
        } else {
            ordinary_deadline
        };
        let elapsed = polled.duration_since(started).as_secs();
        let detail = || match pid {
            Some(pid) if late_bind => format!(
                "service {service:?} bound its socket (pid {pid}), socket {socket}, protocol {protocol}"
            ),
            Some(pid) => format!("service {service:?} is starting before socket bind (pid {pid})"),
            None => format!("service {service:?}, socket {socket}, protocol {protocol}"),
        };
        let remaining = deadline.saturating_duration_since(polled);
        if remaining > Duration::ZERO && polled.duration_since(last_progress) >= PROGRESS_INTERVAL {
            eprintln!(
                "Waiting for the daemon to reach {expected:?} after {elapsed}s ({}). Startup logs: {log_hint}",
                detail(),
            );
            last_progress = polled;
        }
        if remaining > Duration::ZERO {
            sleep(POLL_INTERVAL.min(remaining));
        }
        let current = now();
        if current >= deadline {
            let elapsed = current.duration_since(started).as_secs();
            return Err(TraceDecayError::Config {
                message: format!(
                    "TraceDecay daemon did not return to {expected:?} after {elapsed}s: {}, socket '{}'. Startup logs: {log_hint}",
                    detail(),
                    socket_path.display(),
                ),
            });
        }
    }
}
