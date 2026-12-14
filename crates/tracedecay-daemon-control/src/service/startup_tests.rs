use std::cell::Cell;
use std::os::unix::net::UnixListener;
use std::path::PathBuf;
use std::time::{Duration, Instant};

use tempfile::TempDir;
use tracedecay_daemon_identity::authority::DaemonAuthority;
use tracedecay_daemon_protocol::DaemonEndpoint;
use tracedecay_runtime_core::config::ProfileRoot;
use tracedecay_runtime_core::test_executable::write_executable_script;

use super::probe::{DaemonProtocolState, DaemonSocketState};
use super::runner::ServiceRunner;
use super::startup::{ReadinessObservation, StartupProcess, wait_for_readiness};
use super::tests::{TEST_BUILD_VERSION, serve_probe_response};
use super::{DaemonServiceSpec, DaemonServiceState, installed_service_status_snapshot};

const EXPECTED: DaemonServiceState = DaemonServiceState::RunningEnabled;
const ORDINARY_TIMEOUT: Duration = Duration::from_mins(3);
const LOG_HINT: &str = "daemon.err.log";

#[test]
fn slow_launchd_startup_waits_for_authenticated_readiness() {
    let root = TempDir::new_in("/tmp").unwrap();
    let profile = ProfileRoot::under_home(root.path().join("home"))
        .with_xdg_config_home(root.path().join("config"));
    let socket = root.path().join("daemon.sock");
    let plist = super::unit_file::launchd_user_service_path(&profile).unwrap();
    let service_path = super::service_unit_path(&profile).unwrap();
    let spec = DaemonServiceSpec {
        tracedecay_bin: PathBuf::from("/fixture/tracedecay"),
        socket_path: socket.clone(),
        data_dir_override: None,
        profile: profile.clone(),
        remote_tls: None,
        memory: super::DaemonServiceMemoryLimitsV1::for_physical_memory(64 << 30),
    };
    std::fs::create_dir_all(service_path.parent().unwrap()).unwrap();
    std::fs::write(&service_path, spec.render_unit().unwrap()).unwrap();
    let id = root.path().join("id");
    write_executable_script(&id, "#!/bin/sh\necho 501\n").unwrap();
    let launchctl = root.path().join("launchctl");
    let launchd_pid = root.path().join("pid");
    write_executable_script(
        &launchctl,
        format!(
            "#!/bin/sh\n[ \"$1\" = print ] || exit 0\nread -r pid < '{}'\nprintf '\\tpath = %s\\n\\tstate = running\\n\\tpid = %s\\n\\t\\tpid = 99999\\n' '{}' \"$pid\"\n",
            launchd_pid.display(),
            plist.display(),
        ),
    )
    .unwrap();
    let runner = ServiceRunner::launchd(&launchctl, &id, &profile).unwrap();
    let mut authority = DaemonAuthority::acquire(
        profile.data_dir(),
        &DaemonEndpoint::Unix(socket.clone()),
        TEST_BUILD_VERSION,
    )
    .unwrap();

    std::fs::write(&launchd_pid, format!("{}\n", authority.record().pid + 1)).unwrap();
    assert!(
        installed_service_status_snapshot(&profile, &runner, TEST_BUILD_VERSION, Instant::now())
            .unwrap()
            .startup
            .is_none(),
        "the launchd job and startup authority must name the same PID",
    );
    std::fs::write(&launchd_pid, format!("{}\n", authority.record().pid)).unwrap();
    assert!(
        installed_service_status_snapshot(&profile, &runner, "wrong-version", Instant::now())
            .unwrap()
            .startup
            .is_none(),
        "the recorded daemon build must match the requested build",
    );

    let started = Instant::now();
    let clock = Cell::new(started);
    let mut server = None;
    wait_for_readiness(
        EXPECTED,
        ORDINARY_TIMEOUT,
        LOG_HINT,
        |deadline| {
            if clock.get() == started + Duration::from_mins(7) {
                let listener = UnixListener::bind(&socket).unwrap();
                authority
                    .publish_endpoint(&DaemonEndpoint::Unix(socket.clone()))
                    .unwrap();
                server = Some(serve_probe_response(
                    listener,
                    "tracedecay",
                    TEST_BUILD_VERSION,
                    authority.auth_token().to_owned(),
                ));
            }
            let snapshot =
                installed_service_status_snapshot(&profile, &runner, TEST_BUILD_VERSION, deadline)?;
            let process = snapshot
                .startup
                .as_ref()
                .expect("startup identity across bind");
            assert_eq!(process.pid, authority.record().pid);
            assert_eq!(process.epoch, authority.record().epoch);
            assert_eq!(process.run_id, authority.record().process_run_id);
            Ok(snapshot)
        },
        || clock.get(),
        |_| {
            let elapsed = clock.get().duration_since(started);
            let next = if elapsed.is_zero() {
                Duration::from_mins(4)
            } else {
                Duration::from_mins(7)
            };
            clock.set(started + next);
        },
    )
    .expect("the seven-minute boot must wait for the expected initialize response");
    server.expect("initialize endpoint bound").join().unwrap();
    assert_eq!(clock.get().duration_since(started), Duration::from_mins(7));
}

fn startup_process(epoch: u64) -> StartupProcess {
    StartupProcess {
        pid: 1234,
        epoch,
        run_id: format!("run-{epoch}"),
    }
}

