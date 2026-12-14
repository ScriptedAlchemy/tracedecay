"""Tests for hermetic runtime process lifecycle and evidence capture."""

from __future__ import annotations

import json
import os
import signal
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock


RUNTIME_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(RUNTIME_ROOT))

import lifecycle  # noqa: E402


def fake_host(name: str) -> Path:
    return RUNTIME_ROOT / "fixtures" / "fake_hosts" / name


def reserve_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
        listener.bind(("127.0.0.1", 0))
        return int(listener.getsockname()[1])


def dashboard_command(mode: str, port: int, *extra: str) -> list[str]:
    return [
        sys.executable,
        str(fake_host("dashboard_server.py")),
        "--mode",
        mode,
        "--port",
        str(port),
        *extra,
    ]


def wait_for_fixture_ready(path: Path, process: subprocess.Popen) -> None:
    # Fixture startup is setup, not the response/hang budget under test. A
    # separate bound still fails a broken fixture instead of hanging the suite.
    deadline = time.monotonic() + 5.0
    while not path.exists():
        if process.poll() is not None:
            raise AssertionError("fixture exited before becoming ready")
        if time.monotonic() >= deadline:
            raise AssertionError("fixture did not become ready")
        time.sleep(0.005)


class ProcessGroupCountTests(unittest.TestCase):
    @unittest.skipUnless(Path("/proc/self/stat").exists(), "requires procfs")
    def test_census_ignores_a_process_reaped_after_its_stat_file_opens(self) -> None:
        command = [sys.executable, "-c", "import time; time.sleep(60)"]
        live = subprocess.Popen(command, start_new_session=True)
        disappearing = subprocess.Popen(command, start_new_session=True)
        disappearing_stat = Path(f"/proc/{disappearing.pid}/stat")
        read_text = Path.read_text
        observed_exit = False

        def read_after_exit(path, *args, **kwargs):
            nonlocal observed_exit
            if path == disappearing_stat:
                # Keep a real procfs descriptor open while its task exits.
                # Linux returns ESRCH on read, rather than ENOENT on open.
                with path.open(encoding="utf-8") as stream:
                    disappearing.terminate()
                    disappearing.wait(timeout=5)
                    observed_exit = True
                    return stream.read()
            return read_text(path, *args, **kwargs)

        try:
            with mock.patch.object(lifecycle.Path, "read_text", read_after_exit):
                count = lifecycle.process_group_process_count(live.pid)
            self.assertTrue(observed_exit, "the census must encounter the exiting task")
            self.assertEqual(count, 1, "the live owned group remains observable")
        finally:
            for process in (live, disappearing):
                if process.poll() is None:
                    process.kill()
                process.wait(timeout=5)

    def test_late_census_failure_cleans_up_host_and_descendants(self) -> None:
        real_popen = subprocess.Popen
        for phase in ("timeout", "normal_exit"):
            with self.subTest(phase=phase), tempfile.TemporaryDirectory() as directory:
                spawned = []

                def capture(*args, **kwargs):
                    process = real_popen(*args, **kwargs)
                    spawned.append(process)
                    return process

                script = "import time; time.sleep(60)"
                if phase == "normal_exit":
                    script = (
                        "import subprocess, sys; "
                        "subprocess.Popen([sys.executable, '-c', "
                        "'import time; time.sleep(60)'])"
                    )
                try:
                    with (
                        mock.patch.object(lifecycle.subprocess, "Popen", side_effect=capture),
                        mock.patch.object(
                            lifecycle,
                            "process_group_process_count",
                            side_effect=[1, lifecycle.LifecycleError("late census failed")],
                        ),
                        self.assertRaisesRegex(lifecycle.LifecycleError, "late census failed"),
                    ):
                        lifecycle.run_host(
                            [sys.executable, "-c", script],
                            env=os.environ,
                            log_dir=Path(directory),
                            timeout=0.2 if phase == "timeout" else 5,
                            termination_grace=0.05,
                        )
                    self.assertEqual(len(spawned), 1)
                    self.assertIsNotNone(spawned[0].poll())
                    deadline = time.monotonic() + 1
                    while lifecycle.process_group_process_count(spawned[0].pid):
                        self.assertLess(time.monotonic(), deadline, "host descendants survived")
                        time.sleep(0.01)
                    for stream in (spawned[0].stdin, spawned[0].stdout, spawned[0].stderr):
                        self.assertTrue(stream.closed)
                finally:
                    for process in spawned:
                        try:
                            os.killpg(process.pid, signal.SIGKILL)
                        except ProcessLookupError:
                            pass
                        process.wait(timeout=5)

    def test_ps_counts_only_live_members_of_the_requested_group(self) -> None:
        listing = " 42 S\n42 R+\n42 Z\n42 Z+\n142 S\n"
        with (
            mock.patch.object(lifecycle.Path, "is_dir", return_value=False),
            mock.patch.object(
                lifecycle.subprocess,
                "run",
                return_value=subprocess.CompletedProcess([], 0, stdout=listing),
            ),
        ):
            self.assertEqual(lifecycle.process_group_process_count(42), 2)
            self.assertEqual(lifecycle.process_group_process_count(43), 0)

    def test_census_failure_cleans_up_spawned_host_and_daemon(self) -> None:
        command = [sys.executable, "-c", "import time; time.sleep(60)"]
        real_popen = subprocess.Popen
        for owner in ("host", "daemon"):
            with self.subTest(owner=owner), tempfile.TemporaryDirectory() as directory:
                spawned = []

                def capture(*args, **kwargs):
                    process = real_popen(*args, **kwargs)
                    spawned.append(process)
                    return process

                with (
                    mock.patch.object(lifecycle.subprocess, "Popen", side_effect=capture),
                    mock.patch.object(
                        lifecycle,
                        "process_group_process_count",
                        side_effect=lifecycle.LifecycleError("census failed"),
                    ),
                    self.assertRaisesRegex(lifecycle.LifecycleError, "census failed"),
                ):
                    if owner == "host":
                        lifecycle.run_host(
                            command,
                            env=os.environ,
                            log_dir=Path(directory),
                            timeout=1,
                            termination_grace=0.05,
                        )
                    else:
                        lifecycle.OwnedDaemon(
                            command,
                            env=os.environ,
                            log_dir=Path(directory),
                            readiness=lambda: lifecycle.ProbeResult(
                                True, "ready", "available", None
                            ),
                            readiness_timeout=1,
                            poll_interval=0.01,
                            termination_grace=0.05,
                        ).start()

                self.assertEqual(len(spawned), 1)
                self.assertIsNotNone(spawned[0].poll())
                for stream in (spawned[0].stdin, spawned[0].stdout, spawned[0].stderr):
                    if stream is not None:
                        self.assertTrue(stream.closed)


