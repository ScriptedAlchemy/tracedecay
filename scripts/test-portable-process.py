#!/usr/bin/env python3
"""Behavioral tests for the portable process harness."""

from __future__ import annotations

import os
from pathlib import Path
import subprocess
import sys
import tempfile
import textwrap
import time
import unittest


ROOT = Path(__file__).resolve().parent.parent
HELPER = ROOT / "scripts/lib/portable_process.py"


def helper(*args: str, timeout: float = 10) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, "-S", str(HELPER), *args],
        check=False,
        capture_output=True,
        text=True,
        timeout=timeout,
    )


class PortableProcessTests(unittest.TestCase):
    def test_run_preserves_output_and_exit_status(self) -> None:
        completed = helper(
            "run",
            "--timeout",
            "2",
            "--kill-after",
            "0.2",
            "--",
            sys.executable,
            "-S",
            "-c",
            "import sys; print('phase stdout'); print('phase stderr', file=sys.stderr); sys.exit(7)",
        )
        self.assertEqual(completed.returncode, 7)
        self.assertEqual(completed.stdout, "phase stdout\n")
        self.assertEqual(completed.stderr, "phase stderr\n")

    def test_timeout_returns_124_and_kills_the_process_tree(self) -> None:
        with tempfile.TemporaryDirectory(prefix="portable-timeout-") as tmp:
            survived = Path(tmp) / "descendant-survived"
            descendant = textwrap.dedent(
                f"""
                import pathlib, signal, time
                signal.signal(signal.SIGTERM, signal.SIG_IGN)
                time.sleep(0.8)
                pathlib.Path({str(survived)!r}).write_text("survived", encoding="utf-8")
                """
            )
            parent = textwrap.dedent(
                f"""
                import signal, subprocess, sys, time
                subprocess.Popen([sys.executable, "-S", "-c", {descendant!r}])
                signal.signal(signal.SIGTERM, signal.SIG_IGN)
                time.sleep(10)
                """
            )
            started = time.monotonic()
            completed = helper(
                "run",
                "--timeout",
                "0.15",
                "--kill-after",
                "0.15",
                "--",
                sys.executable,
                "-S",
                "-c",
                parent,
                timeout=3,
            )
            elapsed = time.monotonic() - started
            self.assertEqual(completed.returncode, 124, completed.stderr)
            self.assertLess(elapsed, 1.5)
            time.sleep(0.7)
            self.assertFalse(survived.exists(), "timed-out descendant escaped cleanup")

    def test_successful_command_cannot_leave_background_work(self) -> None:
        with tempfile.TemporaryDirectory(prefix="portable-background-") as tmp:
            survived = Path(tmp) / "background-survived"
            descendant = textwrap.dedent(
                f"""
                import pathlib, signal, time
                signal.signal(signal.SIGTERM, signal.SIG_IGN)
                time.sleep(0.6)
                pathlib.Path({str(survived)!r}).write_text("survived", encoding="utf-8")
                """
            )
            parent = (
                "import subprocess, sys; "
                f"subprocess.Popen([sys.executable, '-S', '-c', {descendant!r}])"
            )
            completed = helper(
                "run",
                "--timeout",
                "2",
                "--kill-after",
                "0.1",
                "--",
                sys.executable,
                "-S",
                "-c",
                parent,
            )
            self.assertEqual(completed.returncode, 0, completed.stderr)
            time.sleep(0.6)
            self.assertFalse(survived.exists(), "background descendant escaped cleanup")

    def test_monotonic_clock_and_realpath_are_portable(self) -> None:
        first = helper("monotonic-ms")
        second = helper("monotonic-ms")
        self.assertEqual(first.returncode, 0)
        self.assertGreaterEqual(int(second.stdout), int(first.stdout))

        resolved = helper("realpath", str(HELPER.parent / ".." / "lib" / HELPER.name))
        self.assertEqual(resolved.returncode, 0)
        self.assertEqual(Path(resolved.stdout.strip()), HELPER.resolve())

    def test_resident_memory_sample_is_portable_and_never_fails_the_probe(self) -> None:
        sampled = helper("resident-memory", "--pid", str(os.getpid()))
        self.assertEqual(sampled.returncode, 0, sampled.stderr)
        fields = dict(
            field.split("=", 1) for field in sampled.stdout.split() if "=" in field
        )
        self.assertEqual(set(fields), {"rss_kib", "peak_rss_kib"})
        # This interpreter is alive and resident on every supported kernel;
        # the peak is Linux-only and reads `unavailable` elsewhere.
        self.assertTrue(fields["rss_kib"].isdigit(), sampled.stdout)
        self.assertGreater(int(fields["rss_kib"]), 0)
        self.assertTrue(
            fields["peak_rss_kib"].isdigit() or fields["peak_rss_kib"] == "unavailable",
            sampled.stdout,
        )

        with subprocess.Popen([sys.executable, "-c", "pass"]) as exited:
            exited.wait(timeout=10)
            gone = helper("resident-memory", "--pid", str(exited.pid))
        # A process that is already gone is a missing measurement, not an
        # error: the sample is evidence for the attempts log, never a probe
        # that may fail the readiness loop.
        self.assertEqual(gone.returncode, 0, gone.stderr)
        self.assertIn("rss_kib=unavailable", gone.stdout)

    def test_group_probes_ignore_an_unreaped_zombie_leader(self) -> None:
        holder_source = textwrap.dedent(
            """
            import subprocess, sys, time
            from pathlib import Path

            leader = subprocess.Popen(
                [sys.executable, "-S", "-c", "raise SystemExit(0)"],
                start_new_session=True,
            )
            stat = Path(f"/proc/{leader.pid}/stat")
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                if stat.is_file():
                    try:
                        state = stat.read_text().rsplit(")", 1)[1].split()[0]
                    except (OSError, IndexError):
                        state = ""
                    if state == "Z":
                        break
                    time.sleep(0.01)
                else:
                    # Non-Linux: give the leader a moment to finish exiting.
                    time.sleep(0.5)
                    break
            print(leader.pid, flush=True)
            # Hold the zombie: this parent never reaps; it exits when killed.
            time.sleep(30)
            """
        )
        holder = subprocess.Popen(
            [sys.executable, "-S", "-c", holder_source],
            stdout=subprocess.PIPE,
            text=True,
        )
        try:
            assert holder.stdout is not None
            leader_pid = int(holder.stdout.readline())
            alive = helper("group-alive", "--pid", str(leader_pid))
            self.assertEqual(
                alive.returncode,
                1,
                "an unreaped zombie leader must not count as a live group",
            )
            started = time.monotonic()
            stopped = helper(
                "stop-group", "--pid", str(leader_pid), "--grace", "5"
            )
            elapsed = time.monotonic() - started
            self.assertEqual(
                stopped.returncode,
                0,
                "a fully exited group must stop gracefully, not forced",
            )
            self.assertLess(
                elapsed,
                4,
                "stopping a fully exited group must not consume the grace period",
            )
        finally:
            holder.kill()
            holder.wait()
            if holder.stdout is not None:
                holder.stdout.close()

    def test_missing_command_has_bounded_error_output(self) -> None:
        completed = helper(
            "run",
            "--timeout",
            "1",
            "--kill-after",
            "0.1",
            "--",
            "/definitely/not/a/command",
        )
        self.assertEqual(completed.returncode, 127)
        self.assertIn("No such file or directory", completed.stderr)
        self.assertNotIn("Traceback", completed.stderr)


if __name__ == "__main__":
    unittest.main()
