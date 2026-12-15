#[cfg(unix)]
use std::io::Write;
use std::path::PathBuf;
#[cfg(any(target_os = "linux", target_os = "macos"))]
use std::sync::Arc;

#[cfg(unix)]
use std::io::BufRead;
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
#[cfg(unix)]
use std::os::unix::net::UnixListener;
#[cfg(any(target_os = "linux", target_os = "macos"))]
use std::sync::atomic::{AtomicUsize, Ordering};
use tempfile::TempDir;

use super::runner::ServiceRunner;
use super::{
    DaemonServiceMemoryLimitsV1, DaemonServiceSpec, DaemonServiceState, QuiescedDaemonLifecycle,
    RestoreSettlement,
};
use tracedecay_daemon_protocol::SOCKET_ENV;
use tracedecay_runtime_core::config::ProfileRoot;
#[cfg(unix)]
use tracedecay_runtime_core::config::USER_DATA_DIR_ENV;
use tracedecay_runtime_core::lifecycle_lease::acquire_exclusive_for_profile;
#[cfg(unix)]
use tracedecay_runtime_core::test_executable::write_executable_script;

pub(super) const TEST_BUILD_VERSION: &str = "0.1.0-test+service-probe";

#[test]
fn launchd_profiles_have_distinct_labels_and_plists() {
    let root = TempDir::new().unwrap();
    let home = root.path().join("home");
    let default = ProfileRoot::under_home(&home);
    let first = ProfileRoot::new(root.path().join("first")).with_home(&home);
    let second = ProfileRoot::new(root.path().join("second")).with_home(&home);
    assert_eq!(
        super::unit_file::launchd_label(&default),
        "com.tracedecay.daemon"
    );
    assert_ne!(
        super::unit_file::launchd_label(&first),
        super::unit_file::launchd_label(&second)
    );
    assert_ne!(
        super::unit_file::launchd_user_service_path(&first).unwrap(),
        super::unit_file::launchd_user_service_path(&second).unwrap()
    );
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn launchd_foreground_socket_does_not_imply_a_managed_service() {
    let root = TempDir::new().unwrap();
    let profile = ProfileRoot::under_home(root.path().join("home"));
    let bin = root.path().join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    let id = fake_service_program(&bin, "id", "#!/bin/sh\necho 501\n");
    let launchctl = fake_service_program(
        &bin,
        "launchctl",
        "#!/bin/sh\necho 'Could not find service' >&2\nexit 113\n",
    );
    let runner = ServiceRunner::launchd(&launchctl, &id, &profile).unwrap();
    let socket = root.path().join("foreground.sock");
    let _listener = UnixListener::bind(&socket).unwrap();
    assert_eq!(runner.service_state().unwrap(), DaemonServiceState::Missing);
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn launchd_service_activity_comes_from_the_owned_job() {
    let root = TempDir::new().unwrap();
    let profile = ProfileRoot::under_home(root.path().join("home"));
    let bin = root.path().join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    let id = fake_service_program(&bin, "id", "#!/bin/sh\necho 501\n");
    let plist = super::unit_file::launchd_user_service_path(&profile).unwrap();
    let launchctl = fake_service_program(
        &bin,
        "launchctl",
        &format!(
            "#!/bin/sh\nif [ \"$1\" = print ]; then\n  echo 'path = {}'\n  echo 'state = waiting'\nfi\n",
            plist.display()
        ),
    );
    let runner = ServiceRunner::launchd(&launchctl, &id, &profile).unwrap();
    let socket = root.path().join("foreground.sock");
    let _listener = UnixListener::bind(&socket).unwrap();
    assert_eq!(
        runner.service_state().unwrap(),
        DaemonServiceState::StoppedEnabled
    );
    write_executable_script(
        &launchctl,
        format!(
            "#!/bin/sh
if [ \"$1\" = print ]; then
cat <<'JOB'
gui/501/com.tracedecay.daemon = {{
\tpath = {}
\tstate = running
\tresource coalition = {{
\t\tstate = active
\t}}
\tjetsam coalition = {{
\t\tstate = active
\t}}
}}
JOB
fi
",
            plist.display()
        ),
    )
    .unwrap();
    assert_eq!(
        runner.service_state().unwrap(),
        DaemonServiceState::RunningEnabled
    );
    write_executable_script(
        &launchctl,
        format!("#!/bin/sh\nif [ \"$1\" = print ]; then\n  echo 'path = {}'\n  echo 'state = running'\nelse\n  echo 'permission denied' >&2\n  exit 1\nfi\n", plist.display()),
    ).unwrap();
    assert!(
        runner
            .service_state()
            .unwrap_err()
            .to_string()
            .contains("permission denied")
    );
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn launchd_owned_job_requires_a_recognized_activity_state() {
    let root = TempDir::new().unwrap();
    let profile = ProfileRoot::under_home(root.path().join("home"));
    let bin = root.path().join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    let id = fake_service_program(&bin, "id", "#!/bin/sh\necho 501\n");
    let launchctl = fake_service_program(&bin, "launchctl", "#!/bin/sh\nexit 0\n");
    let plist = super::unit_file::launchd_user_service_path(&profile).unwrap();
    let runner = ServiceRunner::launchd(&launchctl, &id, &profile).unwrap();

    for state in [
        "",
        "state = ",
        "state = unfamiliar",
        "state = running\nstate = waiting",
        "\tresource coalition = {\n\t\tstate = running\n\t}",
        "\tstate = unfamiliar\n\tresource coalition = {\n\t\tstate = running\n\t}",
    ] {
        write_executable_script(
            &launchctl,
            format!(
                "#!/bin/sh\nif [ \"$1\" = print ]; then\n  echo 'path = {}'\n  echo '{state}'\nfi\n",
                plist.display()
            ),
        )
        .unwrap();
        assert!(
            matches!(
                runner.observe_service_state(),
                Err(super::runner::ServiceStateError::Failed(
                    tracedecay_domain::errors::TraceDecayError::Config { message }
                )) if message.contains("service state")
            ),
            "unrecognized activity must fail: {state:?}"
        );
    }

    write_executable_script(
        &launchctl,
        format!(
            "#!/bin/sh\nif [ \"$1\" = print ]; then\n  echo 'path = {}'\n  echo 'state = not running'\nfi\n",
            plist.display()
        ),
    )
    .unwrap();
    assert_eq!(
        runner.service_state().unwrap(),
        DaemonServiceState::StoppedEnabled
    );
}

/// Native `launchctl print gui/<uid>/<label>` shape: one-tab job fields and
/// nested coalitions that carry their own `state =` at two tabs.
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn launchctl_print_job(plist: &std::path::Path, state: &str) -> String {
    format!(
        "gui/501/com.tracedecay.daemon = {{
	active count = 1
	path = {plist}
	type = LaunchAgent
	state = {state}

	program = /usr/local/bin/tracedecay
	arguments = {{
		0 = /usr/local/bin/tracedecay
		1 = daemon
		2 = run
	}}

	pid = 4242
	immediate reason = speculative
	last exit code = (never exited)

	resource coalition = {{
		ID = 1234
		type = resource
		state = active
	}}

	jetsam coalition = {{
		ID = 5678
		type = jetsam
		state = active
	}}
}}
",
        plist = plist.display()
    )
}

/// launchd is bringing the owned job up but has not exec'd the daemon yet.
/// Observation reports it running so readiness waits keep polling, and the
/// startup state never bypasses exact plist ownership.
#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn launchd_starting_job_is_pending_owned_activity() {
    let root = TempDir::new().unwrap();
    let profile = ProfileRoot::under_home(root.path().join("home"));
    let bin = root.path().join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    let id = fake_service_program(&bin, "id", "#!/bin/sh\necho 501\n");
    let launchctl = fake_service_program(&bin, "launchctl", "#!/bin/sh\nexit 0\n");
    let plist = super::unit_file::launchd_user_service_path(&profile).unwrap();
    let runner = ServiceRunner::launchd(&launchctl, &id, &profile).unwrap();
    let write_print = |loaded: &std::path::Path, state: &str, disabled: bool| {
        write_executable_script(
            &launchctl,
            format!(
                "#!/bin/sh\nif [ \"$1\" = print ]; then\ncat <<'JOB'\n{}JOB\nelif [ \"$1\" = print-disabled ]; then\n  echo '\"com.tracedecay.daemon\" => {disabled}'\nfi\n",
                launchctl_print_job(loaded, state)
            ),
        )
        .unwrap();
    };

    for state in ["xpcproxy", "spawn scheduled"] {
        for (disabled, expected) in [
            (false, DaemonServiceState::RunningEnabled),
            (true, DaemonServiceState::RunningDisabled),
        ] {
            write_print(&plist, state, disabled);
            assert_eq!(
                runner.service_state().unwrap(),
                expected,
                "owned job state {state:?}, disabled {disabled}"
            );
        }
        write_print(std::path::Path::new("/foreign/daemon.plist"), state, false);
        assert!(
            matches!(
                runner.service_state(),
                Err(tracedecay_domain::errors::TraceDecayError::ServiceUnitNotOwned { .. })
            ),
            "{state:?} must not bypass exact plist ownership"
        );
    }
}

#[cfg(windows)]
#[test]
fn launchd_stop_refuses_a_foreign_loaded_plist_before_mutating_it() {
    let root = tempfile::Builder::new()
        .prefix("launchd ownership ")
        .tempdir()
        .unwrap();
    let profile = ProfileRoot::under_home(root.path().join("isolated home"));
    let foreign = root
        .path()
        .join("operator home/Library/LaunchAgents/com.tracedecay.daemon.plist");
    let log = root.path().join("commands.log");
    let launchctl = root.path().join("launchctl.cmd");
    let id = root.path().join("id.cmd");
    std::fs::write(
        &launchctl,
        format!(
            "@echo off\r\necho %*>>\"{}\"\r\necho path = {}\r\nexit /b 0\r\n",
            log.display(),
            foreign.display()
        ),
    )
    .unwrap();
    std::fs::write(&id, "@echo off\r\necho 501\r\n").unwrap();
    let runner = ServiceRunner::launchd(&launchctl, &id, &profile).unwrap();
    let error = runner.stop(TEST_BUILD_VERSION).unwrap_err();
    assert!(
        matches!(
            error,
            tracedecay_domain::TraceDecayError::ServiceUnitNotOwned { .. }
        ),
        "{error:?}"
    );
    assert_eq!(
        std::fs::read_to_string(log).unwrap().trim(),
        "print gui/501/com.tracedecay.daemon"
    );
}

#[cfg(target_os = "linux")]
fn refresh_in_quiesced_window(
    runner: ServiceRunner,
    spec: &DaemonServiceSpec,
) -> tracedecay_domain::errors::Result<Option<super::DaemonServiceRefreshResult>> {
    let mut guard = QuiescedDaemonLifecycle::acquire_with_runner_and_timeout(
        &spec.profile,
        "daemon service refresh",
        TEST_BUILD_VERSION,
        runner,
        super::QUIESCED_LEASE_RELEASE_TIMEOUT,
    )?;
    let refreshed = super::verify_installed_service_quiesced_under_lease_with_runner(
        &guard.profile,
        &guard.runner,
    )
    .and_then(|stopped_state| {
        super::refresh_installed_service_with_state_and_runner(
            &guard.runner,
            spec,
            stopped_state,
            TEST_BUILD_VERSION,
        )
    });
    let restored = guard.restore();
    super::combine_operation_and_restore("daemon service refresh", refreshed, restored)
}

/// The profile a service fixture under `dir` runs for: the default profile
/// of home `dir/home`, so its unit is `tracedecay.service`, with XDG config
/// home `dir/config`.
#[cfg(unix)]
fn fixture_profile(dir: &std::path::Path) -> ProfileRoot {
    ProfileRoot::under_home(dir.join("home")).with_xdg_config_home(dir.join("config"))
}

/// A fake `systemctl` script running `$body`, fronted by a user manager whose
/// unit search path is the fixture's `config/systemd/user` beside the fake
/// `bin/`: like systemd, it answers `show --property=FragmentPath` with the
/// unit file it finds there, and with nothing for a unit it cannot find.
#[cfg(target_os = "linux")]
macro_rules! fake_systemctl {
    ($body:literal) => {
        concat!(
            "#!/bin/sh\n[ \"$2\" = show ] && { unit=\"${0%/bin/systemctl}/config/systemd/user/$5\"; [ -e \"$unit\" ] && printf '%s\\n' \"$unit\"; exit 0; }\n",
            $body
        )
    };
}
#[cfg(target_os = "linux")]
pub(super) use fake_systemctl;

/// A profile whose existing data directory is `data_dir`, so its default
/// daemon socket is `data_dir/daemon.sock`.
#[cfg(unix)]
fn profile_with_data_dir(data_dir: &std::path::Path) -> ProfileRoot {
    std::fs::create_dir_all(data_dir).expect("profile data dir");
    ProfileRoot::new(data_dir)
}

/// Leaves a socket file at `path` that nothing listens on. The socket is
/// bound but never put into the listening state: a listener that is bound and
/// then dropped stays connectable while a sibling test's forked child still
/// holds the inherited descriptor, which makes a stale-socket fixture
/// intermittently live.
#[cfg(unix)]
fn bind_stale_socket(path: &std::path::Path) {
    let socket = socket2::Socket::new(socket2::Domain::UNIX, socket2::Type::STREAM, None)
        .expect("stale socket");
    socket
        .bind(&socket2::SockAddr::unix(path).expect("stale socket address"))
        .expect("bind stale socket");
}

/// A fake program script whose `$NAME` references are baked to fixture
/// paths, so the program reads nothing from the test process environment.
#[cfg(target_os = "linux")]
pub(super) fn bake_script_paths(script: &str, paths: &[(&str, &std::path::Path)]) -> String {
    paths
        .iter()
        .fold(script.to_owned(), |script, (name, path)| {
            script.replace(&format!("${name}"), &path.display().to_string())
        })
}

#[cfg(target_os = "linux")]
pub(super) fn systemctl_log_contains_sequence(log: &str, expected: &[&str]) -> bool {
    let mut lines = log.lines();
    for command in expected {
        loop {
            match lines.next() {
                Some(line) if line == *command => break,
                Some(_) => {}
                None => return false,
            }
        }
    }
    true
}

struct CurrentDirGuard {
    previous: PathBuf,
}

impl CurrentDirGuard {
    fn set(path: impl AsRef<std::path::Path>) -> Self {
        let previous = std::env::current_dir().expect("current dir");
        std::env::set_current_dir(path).expect("set current dir");
        Self { previous }
    }
}

impl Drop for CurrentDirGuard {
    fn drop(&mut self) {
        std::env::set_current_dir(&self.previous).expect("restore current dir");
    }
}

#[test]
fn executable_replacement_honors_platform_lease_and_reacquires_shared_before_restore() {
    let profile = TempDir::new().expect("profile");
    let mut guard = QuiescedDaemonLifecycle {
        profile: ProfileRoot::new(profile.path()),
        previous_state: DaemonServiceState::RunningEnabled,
        lifecycle_lease: Some(acquire_exclusive_for_profile(profile.path(), "update").unwrap()),
        expected_version: TEST_BUILD_VERSION.to_owned(),
        runner: ServiceRunner::WindowsTask {
            profile: ProfileRoot::new(profile.path()),
        },
        settlement: RestoreSettlement::Complete,
    };

    guard.release_lease_for_executable_replacement();
    let post_update = acquire_exclusive_for_profile(profile.path(), "post-update");
    #[cfg(windows)]
    drop(post_update.expect("Windows releases the exclusive lease before replacement"));
    #[cfg(not(windows))]
    {
        let Err(error) = post_update else {
            panic!("the post-update lease stays held across the handoff");
        };
        assert_eq!(
            error.to_string(),
            "config error: cannot start post-update: update is already active; retry after it finishes"
        );
        drop(guard.lifecycle_lease.take());
        drop(
            acquire_exclusive_for_profile(profile.path(), "post-update")
                .expect("dropping the handed-off lease releases the profile"),
        );
    }

    guard
        .downgrade_to_shared_with(|| {
            tracedecay_runtime_core::lifecycle_lease::acquire_shared_for_profile(
                profile.path(),
                "replacement restore regression",
            )
        })
        .expect("reacquire shared restore lease");

    assert!(
        guard
            .lifecycle_lease
            .as_ref()
            .is_some_and(|lease| !lease.is_exclusive())
    );
}

// The tracing capture only backs the systemd fallback-restore tests below.
#[cfg(target_os = "linux")]
const FALLBACK_RESTORE_FAILED: &str = "quiesced daemon lifecycle fallback restore failed";

/// A quiesced `RunningEnabled` daemon whose systemd `start` always fails, so
/// every restore attempt fails after `daemon-reload` and `enable`. The
/// systemctl log counts restore attempts.
#[cfg(target_os = "linux")]
struct FailingRestoreFixture {
    _dir: TempDir,
    runner: ServiceRunner,
    profile: ProfileRoot,
    log: PathBuf,
}

#[cfg(target_os = "linux")]
impl FailingRestoreFixture {
    fn new() -> Self {
        let dir = TempDir::new().expect("temp dir");
        let config_home = dir.path().join("config");
        let fake_bin = dir.path().join("bin");
        let home = dir.path().join("home");
        std::fs::create_dir_all(&fake_bin).expect("fake bin dir");
        std::fs::create_dir_all(&home).expect("home dir");
        std::fs::create_dir_all(dir.path().join("profile")).expect("profile dir");
        let profile = fixture_profile(dir.path());

        let systemctl = fake_bin.join("systemctl");
        let log = dir.path().join("systemctl.log");
        write_executable_script(
            &systemctl,
            bake_script_paths(
            fake_systemctl!("printf '%s\\n' \"$*\" >> \"$TRACEDECAY_SYSTEMCTL_LOG\"\n[ \"$2\" = start ] && exit 7\n[ \"$2\" = is-enabled ] && echo enabled\n[ \"$2\" = is-active ] && echo active\nexit 0\n"),
            &[("TRACEDECAY_SYSTEMCTL_LOG", &log)],
        ),
        )
        .expect("fake systemctl");
        let runner = ServiceRunner::systemd(&systemctl, &fixture_profile(dir.path()))
            .expect("fixture systemd runner");

        let service_path = config_home.join("systemd/user").join("tracedecay.service");
        std::fs::create_dir_all(service_path.parent().expect("service parent"))
            .expect("service dir");
        std::fs::write(
            &service_path,
            format!(
                "[Service]\nExecStart=/old/tracedecay daemon run --socket {}\n",
                dir.path().join("tracedecay.sock").display()
            ),
        )
        .expect("existing service unit");
        Self {
            _dir: dir,
            runner,
            profile,
            log,
        }
    }

    /// The guard as it exists inside a maintenance window: exclusive lease
    /// held, restore still owed.
    fn quiesced_guard(&self) -> QuiescedDaemonLifecycle {
        let lifecycle_lease =
            tracedecay_runtime_core::lifecycle_lease::acquire_exclusive_for_profile(
                self.profile.data_dir(),
                "fallback restore fixture",
            )
            .expect("exclusive maintenance lease");
        QuiescedDaemonLifecycle {
            profile: self.profile.clone(),
            previous_state: DaemonServiceState::RunningEnabled,
            lifecycle_lease: Some(lifecycle_lease),
            expected_version: TEST_BUILD_VERSION.to_owned(),
            runner: self.runner.clone(),
            settlement: RestoreSettlement::Owed,
        }
    }

    fn start_attempts(&self) -> usize {
        std::fs::read_to_string(&self.log)
            .expect("systemctl log")
            .lines()
            .filter(|line| *line == "--user start tracedecay.service")
            .count()
    }
}

#[cfg(target_os = "linux")]
#[test]
fn unwinding_before_finish_reports_the_failed_fallback_restore_once() {
    let fixture = FailingRestoreFixture::new();
    let guard = fixture.quiesced_guard();

    let ((), output) = tracedecay_runtime_core::logging::capture_formatted_tracing(|| {
        let unwound = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
            let _guard = guard;
            panic!("maintenance action unwound before finishing");
        }));
        assert!(
            unwound.is_err(),
            "the maintenance panic must propagate; Drop must not mask it"
        );
    });

    assert_eq!(
        fixture.start_attempts(),
        1,
        "the unwind path must attempt the restore exactly once"
    );
    assert_eq!(
        output.matches(FALLBACK_RESTORE_FAILED).count(),
        1,
        "one structured error per failed fallback restore, got:\n{output}"
    );
    let expected_version_field = format!("expected_version={TEST_BUILD_VERSION}");
    for field in [
        "previous_state=RunningEnabled",
        expected_version_field.as_str(),
        "lease_owned=true",
        "systemctl --user start tracedecay.service failed",
    ] {
        assert!(
            output.contains(field),
            "the fallback report must carry `{field}`, got:\n{output}"
        );
    }
}

