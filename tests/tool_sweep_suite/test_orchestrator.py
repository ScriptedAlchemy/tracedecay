"""Behavioral tests for whole-run catalog sweep orchestration."""

from __future__ import annotations

import argparse
from datetime import datetime
import importlib.util
import json
from types import SimpleNamespace
import sys
from pathlib import Path
import shutil
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

import runner


SUITE_DIR = Path(__file__).parent
ORCHESTRATOR = SUITE_DIR / "orchestrator.py"


def load_orchestrator():
    spec = importlib.util.spec_from_file_location("tool_sweep_orchestrator", ORCHESTRATOR)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


def mutation(name: str, effect: str = "administrative") -> dict:
    """One negotiated mutating tool carrying a valid canonical dispatch contract."""
    return {
        "name": name,
        "annotations": {"readOnlyHint": False},
        "_meta": {
            "tracedecay/dispatch": {
                "version": 1,
                "fingerprint": "sha256:fixture",
                "availability": {"state": "available"},
                "effect": effect,
                "read_only": False,
                "deadline": {"maximum_millis": 1_000},
                "idempotency": "key_required",
                "inverse": {"mode": "unavailable", "reason": "no_verified_inverse"},
                "cancellation": {"mode": "cooperative", "points": ["before_effect"]},
                "terminal_states": [
                    "completed", "cancelled", "deadline_exceeded", "denied", "failed", "unavailable",
                ],
            }
        },
    }


def read_tool(name: str) -> dict:
    definition = mutation(name, "read")
    dispatch = definition["_meta"]["tracedecay/dispatch"]
    dispatch.update({
        "read_only": True, "idempotency": "not_provided",
        "inverse": {"mode": "not_applicable"},
        "cancellation": {"mode": "cooperative", "points": ["during_read"]},
    })
    definition["annotations"]["readOnlyHint"] = True
    return definition


def max_concurrency(records: list[dict]) -> int:
    """Largest number of recorded intervals that were live at the same instant."""
    events = [(value["at"], 1) for value in records] + [(value["finished"], -1) for value in records]
    live = peak = 0
    for _at, change in sorted(events):
        live += change
        peak = max(peak, live)
    return peak


FAKE_BINARY = r'''"""A release-binary stand-in: records each phase and answers with a fixed report."""
import json, os, sys, time
from pathlib import Path

out = Path(sys.argv[1])
negotiated = Path(sys.argv[2])
phase = sys.argv[sys.argv.index("--phase") + 1]
phase_out = Path(sys.argv[sys.argv.index("--out") + 1])
record = out / f"{os.getpid()}.json"
value = {
    "phase": phase,
    "effect": sys.argv[sys.argv.index("--effect") + 1] if "--effect" in sys.argv else None,
    "home": os.environ["HOME"],
    "profile": os.environ["TRACEDECAY_DATA_DIR"],
    "socket": os.environ["TRACEDECAY_DAEMON_SOCKET"],
    "tmp": os.environ["TMPDIR"],
    "codex_home": os.environ["CODEX_HOME"],
    "harness_profile": os.environ["TRACEDECAY_DAEMON_HARNESS_PROFILE_DIR"],
    "inherited": sorted(os.environ),
    "at": time.time(),
}
record.write_text(json.dumps(value))
if phase == "prepare":
    sys.exit(0)
if phase == "reads":
    (phase_out / "catalog.json").write_text(negotiated.read_text())
    (phase_out / "results.json").write_text(json.dumps({
        "entries": [{"kind": "tool", "name": "tracedecay_fixture_read", "verdict": "PASS",
                     "note": "completed", "problem_code": None, "elapsed_ms": 1, "deadline_ms": 1000}],
    }))
    sys.exit(0)
effect = sys.argv[sys.argv.index("--effect") + 1]
delay = float(sys.argv[3])
if delay:
    time.sleep(delay)
value["finished"] = time.time()
record.write_text(json.dumps(value))
behaviour = sys.argv[4]
if behaviour == "fail" and effect.endswith("_two"):
    (phase_out / "results.json").write_text(json.dumps({"entries": [
        {"kind": "tool", "name": effect, "verdict": "FAIL", "note": "journey failed",
         "problem_code": "tool_sweep.effect_journey_failed", "elapsed_ms": 1, "deadline_ms": 1000}]}))
    sys.exit(1)
if behaviour == "hang" and effect.endswith("_one"):
    time.sleep(60)
(phase_out / "results.json").write_text(json.dumps({"entries": [
    {"kind": "tool", "name": effect, "verdict": "PASS", "note": "journey verified",
     "problem_code": None, "elapsed_ms": 1, "deadline_ms": 1000}]}))
'''