class DashboardLifecycleTests(unittest.TestCase):
    def test_warming_daemon_becomes_ready_and_survives_host_run(self) -> None:
        with tempfile.TemporaryDirectory(prefix="runtime-lifecycle-test-") as directory:
            root = Path(directory)
            port = reserve_port()
            url = f"http://127.0.0.1:{port}/dashboard"
            daemon = lifecycle.OwnedDaemon(
                dashboard_command("warming", port, "--warmup-requests", "2"),
                env=os.environ,
                log_dir=root / "daemon-logs",
                readiness=lambda: lifecycle.probe_dashboard_once(
                    url,
                    request_timeout=0.05,
                ),
                readiness_timeout=2.0,
                poll_interval=0.01,
                termination_grace=0.1,
            )

            with daemon:
                self.assertEqual(daemon.evidence.activation_state, "active")
                self.assertEqual(daemon.evidence.restart_state, "not_required")
                self.assertEqual(daemon.evidence.availability_state, "available")
                self.assertEqual(daemon.evidence.availability_detail, None)
                self.assertIn("partial", daemon.evidence.readiness_availability_history)
                self.assertEqual(daemon.evidence.timeout_phase, None)
                self.assertEqual(daemon.evidence.process_count, 1)
                with self.assertRaisesRegex(lifecycle.LifecycleError, "already started"):
                    daemon.start()

                result = lifecycle.run_host(
                    [
                        sys.executable,
                        str(fake_host("verbose_host.py")),
                        "--capture-id",
                        "capture-fixed",
                        "--repeat-capture-id",
                        "2",
                        "--activated",
                    ],
                    env=os.environ,
                    log_dir=root / "host-logs",
                    input_payload=b'{"request":"fixture"}\n',
                    timeout=1.0,
                    termination_grace=0.1,
                    daemon=daemon,
                )

                self.assertTrue(result.evidence.daemon_survived)
                self.assertEqual(result.evidence.activation_state, "active")
                self.assertEqual(result.evidence.restart_state, "not_required")
                self.assertEqual(result.evidence.availability_state, "available")
                self.assertEqual(result.evidence.availability_detail, None)
                self.assertEqual(result.evidence.capture_id, "capture-fixed")
                self.assertEqual(result.evidence.capture_id_occurrences, 2)
                self.assertEqual(
                    result.evidence.request_payload_bytes,
                    len(b'{"request":"fixture"}\n'),
                )
                self.assertEqual(result.evidence.response_payload_bytes, len(result.stdout))
                self.assertGreater(result.evidence.end_to_end_host_wall_seconds, 0.0)
                self.assertGreater(result.evidence.end_to_end_hook_wall_seconds, 0.0)
                self.assertEqual(result.evidence.sample_count, 1)
                self.assertEqual(
                    result.evidence.measurement_class,
                    "n=1 regression sample",
                )

            self.assertEqual(daemon.evidence.process_count_after_cleanup, 0)
            self.assertTrue(daemon.evidence.term_sent)

    def test_unresponsive_daemon_times_out_during_response_and_is_cleaned_up(self) -> None:
        with tempfile.TemporaryDirectory(prefix="runtime-lifecycle-test-") as directory:
            root = Path(directory)
            port = reserve_port()
            url = f"http://127.0.0.1:{port}/dashboard"
            ready_file = root / "dashboard-ready"
            real_popen = subprocess.Popen

            def start_bound_fixture(*args, **kwargs):
                process = real_popen(*args, **kwargs)
                if str(fake_host("dashboard_server.py")) not in args[0]:
                    return process
                try:
                    wait_for_fixture_ready(ready_file, process)
                except BaseException:
                    process.kill()
                    process.wait(timeout=5)
                    for stream in (process.stdout, process.stderr):
                        if stream is not None:
                            stream.close()
                    raise
                return process

            daemon = lifecycle.OwnedDaemon(
                dashboard_command(
                    "unresponsive", port, "--delay", "5", "--ready-file", str(ready_file)
                ),
                env=os.environ,
                log_dir=root / "daemon-logs",
                readiness=lambda: lifecycle.probe_dashboard_once(
                    url,
                    request_timeout=0.03,
                ),
                readiness_timeout=0.25,
                poll_interval=0.01,
                termination_grace=0.05,
            )

            with (
                mock.patch.object(
                    lifecycle.subprocess, "Popen", side_effect=start_bound_fixture
                ),
                self.assertRaises(lifecycle.ReadinessTimeout) as raised,
            ):
                daemon.start()

            self.assertEqual(raised.exception.evidence.timeout_phase, "dashboard_response")
            self.assertEqual(raised.exception.evidence.availability_state, "unavailable")
            self.assertIsNotNone(raised.exception.evidence.availability_detail)
            self.assertEqual(raised.exception.evidence.process_count_after_cleanup, 0)
            self.assertTrue(raised.exception.evidence.term_sent)

    def test_dashboard_http_variants_remain_typed_failures(self) -> None:
        variants = {
            "malformed": ("dashboard_malformed", 200, "failed"),
            "no-content": ("dashboard_empty", 204, "unavailable"),
            "not-found": ("dashboard_http_404", 404, "unsupported"),
        }
        for mode, (expected_phase, expected_status, availability_state) in variants.items():
            with self.subTest(mode=mode):
                with tempfile.TemporaryDirectory(
                    prefix="runtime-lifecycle-test-"
                ) as directory:
                    root = Path(directory)
                    port = reserve_port()
                    url = f"http://127.0.0.1:{port}/dashboard"
                    daemon = lifecycle.OwnedDaemon(
                        dashboard_command(mode, port),
                        env=os.environ,
                        log_dir=root / "daemon-logs",
                        readiness=lambda: lifecycle.probe_dashboard_once(
                            url,
                            request_timeout=0.05,
                        ),
                        # The stub takes a moment to bind on a loaded runner;
                        # 0.2s left the probe stuck in dashboard_connect.
                        readiness_timeout=2.0,
                        poll_interval=0.01,
                        termination_grace=0.05,
                    )

                    with self.assertRaises(lifecycle.ReadinessTimeout) as raised:
                        daemon.start()

                    evidence = raised.exception.evidence
                    self.assertEqual(evidence.timeout_phase, expected_phase)
                    self.assertEqual(evidence.dashboard_status_code, expected_status)
                    self.assertEqual(evidence.activation_state, "unknown")
                    self.assertEqual(evidence.availability_state, availability_state)
                    self.assertIsNotNone(evidence.availability_detail)
                    self.assertEqual(evidence.process_count_after_cleanup, 0)