#[cfg(target_os = "linux")]
#[test]
fn explicit_finish_returns_the_restore_failure_without_a_drop_report() {
    let fixture = FailingRestoreFixture::new();
    let guard = fixture.quiesced_guard();

    let ((), output) = tracedecay_runtime_core::logging::capture_formatted_tracing(|| {
        let error = guard
            .finish()
            .expect_err("a failed systemd start must fail the explicit finish");
        assert!(
            error
                .to_string()
                .contains("systemctl --user start tracedecay.service failed"),
            "the explicit finish must return the typed restore error: {error}"
        );
    });

    assert_eq!(
        fixture.start_attempts(),
        1,
        "Drop must not retry a restore whose failure the caller already owns"
    );
    assert!(
        output.is_empty(),
        "a failure returned by an explicit finish must not be logged again by Drop, got:\n{output}"
    );
}

#[test]
fn strict_restoration_requires_readiness_only_for_running_state() {
    assert!(super::restored_service_matches(
        DaemonServiceState::RunningEnabled,
        DaemonServiceState::RunningEnabled,
        super::probe::DaemonSocketState::Connectable,
        &super::probe::DaemonProtocolState::Ready {
            reset_required_stores: Vec::new(),
        },
    ));
    assert!(!super::restored_service_matches(
        DaemonServiceState::RunningEnabled,
        DaemonServiceState::RunningEnabled,
        super::probe::DaemonSocketState::Missing,
        &super::probe::DaemonProtocolState::NotRequired,
    ));
    assert!(super::restored_service_matches(
        DaemonServiceState::StoppedEnabled,
        DaemonServiceState::StoppedEnabled,
        super::probe::DaemonSocketState::Missing,
        &super::probe::DaemonProtocolState::NotRequired,
    ));
    assert!(!super::restored_service_matches(
        DaemonServiceState::StoppedEnabled,
        DaemonServiceState::RunningEnabled,
        super::probe::DaemonSocketState::Connectable,
        &super::probe::DaemonProtocolState::Ready {
            reset_required_stores: Vec::new(),
        },
    ));
    assert!(!super::restored_service_matches(
        DaemonServiceState::RunningEnabled,
        DaemonServiceState::RunningEnabled,
        super::probe::DaemonSocketState::Connectable,
        &super::probe::DaemonProtocolState::Unresponsive("not TraceDecay".to_string()),
    ));
}

/// Publishes the authority record beside `socket` that probes resolve it
/// through. Hold the authority for as long as the socket should be served.
#[cfg(unix)]
pub(super) fn seed_socket_authority(
    socket: &std::path::Path,
) -> tracedecay_daemon_identity::authority::DaemonAuthority {
    tracedecay_daemon_identity::authority::DaemonAuthority::acquire(
        socket.parent().expect("socket parent"),
        &tracedecay_daemon_protocol::DaemonEndpoint::Unix(socket.to_path_buf()),
        TEST_BUILD_VERSION,
    )
    .expect("seed daemon authority")
}

#[cfg(unix)]
fn read_auth_preface(reader: &mut impl BufRead, expected_auth_token: &str) -> usize {
    let mut line = String::new();
    let read = reader.read_line(&mut line).expect("read auth preface");
    if read > 0 {
        let preface = tracedecay_daemon_protocol::DaemonAuthPreface::from_line(line.trim())
            .expect("parse auth preface");
        assert!(preface.authenticate(expected_auth_token));
    }
    read
}

/// Accepts the readiness probe the code under test is expected to open. A
/// probe that never connects fails the fixture thread instead of parking it
/// in `accept` while the test waits in `join`.
#[cfg(unix)]
fn accept_readiness_probe(listener: &UnixListener) -> std::os::unix::net::UnixStream {
    const ACCEPT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);
    listener
        .set_nonblocking(true)
        .expect("nonblocking readiness accept");
    let deadline = std::time::Instant::now() + ACCEPT_TIMEOUT;
    loop {
        match listener.accept() {
            Ok((stream, _)) => {
                // BSD-derived kernels hand out accepted sockets that inherit
                // the listener's O_NONBLOCK.
                stream
                    .set_nonblocking(false)
                    .expect("blocking readiness stream");
                return stream;
            }
            Err(error)
                if error.kind() == std::io::ErrorKind::WouldBlock
                    && std::time::Instant::now() < deadline =>
            {
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            Err(error) => panic!("no readiness probe connected within {ACCEPT_TIMEOUT:?}: {error}"),
        }
    }
}

#[cfg(unix)]
pub(super) fn serve_probe_response(
    listener: UnixListener,
    name: &'static str,
    version: &'static str,
    expected_auth_token: String,
) -> std::thread::JoinHandle<()> {
    serve_probe_result(
        listener,
        serde_json::json!({ "serverInfo": {"name": name, "version": version} }),
        expected_auth_token,
    )
}

/// Answers one authenticated readiness probe with `result` as the
/// initialize result.
#[cfg(unix)]
pub(super) fn serve_probe_result(
    listener: UnixListener,
    result: serde_json::Value,
    expected_auth_token: String,
) -> std::thread::JoinHandle<()> {
    std::thread::spawn(move || {
        let mut stream = accept_readiness_probe(&listener);
        let mut reader =
            std::io::BufReader::new(stream.try_clone().expect("clone readiness stream"));
        read_auth_preface(&mut reader, &expected_auth_token);
        let mut line = String::new();
        reader.read_line(&mut line).expect("read handshake");
        line.clear();
        reader.read_line(&mut line).expect("read initialize");
        let request: serde_json::Value =
            serde_json::from_str(line.trim()).expect("initialize json");
        let response = serde_json::json!({
            "jsonrpc": "2.0",
            "id": request["id"],
            "result": result,
        });
        writeln!(stream, "{response}").expect("write initialize response");
    })
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn serve_counted_authenticated_probe(
    listener: UnixListener,
    expected_auth_token: String,
) -> (std::thread::JoinHandle<()>, Arc<AtomicUsize>) {
    let accepts = Arc::new(AtomicUsize::new(0));
    let server_accepts = Arc::clone(&accepts);
    let server = std::thread::spawn(move || {
        let mut stream = accept_readiness_probe(&listener);
        server_accepts.fetch_add(1, Ordering::SeqCst);
        let mut reader =
            std::io::BufReader::new(stream.try_clone().expect("clone readiness stream"));
        let mut line = String::new();
        reader.read_line(&mut line).expect("read auth preface");
        let preface = tracedecay_daemon_protocol::DaemonAuthPreface::from_line(line.trim())
            .expect("authenticated readiness preface");
        assert!(preface.authenticate(&expected_auth_token));
        line.clear();
        reader.read_line(&mut line).expect("read handshake");
        line.clear();
        reader.read_line(&mut line).expect("read initialize");
        let request: serde_json::Value =
            serde_json::from_str(line.trim()).expect("initialize json");
        let response = serde_json::json!({
            "jsonrpc": "2.0",
            "id": request["id"],
            "result": {
                "serverInfo": {"name": "tracedecay", "version": TEST_BUILD_VERSION}
            }
        });
        writeln!(stream, "{response}").expect("write initialize response");
        listener
            .set_nonblocking(true)
            .expect("nonblocking accept audit");
        let audit_deadline = std::time::Instant::now() + std::time::Duration::from_millis(100);
        while std::time::Instant::now() < audit_deadline {
            match listener.accept() {
                Ok((_stream, _)) => {
                    server_accepts.fetch_add(1, Ordering::SeqCst);
                }
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(std::time::Duration::from_millis(5));
                }
                Err(error) => panic!("readiness accept audit failed: {error}"),
            }
        }
    });
    (server, accepts)
}

/// Serves the managed-daemon identity probe for every connection accepted on
/// `listener`, answering `versions[n]` on the n-th completed identity
/// exchange (the last entry repeats once the list is exhausted). Every
/// readiness connection must carry its authenticated initialize request.
/// Returns the served count plus a channel that fires after each successful
/// write-and-increment so tests can wait on that acknowledgement instead of
/// racing the increment that follows the identity response (f92ced4acc).
#[cfg(target_os = "linux")]
pub(super) fn serve_identity_probes(
    listener: UnixListener,
    versions: Vec<&'static str>,
    expected_auth_token: String,
) -> (Arc<AtomicUsize>, std::sync::mpsc::Receiver<usize>) {
    let served = Arc::new(AtomicUsize::new(0));
    let count = Arc::clone(&served);
    let (acknowledged, acknowledgements) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else {
                break;
            };
            let Ok(clone) = stream.try_clone() else {
                continue;
            };
            let mut reader = std::io::BufReader::new(clone);
            assert_ne!(
                read_auth_preface(&mut reader, &expected_auth_token),
                0,
                "readiness connection closed without an auth preface"
            );
            let mut line = String::new();
            assert_ne!(
                reader
                    .read_line(&mut line)
                    .expect("read readiness handshake"),
                0,
                "readiness connection closed without a handshake"
            );
            line.clear();
            assert_ne!(
                reader
                    .read_line(&mut line)
                    .expect("read readiness initialize"),
                0,
                "readiness connection closed without initialize"
            );
            let Ok(request) = serde_json::from_str::<serde_json::Value>(line.trim()) else {
                continue;
            };
            let index = count.load(Ordering::SeqCst).min(versions.len() - 1);
            let response = serde_json::json!({
                "jsonrpc": "2.0",
                "id": request["id"],
                "result": {
                    "serverInfo": {"name": "tracedecay", "version": versions[index]}
                }
            });
            if writeln!(stream, "{response}").is_ok() {
                let served_count = count.fetch_add(1, Ordering::SeqCst) + 1;
                let _ = acknowledged.send(served_count);
            }
        }
    });
    (served, acknowledgements)
}

#[cfg(unix)]
#[test]
fn daemon_protocol_probe_requires_current_tracedecay_identity() {
    let profile_dir = TempDir::new().expect("profile temp dir");
    let profile = ProfileRoot::new(profile_dir.path());

    let ready_socket = profile_dir.path().join("ready.sock");
    let mut authority = seed_socket_authority(&ready_socket);
    let ready_listener = UnixListener::bind(&ready_socket).expect("bind ready socket");
    let ready_server = serve_probe_response(
        ready_listener,
        "tracedecay",
        TEST_BUILD_VERSION,
        authority.auth_token().to_owned(),
    );
    assert_eq!(
        super::probe::daemon_readiness_probe(
            &profile,
            &ready_socket,
            TEST_BUILD_VERSION,
            std::time::Duration::from_secs(10),
        )
        .1,
        super::probe::DaemonProtocolState::Ready {
            reset_required_stores: Vec::new(),
        }
    );
    ready_server.join().expect("join ready server");

    let stale_socket = profile_dir.path().join("stale.sock");
    authority
        .publish_endpoint(&tracedecay_daemon_protocol::DaemonEndpoint::Unix(
            stale_socket.clone(),
        ))
        .expect("publish stale endpoint");
    let stale_listener = UnixListener::bind(&stale_socket).expect("bind stale socket");
    let stale_server = serve_probe_response(
        stale_listener,
        "tracedecay",
        "0.0.0-stale",
        authority.auth_token().to_owned(),
    );
    assert_eq!(
        super::probe::daemon_readiness_probe(
            &profile,
            &stale_socket,
            TEST_BUILD_VERSION,
            std::time::Duration::from_secs(10),
        )
        .1,
        super::probe::DaemonProtocolState::IdentityMismatch {
            name: Some("tracedecay".to_string()),
            version: Some("0.0.0-stale".to_string()),
            expected_version: TEST_BUILD_VERSION.to_string(),
        }
    );
    stale_server.join().expect("join stale server");
}

#[cfg(unix)]
#[test]
fn daemon_readiness_probe_classifies_connect_and_protocol_failures() {
    let profile_dir = TempDir::new().expect("profile temp dir");
    let profile = ProfileRoot::new(profile_dir.path());
    let missing_socket = profile_dir.path().join("missing.sock");
    let missing = super::probe::daemon_readiness_probe(
        &profile,
        &missing_socket,
        TEST_BUILD_VERSION,
        std::time::Duration::from_millis(50),
    );
    assert_eq!(missing.0, super::probe::DaemonSocketState::Missing);
    assert!(matches!(
        missing.1,
        super::probe::DaemonProtocolState::Unresponsive(_)
    ));

    let stale_socket = profile_dir.path().join("stale.sock");
    bind_stale_socket(&stale_socket);
    let stale = super::probe::daemon_readiness_probe(
        &profile,
        &stale_socket,
        TEST_BUILD_VERSION,
        std::time::Duration::from_millis(50),
    );
    assert_eq!(stale.0, super::probe::DaemonSocketState::Stale);
    assert!(matches!(
        stale.1,
        super::probe::DaemonProtocolState::Unresponsive(_)
    ));

    let connectable_socket = profile_dir.path().join("connectable.sock");
    let _authority = seed_socket_authority(&connectable_socket);
    let _listener = UnixListener::bind(&connectable_socket).expect("bind connectable socket");
    let connectable = super::probe::daemon_readiness_probe(
        &profile,
        &connectable_socket,
        TEST_BUILD_VERSION,
        std::time::Duration::from_millis(20),
    );
    assert!(matches!(
        connectable,
        (
            super::probe::DaemonSocketState::Connectable,
            super::probe::DaemonProtocolState::Unresponsive(_),
        )
    ));
}