class ParallelSweepTests(unittest.TestCase):
    """Drive the real ``run`` entry point against a recording release-binary stand-in."""

    NAMES = ["tracedecay_fixture_one", "tracedecay_fixture_two", "tracedecay_fixture_three"]
    # ``effect_targets`` returns the catalog's mutating names sorted, which is
    # the order that decides each phase's label index.
    SORTED_NAMES = sorted(NAMES)
    LABELS = ["reads", *(f"effects/{index:03d}-{name}" for index, name in enumerate(SORTED_NAMES, start=1))]

    def setUp(self) -> None:
        self.raw = tempfile.TemporaryDirectory(prefix="sweep-jobs-")
        self.root = Path(self.raw.name)
        self.repo = self.root / "repo"
        (self.repo / "scripts").mkdir(parents=True)
        # ``parse_args`` only checks that the harness exists. It is never
        # executed: ``_launch`` swaps the whole daemon command for the stand-in.
        (self.repo / "scripts/with-isolated-tracedecay-daemon.sh").write_text("")
        self.binary = self.root / "tracedecay"
        self.binary.write_text(FAKE_BINARY)
        self.binary.chmod(0o755)
        self.out = self.root / "out"
        tools = [read_tool("tracedecay_fixture_read"), *(mutation(name) for name in self.NAMES)]
        # Build the catalog through the production canonicalizer so the
        # stand-in negotiates a surface the real validator accepts.
        manifest = runner.canonical_manifest(tools, [], [])
        self.negotiated = self.root / "negotiated.json"
        self.negotiated.write_text(json.dumps(manifest))
        self.environment = patch.dict("os.environ", {
            "CODEX_HOME": str(self.root / "no-provider"),
        })
        self.environment.start()
        (self.out / "records").mkdir(parents=True)
        self.orchestrator = load_orchestrator()
        self.launcher = self.orchestrator.run_bounded_command
        # The stand-in is the daemon harness and the runner in one: launch it
        # directly so no real daemon, profile or credential is ever involved.
        self.delay = "0"
        self.behaviour = ""
        self.orchestrator.run_bounded_command = self._launch

    def _launch(self, command, *, cwd, environment, remaining_s, stdout=None, stderr=None):
        # Start the stand-in through this interpreter. A shebang would resolve
        # `python3` against the phase's allow-listed PATH, which need not be the
        # interpreter running this test.
        # Keep the runner's own arguments (--bin, --out, --phase, --effect,
        # --catalog) and replace only the daemon harness that fronts them. The
        # harness takes its own --bin too, so slice after the `--` separator.
        command = [
            sys.executable, str(self.binary), str(self.out / "records"), str(self.negotiated),
            self.delay, self.behaviour, *command[command.index("--") + 1:],
        ]
        return self.launcher(
            command, cwd=cwd, environment=environment, remaining_s=remaining_s,
            stdout=stdout, stderr=stderr,
        )

    def tearDown(self) -> None:
        self.environment.stop()
        self.raw.cleanup()

    def _run(self, jobs: int, *, deadline_ms: int = 60_000, delay: str = "0", behaviour: str = "") -> tuple[int, dict]:
        self.delay, self.behaviour = delay, behaviour
        status = self.orchestrator.run(argparse.Namespace(
            repo=self.repo, bin=self.binary, out=self.out,
            whole_run_deadline_ms=deadline_ms, jobs=jobs,
        ))
        return status, self.orchestrator.load_report(self.out / "results.json")

    def _records(self, phase: str) -> list[dict]:
        values = [
            json.loads(path.read_text())
            for path in (self.out / "records").glob("*.json")
            if json.loads(path.read_text())["phase"] == phase
        ]
        return sorted(values, key=lambda value: value["at"])

    def test_jobs_argument_is_bounded_and_defaults_to_sequential(self) -> None:
        orchestrator = load_orchestrator()
        base = ["--repo", str(self.repo), "--bin", str(self.binary), "--out", str(self.root / "x"),
                "--whole-run-deadline-ms", "1000"]
        self.assertEqual(orchestrator.parse_args(base).jobs, 1)
        for value in ("1", "4"):
            self.assertEqual(orchestrator.parse_args([*base, "--jobs", value]).jobs, int(value))
        for value in ("0", "5", "-1", "many", "2.5", ""):
            with self.subTest(jobs=value), patch("sys.stderr"), self.assertRaises(SystemExit) as raised:
                orchestrator.parse_args([*base, "--jobs", value])
            self.assertEqual(raised.exception.code, 2)

    def test_parallel_run_matches_the_sequential_report(self) -> None:
        sequential_status, sequential = self._run(1)
        shutil.rmtree(self.out)
        (self.out / "records").mkdir(parents=True)
        parallel_status, parallel = self._run(4)

        self.assertEqual((sequential_status, parallel_status), (0, 0))
        for key in ("entries", "summary", "catalog"):
            self.assertEqual(sequential[key], parallel[key], key)
        self.assertNotIn("fatal", parallel)
        self.assertEqual(
            [phase["label"] for phase in parallel["phases"]],
            self.LABELS,
        )
        self.assertEqual(
            [phase["label"] for phase in sequential["phases"]],
            [phase["label"] for phase in parallel["phases"]],
        )
        self.assertTrue(all(phase["outcome"]["returncode"] == 0 for phase in parallel["phases"]))

    def test_report_timestamps_include_discovery_and_the_last_effect(self) -> None:
        status, report = self._run(2)
        self.assertEqual(status, 0)
        start = datetime.fromisoformat(report["started_at"].replace("Z", "+00:00")).timestamp()
        finish = datetime.fromisoformat(report["finished_at"].replace("Z", "+00:00")).timestamp()
        self.assertLessEqual(start, self._records("reads")[0]["at"])
        self.assertGreaterEqual(finish, max(row["finished"] for row in self._records("effect")))

    def test_pool_never_exceeds_the_requested_job_count(self) -> None:
        """Measure live phases from their own start/finish records, not from elapsed time."""
        for jobs in (1, 2, 4):
            with self.subTest(jobs=jobs):
                shutil.rmtree(self.out)
                (self.out / "records").mkdir(parents=True)
                status, _ = self._run(jobs, delay="0.6")
                self.assertEqual(status, 0)
                effects = self._records("effect")
                self.assertEqual(len(effects), len(self.NAMES))
                self.assertEqual(
                    max_concurrency(effects), jobs if jobs <= len(effects) else len(effects),
                    "the pool must reach exactly its requested width and no wider",
                )

    def test_each_concurrent_phase_keeps_its_own_isolated_environment(self) -> None:
        status, _ = self._run(4)
        self.assertEqual(status, 0)
        effects = self._records("effect")
        for key in ("home", "profile", "socket", "tmp", "codex_home"):
            with self.subTest(variable=key):
                self.assertEqual(len({value[key] for value in effects}), len(effects))
        for value in effects:
            self.assertIn("/phases/effects/", value["home"])
            self.assertNotIn(str(Path.home()), value["codex_home"])
            self.assertFalse(
                {"KEY", "TOKEN", "SECRET", "PROXY"}.intersection(
                    word for name in value["inherited"] for word in name.split("_")
                ),
                value["inherited"],
            )
        # The harness profile is minted per phase by ``run_phase`` itself.
        harness_profiles = [value["harness_profile"] for value in effects]
        self.assertEqual(len(set(harness_profiles)), len(effects))
        self.assertTrue(all("/tds-" in profile for profile in harness_profiles), harness_profiles)

    def test_a_failed_phase_is_reported_and_does_not_stop_its_peers(self) -> None:
        status, report = self._run(3, behaviour="fail")
        self.assertEqual(status, 1)
        self.assertEqual(report["summary"], {"discovered": 4, "completed": 4, "failed": 1, "cancelled": 0})
        failed = [row for row in report["entries"] if row["verdict"] == "FAIL"]
        self.assertEqual([row["name"] for row in failed], ["tracedecay_fixture_two"])
        self.assertEqual(failed[0]["problem_code"], "tool_sweep.effect_journey_failed")
        self.assertEqual(report["fatal_problem_code"], "tool_sweep.phase_execution_failed")
        self.assertIn(f"{self.LABELS[3]} phase exited nonzero: 1", report["fatal"])
        self.assertEqual(len(report["phases"]), 4)

    def test_an_interrupted_phase_is_cancelled_and_the_rest_of_the_sweep_is_not_started(self) -> None:
        """One deadline stops the stalled phase and never starts the phases behind it."""
        started = time.monotonic()
        status, report = self._run(2, deadline_ms=2_500, behaviour="hang")
        self.assertEqual(status, 1)
        self.assertLess(time.monotonic() - started, 30)
        self.assertEqual(report["fatal_problem_code"], "tool_sweep.phase_execution_failed")
        stalled = self.LABELS[1]
        self.assertIn(f"{stalled} phase was cancelled", report["fatal"])
        self.assertEqual(report["summary"]["cancelled"], 2)
        cancelled = [row for row in report["entries"] if row["verdict"] == "CANCELLED"]
        # The stalled phase lost its report to cancellation; the phase behind
        # it was never launched. Both are reported, neither is silently dropped.
        self.assertEqual(
            [row["name"] for row in cancelled],
            [self.SORTED_NAMES[0], self.SORTED_NAMES[2]],
        )
        self.assertEqual(
            [phase["label"] for phase in report["phases"]],
            self.LABELS[:3],
        )
        self.assertEqual(len(self._records("effect")), 2, "only the two launched phases ran")
        self.assertFalse(
            (self.out / "phases" / self.LABELS[3]).exists(),
            "a phase must not be created after the deadline expired",
        )

    def test_a_raised_phase_error_still_writes_the_final_report(self) -> None:
        def explode(*_args, **_kwargs):
            raise RuntimeError("fixture exploded")

        with patch.object(self.orchestrator, "run_phase", side_effect=explode):
            status = self.orchestrator.run(argparse.Namespace(
                repo=self.repo, bin=self.binary, out=self.out, whole_run_deadline_ms=60_000, jobs=4,
            ))
        report = self.orchestrator.load_report(self.out / "results.json")
        self.assertEqual(status, 1)
        self.assertEqual(report["fatal"], "fixture exploded")
        self.assertEqual(report["fatal_problem_code"], "tool_sweep.orchestration_failed")
        self.assertTrue((self.out / "junit.xml").is_file())

    def test_a_worker_error_stops_new_phases_from_being_launched(self) -> None:
        """A phase that raises must not let the sweep launch phases behind it."""
        launched: list[str] = []
        lock = threading.Lock()

        def run_one(label: str, name: str):
            with lock:
                launched.append(name)
            if name.endswith("_one"):
                raise RuntimeError("worker exploded")
            time.sleep(0.3)
            return self.orchestrator.PhaseResult(
                label, self.out, self.orchestrator.CommandOutcome(0)
            )

        # One slot, so every phase after the failing one would otherwise run.
        targets = [(f"effects/{index}-{name}", name) for index, name in enumerate(self.SORTED_NAMES, 1)]
        with self.assertRaisesRegex(RuntimeError, "worker exploded"):
            self.orchestrator.run_effect_phases(
                targets, jobs=1, run_one=run_one,
                deadline=self.orchestrator.WholeRunDeadline(60_000),
            )
        self.assertEqual(launched, [self.SORTED_NAMES[0]])