class HostLifecycleTests(unittest.TestCase):
    def test_missing_daemon_after_shell_fails_without_timeout_and_reaps_tree(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory(prefix="runtime-lifecycle-test-") as directory:
            root = Path(directory)
            result = lifecycle.run_host(
                [
                    sys.executable,
                    str(fake_host("after_shell_missing_daemon.py")),
                ],
                env=os.environ,
                log_dir=root / "host-logs",
                timeout=2.0,
                termination_grace=0.05,
                check=False,
            )
            try:
                self.assertEqual(result.evidence.exit_code, 72)
                self.assertEqual(result.evidence.timeout_phase, None)
                self.assertEqual(result.evidence.availability_state, "failed")
                self.assertTrue(result.evidence.term_sent)
                self.assertTrue(result.evidence.kill_sent)
                self.assertEqual(result.evidence.process_count_after_cleanup, 0)
                self.assertEqual(
                    lifecycle.process_group_process_count(result.process_group_id),
                    0,
                )
            finally:
                try:
                    os.killpg(result.process_group_id, signal.SIGKILL)
                except ProcessLookupError:
                    pass

    def test_verbose_hanging_child_is_drained_then_term_killed(self) -> None:
        with tempfile.TemporaryDirectory(prefix="runtime-lifecycle-test-") as directory:
            root = Path(directory)
            ready_file = root / "child-ready"
            real_popen = subprocess.Popen

            def start_stubborn_fixture(*args, **kwargs):
                process = real_popen(*args, **kwargs)
                if str(fake_host("verbose_host.py")) not in args[0]:
                    return process
                wait = process.wait

                def wait_after_child_setup(*args, **kwargs):
                    # run_host has closed stdin and started its real pipe
                    # drains by this point. Cleanup waits must remain ordinary.
                    process.wait = wait
                    wait_for_fixture_ready(ready_file, process)
                    return wait(*args, **kwargs)

                process.wait = wait_after_child_setup
                return process

            with mock.patch.object(
                lifecycle.subprocess, "Popen", side_effect=start_stubborn_fixture
            ):
                result = lifecycle.run_host(
                    [
                        sys.executable,
                        str(fake_host("verbose_host.py")),
                        "--spawn-child",
                        "--child-lines",
                        "1500",
                        "--child-hang-seconds",
                        "5",
                        "--child-ignore-term",
                        "--child-ready-file",
                        str(ready_file),
                    ],
                    env=os.environ,
                    log_dir=root / "host-logs",
                    timeout=0.2,
                    termination_grace=0.05,
                    check=False,
                )

            self.assertEqual(result.evidence.timeout_phase, "child_io")
            self.assertEqual(result.evidence.availability_state, "failed")
            self.assertIsNotNone(result.evidence.availability_detail)
            self.assertTrue(result.evidence.term_sent)
            self.assertTrue(result.evidence.kill_sent)
            self.assertGreater(result.evidence.stdout_bytes, 32_000)
            self.assertGreater(result.evidence.stderr_bytes, 32_000)
            self.assertEqual(
                lifecycle.process_group_process_count(result.process_group_id),
                0,
            )
            self.assertEqual(
                result.evidence.stdout_bytes,
                result.stdout_log.stat().st_size,
            )
            self.assertEqual(
                result.evidence.stderr_bytes,
                result.stderr_log.stat().st_size,
            )

    def test_nonzero_host_error_carries_evidence_after_cleanup(self) -> None:
        with tempfile.TemporaryDirectory(prefix="runtime-lifecycle-test-") as directory:
            root = Path(directory)

            with self.assertRaises(lifecycle.HostProcessError) as raised:
                lifecycle.run_host(
                    [
                        sys.executable,
                        str(fake_host("verbose_host.py")),
                        "--capture-id",
                        "capture-error",
                        "--exit-code",
                        "7",
                    ],
                    env=os.environ,
                    log_dir=root / "host-logs",
                    timeout=1.0,
                    termination_grace=0.05,
                )

            result = raised.exception.result
            self.assertEqual(result.evidence.exit_code, 7)
            self.assertEqual(result.evidence.capture_id, "capture-error")
            self.assertEqual(result.evidence.availability_state, "failed")
            self.assertEqual(
                lifecycle.process_group_process_count(result.process_group_id),
                0,
            )

    def test_repeated_capture_ids_are_accepted_but_conflicts_are_rejected(self) -> None:
        with tempfile.TemporaryDirectory(prefix="runtime-lifecycle-test-") as directory:
            root = Path(directory)
            repeated = lifecycle.run_host(
                [
                    sys.executable,
                    str(fake_host("verbose_host.py")),
                    "--capture-id",
                    "capture-repeat",
                    "--repeat-capture-id",
                    "4",
                    "--restart-required",
                ],
                env=os.environ,
                log_dir=root / "repeated",
                timeout=1.0,
                termination_grace=0.05,
            )

            self.assertEqual(repeated.evidence.capture_id, "capture-repeat")
            self.assertEqual(repeated.evidence.capture_id_occurrences, 4)
            self.assertEqual(repeated.evidence.restart_state, "required")
            self.assertEqual(repeated.evidence.availability_state, "available")

            with self.assertRaises(lifecycle.HostProcessError) as raised:
                lifecycle.run_host(
                    [
                        sys.executable,
                        str(fake_host("verbose_host.py")),
                        "--capture-id",
                        "capture-first",
                        "--conflicting-capture-id",
                        "capture-second",
                    ],
                    env=os.environ,
                    log_dir=root / "conflicting",
                    timeout=1.0,
                    termination_grace=0.05,
                )

            self.assertIn("conflicting capture IDs", str(raised.exception))

    def test_signal_path_stops_the_owned_daemon_group(self) -> None:
        with tempfile.TemporaryDirectory(prefix="runtime-lifecycle-test-") as directory:
            root = Path(directory)
            port = reserve_port()
            url = f"http://127.0.0.1:{port}/dashboard"
            daemon = lifecycle.OwnedDaemon(
                dashboard_command("ok", port),
                env=os.environ,
                log_dir=root / "daemon-logs",
                readiness=lambda: lifecycle.probe_dashboard_once(
                    url,
                    request_timeout=0.05,
                ),
                readiness_timeout=1.0,
                poll_interval=0.01,
                termination_grace=0.05,
            )
            daemon.start()
            process_group_id = daemon.process_group_id

            with self.assertRaises(lifecycle.LifecycleInterrupted) as raised:
                daemon.handle_signal(signal.SIGINT, None)

            self.assertEqual(raised.exception.signum, signal.SIGINT)
            self.assertEqual(
                lifecycle.process_group_process_count(process_group_id),
                0,
            )
            self.assertEqual(daemon.evidence.process_count_after_cleanup, 0)


class RunWorkspaceTests(unittest.TestCase):
    def test_workspace_is_removed_after_success_and_after_failure(self) -> None:
        with tempfile.TemporaryDirectory(prefix="runtime-lifecycle-test-") as directory:
            root = Path(directory)
            normal = lifecycle.RunWorkspace(root)
            with normal:
                normal_path = normal.path
                (normal.path / "evidence.json").write_text("{}\n", encoding="utf-8")
                self.assertTrue(normal_path.is_dir())
            self.assertFalse(normal_path.exists())

            failed = lifecycle.RunWorkspace(root)
            with self.assertRaisesRegex(RuntimeError, "failed"):
                with failed:
                    failed_path = failed.path
                    (failed.path / "evidence.json").write_text(
                        json.dumps({"sample_count": 1}) + "\n",
                        encoding="utf-8",
                    )
                    self.assertTrue(failed_path.is_dir())
                    raise RuntimeError("failed")
            self.assertFalse(failed_path.exists())
            self.assertEqual(list(root.iterdir()), [])

if __name__ == "__main__":
    unittest.main()