#[cfg(unix)]
#[test]
fn connectable_socket_is_not_a_live_daemon_until_initialize_answers() {
    let profile_dir = TempDir::new().expect("profile temp dir");
    let profile = ProfileRoot::new(profile_dir.path());
    let silent_socket = profile_dir.path().join("silent.sock");
    let mut authority = seed_socket_authority(&silent_socket);
    let token = authority.auth_token().to_owned();
    let mut serve_next = |socket: &std::path::Path| {
        authority
            .publish_endpoint(&tracedecay_daemon_protocol::DaemonEndpoint::Unix(
                socket.to_path_buf(),
            ))
            .expect("publish probe endpoint");
        UnixListener::bind(socket).expect("bind probe socket")
    };
    let _listener = UnixListener::bind(&silent_socket).expect("bind silent socket");
    let silent = super::probe::probe_daemon_process_with_timeout(
        &profile,
        &silent_socket,
        TEST_BUILD_VERSION,
        std::time::Duration::from_millis(50),
    );
    assert!(
        matches!(silent, super::DaemonProcessProofV1::Unproven { .. }),
        "accepting a connection must not count as a live daemon, got {silent:?}"
    );
    assert!(!silent.names_tracedecay());

    let ready_socket = profile_dir.path().join("ready.sock");
    let server = serve_probe_response(
        serve_next(&ready_socket),
        "tracedecay",
        env!("CARGO_PKG_VERSION"),
        token.clone(),
    );
    let ready = super::probe::probe_daemon_process_with_timeout(
        &profile,
        &ready_socket,
        env!("CARGO_PKG_VERSION"),
        std::time::Duration::from_secs(2),
    );
    server.join().expect("join initialize server");
    assert_eq!(ready, super::DaemonProcessProofV1::Ready);
    assert!(ready.names_tracedecay());
    assert!(ready.version_matches());

    let stale_socket = profile_dir.path().join("stale-version.sock");
    let stale_server = serve_probe_response(
        serve_next(&stale_socket),
        "tracedecay",
        "0.0.0-old",
        token.clone(),
    );
    let stale = super::probe::probe_daemon_process_with_timeout(
        &profile,
        &stale_socket,
        env!("CARGO_PKG_VERSION"),
        std::time::Duration::from_secs(2),
    );
    stale_server.join().expect("join stale server");
    assert!(
        stale.names_tracedecay() && !stale.version_matches(),
        "an older TraceDecay process is running, but not this binary: {stale:?}"
    );

    let foreign_socket = profile_dir.path().join("foreign.sock");
    let foreign_server = serve_probe_response(
        serve_next(&foreign_socket),
        "not-tracedecay",
        "0.1.0",
        token,
    );
    let foreign = super::probe::probe_daemon_process_with_timeout(
        &profile,
        &foreign_socket,
        env!("CARGO_PKG_VERSION"),
        std::time::Duration::from_secs(2),
    );
    foreign_server.join().expect("join foreign server");
    assert!(
        !foreign.names_tracedecay(),
        "a foreign initialize must not count as this daemon: {foreign:?}"
    );
}

#[cfg(unix)]
#[test]
fn daemon_reachable_requires_an_initialize_answer() {
    let root = TempDir::new().expect("profile temp dir");
    let missing = profile_with_data_dir(&root.path().join("missing"));
    assert!(
        !super::daemon_reachable(&missing, env!("CARGO_PKG_VERSION")),
        "a missing socket is not a running daemon"
    );

    let ready = profile_with_data_dir(&root.path().join("ready"));
    let ready_socket = ready.data_dir().join("daemon.sock");
    let authority = seed_socket_authority(&ready_socket);
    let listener = UnixListener::bind(&ready_socket).expect("bind ready socket");
    let server = serve_probe_response(
        listener,
        "tracedecay",
        env!("CARGO_PKG_VERSION"),
        authority.auth_token().to_owned(),
    );
    assert!(
        super::daemon_reachable(&ready, env!("CARGO_PKG_VERSION")),
        "initialize naming tracedecay is the reachability proof"
    );
    server.join().expect("join initialize server");
}

/// A daemon of another build refuses the probe's handshake with its typed
/// frame instead of answering initialize. That is still a `TraceDecay` process
/// that owns the profile, so it is reachable and reported as a version mismatch.
#[cfg(unix)]
#[test]
fn daemon_reachable_counts_a_typed_handshake_refusal_as_a_version_mismatch() {
    let root = TempDir::new().expect("profile temp dir");
    let refused = profile_with_data_dir(&root.path().join("refused"));
    let refused_socket = refused.data_dir().join("daemon.sock");
    let authority = seed_socket_authority(&refused_socket);
    let listener = UnixListener::bind(&refused_socket).expect("bind refusing socket");
    let token = authority.auth_token().to_owned();
    let server = std::thread::spawn(move || {
        let mut stream = accept_readiness_probe(&listener);
        let mut reader =
            std::io::BufReader::new(stream.try_clone().expect("clone readiness stream"));
        read_auth_preface(&mut reader, &token);
        let refusal =
            tracedecay_daemon_protocol::DaemonHandshakeRefusal::for_revision_skew("9.9.9+newer");
        writeln!(stream, "{}", refusal.to_line().expect("refusal line")).expect("write refusal");
    });
    let socket = super::default_socket_path(refused.data_dir()).expect("socket path");
    let proof = super::probe::probe_daemon_process_with_timeout(
        &refused,
        &socket,
        env!("CARGO_PKG_VERSION"),
        std::time::Duration::from_secs(5),
    );
    assert!(proof.names_tracedecay(), "{proof:?}");
    assert!(!proof.version_matches(), "{proof:?}");
    server.join().expect("join refusing server");
}

#[cfg(unix)]
#[test]
fn daemon_socket_connectable_separates_a_slow_daemon_from_no_daemon() {
    let root = TempDir::new().expect("profile temp dir");

    let missing = profile_with_data_dir(&root.path().join("missing"));
    assert!(
        !super::daemon_socket_connectable(&missing, env!("CARGO_PKG_VERSION")),
        "a missing socket has no listener to broker through"
    );

    let stale = profile_with_data_dir(&root.path().join("stale"));
    bind_stale_socket(&stale.data_dir().join("daemon.sock"));
    assert!(
        !super::daemon_socket_connectable(&stale, env!("CARGO_PKG_VERSION")),
        "a socket file whose listener is gone has no listener to broker through"
    );

    // The cold-start case: a daemon is accepting but has not answered
    // initialize inside the one-second reachability probe.
    let silent = profile_with_data_dir(&root.path().join("silent"));
    let silent_socket = silent.data_dir().join("daemon.sock");
    let _authority = seed_socket_authority(&silent_socket);
    let _listener = UnixListener::bind(&silent_socket).expect("bind silent socket");
    assert!(
        !super::daemon_reachable(&silent, env!("CARGO_PKG_VERSION")),
        "the identity proof is still absent while the daemon is starting"
    );
    assert!(
        super::daemon_socket_connectable(&silent, env!("CARGO_PKG_VERSION")),
        "a daemon that has not answered initialize yet is still a running daemon"
    );
}

#[cfg(unix)]
#[test]
fn daemon_status_reports_the_initialize_proof_not_only_the_socket() {
    let profile_dir = TempDir::new().expect("profile temp dir");
    let profile = ProfileRoot::new(profile_dir.path());
    let socket = profile_dir.path().join("status.sock");
    let authority = seed_socket_authority(&socket);
    let listener = UnixListener::bind(&socket).expect("bind status socket");
    let server = serve_probe_response(
        listener,
        "tracedecay",
        env!("CARGO_PKG_VERSION"),
        authority.auth_token().to_owned(),
    );
    let status = super::service_status(&profile, &socket, env!("CARGO_PKG_VERSION"));
    server.join().expect("join status server");
    assert!(status.is_ready());
    let status = status.to_string();
    assert!(
        status.contains("protocol: Ready"),
        "daemon status must print the initialize proof, got:\n{status}"
    );
    assert!(
        status.contains("(connectable)"),
        "the same probe may also report the socket, got:\n{status}"
    );
}

/// A daemon serving a store it holds reset-required is running, but it is not
/// ready, and `daemon status` prints the exact refusal and remedy instead of
/// the bare word "Ready".
#[cfg(unix)]
#[test]
fn daemon_status_reports_a_reset_required_store_as_blocked_with_its_remedy() {
    let profile_dir = TempDir::new().expect("profile temp dir");
    let profile = ProfileRoot::new(profile_dir.path());
    let socket = profile_dir.path().join("blocked.sock");
    let authority = seed_socket_authority(&socket);
    let listener = UnixListener::bind(&socket).expect("bind blocked socket");
    let server = serve_probe_result(
        listener,
        serde_json::json!({
            "serverInfo": {"name": "tracedecay", "version": env!("CARGO_PKG_VERSION")},
            "_meta": {
                tracedecay_daemon_protocol::contract::RESET_REQUIRED_STORES_META_KEY: [{
                    "store": "profile sessions",
                    "authority": "git correlation",
                    "found_version": 5,
                    "required_version": 6,
                    "reason": "git correlation profile schema 5 is incompatible with required schema 6",
                    "remedy": "tracedecay wipe --stale --yes",
                }],
            },
        }),
        authority.auth_token().to_owned(),
    );
    let status = super::service_status(&profile, &socket, env!("CARGO_PKG_VERSION"));
    server.join().expect("join blocked status server");

    assert!(status.is_serving(), "the process answered initialize");
    assert!(
        !status.is_ready(),
        "a store held reset-required is the operator's pending reset, not readiness"
    );
    assert_eq!(status.reset_required_stores().len(), 1);
    let status = status.to_string();
    assert!(
        status.starts_with("state: blocked: reset required\n"),
        "the headline must name the block, got:\n{status}"
    );
    assert!(
        status.contains("protocol: blocked: reset required (1 store(s))"),
        "the protocol line must not claim readiness, got:\n{status}"
    );
    assert!(
        status.contains("  profile sessions (git correlation) - git correlation profile schema 5"),
        "the census must name the store, authority and reason, got:\n{status}"
    );
    assert!(
        status.contains("    remedy: tracedecay wipe --stale --yes"),
        "the census must carry the exact remedy, got:\n{status}"
    );
}

#[cfg(unix)]
#[test]
fn daemon_status_is_not_ready_when_no_daemon_is_listening() {
    let profile_dir = TempDir::new().expect("profile temp dir");
    let profile = ProfileRoot::new(profile_dir.path());
    let socket = profile_dir.path().join("missing.sock");
    let status = super::service_status(&profile, &socket, env!("CARGO_PKG_VERSION"));
    assert!(!status.is_ready());
    assert!(status.to_string().starts_with("state: stopped\n"));
    assert!(!socket.exists());
}

#[cfg(unix)]
#[test]
fn daemon_status_is_not_ready_when_the_serving_build_is_different() {
    let profile_dir = TempDir::new().expect("profile temp dir");
    let profile = ProfileRoot::new(profile_dir.path());
    let socket = profile_dir.path().join("status.sock");
    let authority = seed_socket_authority(&socket);
    let listener = UnixListener::bind(&socket).expect("bind status socket");
    let server = serve_probe_response(
        listener,
        "tracedecay",
        "different-build",
        authority.auth_token().to_owned(),
    );
    let status = super::service_status(&profile, &socket, env!("CARGO_PKG_VERSION"));
    server.join().expect("join status server");
    assert!(!status.is_ready());
    assert!(
        status
            .to_string()
            .starts_with("state: running a different build\n")
    );
}

#[cfg(unix)]
#[test]
fn daemon_readiness_probe_classifies_authentication_denial() {
    let profile_dir = TempDir::new().expect("profile temp dir");
    let profile = ProfileRoot::new(profile_dir.path());
    let socket_path = profile_dir.path().join("daemon.sock");
    let listener = UnixListener::bind(&socket_path).expect("bind readiness socket");
    let endpoint = tracedecay_daemon_protocol::DaemonEndpoint::Unix(socket_path.clone());
    let authority = tracedecay_daemon_identity::authority::DaemonAuthority::acquire(
        profile_dir.path(),
        &endpoint,
        TEST_BUILD_VERSION,
    )
    .expect("publish daemon authority");
    let expected_auth_token = authority.auth_token().to_owned();
    let server = std::thread::spawn(move || {
        let mut stream = accept_readiness_probe(&listener);
        let mut reader =
            std::io::BufReader::new(stream.try_clone().expect("clone readiness stream"));
        let mut line = String::new();
        reader.read_line(&mut line).expect("read auth preface");
        let preface = tracedecay_daemon_protocol::DaemonAuthPreface::from_line(line.trim())
            .expect("authenticated readiness preface");
        assert!(preface.authenticate(&expected_auth_token));
        line.clear();
        reader.read_line(&mut line).expect("read handshake");
        line.clear();
        reader.read_line(&mut line).expect("read initialize");
        let request: serde_json::Value =
            serde_json::from_str(line.trim()).expect("initialize json");
        let response = serde_json::json!({
            "jsonrpc": "2.0",
            "id": request["id"],
            "error": {"code": -32001, "message": "authentication denied"}
        });
        writeln!(stream, "{response}").expect("write denial");
    });

    let readiness = super::probe::daemon_readiness_probe(
        &profile,
        &socket_path,
        TEST_BUILD_VERSION,
        std::time::Duration::from_secs(1),
    );
    server.join().expect("join denial server");
    assert_eq!(readiness.0, super::probe::DaemonSocketState::Connectable);
    let super::probe::DaemonProtocolState::Unresponsive(detail) = readiness.1 else {
        panic!("authentication denial must be unresponsive");
    };
    assert!(detail.contains("authentication denied"), "{detail}");
}

#[cfg(target_os = "linux")]
#[cfg(target_os = "linux")]
#[test]
fn unreachable_systemd_user_manager_is_an_error_not_a_stopped_unit() {
    let dir = TempDir::new().expect("temp dir");
    let systemctl = dir.path().join("systemctl");
    write_executable_script(
        &systemctl,
        "#!/bin/sh\necho 'Failed to connect to bus: No medium found' >&2\nexit 1\n",
    )
    .expect("fake systemctl");
    let runner = ServiceRunner::systemd(&systemctl, &fixture_profile(dir.path()))
        .expect("fixture systemd runner");

    let error = runner
        .service_state()
        .expect_err("an unreachable user manager has no unit state");
    let message = error.to_string();
    assert!(
        message.contains("systemctl --user show --property=FragmentPath tracedecay.service failed"),
        "{message}"
    );
    assert!(message.contains("Failed to connect to bus"), "{message}");
}

#[cfg(target_os = "linux")]
#[test]
fn install_names_foreground_daemon_when_user_manager_is_unreachable() {
    let dir = TempDir::new().expect("temp dir");
    let systemctl = dir.path().join("systemctl");
    write_executable_script(
        &systemctl,
        "#!/bin/sh\necho 'Failed to connect to bus: No medium found' >&2\nexit 1\n",
    )
    .expect("fake systemctl");
    let profile = fixture_profile(dir.path());
    let runner = ServiceRunner::systemd(&systemctl, &profile).expect("fixture systemd runner");

    let error = runner
        .install(TEST_BUILD_VERSION)
        .expect_err("install cannot talk to an unreachable user manager");
    let message = error.to_string();
    assert!(message.contains("Failed to connect to bus"), "{message}");
    assert!(
        message.contains("tracedecay daemon run"),
        "unreachable user-bus install must name the foreground fallback, got: {message}"
    );
}

/// The home's default profile keeps the established unit; any other data
/// directory owns a unit named after a digest of that directory.
#[test]
fn a_profile_names_its_own_systemd_unit() {
    assert_eq!(
        super::systemd_unit_name(&ProfileRoot::under_home("/home/operator")),
        "tracedecay.service"
    );
    assert_eq!(
        super::systemd_unit_name(
            &ProfileRoot::new("/srv/tracedecay-profile").with_home("/home/operator")
        ),
        "tracedecay-984068943a900df0.service"
    );
}