class WholeRunDeadlineTests(unittest.TestCase):
    def test_codex_auth_is_staged_only_under_the_ephemeral_phase_root(self) -> None:
        orchestrator = load_orchestrator()
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            source_home = root / "source"
            source_home.mkdir()
            (source_home / "auth.json").write_text("credential")
            with patch.dict("os.environ", {"CODEX_HOME": str(source_home)}):
                destination_home = orchestrator._stage_codex_auth(root / "ephemeral")

            self.assertEqual(
                (destination_home / "auth.json").read_text(), "credential"
            )
            self.assertEqual(
                (destination_home / "auth.json").stat().st_mode & 0o777, 0o600
            )

    def test_expiring_process_is_cancelled_before_the_final_report(self) -> None:
        """The process group is stopped at the shared deadline, not left to CI's timeout."""
        orchestrator = load_orchestrator()
        with tempfile.TemporaryDirectory() as raw:
            outcome = orchestrator.run_bounded_command(
                [sys.executable, "-c", "import time; time.sleep(5)"],
                cwd=Path(raw),
                environment=dict(),
                remaining_s=0.01,
            )

        self.assertTrue(outcome.cancelled)
        self.assertEqual(outcome.reason, "whole_run_deadline_exceeded")

    def test_run_emits_json_and_junit_when_its_first_phase_is_cancelled(self) -> None:
        """The real orchestration finally path survives cancellation before discovery."""
        orchestrator = load_orchestrator()
        with tempfile.TemporaryDirectory() as raw:
            out = Path(raw) / "artifacts"
            status = orchestrator.run(
                SimpleNamespace(
                    repo=SUITE_DIR.parents[1],
                    bin=Path(sys.executable),
                    out=out,
                    whole_run_deadline_ms=1,
                )
            )

            report = orchestrator.load_report(out / "results.json")
            junit = (out / "junit.xml").read_text()

        fatal = (
            "whole run deadline exceeded before catalog discovery; "
            "reads phase was cancelled: whole_run_deadline_exceeded"
        )
        self.assertEqual(status, 1)
        self.assertEqual(report["fatal"], fatal)
        self.assertEqual(report["fatal_problem_code"], "tool_sweep.phase_execution_failed")
        self.assertEqual(report["entries"], [])
        self.assertEqual(
            [phase["outcome"]["reason"] for phase in report["phases"]],
            ["whole_run_deadline_exceeded"],
        )
        self.assertIn(
            f'<error message="tool_sweep.phase_execution_failed: {fatal}" '
            'type="tool_sweep.phase_execution_failed" />',
            junit,
        )

    def test_deadline_cancels_phase_and_emits_an_aggregate_artifact(self) -> None:
        """A stalled isolated phase must never leave CI without a final report."""
        orchestrator = load_orchestrator()
        manifest = {
            "tools": [{"name": "tracedecay_grep"}],
            "resources": [{"uri": "tracedecay://health"}],
            "prompts": [{"name": "triage"}],
        }
        with tempfile.TemporaryDirectory() as raw:
            out = Path(raw)
            report = orchestrator.cancelled_report(manifest, "whole_run_deadline_exceeded")
            orchestrator.write_final_report(out, report)

            loaded = orchestrator.load_report(out / "results.json")

        self.assertEqual(loaded["summary"]["cancelled"], 3)
        self.assertEqual(
            {row["problem_code"] for row in loaded["entries"]},
            {"tool_sweep.whole_run_deadline_exceeded"},
        )

    def test_junit_preserves_row_and_fatal_problem_codes(self) -> None:
        orchestrator = load_orchestrator()
        report = {
            "entries": [{
                "kind": "tool", "name": "tracedecay_grep", "verdict": "FAIL",
                "note": "typed failure", "problem_code": "store.offline",
                "elapsed_ms": 0, "deadline_ms": 1,
            }],
            "fatal": "discovery failed",
            "fatal_problem_code": "tool_sweep.discovery_failed",
        }
        with tempfile.TemporaryDirectory() as raw:
            out = Path(raw)
            orchestrator.write_final_report(out, report)
            junit = (out / "junit.xml").read_text()

        self.assertIn("store.offline", junit)
        self.assertIn("tool_sweep.discovery_failed", junit)


if __name__ == "__main__":
    unittest.main()