fn wait_on_observations(observations: impl Fn(Duration) -> ReadinessObservation) -> String {
    let started = Instant::now();
    let clock = Cell::new(started);
    wait_for_readiness(
        EXPECTED,
        ORDINARY_TIMEOUT,
        LOG_HINT,
        |_| Ok(observations(clock.get().duration_since(started))),
        || clock.get(),
        |delay| clock.set(clock.get() + delay),
    )
    .unwrap_err()
    .to_string()
}

#[test]
fn missing_startup_proof_or_a_replacement_keeps_the_ordinary_deadline() {
    for replacement in [false, true] {
        let error = wait_on_observations(|elapsed| ReadinessObservation {
            service: EXPECTED,
            socket_path: PathBuf::from("/tmp/fixture.sock"),
            socket: DaemonSocketState::Missing,
            protocol: DaemonProtocolState::Unresponsive("no listener".into()),
            startup: replacement.then(|| {
                startup_process(if elapsed < Duration::from_mins(1) {
                    1
                } else {
                    2
                })
            }),
        });
        assert!(error.contains("after 180s"), "{error}");
        assert!(
            error.contains("socket missing, protocol unresponsive"),
            "{error}"
        );
    }
}

#[test]
fn a_started_but_unresponsive_listener_keeps_the_ordinary_deadline() {
    let error = wait_on_observations(|elapsed| {
        let before_bind = elapsed < Duration::from_mins(1);
        ReadinessObservation {
            service: EXPECTED,
            socket_path: PathBuf::from("/tmp/fixture.sock"),
            socket: if before_bind {
                DaemonSocketState::Missing
            } else {
                DaemonSocketState::Connectable
            },
            protocol: DaemonProtocolState::Unresponsive("initialize did not answer".into()),
            startup: Some(startup_process(1)),
        }
    });
    assert!(error.contains("after 180s"), "{error}");
    assert!(
        error.contains("socket connectable, protocol unresponsive"),
        "{error}"
    );
}

#[test]
fn a_pre_bind_process_that_never_finishes_hits_the_startup_deadline() {
    let error = wait_on_observations(|_| ReadinessObservation {
        service: EXPECTED,
        socket_path: PathBuf::from("/tmp/fixture.sock"),
        socket: DaemonSocketState::Missing,
        protocol: DaemonProtocolState::Unresponsive("no listener".into()),
        startup: Some(startup_process(1)),
    });
    assert!(error.contains("after 600s"), "{error}");
    assert!(
        error.contains("starting before socket bind (pid 1234)"),
        "{error}"
    );
    assert!(error.contains(LOG_HINT), "{error}");
}

/// The witnessed pre-bind process binds after the ordinary deadline; probes
/// that land before it starts accepting must not end the wait.
fn late_bind_observation(elapsed: Duration, ready_after: Option<Duration>) -> ReadinessObservation {
    let bind = Duration::from_mins(7);
    let ready = ready_after.is_some_and(|ready| elapsed >= bind + ready);
    ReadinessObservation {
        service: EXPECTED,
        socket_path: PathBuf::from("/tmp/fixture.sock"),
        socket: if elapsed < bind {
            DaemonSocketState::Missing
        } else {
            DaemonSocketState::Connectable
        },
        protocol: if ready {
            DaemonProtocolState::Ready {
                reset_required_stores: Vec::new(),
            }
        } else {
            DaemonProtocolState::Unresponsive("initialize did not answer".into())
        },
        startup: Some(startup_process(1)),
    }
}

#[test]
fn a_late_bind_gets_a_bounded_window_to_answer_initialize() {
    let started = Instant::now();
    let clock = Cell::new(started);
    wait_for_readiness(
        EXPECTED,
        ORDINARY_TIMEOUT,
        LOG_HINT,
        |_| {
            Ok(late_bind_observation(
                clock.get().duration_since(started),
                Some(Duration::from_secs(20)),
            ))
        },
        || clock.get(),
        |delay| clock.set(clock.get() + delay),
    )
    .expect("a daemon that answers shortly after its late bind restores the service");
    assert_eq!(
        clock.get().duration_since(started),
        Duration::from_mins(7) + Duration::from_secs(20)
    );
}

#[test]
fn a_late_bind_that_never_answers_keeps_the_original_startup_deadline() {
    let error = wait_on_observations(|elapsed| late_bind_observation(elapsed, None));
    assert!(error.contains("after 600s"), "{error}");
    assert!(
        error.contains("bound its socket (pid 1234), socket connectable, protocol unresponsive"),
        "{error}"
    );
}

#[test]
fn a_late_bind_by_an_unwitnessed_process_keeps_the_ordinary_deadline() {
    let error = wait_on_observations(|elapsed| ReadinessObservation {
        startup: None,
        ..late_bind_observation(elapsed, Some(Duration::from_secs(20)))
    });
    assert!(error.contains("after 180s"), "{error}");
}

#[test]
fn a_late_bind_cannot_transfer_the_startup_wait_to_a_replacement() {
    for replacement in [None, Some(2)] {
        let error = wait_on_observations(|elapsed| {
            let mut observation = late_bind_observation(elapsed, None);
            if elapsed >= Duration::from_mins(7) {
                observation.startup = replacement.map(startup_process);
            }
            observation
        });
        assert!(error.contains("after 420s"), "{error}");
    }
}