/// An isolated home shares the account's user manager with the operator, and
/// that manager loads `tracedecay.service` from the operator's config home.
/// The isolated profile's install and stop must refuse that unit instead of
/// driving the operator's daemon.
#[cfg(target_os = "linux")]
#[test]
fn an_isolated_home_never_controls_the_unit_the_manager_loads_from_elsewhere() {
    let dir = TempDir::new().expect("temp dir");
    let operator_unit = dir
        .path()
        .join("operator/.config/systemd/user/tracedecay.service");
    std::fs::create_dir_all(operator_unit.parent().expect("operator unit dir"))
        .expect("operator unit dir");
    let operator_text = "[Service]\nExecStart=/operator/tracedecay daemon run\n";
    std::fs::write(&operator_unit, operator_text).expect("operator unit");
    let fake_bin = dir.path().join("bin");
    std::fs::create_dir_all(&fake_bin).expect("fake bin dir");
    let log = dir.path().join("systemctl.log");
    fake_service_program(
        &fake_bin,
        "systemctl",
        &bake_script_paths(
            "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$SYSTEMCTL_LOG\"\n[ \"$2\" = show ] && { [ -e \"$OPERATOR_UNITS/$5\" ] && printf '%s\\n' \"$OPERATOR_UNITS/$5\"; exit 0; }\n[ \"$2\" = is-active ] && echo active\n[ \"$2\" = is-enabled ] && echo enabled\nexit 0\n",
            &[
                ("SYSTEMCTL_LOG", &log),
                (
                    "OPERATOR_UNITS",
                    operator_unit.parent().expect("operator unit dir"),
                ),
            ],
        ),
    );
    let _path_guard = tracedecay_runtime_core::config::HostProgramSearchPathGuard::set(&fake_bin);
    let isolated_home = dir.path().join("isolated");
    let profile =
        ProfileRoot::under_home(&isolated_home).with_xdg_config_home(isolated_home.join(".config"));
    std::fs::create_dir_all(profile.data_dir()).expect("isolated data dir");
    let isolated_unit = isolated_home.join(".config/systemd/user/tracedecay.service");
    let spec = DaemonServiceSpec {
        tracedecay_bin: PathBuf::from("/opt/tracedecay/bin/tracedecay"),
        socket_path: profile.data_dir().join("daemon.sock"),
        data_dir_override: None,
        profile: profile.clone(),
        remote_tls: None,
        memory: DaemonServiceMemoryLimitsV1::for_physical_memory(64 << 30),
    };

    let install = super::install_service(&spec, true, TEST_BUILD_VERSION)
        .expect_err("install must refuse the unit the manager loads from the operator's home");
    let stop = super::stop_service(&profile, TEST_BUILD_VERSION)
        .expect_err("stop must refuse the unit the manager loads from the operator's home");

    for error in [install, stop] {
        let tracedecay_domain::errors::TraceDecayError::ServiceUnitNotOwned {
            unit,
            owned,
            loaded,
        } = error
        else {
            panic!("expected a typed ownership refusal, got: {error}");
        };
        assert_eq!(unit, "tracedecay.service");
        assert_eq!(&*owned, isolated_unit.as_path());
        assert_eq!(loaded.as_deref(), Some(operator_unit.as_path()));
    }
    let commands = std::fs::read_to_string(&log).expect("systemctl log");
    let mut issued: Vec<&str> = commands.lines().collect();
    issued.sort_unstable();
    issued.dedup();
    assert_eq!(
        issued,
        [
            "--user daemon-reload",
            "--user show --property=FragmentPath --value tracedecay.service",
        ],
        "only reloads and ownership queries may reach the shared manager, got:\n{commands}"
    );
    assert_eq!(
        std::fs::read_to_string(&operator_unit).expect("operator unit"),
        operator_text
    );
}

/// A fake service-manager program on the fixture's private bin directory.
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn fake_service_program(bin: &std::path::Path, name: &str, script: &str) -> PathBuf {
    let program = bin.join(name);
    write_executable_script(&program, script).expect("fake service program");
    program
}

/// systemd answers liveness from `systemctl is-active`.
#[cfg(target_os = "linux")]
fn enabled_service_runner(bin: &std::path::Path) -> ServiceRunner {
    let systemctl = fake_service_program(
        bin,
        "systemctl",
        fake_systemctl!(
            "[ \"$2\" = is-active ] && echo active\n[ \"$2\" = is-enabled ] && echo enabled\nexit 0\n"
        ),
    );
    ServiceRunner::systemd(
        &systemctl,
        &fixture_profile(bin.parent().expect("fixture dir")),
    )
    .expect("fixture systemd runner")
}

/// The owned launchd job reports running and has no disabled override.
#[cfg(target_os = "macos")]
fn enabled_service_runner(bin: &std::path::Path) -> ServiceRunner {
    let launchctl = fake_service_program(
        bin,
        "launchctl",
        "#!/bin/sh\n[ \"$1\" = print ] && printf 'state = running\\npath = %s\\n' \"${0%/bin/launchctl}/home/Library/LaunchAgents/com.tracedecay.daemon.plist\"\nexit 0\n",
    );
    let id = fake_service_program(bin, "id", "#!/bin/sh\necho 501\n");
    ServiceRunner::launchd(
        &launchctl,
        &id,
        &fixture_profile(bin.parent().expect("fixture directory")),
    )
    .expect("fixture launchd runner")
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn running_service_snapshot_uses_one_authenticated_connection() {
    let dir = TempDir::new().expect("temp dir");
    let home = dir.path().join("home");
    let fake_bin = dir.path().join("bin");
    std::fs::create_dir_all(&home).expect("home dir");
    std::fs::create_dir_all(&fake_bin).expect("fake bin dir");
    let runner = enabled_service_runner(&fake_bin);
    let profile = fixture_profile(dir.path());
    let socket_path = dir.path().join("daemon.sock");
    let unit = DaemonServiceSpec {
        tracedecay_bin: PathBuf::from("/old/tracedecay"),
        socket_path: socket_path.clone(),
        data_dir_override: None,
        profile: profile.clone(),
        remote_tls: None,
        memory: DaemonServiceMemoryLimitsV1::for_physical_memory(64 << 30),
    }
    .render_unit()
    .expect("installed service unit");
    let service_path = super::service_unit_path(&profile).expect("service unit path");
    std::fs::create_dir_all(service_path.parent().expect("service parent")).expect("service dir");
    std::fs::write(&service_path, unit).expect("service unit");
    let listener = UnixListener::bind(&socket_path).expect("bind readiness socket");
    let endpoint = tracedecay_daemon_protocol::DaemonEndpoint::Unix(socket_path.clone());
    let authority = tracedecay_daemon_identity::authority::DaemonAuthority::acquire(
        dir.path(),
        &endpoint,
        TEST_BUILD_VERSION,
    )
    .expect("publish daemon authority");
    let (server, accepts) =
        serve_counted_authenticated_probe(listener, authority.auth_token().to_owned());

    let snapshot = super::installed_service_status_snapshot(
        &profile,
        &runner,
        TEST_BUILD_VERSION,
        std::time::Instant::now() + std::time::Duration::from_secs(10),
    )
    .expect("running service snapshot");
    server.join().expect("join readiness server");

    assert_eq!(snapshot.service, DaemonServiceState::RunningEnabled);
    assert_eq!(
        snapshot.socket,
        super::probe::DaemonSocketState::Connectable
    );
    assert_eq!(
        snapshot.protocol,
        super::probe::DaemonProtocolState::Ready {
            reset_required_stores: Vec::new(),
        }
    );
    assert_eq!(accepts.load(Ordering::SeqCst), 1);
}

#[test]
fn daemon_shutdown_response_requires_matching_acknowledgement() {
    assert!(super::probe::shutdown_response_accepted(
        r#"{"jsonrpc":"2.0","id":2,"result":{"accepted":true}}"#,
        2
    ));
    assert!(!super::probe::shutdown_response_accepted(
        r#"{"jsonrpc":"2.0","id":3,"result":{"accepted":true}}"#,
        2
    ));
    assert!(!super::probe::shutdown_response_accepted(
        r#"{"jsonrpc":"2.0","id":2,"error":{"code":-32603,"message":"no"}}"#,
        2
    ));
}

#[test]
fn service_memory_limits_scale_with_physical_memory_under_a_fixed_kill_line() {
    const GIB: u64 = 1 << 30;
    let limits = |physical_gib: u64| {
        let limits = DaemonServiceMemoryLimitsV1::for_physical_memory(physical_gib * GIB);
        (limits.high_bytes, limits.max_bytes, limits.swap_max_bytes)
    };
    assert_eq!(limits(128), (18 * GIB, 24 * GIB, 3 * GIB));
    assert_eq!(limits(512), (18 * GIB, 24 * GIB, 3 * GIB));
    assert_eq!(limits(16), (6 * GIB, 8 * GIB, GIB));
    assert_eq!(limits(8), (3 * GIB, 4 * GIB, GIB / 2));
}

#[test]
fn systemd_unit_declares_memory_high_max_and_swap_cap() {
    let profile = ProfileRoot::under_home("/home/fixture");
    let spec = DaemonServiceSpec {
        tracedecay_bin: PathBuf::from("/opt/tracedecay/bin/tracedecay"),
        socket_path: PathBuf::from("/run/user/1000/tracedecay.sock"),
        data_dir_override: None,
        profile: profile.clone(),
        remote_tls: None,
        memory: DaemonServiceMemoryLimitsV1::for_physical_memory(128 << 30),
    };

    let unit = spec.render_systemd_user_unit().expect("systemd unit");
    let service = unit
        .split("[Service]")
        .nth(1)
        .and_then(|section| section.split("[Install]").next())
        .expect("service section");

    for line in [
        "MemoryHigh=19327352832",
        "MemoryMax=25769803776",
        "MemorySwapMax=3221225472",
    ] {
        assert!(
            service.lines().any(|candidate| candidate == line),
            "the [Service] section must declare {line}, got:\n{unit}"
        );
    }
}

/// A non-default profile's unit runs that profile's daemon; only the home's
/// default profile leaves the data directory to the daemon's own default.
#[test]
fn systemd_unit_runs_the_profile_that_installed_it() {
    let render = |profile: ProfileRoot| {
        super::service_spec(&profile, "/opt/tracedecay/bin/tracedecay", None)
            .expect("service spec")
            .render_systemd_user_unit()
            .expect("systemd unit")
    };

    let isolated = render(ProfileRoot::new("/srv/trace%decay").with_home("/home/fixture"));
    let default = render(ProfileRoot::under_home("/home/fixture"));

    assert!(
        isolated
            .lines()
            .any(|line| line == "Environment=\"TRACEDECAY_DATA_DIR=/srv/trace%%decay\""),
        "{isolated}"
    );
    assert!(!default.contains("TRACEDECAY_DATA_DIR"), "{default}");
}

#[cfg(unix)]
#[test]
fn launchd_plist_keeps_interactive_scheduling_and_nices_the_daemon() {
    let profile_dir = tempfile::TempDir::new().expect("profile temp dir");
    let home = tempfile::TempDir::new().expect("home temp dir");
    let profile = ProfileRoot::new(profile_dir.path()).with_home(home.path());
    let spec = DaemonServiceSpec {
        tracedecay_bin: PathBuf::from("/opt/tracedecay/bin/tracedecay"),
        socket_path: profile_dir.path().join("daemon.sock"),
        data_dir_override: None,
        profile: profile.clone(),
        remote_tls: None,
        memory: DaemonServiceMemoryLimitsV1::for_physical_memory(16 << 30),
    };

    let plist = spec.render_launchd_plist().expect("launchd plist");
    let lines: Vec<&str> = plist.lines().map(str::trim).collect();

    assert!(
        lines.contains(&"<key>ProcessType</key>")
            && lines.contains(&"<string>Interactive</string>"),
        "the daemon answers interactive MCP and hook requests in-process, so \
         launchd must not cap it as a Background job, got:\n{plist}"
    );
    assert!(
        lines
            .windows(2)
            .any(|pair| pair[0] == "<key>Nice</key>" && pair[1] == "<integer>10</integer>"),
        "a runaway daemon must yield the CPU to the operator's foreground work, got:\n{plist}"
    );
    assert!(
        !lines.contains(&"<string>Background</string>"),
        "ProcessType=Background is a process-wide CPU ceiling that also slows \
         the interactive request path on an idle host, got:\n{plist}"
    );
}

/// An operator who installed the daemon before `Nice` existed holds a plist
/// with `ProcessType=Interactive` and no `Nice`. The `tracedecay update`
/// refresh journey must rewrite that on-disk plist from the one renderer, so
/// the installed artifact and a fresh install carry the same scheduling
/// contract instead of stranding the old one.
#[cfg(target_os = "macos")]
#[test]
fn update_refresh_rewrites_an_installed_plist_with_the_current_scheduling() {
    let root = TempDir::new().expect("fixture root");
    let profile = fixture_profile(root.path());
    let bin = root.path().join("bin");
    std::fs::create_dir_all(&bin).expect("fake bin dir");
    std::fs::create_dir_all(profile.data_dir()).expect("data dir");
    let id = fake_service_program(&bin, "id", "#!/bin/sh\necho 501\n");
    let spec = DaemonServiceSpec {
        tracedecay_bin: bin.join("tracedecay"),
        socket_path: profile.data_dir().join("daemon.sock"),
        data_dir_override: None,
        profile: profile.clone(),
        remote_tls: None,
        memory: DaemonServiceMemoryLimitsV1::for_physical_memory(64 << 30),
    };

    // The pre-`Nice` artifact an operator already has on disk: the current
    // plist with the Nice key and its value removed, line by line.
    let service_path = super::write_service_unit(&spec).expect("installed plist path");
    let current = std::fs::read_to_string(&service_path).expect("rendered plist");
    let mut stale = String::with_capacity(current.len());
    let mut skipping_value = false;
    for line in current.lines() {
        if line.trim() == "<key>Nice</key>" {
            skipping_value = true;
            continue;
        }
        if skipping_value {
            skipping_value = false;
            continue;
        }
        stale.push_str(line);
        stale.push('\n');
    }
    assert!(
        !stale.contains("<key>Nice</key>") && stale.len() < current.len(),
        "the fixture must actually remove Nice, or it proves nothing"
    );
    std::fs::write(&service_path, &stale).expect("install the stale plist");

    // The refresh reports the job running so the runner takes the restart path.
    let launchctl = fake_service_program(
        &bin,
        "launchctl",
        &format!(
            "#!/bin/sh\n[ \"$1\" = print ] && printf 'state = running\\npath = {}\\n'\nexit 0\n",
            service_path.display()
        ),
    );
    let runner = ServiceRunner::launchd(&launchctl, &id, &profile).expect("fixture launchd runner");

    super::refresh_installed_service_with_state_and_runner(
        &runner,
        &spec,
        DaemonServiceState::RunningEnabled,
        TEST_BUILD_VERSION,
    )
    .expect("refresh the installed daemon service");

    let rewritten = std::fs::read_to_string(&service_path).expect("refreshed plist");
    let lines: Vec<&str> = rewritten.lines().map(str::trim).collect();
    assert!(
        lines
            .windows(2)
            .any(|pair| pair[0] == "<key>Nice</key>" && pair[1] == "<integer>10</integer>"),
        "the update journey must carry Nice onto the operator's installed plist, got:\n{rewritten}"
    );
    assert!(
        lines.contains(&"<string>Interactive</string>"),
        "the update journey must preserve interactive scheduling, got:\n{rewritten}"
    );
    assert_eq!(
        rewritten, current,
        "a refreshed plist must be byte-identical to a fresh install"
    );
}

#[cfg(unix)]
#[test]
fn launchd_plist_hands_the_memory_budget_to_the_daemon_authority() {
    let profile_dir = tempfile::TempDir::new().expect("profile temp dir");
    let home = tempfile::TempDir::new().expect("home temp dir");
    let profile = ProfileRoot::new(profile_dir.path()).with_home(home.path());
    let spec = DaemonServiceSpec {
        tracedecay_bin: PathBuf::from("/opt/tracedecay/bin/tracedecay"),
        socket_path: profile_dir.path().join("daemon.sock"),
        data_dir_override: None,
        profile: profile.clone(),
        remote_tls: None,
        memory: DaemonServiceMemoryLimitsV1::for_physical_memory(16 << 30),
    };

    let plist = spec.render_launchd_plist().expect("launchd plist");

    assert_eq!(
        super::unit_file::launchd_plist_env_value(
            &plist,
            tracedecay_process_resources::resident_memory::PROCESS_RESIDENT_MEMORY_LIMIT_ENV_V1,
        ),
        Some((8_u64 << 30).to_string())
    );
}

#[test]
fn systemd_unit_quotes_exec_start_paths_that_systemd_would_misparse() {
    let profile = ProfileRoot::under_home("/home/fixture");
    let spec = DaemonServiceSpec {
        tracedecay_bin: PathBuf::from("/opt/trace decay/bin/tracedecay"),
        socket_path: PathBuf::from("/run/user/1000/trace decay%50.sock"),
        data_dir_override: None,
        profile: profile.clone(),
        remote_tls: None,
        memory: DaemonServiceMemoryLimitsV1::for_physical_memory(64 << 30),
    };

    let unit = spec.render_systemd_user_unit().expect("systemd unit");

    assert!(
        unit.contains(
            "ExecStart=\"/opt/trace decay/bin/tracedecay\" daemon run --socket \"/run/user/1000/trace decay%%50.sock\""
        ),
        "paths with whitespace or specifier characters must be quoted and escaped, got:\n{unit}"
    );
}

/// The daemon indexes on a worker pool sized to the machine. Capping glibc's
/// malloc arenas in the unit made every allocation on every worker contend
/// for two locks (60% of daemon CPU in the arena futex on a 20-worker host)
/// without bounding RSS, so the unit leaves the allocator alone.
#[test]
fn systemd_unit_does_not_cap_malloc_arenas() {
    let profile = ProfileRoot::under_home("/home/fixture");
    let spec = DaemonServiceSpec {
        tracedecay_bin: PathBuf::from("/usr/local/bin/tracedecay"),
        socket_path: PathBuf::from("/run/user/1000/tracedecay.sock"),
        data_dir_override: None,
        profile: profile.clone(),
        remote_tls: None,
        memory: DaemonServiceMemoryLimitsV1::for_physical_memory(64 << 30),
    };

    let unit = spec.render_systemd_user_unit().expect("systemd unit");

    let environment: Vec<&str> = unit
        .lines()
        .filter_map(|line| line.strip_prefix("Environment="))
        .collect();
    assert_eq!(
        environment.len(),
        1,
        "the daemon's environment is PATH and nothing else; a malloc arena cap serialized the index workers, got:\n{unit}"
    );
    assert!(
        environment[0].starts_with("\"PATH=") && environment[0].contains("/usr/local/bin"),
        "the one environment entry is a PATH that reaches the daemon binary, got: {}",
        environment[0]
    );
}

#[test]
fn systemd_socket_read_back_returns_none_for_unterminated_exec_start_quote() {
    let unit = "[Service]\nExecStart=/usr/bin/tracedecay daemon run --socket \"/run/unterminated\n";

    assert_eq!(
        super::unit_file::socket_path_from_service_unit(unit),
        None,
        "an ExecStart line the tokenizer rejects must fall back to None, not garbage"
    );
}

fn remote_tls_config(
    listen: &str,
    certificate_chain: impl Into<PathBuf>,
    private_key: impl Into<PathBuf>,
) -> crate::RemoteBrainTlsConfig {
    crate::RemoteBrainTlsConfig::from_optional_parts(
        Some(listen.parse().expect("listener address")),
        Some(certificate_chain.into()),
        Some(private_key.into()),
    )
    .expect("valid Remote Brain TLS service configuration")
    .expect("enabled Remote Brain TLS service configuration")
}

#[test]
fn partial_systemd_remote_tls_arguments_fail_closed() {
    let unit = "ExecStart=/usr/bin/tracedecay daemon run --remote-listen 192.0.2.10:7443";

    assert!(super::unit_file::remote_tls_from_service_unit(unit).is_err());
}

#[test]
fn managed_service_rejects_relative_remote_tls_paths() {
    let remote_tls = remote_tls_config("192.0.2.10:7443", "server.pem", "server-key.pem");

    let error = super::service_spec_with_remote_tls(
        &ProfileRoot::under_home("/home/fixture"),
        "/usr/local/bin/tracedecay",
        None,
        Some(remote_tls),
    )
    .expect_err("relative TLS paths must not depend on a service working directory");

    assert!(error.to_string().contains("must be absolute"));
}

#[test]
fn managed_service_rejects_remote_tls_path_control_characters() {
    let fixture = TempDir::new().expect("Remote Brain TLS fixture");
    let certificate_chain = fixture.path().join("server.pem");
    let private_key = fixture.path().join("server-key.pem");
    std::fs::write(&certificate_chain, b"certificate chain").expect("certificate fixture");
    std::fs::write(&private_key, b"private key").expect("private key fixture");
    let mut injected_certificate = certificate_chain.into_os_string();
    injected_certificate.push("\nEnvironment=INJECTED");
    let remote_tls = remote_tls_config(
        "192.0.2.10:7443",
        PathBuf::from(injected_certificate),
        private_key,
    );

    let error = super::service_spec_with_remote_tls(
        &ProfileRoot::under_home("/home/fixture"),
        fixture.path().join("tracedecay"),
        None,
        Some(remote_tls),
    )
    .expect_err("control characters must not enter a service definition");

    assert!(error.to_string().contains("control character"));
}

#[test]
fn duplicate_systemd_remote_tls_arguments_fail_closed() {
    let unit = "ExecStart=/usr/bin/tracedecay daemon run --remote-listen 192.0.2.10:7443 --remote-listen 192.0.2.11:7443 --remote-tls-cert /etc/server.pem --remote-tls-key /etc/server-key.pem";

    assert!(super::unit_file::remote_tls_from_service_unit(unit).is_err());
}

#[test]
fn parsed_systemd_remote_tls_paths_are_validated_before_refresh() {
    let relative = "ExecStart=/usr/bin/tracedecay daemon run --remote-listen 192.0.2.10:7443 --remote-tls-cert server.pem --remote-tls-key server-key.pem";
    let control = "ExecStart=/usr/bin/tracedecay daemon run --remote-listen 192.0.2.10:7443 --remote-tls-cert \"/etc/server.pem\tInjected\" --remote-tls-key /etc/server-key.pem";
    let ambiguous_escape = r#"ExecStart=/usr/bin/tracedecay daemon run --remote-listen 192.0.2.10:7443 --remote-tls-cert "/etc/server\tname.pem" --remote-tls-key /etc/server-key.pem"#;

    assert!(super::unit_file::remote_tls_from_service_unit(relative).is_err());
    assert!(super::unit_file::remote_tls_from_service_unit(control).is_err());
    assert!(super::unit_file::remote_tls_from_service_unit(ambiguous_escape).is_err());
}

#[cfg(unix)]
#[test]
fn managed_service_rejects_non_unicode_remote_tls_paths() {
    use std::os::unix::ffi::OsStringExt;

    let certificate = std::ffi::OsString::from_vec(vec![b'/', b'e', b't', b'c', b'/', 0xff]);
    let remote_tls = remote_tls_config(
        "192.0.2.10:7443",
        PathBuf::from(certificate),
        "/etc/server-key.pem",
    );

    let error = super::service_spec_with_remote_tls(
        &ProfileRoot::under_home("/home/fixture"),
        "/usr/local/bin/tracedecay",
        None,
        Some(remote_tls),
    )
    .expect_err("non-Unicode TLS paths must not be rendered lossily");

    assert!(error.to_string().contains("valid Unicode"));
}

#[cfg(unix)]
#[test]
fn parsed_launchd_remote_tls_paths_are_validated_before_refresh() {
    let plist = "<key>ProgramArguments</key><array><string>/usr/bin/tracedecay</string><string>daemon</string><string>run</string><string>--remote-listen</string><string>192.0.2.10:7443</string><string>--remote-tls-cert</string><string>server.pem</string><string>--remote-tls-key</string><string>/etc/server-key.pem</string></array>";

    assert!(super::unit_file::remote_tls_from_launchd_plist(plist).is_err());
}

#[cfg(unix)]
#[test]
fn render_launchd_plist_escapes_xml_and_parser_unescapes_socket_path() {
    let profile_dir = tempfile::TempDir::new().expect("profile temp dir");
    let home = tempfile::TempDir::new().expect("home temp dir");
    let profile = ProfileRoot::new(profile_dir.path()).with_home(home.path());
    let socket_path = PathBuf::from("/tmp/trace<decay>&\"socket'.sock");
    let spec = DaemonServiceSpec {
        tracedecay_bin: PathBuf::from("/opt/trace&decay/bin/tracedecay"),
        socket_path: socket_path.clone(),
        data_dir_override: None,
        profile: profile.clone(),
        remote_tls: None,
        memory: DaemonServiceMemoryLimitsV1::for_physical_memory(64 << 30),
    };

    let plist = spec.render_launchd_plist().expect("launchd plist");

    assert!(plist.contains("/opt/trace&amp;decay/bin/tracedecay"));
    assert!(plist.contains("/tmp/trace&lt;decay&gt;&amp;&quot;socket&apos;.sock"));
    assert_eq!(
        super::unit_file::socket_path_from_launchd_plist(&plist),
        Some(socket_path)
    );
}

#[test]
fn socket_path_from_launchd_plist_returns_none_for_malformed_input() {
    assert_eq!(
        super::unit_file::socket_path_from_launchd_plist("<plist></plist>"),
        None
    );
    assert_eq!(
        super::unit_file::socket_path_from_launchd_plist(
            "<key>ProgramArguments</key><array><string>tracedecay</string></array>"
        ),
        None
    );
}

#[cfg(unix)]
#[test]
fn launchd_plist_env_value_round_trips_data_dir_override() {
    let profile_dir = tempfile::TempDir::new().expect("profile temp dir");
    let home = tempfile::TempDir::new().expect("home temp dir");
    let profile = ProfileRoot::under_home(home.path());
    let spec = DaemonServiceSpec {
        tracedecay_bin: PathBuf::from("/opt/tracedecay/bin/tracedecay"),
        socket_path: profile_dir.path().join("daemon.sock"),
        data_dir_override: Some(profile_dir.path().to_path_buf()),
        profile: profile.clone(),
        remote_tls: None,
        memory: DaemonServiceMemoryLimitsV1::for_physical_memory(64 << 30),
    };

    let plist = spec.render_launchd_plist().expect("launchd plist");

    assert_eq!(
        super::unit_file::launchd_plist_env_value(&plist, USER_DATA_DIR_ENV),
        Some(profile_dir.path().display().to_string())
    );
    assert_eq!(
        super::unit_file::launchd_plist_env_value(&plist, "MISSING_VAR"),
        None
    );
}

#[cfg(unix)]
mod transient_bootstrap_retry {
    use std::cell::RefCell;
    use std::os::unix::process::ExitStatusExt;
    use std::process::{ExitStatus, Output};
    use std::time::Duration;

    fn output(code: i32, stderr: &str) -> Output {
        Output {
            status: ExitStatus::from_raw(code << 8),
            stdout: Vec::new(),
            stderr: stderr.as_bytes().to_vec(),
        }
    }

    fn eio() -> Output {
        output(5, "Bootstrap failed: 5: Input/output error")
    }

    /// The re-bootstrap race resolves once the booted-out job drains, so a
    /// transient EIO retries with backoff and the eventual success wins.
    #[test]
    fn retries_the_eio_race_until_bootstrap_succeeds() {
        let outputs = RefCell::new(vec![output(0, ""), eio(), eio()]);
        let sleeps = RefCell::new(Vec::new());

        super::super::runner::retry_transient_bootstrap(
            &["bootstrap", "gui/501", "plist"],
            || Ok(outputs.borrow_mut().pop().expect("scripted output")),
            |backoff| sleeps.borrow_mut().push(backoff),
        )
        .expect("transient bootstrap race must recover");

        assert!(
            outputs.borrow().is_empty(),
            "all scripted attempts consumed"
        );
        assert_eq!(
            sleeps.borrow().as_slice(),
            [Duration::from_millis(200), Duration::from_millis(400)],
            "backoff must grow between transient retries"
        );
    }

    /// Any other bootstrap failure is not the drain race and must propagate
    /// on the first attempt without sleeping.
    #[test]
    fn non_transient_bootstrap_failure_fails_immediately() {
        let mut attempts = 0;

        let error = super::super::runner::retry_transient_bootstrap(
            &["bootstrap", "gui/501", "plist"],
            || {
                attempts += 1;
                Ok(output(
                    125,
                    "Bootstrap failed: 125: Domain does not support specified action",
                ))
            },
            |_| panic!("non-transient failures must not back off"),
        )
        .expect_err("non-transient bootstrap failure must propagate");

        assert_eq!(attempts, 1);
        assert!(error.to_string().contains("Bootstrap failed: 125"));
    }

    /// The retry is bounded: a persistent EIO surfaces the real failure
    /// after the attempt budget instead of spinning forever.
    #[test]
    fn persistent_eio_fails_after_the_bounded_attempts() {
        let mut attempts = 0;
        let sleeps = RefCell::new(Vec::new());

        let error = super::super::runner::retry_transient_bootstrap(
            &["bootstrap", "gui/501", "plist"],
            || {
                attempts += 1;
                Ok(eio())
            },
            |backoff| sleeps.borrow_mut().push(backoff),
        )
        .expect_err("persistent EIO must eventually propagate");

        assert_eq!(attempts, 5);
        assert_eq!(
            sleeps.borrow().as_slice(),
            [
                Duration::from_millis(200),
                Duration::from_millis(400),
                Duration::from_millis(800),
                Duration::from_millis(1600),
            ],
            "backoff doubles and caps below the final failed attempt"
        );
        assert!(error.to_string().contains("Bootstrap failed: 5"));
    }
}

#[test]
fn launchctl_stderr_not_loaded_matches_known_messages_only() {
    assert!(super::runner::launchctl_stderr_is_not_loaded(
        "Boot-out failed: 3: No such process"
    ));
    assert!(super::runner::launchctl_stderr_is_not_loaded(
        "Could not find service \"com.tracedecay.daemon\" in domain for user gui: 501"
    ));
    assert!(super::runner::launchctl_stderr_is_not_loaded(
        "service is not loaded"
    ));
    assert!(!super::runner::launchctl_stderr_is_not_loaded(
        "Boot-out failed: 5: Input/output error"
    ));
    assert!(!super::runner::launchctl_stderr_is_not_loaded(""));
}

#[test]
fn launchd_disabled_output_matches_only_the_tracedecay_label() {
    assert!(!super::runner::launchd_disabled_output_contains_label(
        "disabled services = {\n\t\"com.tracedecay.daemon.another-profile\" => true\n}",
        "com.tracedecay.daemon"
    ));
    assert!(super::runner::launchd_disabled_output_contains_label(
        "disabled services = {\n\t\"com.tracedecay.daemon\" => true\n}",
        "com.tracedecay.daemon"
    ));
    assert!(!super::runner::launchd_disabled_output_contains_label(
        "disabled services = {\n\t\"com.tracedecay.daemon\" => false\n}",
        "com.tracedecay.daemon"
    ));
    assert!(!super::runner::launchd_disabled_output_contains_label(
        "disabled services = {\n\t\"com.example.other\" => true\n}",
        "com.tracedecay.daemon"
    ));
}

#[cfg(unix)]
fn assert_path_lookup_skips_non_executable_shadow(program: &str, lifecycle: &str) {
    let dir = TempDir::new().expect("temp dir");
    let shadow_dir = dir.path().join("shadow");
    let executable_dir = dir.path().join("executable");
    std::fs::create_dir_all(&shadow_dir).expect("shadow dir");
    std::fs::create_dir_all(&executable_dir).expect("executable dir");

    let shadow = shadow_dir.join(program);
    std::fs::write(&shadow, "#!/bin/sh\nexit 1\n").expect("shadow program");
    std::fs::set_permissions(&shadow, std::fs::Permissions::from_mode(0o644))
        .expect("shadow permissions");

    let executable = executable_dir.join(program);
    write_executable_script(&executable, "#!/bin/sh\nexit 0\n").expect("executable program");

    let path_var = std::env::join_paths([shadow_dir, executable_dir]).expect("fixture PATH");
    let resolved = super::runner::require_service_program_on_path(
        program,
        lifecycle,
        Some(path_var.as_os_str()),
    )
    .expect("later executable PATH candidate");

    assert_eq!(
        resolved,
        executable.canonicalize().expect("canonical executable")
    );
}

#[cfg(unix)]
#[test]
fn launchctl_path_lookup_skips_non_executable_shadow() {
    assert_path_lookup_skips_non_executable_shadow("launchctl", "launchd agent management");
}

#[cfg(unix)]
#[test]
fn explicitly_injected_launchd_programs_reject_non_executable_paths() {
    let dir = TempDir::new().expect("temp dir");
    let launchctl = dir.path().join("launchctl");
    let id = dir.path().join("id");
    write_executable_script(&launchctl, "#!/bin/sh\nexit 0\n").expect("launchctl program");
    write_executable_script(&id, "#!/bin/sh\nexit 0\n").expect("id program");

    std::fs::set_permissions(&launchctl, std::fs::Permissions::from_mode(0o644))
        .expect("launchctl permissions");
    let launchctl_error = ServiceRunner::launchd(&launchctl, &id, &fixture_profile(dir.path()))
        .expect_err("explicit launchctl path must remain strict");
    assert!(launchctl_error.to_string().contains("launchctl candidate"));
    assert!(launchctl_error.to_string().contains("not executable"));

    std::fs::set_permissions(&launchctl, std::fs::Permissions::from_mode(0o755))
        .expect("launchctl permissions");
    std::fs::set_permissions(&id, std::fs::Permissions::from_mode(0o644)).expect("id permissions");
    let id_error = ServiceRunner::launchd(&launchctl, &id, &fixture_profile(dir.path()))
        .expect_err("explicit id path must remain strict");
    assert!(id_error.to_string().contains("id candidate"));
    assert!(id_error.to_string().contains("not executable"));
}

#[cfg(target_os = "linux")]
#[test]
fn atomic_service_write_faults_preserve_the_forward_boundary() {
    use super::unit_file::AtomicServiceWriteStep;

    let dir = TempDir::new().expect("temp dir");
    let service_path = dir.path().join("tracedecay.service");
    let old_unit = "[Service]\nExecStart=/old/absolute/tracedecay daemon run\n";
    let new_unit = "[Service]\nExecStart=/new/absolute/tracedecay daemon run\n";
    let steps = [
        AtomicServiceWriteStep::TempWrite,
        AtomicServiceWriteStep::TempFsync,
        AtomicServiceWriteStep::Rename,
        AtomicServiceWriteStep::ParentFsync,
    ];

    for failed_step in steps {
        std::fs::write(&service_path, old_unit).expect("old unit");
        let mut observed = Vec::new();
        let error = super::unit_file::atomic_replace_service_unit_with(
            &service_path,
            new_unit,
            &mut |step| {
                observed.push(step);
                if step == failed_step {
                    Err(tracedecay_domain::errors::TraceDecayError::Config {
                        message: format!("injected {step:?} failure"),
                    })
                } else {
                    Ok(())
                }
            },
        )
        .expect_err("fault must stop the atomic replacement");

        assert!(error.to_string().contains("injected"));
        let selected = std::fs::read_to_string(&service_path).expect("selected unit");
        if failed_step == AtomicServiceWriteStep::ParentFsync {
            assert_eq!(selected, new_unit, "rename is the visibility boundary");
        } else {
            assert_eq!(selected, old_unit, "old unit must remain selected");
        }
        let leftovers = std::fs::read_dir(dir.path())
            .expect("service parent")
            .filter_map(Result::ok)
            .filter(|entry| entry.path() != service_path)
            .count();
        assert_eq!(leftovers, 0, "temporary unit must be cleaned up");
    }
}

#[cfg(target_os = "linux")]
#[test]
fn atomic_service_write_sets_permissions_and_orders_durability_steps() {
    use super::unit_file::AtomicServiceWriteStep;

    let dir = TempDir::new().expect("temp dir");
    let service_path = dir.path().join("tracedecay.service");
    let mut observed = Vec::new();

    super::unit_file::atomic_replace_service_unit_with(&service_path, "new unit\n", &mut |step| {
        observed.push(step);
        Ok(())
    })
    .expect("atomic service write");

    assert_eq!(
        observed,
        vec![
            AtomicServiceWriteStep::TempWrite,
            AtomicServiceWriteStep::TempFsync,
            AtomicServiceWriteStep::Rename,
            AtomicServiceWriteStep::ParentFsync,
        ]
    );
    assert_eq!(
        std::fs::metadata(&service_path)
            .expect("service metadata")
            .permissions()
            .mode()
            & 0o777,
        0o644
    );
}

#[cfg(target_os = "linux")]
#[test]
fn refresh_installed_service_skips_missing_unit() {
    let dir = TempDir::new().expect("temp dir");
    let config_home = dir.path().join("config");
    let fake_bin = dir.path().join("bin");
    let home = dir.path().join("home");
    std::fs::create_dir_all(&fake_bin).expect("fake bin dir");
    std::fs::create_dir_all(&home).expect("home dir");
    let systemctl = fake_bin.join("systemctl");
    write_executable_script(&systemctl, "#!/bin/sh\nexit 0\n").expect("fake systemctl");
    let runner = ServiceRunner::systemd(&systemctl, &fixture_profile(dir.path()))
        .expect("fixture systemd runner");

    let profile = fixture_profile(dir.path());
    let spec = DaemonServiceSpec {
        tracedecay_bin: PathBuf::from("/opt/tracedecay/bin/tracedecay"),
        socket_path: PathBuf::from("/run/user/1000/tracedecay.sock"),
        data_dir_override: None,
        profile: profile.clone(),
        remote_tls: None,
        memory: DaemonServiceMemoryLimitsV1::for_physical_memory(64 << 30),
    };

    let service_path = config_home.join("systemd/user").join("tracedecay.service");
    let outcome = refresh_in_quiesced_window(runner, &spec).expect("refresh service");

    assert_eq!(outcome, None);
    assert!(!service_path.exists());
}

#[cfg(target_os = "linux")]
#[test]
fn post_update_rejects_reachable_unmanaged_daemon() {
    let dir = TempDir::new().expect("temp dir");
    let data_dir = dir.path().join("profile");
    let config_home = dir.path().join("config");
    std::fs::create_dir_all(&data_dir).expect("data dir");
    let profile = ProfileRoot::new(&data_dir).with_xdg_config_home(&config_home);
    let socket_path = super::default_socket_path(profile.data_dir()).expect("default socket");
    let _listener = std::os::unix::net::UnixListener::bind(&socket_path).expect("bind socket");
    let fake_bin = dir.path().join("bin");
    std::fs::create_dir_all(&fake_bin).expect("fake bin dir");
    fake_service_program(&fake_bin, "systemctl", "#!/bin/sh\nexit 1\n");
    let _path_guard = tracedecay_runtime_core::config::HostProgramSearchPathGuard::set(&fake_bin);

    let runner = ServiceRunner::current_for_installed_unit(&profile).expect("deferred runner");
    let error = super::quiesce_installed_service_before_lease_with_runner(
        &profile,
        &runner,
        TEST_BUILD_VERSION,
    )
    .expect_err("unmanaged daemon must block post-update mutations");

    assert!(error.to_string().contains("unmanaged daemon"));
    assert!(error.to_string().contains("stop"));
}

/// A Linux host without systemd (a container) has no managed unit, so
/// maintenance that only quiesces an installed unit must not need `systemctl`;
/// a lifecycle command that drives the unit still reports it missing.
#[cfg(target_os = "linux")]
#[test]
fn maintenance_without_an_installed_unit_does_not_need_systemctl() {
    let dir = TempDir::new().expect("temp dir");
    let data_dir = dir.path().join("profile");
    std::fs::create_dir_all(&data_dir).expect("data dir");
    let profile = ProfileRoot::new(&data_dir).with_xdg_config_home(dir.path().join("config"));
    let empty_bin = dir.path().join("bin");
    std::fs::create_dir_all(&empty_bin).expect("empty bin dir");
    let _path_guard = tracedecay_runtime_core::config::HostProgramSearchPathGuard::set(&empty_bin);

    let runner = ServiceRunner::current_for_installed_unit(&profile).expect("deferred runner");
    assert_eq!(
        super::quiesce_installed_service_before_lease_with_runner(
            &profile,
            &runner,
            TEST_BUILD_VERSION
        )
        .expect("quiesce without a unit"),
        DaemonServiceState::Missing
    );
    assert_eq!(
        super::verify_installed_service_quiesced_under_lease(&profile)
            .expect("verify without a unit"),
        DaemonServiceState::Missing
    );
    let error = runner
        .stop(TEST_BUILD_VERSION)
        .expect_err("driving the service manager still needs systemctl");
    assert!(
        error
            .to_string()
            .contains("host CLI `systemctl` is unavailable"),
        "{error}"
    );
}

#[cfg(target_os = "linux")]
#[test]
fn refresh_installed_service_preserves_existing_socket_path() {
    let dir = TempDir::new().expect("temp dir");
    let config_home = dir.path().join("config");
    let fake_bin = dir.path().join("bin");
    let home = dir.path().join("home");
    std::fs::create_dir_all(&fake_bin).expect("fake bin dir");
    std::fs::create_dir_all(&home).expect("home dir");

    let systemctl = fake_bin.join("systemctl");
    let log = dir.path().join("systemctl.log");
    let stopped = dir.path().join("systemctl.stopped");
    write_executable_script(
            &systemctl,
            bake_script_paths(
            fake_systemctl!("printf '%s\\n' \"$*\" >> \"$TRACEDECAY_SYSTEMCTL_LOG\"\n[ \"$2\" = is-enabled ] && echo enabled\n[ \"$2\" = is-active ] && [ -f \"$TRACEDECAY_SYSTEMCTL_STOPPED\" ] && { echo inactive; exit 3; }\n[ \"$2\" = stop ] && touch \"$TRACEDECAY_SYSTEMCTL_STOPPED\"\n[ \"$2\" = start ] && rm -f \"$TRACEDECAY_SYSTEMCTL_STOPPED\"\n[ \"$2\" = is-active ] && echo active\nexit 0\n"),
            &[("TRACEDECAY_SYSTEMCTL_LOG", &log), ("TRACEDECAY_SYSTEMCTL_STOPPED", &stopped)],
        ),
        )
        .expect("fake systemctl");
    let runner = ServiceRunner::systemd(&systemctl, &fixture_profile(dir.path()))
        .expect("fixture systemd runner");

    let profile = fixture_profile(dir.path());

    let service_path = config_home.join("systemd/user").join("tracedecay.service");
    std::fs::create_dir_all(service_path.parent().expect("service parent")).expect("service dir");
    let custom_socket = dir.path().join("custom-tracedecay.sock");
    std::fs::write(
        &service_path,
        format!(
            "[Unit]\n\
             Description=TraceDecay daemon\n\
             \n\
             [Service]\n\
             ExecStart=/old/tracedecay daemon run --socket {} --remote-listen 192.0.2.10:7443 --remote-tls-cert \"/etc/trace decay/server.pem\" --remote-tls-key \"/etc/trace decay/server-key.pem\"\n",
            custom_socket.display()
        ),
    )
    .expect("existing service unit");

    let spec = DaemonServiceSpec {
        tracedecay_bin: PathBuf::from("/opt/tracedecay/bin/tracedecay"),
        socket_path: PathBuf::from("/run/user/1000/tracedecay.sock"),
        data_dir_override: None,
        profile: profile.clone(),
        remote_tls: None,
        memory: DaemonServiceMemoryLimitsV1::for_physical_memory(64 << 30),
    };

    let previous_state = super::quiesce_installed_service_before_lease_with_runner(
        &profile,
        &runner,
        TEST_BUILD_VERSION,
    )
    .expect("quiesce installed service");
    let outcome = super::refresh_installed_service_with_state_and_runner(
        &runner,
        &spec,
        DaemonServiceState::StoppedEnabled,
        TEST_BUILD_VERSION,
    )
    .expect("refresh service");
    let authority = seed_socket_authority(&custom_socket);
    let listener = UnixListener::bind(&custom_socket).expect("bind managed daemon socket");
    let (_served, _) = serve_identity_probes(
        listener,
        vec![TEST_BUILD_VERSION],
        authority.auth_token().to_owned(),
    );
    super::restore_installed_service_after_update_with_runner(
        &profile,
        &runner,
        previous_state,
        TEST_BUILD_VERSION,
    )
    .expect("restore service state");

    assert_eq!(
        outcome,
        Some(super::DaemonServiceRefreshResult {
            service_path: service_path.clone(),
            endpoint_path: custom_socket.clone(),
        })
    );
    let unit = std::fs::read_to_string(service_path).expect("service unit");
    assert!(unit.contains(&format!(
        "ExecStart=/opt/tracedecay/bin/tracedecay daemon run --socket {}",
        custom_socket.display()
    )));
    assert!(!unit.contains("/run/user/1000/tracedecay.sock"));
    assert!(unit.contains("--remote-listen \"192.0.2.10:7443\""));
    assert!(unit.contains("--remote-tls-cert \"/etc/trace decay/server.pem\""));
    assert!(unit.contains("--remote-tls-key \"/etc/trace decay/server-key.pem\""));
    let commands = std::fs::read_to_string(log).expect("systemctl log");
    assert!(
        systemctl_log_contains_sequence(
            &commands,
            &[
                "--user is-active tracedecay.service",
                "--user is-enabled tracedecay.service",
                "--user stop tracedecay.service",
                "--user daemon-reload",
                "--user daemon-reload",
                "--user enable tracedecay.service",
                "--user start tracedecay.service",
            ]
        ),
        "refresh must only reload; restore of the previously running-enabled state must reload, enable, and start, got:\n{commands}"
    );
}

#[cfg(target_os = "linux")]
#[test]
fn restore_quiesced_service_starts_existing_unit_without_rewriting_it() {
    let dir = TempDir::new().expect("temp dir");
    let config_home = dir.path().join("config");
    let fake_bin = dir.path().join("bin");
    let home = dir.path().join("home");
    std::fs::create_dir_all(&fake_bin).expect("fake bin dir");
    std::fs::create_dir_all(&home).expect("home dir");

    let systemctl = fake_bin.join("systemctl");
    let log = dir.path().join("systemctl.log");
    write_executable_script(
        &systemctl,
        bake_script_paths(
            fake_systemctl!("printf '%s\\n' \"$*\" >> \"$TRACEDECAY_SYSTEMCTL_LOG\"\n[ \"$2\" = is-enabled ] && echo enabled\n[ \"$2\" = is-active ] && echo active\nexit 0\n"),
            &[("TRACEDECAY_SYSTEMCTL_LOG", &log)],
        ),
    )
    .expect("fake systemctl");
    let runner = ServiceRunner::systemd(&systemctl, &fixture_profile(dir.path()))
        .expect("fixture systemd runner");

    let profile = fixture_profile(dir.path());
    let service_path = config_home.join("systemd/user").join("tracedecay.service");
    std::fs::create_dir_all(service_path.parent().expect("service parent")).expect("service dir");
    let custom_socket = dir.path().join("custom-tracedecay.sock");
    let original_unit = format!(
        "[Service]\nExecStart=/old/tracedecay daemon run --socket {}\n",
        custom_socket.display()
    );
    std::fs::write(&service_path, &original_unit).expect("existing service unit");
    let authority = seed_socket_authority(&custom_socket);
    let listener = UnixListener::bind(&custom_socket).expect("bind managed daemon socket");
    let (served, acknowledged) = serve_identity_probes(
        listener,
        vec![TEST_BUILD_VERSION],
        authority.auth_token().to_owned(),
    );

    super::restore_installed_service_after_update_with_runner(
        &profile,
        &runner,
        DaemonServiceState::RunningEnabled,
        TEST_BUILD_VERSION,
    )
    .expect("restore service");

    acknowledged
        .recv_timeout(std::time::Duration::from_secs(10))
        .expect("identity probe ack");
    assert_eq!(
        std::fs::read_to_string(service_path).expect("service unit"),
        original_unit
    );
    assert!(
        served.load(Ordering::SeqCst) >= 1,
        "restore success must be backed by an authenticated identity answer"
    );
    let commands = std::fs::read_to_string(log).expect("systemctl log");
    assert!(
        systemctl_log_contains_sequence(
            &commands,
            &[
                "--user daemon-reload",
                "--user enable tracedecay.service",
                "--user start tracedecay.service",
            ]
        ),
        "restore of a previously-running unit must enable and start, got:\n{commands}"
    );
}

#[cfg(target_os = "linux")]
#[test]
fn restore_after_update_does_not_activate_a_held_stopped_unit() {
    let dir = TempDir::new().expect("temp dir");
    let config_home = dir.path().join("config");
    let fake_bin = dir.path().join("bin");
    let home = dir.path().join("home");
    std::fs::create_dir_all(&fake_bin).expect("fake bin dir");
    std::fs::create_dir_all(&home).expect("home dir");

    let systemctl = fake_bin.join("systemctl");
    let log = dir.path().join("systemctl.log");
    write_executable_script(
        &systemctl,
        bake_script_paths(
            fake_systemctl!("printf '%s\\n' \"$*\" >> \"$TRACEDECAY_SYSTEMCTL_LOG\"\n[ \"$2\" = is-enabled ] && echo enabled\n[ \"$2\" = is-active ] && echo active\nexit 0\n"),
            &[("TRACEDECAY_SYSTEMCTL_LOG", &log)],
        ),
    )
    .expect("fake systemctl");
    let runner = ServiceRunner::systemd(&systemctl, &fixture_profile(dir.path()))
        .expect("fixture systemd runner");

    let profile = fixture_profile(dir.path());
    let service_path = config_home.join("systemd/user").join("tracedecay.service");
    std::fs::create_dir_all(service_path.parent().expect("service parent")).expect("service dir");
    let custom_socket = dir.path().join("custom-tracedecay.sock");
    let original_unit = format!(
        "[Service]\nExecStart=/old/tracedecay daemon run --socket {}\n",
        custom_socket.display()
    );
    std::fs::write(&service_path, &original_unit).expect("existing service unit");
    super::restore_installed_service_after_update_with_runner(
        &profile,
        &runner,
        DaemonServiceState::StoppedDisabled,
        TEST_BUILD_VERSION,
    )
    .expect("preserve held stopped service");

    assert_eq!(
        std::fs::read_to_string(service_path).expect("service unit"),
        original_unit,
        "restore must not rewrite a held stopped unit"
    );
    assert!(
        !log.exists()
            || std::fs::read_to_string(&log)
                .expect("systemctl log")
                .is_empty(),
        "restore of a held stopped unit must not invoke systemctl"
    );
}

#[cfg(target_os = "linux")]
#[test]
fn no_start_install_then_refresh_and_restore_has_no_activation_commands() {
    let dir = TempDir::new().expect("temp dir");
    let config_home = dir.path().join("config");
    let fake_bin = dir.path().join("bin");
    let home = dir.path().join("home");
    std::fs::create_dir_all(&fake_bin).expect("fake bin dir");
    std::fs::create_dir_all(&home).expect("home dir");

    let systemctl = fake_bin.join("systemctl");
    let log = dir.path().join("systemctl.log");
    write_executable_script(
        &systemctl,
        bake_script_paths(
            fake_systemctl!("printf '%s\\n' \"$*\" >> \"$TRACEDECAY_SYSTEMCTL_LOG\"\ncase \"$2\" in start|restart|enable) exit 99;; esac\nexit 0\n"),
            &[("TRACEDECAY_SYSTEMCTL_LOG", &log)],
        ),
    )
    .expect("fake systemctl");
    let runner = ServiceRunner::systemd(&systemctl, &fixture_profile(dir.path()))
        .expect("fixture systemd runner");

    let profile = fixture_profile(dir.path());
    let service_path = config_home.join("systemd/user").join("tracedecay.service");
    std::fs::create_dir_all(service_path.parent().expect("service parent")).expect("service dir");
    std::fs::write(
        &service_path,
        "[Service]\nExecStart=/old/tracedecay daemon run --socket /custom/tracedecay.sock\n",
    )
    .expect("existing service unit");
    let spec = DaemonServiceSpec {
        tracedecay_bin: PathBuf::from("/opt/tracedecay/bin/tracedecay"),
        socket_path: PathBuf::from("/custom/tracedecay.sock"),
        data_dir_override: None,
        profile: profile.clone(),
        remote_tls: None,
        memory: DaemonServiceMemoryLimitsV1::for_physical_memory(64 << 30),
    };

    runner
        .install(TEST_BUILD_VERSION)
        .expect("install service without starting it");
    super::refresh_installed_service_with_state_and_runner(
        &runner,
        &spec,
        DaemonServiceState::StoppedDisabled,
        TEST_BUILD_VERSION,
    )
    .expect("refresh held service");
    super::restore_installed_service_after_update_with_runner(
        &profile,
        &runner,
        DaemonServiceState::StoppedDisabled,
        TEST_BUILD_VERSION,
    )
    .expect("preserve no-start install");

    let commands = std::fs::read_to_string(log).expect("systemctl log");
    assert_eq!(
        commands.lines().collect::<Vec<_>>(),
        vec!["--user daemon-reload", "--user daemon-reload"],
        "install --no-start plus update/post-update may reload units but must not start, restart, enable, or enable --now"
    );
}

#[cfg(target_os = "linux")]
#[test]
fn restore_after_update_waits_for_authenticated_daemon_identity() {
    let dir = TempDir::new().expect("temp dir");
    let config_home = dir.path().join("config");
    let fake_bin = dir.path().join("bin");
    let home = dir.path().join("home");
    std::fs::create_dir_all(&fake_bin).expect("fake bin dir");
    std::fs::create_dir_all(&home).expect("home dir");
    let systemctl = fake_bin.join("systemctl");
    write_executable_script(
        &systemctl,
        fake_systemctl!("[ \"$2\" = is-enabled ] && echo enabled\n[ \"$2\" = is-active ] && echo active\nexit 0\n"),
    )
    .expect("fake systemctl");
    let profile = fixture_profile(dir.path());
    let _path_guard = tracedecay_runtime_core::config::HostProgramSearchPathGuard::set(&fake_bin);
    let service_path = config_home.join("systemd/user").join("tracedecay.service");
    std::fs::create_dir_all(service_path.parent().expect("service parent")).expect("service dir");
    let socket_path = dir.path().join("daemon.sock");
    std::fs::write(
        &service_path,
        format!(
            "[Service]\nExecStart=/old/tracedecay daemon run --socket {}\n",
            socket_path.display()
        ),
    )
    .expect("existing service unit");
    let authority = seed_socket_authority(&socket_path);
    let listener = UnixListener::bind(&socket_path).expect("bind managed daemon socket");
    // The first identity answer is a stale daemon; restore must keep polling
    // until the expected version answers instead of trusting the systemctl
    // exit status.
    let (served, acknowledged) = serve_identity_probes(
        listener,
        vec!["0.0.0-stale", TEST_BUILD_VERSION],
        authority.auth_token().to_owned(),
    );

    super::restore_installed_service_after_update_with_runner(
        &profile,
        &ServiceRunner::current_for_installed_unit(&profile).expect("installed unit runner"),
        DaemonServiceState::RunningEnabled,
        TEST_BUILD_VERSION,
    )
    .expect("restore must succeed once the daemon answers the expected identity");

    acknowledged
        .recv_timeout(std::time::Duration::from_secs(10))
        .expect("identity probe ack");
    acknowledged
        .recv_timeout(std::time::Duration::from_secs(10))
        .expect("identity probe ack");
    assert_eq!(
        served.load(Ordering::SeqCst),
        2,
        "restore must consume the stale identity answer and re-poll until the expected version"
    );
}

#[cfg(target_os = "linux")]
#[test]
fn start_service_reloads_units_and_requires_authenticated_identity() {
    let dir = TempDir::new().expect("temp dir");
    let config_home = dir.path().join("config");
    let fake_bin = dir.path().join("bin");
    let home = dir.path().join("home");
    std::fs::create_dir_all(&fake_bin).expect("fake bin dir");
    std::fs::create_dir_all(&home).expect("home dir");
    let systemctl = fake_bin.join("systemctl");
    let log = dir.path().join("systemctl.log");
    // The started marker begins absent (unit stopped) and `start` creates it
    // with shell redirection: PATH holds only the fake bin dir, so external
    // commands like `rm`/`touch` are unavailable inside the script.
    let started = dir.path().join("systemctl.started");
    write_executable_script(
            &systemctl,
            bake_script_paths(
            fake_systemctl!("printf '%s\\n' \"$*\" >> \"$TRACEDECAY_SYSTEMCTL_LOG\"\n[ \"$2\" = is-enabled ] && echo enabled\n[ \"$2\" = is-active ] && [ ! -f \"$TRACEDECAY_SYSTEMCTL_STARTED\" ] && { echo inactive; exit 3; }\n[ \"$2\" = start ] && : > \"$TRACEDECAY_SYSTEMCTL_STARTED\"\n[ \"$2\" = is-active ] && echo active\nexit 0\n"),
            &[("TRACEDECAY_SYSTEMCTL_LOG", &log), ("TRACEDECAY_SYSTEMCTL_STARTED", &started)],
        ),
        )
        .expect("fake systemctl");
    let profile = fixture_profile(dir.path());
    let _path_guard = tracedecay_runtime_core::config::HostProgramSearchPathGuard::set(&fake_bin);
    let service_path = config_home.join("systemd/user").join("tracedecay.service");
    std::fs::create_dir_all(service_path.parent().expect("service parent")).expect("service dir");
    let socket_path = dir.path().join("daemon.sock");
    std::fs::write(
        &service_path,
        format!(
            "[Service]\nExecStart=/old/tracedecay daemon run --socket {}\n",
            socket_path.display()
        ),
    )
    .expect("existing service unit");
    let authority = seed_socket_authority(&socket_path);
    let listener = UnixListener::bind(&socket_path).expect("bind managed daemon socket");
    let (served, acknowledged) = serve_identity_probes(
        listener,
        vec![TEST_BUILD_VERSION],
        authority.auth_token().to_owned(),
    );

    super::start_service(&profile, TEST_BUILD_VERSION).expect("start service");

    acknowledged
        .recv_timeout(std::time::Duration::from_secs(10))
        .expect("identity probe ack");
    let commands = std::fs::read_to_string(log).expect("systemctl log");
    assert!(
        systemctl_log_contains_sequence(
            &commands,
            &["--user daemon-reload", "--user start tracedecay.service"]
        ),
        "start must reload the unit definition before starting it, got:\n{commands}"
    );
    assert!(
        served.load(Ordering::SeqCst) >= 1,
        "start success must be backed by an authenticated identity answer"
    );
}

#[cfg(target_os = "linux")]
#[test]
fn wait_for_installed_service_state_rejects_identity_mismatch_at_the_deadline() {
    let dir = TempDir::new().expect("temp dir");
    let config_home = dir.path().join("config");
    let fake_bin = dir.path().join("bin");
    let home = dir.path().join("home");
    std::fs::create_dir_all(&fake_bin).expect("fake bin dir");
    std::fs::create_dir_all(&home).expect("home dir");
    let systemctl = fake_bin.join("systemctl");
    write_executable_script(
        &systemctl,
        fake_systemctl!("[ \"$2\" = is-enabled ] && echo enabled\n[ \"$2\" = is-active ] && echo active\nexit 0\n"),
    )
    .expect("fake systemctl");
    let runner = ServiceRunner::systemd(&systemctl, &fixture_profile(dir.path()))
        .expect("fixture systemd runner");
    let profile = fixture_profile(dir.path());
    let service_path = config_home.join("systemd/user").join("tracedecay.service");
    std::fs::create_dir_all(service_path.parent().expect("service parent")).expect("service dir");
    let socket_path = dir.path().join("daemon.sock");
    std::fs::write(
        &service_path,
        format!(
            "[Service]\nExecStart=/old/tracedecay daemon run --socket {}\n",
            socket_path.display()
        ),
    )
    .expect("existing service unit");
    let authority = seed_socket_authority(&socket_path);
    let listener = UnixListener::bind(&socket_path).expect("bind managed daemon socket");
    let (_served, _) = serve_identity_probes(
        listener,
        vec!["0.0.0-stale"],
        authority.auth_token().to_owned(),
    );

    let error = super::wait_for_installed_service_state_with(
        &profile,
        &runner,
        DaemonServiceState::RunningEnabled,
        TEST_BUILD_VERSION,
        std::time::Duration::from_millis(700),
    )
    .expect_err("a daemon that never answers the expected version must fail the wait");

    assert!(
        error.to_string().contains("did not return to"),
        "failure must name the state the daemon never reached, got: {error}"
    );
    assert!(
        error.to_string().contains("identity mismatch"),
        "failure must surface the mismatched identity, got: {error}"
    );
}

#[cfg(target_os = "linux")]
#[test]
fn wait_for_installed_service_state_rejects_unresponsive_socket_at_the_deadline() {
    let dir = TempDir::new().expect("temp dir");
    let config_home = dir.path().join("config");
    let fake_bin = dir.path().join("bin");
    let home = dir.path().join("home");
    std::fs::create_dir_all(&fake_bin).expect("fake bin dir");
    std::fs::create_dir_all(&home).expect("home dir");
    let systemctl = fake_bin.join("systemctl");
    write_executable_script(
        &systemctl,
        fake_systemctl!("[ \"$2\" = is-enabled ] && echo enabled\n[ \"$2\" = is-active ] && echo active\nexit 0\n"),
    )
    .expect("fake systemctl");
    let runner = ServiceRunner::systemd(&systemctl, &fixture_profile(dir.path()))
        .expect("fixture systemd runner");
    let profile = fixture_profile(dir.path());
    let service_path = config_home.join("systemd/user").join("tracedecay.service");
    std::fs::create_dir_all(service_path.parent().expect("service parent")).expect("service dir");
    let socket_path = dir.path().join("daemon.sock");
    std::fs::write(
        &service_path,
        format!(
            "[Service]\nExecStart=/old/tracedecay daemon run --socket {}\n",
            socket_path.display()
        ),
    )
    .expect("existing service unit");
    // Leave a socket file behind with nothing listening: the reported-running
    // unit never serves it, so the wait must fail instead of trusting the
    // service manager's state alone.
    bind_stale_socket(&socket_path);

    let error = super::wait_for_installed_service_state_with(
        &profile,
        &runner,
        DaemonServiceState::RunningEnabled,
        TEST_BUILD_VERSION,
        std::time::Duration::from_millis(600),
    )
    .expect_err("a daemon that never serves its socket must fail the wait");

    assert!(
        error.to_string().contains("did not return to"),
        "failure must name the state the daemon never reached, got: {error}"
    );
}

#[cfg(target_os = "linux")]
#[test]
fn restore_after_update_leaves_masked_and_missing_units_untouched() {
    let dir = TempDir::new().expect("temp dir");
    let config_home = dir.path().join("config");
    let fake_bin = dir.path().join("bin");
    let home = dir.path().join("home");
    std::fs::create_dir_all(&fake_bin).expect("fake bin dir");
    std::fs::create_dir_all(&home).expect("home dir");

    let systemctl = fake_bin.join("systemctl");
    let log = dir.path().join("systemctl.log");
    write_executable_script(
        &systemctl,
        bake_script_paths(
            fake_systemctl!("printf '%s\\n' \"$*\" >> \"$TRACEDECAY_SYSTEMCTL_LOG\"\nexit 0\n"),
            &[("TRACEDECAY_SYSTEMCTL_LOG", &log)],
        ),
    )
    .expect("fake systemctl");
    let runner = ServiceRunner::systemd(&systemctl, &fixture_profile(dir.path()))
        .expect("fixture systemd runner");

    let profile = fixture_profile(dir.path());

    super::restore_installed_service_after_update_with_runner(
        &profile,
        &runner,
        DaemonServiceState::Missing,
        TEST_BUILD_VERSION,
    )
    .expect("missing stays missing");
    assert!(
        !log.exists()
            || std::fs::read_to_string(&log)
                .expect("systemctl log")
                .is_empty(),
        "missing must not invoke systemctl"
    );

    let service_path = config_home.join("systemd/user").join("tracedecay.service");
    std::fs::create_dir_all(service_path.parent().expect("service parent")).expect("service dir");
    std::fs::write(
        &service_path,
        "[Service]\nExecStart=/old/tracedecay daemon run\n",
    )
    .expect("masked unit");

    super::restore_installed_service_after_update_with_runner(
        &profile,
        &runner,
        DaemonServiceState::Masked,
        TEST_BUILD_VERSION,
    )
    .expect("masked stays masked");
    assert!(
        !log.exists()
            || std::fs::read_to_string(&log)
                .expect("systemctl log")
                .is_empty(),
        "masked must not invoke systemctl"
    );
}

#[cfg(target_os = "linux")]
#[test]
fn refresh_installed_service_preserves_stopped_state() {
    let dir = TempDir::new().expect("temp dir");
    let config_home = dir.path().join("config");
    let fake_bin = dir.path().join("bin");
    let home = dir.path().join("home");
    std::fs::create_dir_all(&fake_bin).expect("fake bin dir");
    std::fs::create_dir_all(&home).expect("home dir");
    let systemctl = fake_bin.join("systemctl");
    let log = dir.path().join("systemctl.log");
    write_executable_script(
            &systemctl,
            bake_script_paths(
            fake_systemctl!("printf '%s\\n' \"$*\" >> \"$TRACEDECAY_SYSTEMCTL_LOG\"\n[ \"$2\" = is-active ] && { echo inactive; exit 3; }\n[ \"$2\" = is-enabled ] && echo enabled\n[ \"$2\" = is-active ] && echo active\nexit 0\n"),
            &[("TRACEDECAY_SYSTEMCTL_LOG", &log)],
        ),
        )
        .expect("fake systemctl");
    let runner = ServiceRunner::systemd(&systemctl, &fixture_profile(dir.path()))
        .expect("fixture systemd runner");
    let profile = fixture_profile(dir.path());
    let service_path = config_home.join("systemd/user").join("tracedecay.service");
    std::fs::create_dir_all(service_path.parent().expect("service parent")).expect("service dir");
    std::fs::write(
        &service_path,
        "[Service]\nExecStart=/old/tracedecay daemon run --socket /custom/tracedecay.sock\n",
    )
    .expect("existing service unit");
    let spec = DaemonServiceSpec {
        tracedecay_bin: PathBuf::from("/opt/tracedecay/bin/tracedecay"),
        socket_path: PathBuf::from("/run/user/1000/tracedecay.sock"),
        data_dir_override: None,
        profile: profile.clone(),
        remote_tls: None,
        memory: DaemonServiceMemoryLimitsV1::for_physical_memory(64 << 30),
    };

    refresh_in_quiesced_window(runner, &spec).expect("refresh service");

    let commands = std::fs::read_to_string(log).expect("systemctl log");
    assert!(commands.contains("--user is-active tracedecay.service"));
    assert!(
        !commands.contains("enable tracedecay.service"),
        "a stopped-enabled service is already enabled; refresh must not mutate its lifecycle"
    );
    assert!(!commands.contains("restart tracedecay.service"));
}

#[cfg(target_os = "linux")]
#[test]
fn systemd_service_state_detects_runtime_mask() {
    let dir = TempDir::new().expect("temp dir");
    let fake_bin = dir.path().join("bin");
    std::fs::create_dir_all(&fake_bin).expect("fake bin dir");
    let systemctl = fake_bin.join("systemctl");
    write_executable_script(
            &systemctl,
            "#!/bin/sh\n[ \"$2\" = show ] && { echo /dev/null; exit 0; }\n[ \"$2\" = is-active ] && { echo inactive; exit 3; }\n[ \"$2\" = is-enabled ] && { echo masked-runtime; exit 1; }\n[ \"$2\" = is-active ] && echo active\nexit 0\n",
        )
        .expect("fake systemctl");
    let runner = ServiceRunner::systemd(&systemctl, &fixture_profile(dir.path()))
        .expect("fixture systemd runner");

    assert_eq!(
        runner.service_state().expect("systemd service state"),
        DaemonServiceState::Masked
    );
}

#[cfg(target_os = "linux")]
#[test]
fn refresh_preserves_persistent_systemd_mask_symlink() {
    let dir = TempDir::new().expect("temp dir");
    let config_home = dir.path().join("config");
    let home = dir.path().join("home");
    std::fs::create_dir_all(&home).expect("home dir");
    let fake_bin = dir.path().join("bin");
    std::fs::create_dir_all(&fake_bin).expect("fake bin dir");
    fake_service_program(&fake_bin, "systemctl", "#!/bin/sh\nexit 1\n");
    let _path_guard = tracedecay_runtime_core::config::HostProgramSearchPathGuard::set(&fake_bin);
    let profile = fixture_profile(dir.path());
    let service_path = config_home.join("systemd/user").join("tracedecay.service");
    std::fs::create_dir_all(service_path.parent().expect("service parent")).expect("service dir");
    std::os::unix::fs::symlink("/dev/null", &service_path).expect("mask service");
    let spec = DaemonServiceSpec {
        tracedecay_bin: PathBuf::from("/opt/tracedecay/bin/tracedecay"),
        socket_path: PathBuf::from("/run/user/1000/tracedecay.sock"),
        data_dir_override: None,
        profile: profile.clone(),
        remote_tls: None,
        memory: DaemonServiceMemoryLimitsV1::for_physical_memory(64 << 30),
    };

    let error = super::refresh_installed_service_under_lease_with_state(
        &spec,
        DaemonServiceState::Masked,
        TEST_BUILD_VERSION,
    )
    .expect_err("persistent mask must not be overwritten");

    assert!(error.to_string().contains("persistently masked"));
    assert_eq!(
        std::fs::read_link(service_path).unwrap(),
        PathBuf::from("/dev/null")
    );
}

#[test]
fn default_socket_path_is_profile_scoped_not_project_scoped() {
    const OVERRIDE_CHILD: &str = "TRACEDECAY_TEST_SOCKET_OVERRIDE_CHILD";
    let profile = tempfile::TempDir::new().expect("profile temp dir");
    let data_dir = profile.path().join(".tracedecay");
    if let Some(override_socket) = std::env::var_os(OVERRIDE_CHILD) {
        assert_eq!(
            super::default_socket_path(&data_dir).expect("override socket path"),
            PathBuf::from(override_socket)
        );
        return;
    }
    let project_a = tempfile::TempDir::new().expect("project a temp dir");
    let project_b = tempfile::TempDir::new().expect("project b temp dir");
    let override_socket = profile.path().join("override.sock");
    let expected_socket = data_dir.join("daemon.sock");

    {
        let _cwd_guard = CurrentDirGuard::set(project_a.path());
        assert_eq!(
            super::default_socket_path(&data_dir).expect("default socket path"),
            expected_socket
        );
    }
    {
        let _cwd_guard = CurrentDirGuard::set(project_b.path());
        assert_eq!(
            super::default_socket_path(&data_dir).expect("default socket path"),
            expected_socket
        );
    }

    // The operator socket override is process environment; a child isolates
    // it from concurrently running tests.
    let status = std::process::Command::new(std::env::current_exe().expect("test binary"))
        .args([
            "--exact",
            "service::tests::default_socket_path_is_profile_scoped_not_project_scoped",
        ])
        .env(OVERRIDE_CHILD, &override_socket)
        .env(SOCKET_ENV, &override_socket)
        .status()
        .expect("run socket override child");
    assert!(status.success(), "the operator socket override must win");
}

/// A profile rooted deep enough to overflow `sockaddr_un` (macOS `SUN_LEN`)
/// must not surface as a daemon that cannot bind its socket. The default
/// endpoint re-derives to a short deterministic per-profile path that daemon
/// and clients converge on independently.
#[cfg(unix)]
#[test]
fn over_long_profile_socket_path_falls_back_to_a_short_deterministic_path() {
    let root = tempfile::TempDir::new().expect("profile temp dir");
    let deep_profile = root.path().join("p".repeat(120)).join(".tracedecay");
    let sibling_profile = root.path().join("q".repeat(120)).join(".tracedecay");

    let first = super::default_socket_path(&deep_profile).expect("fallback socket path");
    assert_eq!(
        first,
        super::default_socket_path(&deep_profile).expect("repeat lookup"),
        "clients and daemon must derive the same endpoint independently"
    );
    assert!(
        tracedecay_daemon_protocol::unix_socket_path_within_limit(&first),
        "fallback endpoint must satisfy the platform socket path limit: {}",
        first.display()
    );
    assert!(
        first.starts_with("/tmp"),
        "fallback endpoint must live under the fixed short base: {}",
        first.display()
    );

    let sibling =
        super::default_socket_path(&sibling_profile).expect("sibling fallback socket path");
    assert_ne!(
        first, sibling,
        "distinct profiles must keep distinct daemon endpoints"
    );
}

#[cfg(unix)]
#[test]
fn short_socket_derivation_uses_the_installed_profile_not_the_shell_profile() {
    let root = tempfile::TempDir::new().expect("profile temp dir");
    let installed_profile = root.path().join("i".repeat(120)).join(".tracedecay");
    let shell_profile = root.path().join("shell-profile");

    let installed_socket = super::default_socket_path_for_profile(&installed_profile);
    let shell_socket = super::default_socket_path(&shell_profile).expect("shell socket path");

    assert!(
        tracedecay_daemon_protocol::unix_socket_path_within_limit(&installed_socket),
        "installed profile endpoint must satisfy the platform limit"
    );
    assert_ne!(installed_socket, shell_socket);
    assert_ne!(installed_socket, installed_profile.join("daemon.sock"));
}

#[cfg(target_os = "linux")]
#[test]
fn socket_advice_names_what_it_observed_about_the_unit() {
    let home = TempDir::new().unwrap();
    let profile = ProfileRoot::under_home(home.path());
    let socket = profile.data_dir().join("daemon.sock");
    let refusal = |profile: &ProfileRoot| {
        let detail = super::unreachable_daemon_detail(profile, &socket);
        (detail.clone(), detail.message())
    };

    assert_eq!(
        refusal(&profile),
        (
            tracedecay_domain::ApplicationProblemDetailV1::DaemonUnreachable {
                socket: socket.display().to_string(),
                named_by: None,
                service_unit: tracedecay_domain::DaemonServiceUnitObservationV1::NotInstalled,
            },
            format!(
                "TraceDecay daemon socket '{}' is not available. No managed TraceDecay daemon service is installed. Run `tracedecay daemon install-service` only if you want a managed daemon.",
                socket.display()
            )
        )
    );

    let unit_dir = home.path().join(".config/systemd/user");
    std::fs::create_dir_all(&unit_dir).unwrap();
    std::fs::write(unit_dir.join("tracedecay.service"), "[Service]\n").unwrap();
    assert_eq!(
        refusal(&profile),
        (
            tracedecay_domain::ApplicationProblemDetailV1::DaemonUnreachable {
                socket: socket.display().to_string(),
                named_by: None,
                service_unit: tracedecay_domain::DaemonServiceUnitObservationV1::Installed {
                    path: unit_dir.join("tracedecay.service").display().to_string(),
                    serves: socket.display().to_string(),
                },
            },
            format!(
                "TraceDecay daemon socket '{}' is not available. The managed TraceDecay daemon service is installed at '{}' and serves this socket; it may be intentionally held, and passive clients do not start it. Check `tracedecay daemon status`, and run `tracedecay daemon start` only if you want it running.",
                socket.display(),
                unit_dir.join("tracedecay.service").display()
            )
        )
    );

    assert_eq!(
        refusal(&ProfileRoot::new(profile.data_dir())).1,
        format!(
            "TraceDecay daemon socket '{}' is not available. This client cannot see whether a managed TraceDecay daemon service is installed (config error: could not determine XDG config directory). Check `tracedecay daemon status` before starting or installing a daemon.",
            socket.display()
        ),
        "a profile with no home cannot see the unit, so it must not claim none is installed"
    );
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn launchd_termination_preserves_ownership_and_enablement() {
    let root = TempDir::new().unwrap();
    let profile = ProfileRoot::under_home(root.path().join("home"));
    let bin = root.path().join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    let id = fake_service_program(&bin, "id", "#!/bin/sh\necho 501\n");
    let plist = super::unit_file::launchd_user_service_path(&profile).unwrap();
    let launchctl = fake_service_program(&bin, "launchctl", "#!/bin/sh\nexit 0\n");
    let runner = ServiceRunner::launchd(&launchctl, &id, &profile).unwrap();
    for (disabled, expected) in [
        (false, DaemonServiceState::StoppingEnabled),
        (true, DaemonServiceState::StoppingDisabled),
    ] {
        write_executable_script(&launchctl, format!(
            "#!/bin/sh\nif [ \"$1\" = print ]; then\n  printf 'path = %s\\nstate = SIGTERMed\\n' '{}'\nelif [ \"$1\" = print-disabled ]; then\n  echo '\"com.tracedecay.daemon\" => {disabled}'\nfi\n",
            plist.display()
        )).unwrap();
        let observed = runner.service_state().unwrap();
        assert_eq!(observed, expected);
        assert!(!observed.is_running());
        assert_eq!(observed.is_enabled(), !disabled);
    }
    write_executable_script(
        &launchctl,
        "#!/bin/sh\necho 'path = /foreign/daemon.plist'\necho 'state = SIGTERMed'\n",
    )
    .unwrap();
    assert!(matches!(
        runner.service_state(),
        Err(tracedecay_domain::errors::TraceDecayError::ServiceUnitNotOwned { .. })
    ));
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn launchd_start_replaces_an_owned_terminating_job() {
    let root = TempDir::new().unwrap();
    let profile = ProfileRoot::under_home(root.path().join("home"));
    let bin = root.path().join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    let id = fake_service_program(&bin, "id", "#!/bin/sh\necho 501\n");
    let plist = super::unit_file::launchd_user_service_path(&profile).unwrap();
    let log = root.path().join("commands");
    let launchctl = fake_service_program(
        &bin,
        "launchctl",
        &format!(
            "#!/bin/sh\nif [ \"$1\" = print ]; then\n  printf 'path = %s\\nstate = SIGTERMed\\n' '{}'\nelse\n  printf '%s\\n' \"$*\" >> '{}'\nfi\n",
            plist.display(),
            log.display()
        ),
    );
    let runner = ServiceRunner::launchd(&launchctl, &id, &profile).unwrap();
    let socket = root.path().join("daemon.sock");
    let _listener = UnixListener::bind(&socket).unwrap();
    runner.start(&plist, &socket, TEST_BUILD_VERSION).unwrap();
    let commands = std::fs::read_to_string(log).unwrap();
    assert!(commands.contains("bootout gui/501/com.tracedecay.daemon"));
    assert!(commands.contains("bootstrap gui/501"));
    assert!(commands.contains("kickstart -k gui/501/com.tracedecay.daemon"));
}

#[cfg(target_os = "macos")]
#[test]
fn launchd_termination_is_not_quiescence_while_the_socket_serves() {
    let root = TempDir::new().unwrap();
    let profile = ProfileRoot::under_home(root.path().join("home"));
    let bin = root.path().join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    let id = fake_service_program(&bin, "id", "#!/bin/sh\necho 501\n");
    std::fs::create_dir_all(profile.data_dir()).unwrap();
    let socket = profile.data_dir().join("daemon.sock");
    let spec = DaemonServiceSpec {
        tracedecay_bin: bin.join("tracedecay"),
        socket_path: socket.clone(),
        data_dir_override: None,
        profile: profile.clone(),
        remote_tls: None,
        memory: DaemonServiceMemoryLimitsV1::for_physical_memory(64 << 30),
    };
    let plist = super::write_service_unit(&spec).unwrap();
    let launchctl = fake_service_program(
        &bin,
        "launchctl",
        &format!(
            "#!/bin/sh\nif [ \"$1\" = print ]; then\n  printf 'path = %s\\nstate = SIGTERMed\\n' '{}'\nfi\n",
            plist.display()
        ),
    );
    let runner = ServiceRunner::launchd(&launchctl, &id, &profile).unwrap();
    let listener = UnixListener::bind(&socket).unwrap();
    let error = super::verify_installed_service_quiesced_under_lease_with_runner(&profile, &runner)
        .unwrap_err();
    assert!(error.to_string().contains("connectable"));
    drop(listener);
    std::fs::remove_file(&socket).unwrap();
    assert_eq!(
        super::verify_installed_service_quiesced_under_lease_with_runner(&profile, &runner)
            .unwrap(),
        DaemonServiceState::StoppingEnabled
    );
}

/// Post-update restores wait on authenticated readiness; a job launchd is
/// still spawning must keep that wait pending instead of failing it.
#[cfg(target_os = "linux")]
#[test]
fn readiness_wait_rides_through_launchd_xpcproxy_startup() {
    let dir = TempDir::new().expect("temp dir");
    let profile = fixture_profile(dir.path());
    let bin = dir.path().join("bin");
    std::fs::create_dir_all(&bin).expect("fake bin dir");
    let id = fake_service_program(&bin, "id", "#!/bin/sh\necho 501\n");
    let plist = super::unit_file::launchd_user_service_path(&profile).unwrap();
    let spawned = dir.path().join("spawned");
    let launchctl = fake_service_program(
        &bin,
        "launchctl",
        &format!(
            "#!/bin/sh\n[ \"$1\" = print ] || exit 0\nif [ -f '{spawned}' ]; then state=running; else : > '{spawned}'; state=xpcproxy; fi\nprintf 'path = %s\\nstate = %s\\n' '{plist}' \"$state\"\n",
            spawned = spawned.display(),
            plist = plist.display(),
        ),
    );
    let runner = ServiceRunner::launchd(&launchctl, &id, &profile).unwrap();
    let service_path = super::service_unit_path(&profile).expect("service unit path");
    std::fs::create_dir_all(service_path.parent().expect("service parent")).expect("service dir");
    let socket_path = dir.path().join("daemon.sock");
    std::fs::write(
        &service_path,
        format!(
            "[Service]\nExecStart=/old/tracedecay daemon run --socket {}\n",
            socket_path.display()
        ),
    )
    .expect("existing service unit");
    let authority = seed_socket_authority(&socket_path);
    let listener = UnixListener::bind(&socket_path).expect("bind managed daemon socket");
    let (_served, _) = serve_identity_probes(
        listener,
        vec![TEST_BUILD_VERSION],
        authority.auth_token().to_owned(),
    );

    super::wait_for_installed_service_state_with(
        &profile,
        &runner,
        DaemonServiceState::RunningEnabled,
        TEST_BUILD_VERSION,
        std::time::Duration::from_secs(10),
    )
    .expect("an xpcproxy startup must await readiness, not fail it");
    assert!(spawned.exists(), "the wait must have observed xpcproxy");
}
