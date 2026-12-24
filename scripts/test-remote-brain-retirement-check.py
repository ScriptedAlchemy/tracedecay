#!/usr/bin/env python3
"""Behavioral tests for the read-only Remote Brain retirement check.

The status values below have the shape `tracedecay remote status --json`
emits on the installed daemon: an unconfigured profile, a joined node holding
offline frames with its listener disabled, a drained node, and an authority
holding two unreplayable frames.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("remote-brain-retirement-check.py")
FENCE = {
    "brain_id": "brain.fixture",
    "shard_id": "shard.fixture",
    "generation_id": "generation.fixture",
    "placement_revision": 1,
    "authority_epoch": 1,
    "authority_node_id": "node.fixture",
}


def status(*, listener="serving", enrolled=True, pending=0, quarantined=0, gap=False,
           coverage=True, recovery=False, failover=False, authority=None, readiness="ready"):
    return {
        "kind": "observed",
        "listener": listener,
        "status": {
            "readiness": readiness,
            "enrollment_configured": enrolled,
            "authority": authority
            or {"state": "available", "value": {"fence": FENCE, "credential_revision": 1, "observed_at": 1}},
            "spool": {"pending_count": pending, "quarantined_count": quarantined, "has_sequence_gap": gap},
            "replay_coverage_complete": coverage,
            "failover_in_progress": failover,
            "recovery_required": recovery,
            "observed_at": 2,
        },
        "coverage": "complete",
    }


UNCONFIGURED = status(
    enrolled=False,
    readiness="unconfigured",
    authority={"state": "unavailable", "value": {"reason": "registry_unavailable", "observed_at": 1}},
)
OFFLINE_NODE = status(
    listener="disabled",
    pending=3,
    coverage=False,
    readiness="partial",
    authority={"state": "unavailable", "value": {"reason": "authority_unreachable", "observed_at": 1}},
)
DRAINED_NODE = status(
    readiness="partial",
    authority={"state": "unavailable", "value": {"reason": "authority_unreachable", "observed_at": 1}},
)
POISONED_AUTHORITY = status(pending=2, coverage=False, readiness="partial")


class RetirementCheckTest(unittest.TestCase):
    def setUp(self) -> None:
        self.dir = tempfile.TemporaryDirectory()
        self.root = Path(self.dir.name)

    def tearDown(self) -> None:
        self.dir.cleanup()

    def run_check(self, *args: str) -> tuple[int, dict]:
        manifest = self.root / "manifest.json"
        completed = subprocess.run(
            [sys.executable, str(SCRIPT), *args, "--manifest", str(manifest)],
            capture_output=True,
            text=True,
            check=False,
        )
        report = json.loads(completed.stdout)
        self.assertEqual(report, json.loads(manifest.read_text(encoding="utf-8")))
        return completed.returncode, report

    def saved(self, name: str, value: object) -> str:
        path = self.root / f"{name}.json"
        path.write_text(json.dumps(value), encoding="utf-8")
        return str(path)

    def test_unconfigured_profile_is_unused(self) -> None:
        code, report = self.run_check(
            "--status-file", self.saved("no-listener-or-nodes", {"kind": "unconfigured"}),
            "--status-file", self.saved("no-enrollment", UNCONFIGURED),
        )
        self.assertEqual(code, 0)
        self.assertEqual([p["verdict"] for p in report["profiles"]], ["unused", "unused"])

    def test_pending_offline_frames_block_and_name_the_supported_steps(self) -> None:
        code, report = self.run_check("--status-file", self.saved("node", OFFLINE_NODE))
        self.assertEqual(code, 2)
        profile = report["profiles"][0]
        self.assertEqual(profile["verdict"], "blocked")
        self.assertIn("3 spool frame(s) pending", profile["reasons"])
        self.assertIn("replay coverage is incomplete", profile["reasons"])
        self.assertTrue(any("tracedecay remote drain" in step for step in profile["steps"]))
        self.assertTrue(any("tracedecay remote replay-pending" in step for step in profile["steps"]))
        self.assertEqual(profile["observed"]["listener"], "disabled")
        self.assertEqual(profile["observed"]["spool"]["pending_count"], 3)

    def test_drained_node_is_clear_and_retains_its_records(self) -> None:
        code, report = self.run_check("--status-file", self.saved("drained", DRAINED_NODE))
        self.assertEqual(code, 0)
        profile = report["profiles"][0]
        self.assertEqual(profile["verdict"], "clear")
        self.assertEqual(profile["observed"]["authority_reason"], "authority_unreachable")
        self.assertTrue(any("if no caller still needs the listener" in step for step in profile["steps"]))
        self.assertTrue(profile["steps"][0].startswith("export every record"), profile["steps"])
        self.assertTrue(any("tracedecay remote export --output" in step for step in profile["steps"]))
        self.assertTrue(any("tracedecay remote ledger --project-id" in step for step in profile["steps"]))
        self.assertIn("encrypted spool frames with sequence and predecessor event ids", report["retained_records"])

    def test_quarantined_frames_are_exported_before_review(self) -> None:
        code, report = self.run_check(
            "--status-file", self.saved("quarantined", status(quarantined=1, readiness="partial"))
        )
        self.assertEqual(code, 2)
        profile = report["profiles"][0]
        self.assertEqual(profile["verdict"], "blocked")
        self.assertTrue(any("tracedecay remote export --output" in step for step in profile["steps"]))
        self.assertFalse(any("restart the daemon without" in step for step in profile["steps"]))

    def test_each_unsettled_condition_blocks(self) -> None:
        cases = {
            "quarantine": (status(quarantined=1, readiness="partial"), "quarantined"),
            "gap": (status(gap=True, readiness="partial"), "sequence gap"),
            "recovery": (status(recovery=True, readiness="recovery_required"), "recovery is required"),
            "failover": (status(failover=True, readiness="partial"), "failover is in progress"),
            "poisoned": (POISONED_AUTHORITY, "2 spool frame(s) pending"),
        }
        for name, (value, reason) in cases.items():
            with self.subTest(name):
                code, report = self.run_check("--status-file", self.saved(name, value))
                self.assertEqual(code, 2)
                self.assertTrue(any(reason in text for text in report["profiles"][0]["reasons"]))

    def test_unobserved_or_partial_status_is_unknown_and_wins(self) -> None:
        partial = dict(status())
        partial["coverage"] = "partial"
        code, report = self.run_check(
            "--status-file", self.saved("blocked", OFFLINE_NODE),
            "--status-file", self.saved("partial", partial),
            "--status-file", self.saved("unavailable", {"kind": "unavailable", "reason": "daemon_unavailable"}),
        )
        self.assertEqual(code, 3)
        self.assertEqual([p["verdict"] for p in report["profiles"]], ["blocked", "unknown", "unknown"])

    def test_missing_or_malformed_evidence_never_clears_a_profile(self) -> None:
        invalid = [
            {**OFFLINE_NODE, "kind": "unconfigured"},
            {"kind": "unconfigured", "coverage": "partial"},
            status(pending=False), status(pending=0.5), status(quarantined=-1),
            status(quarantined="0"), status(gap=None), status(coverage="false"),
            status(failover=0), status(recovery=None), status(enrolled=1),
        ]
        for key in ("enrollment_configured", "failover_in_progress", "recovery_required",
                    "replay_coverage_complete"):
            partial = status()
            del partial["status"][key]
            invalid.append(partial)
        args = ["--status-file", self.saved("good", DRAINED_NODE)]
        for index, value in enumerate(invalid):
            args.extend(["--status-file", self.saved(str(index), value)])
        code, report = self.run_check(*args)
        self.assertEqual(code, 3)
        self.assertEqual([p["verdict"] for p in report["profiles"]], ["clear"] + ["unknown"] * len(invalid))
        for profile in report["profiles"][1:]:
            self.assertEqual(profile["steps"], [])

    def test_spool_fields_alone_cannot_clear_a_profile(self) -> None:
        invalid = [
            ((), "listener", None),
            ((), "listener", ["disabled"]),
            (("status",), "authority", None),
            (("status", "authority"), "state", "unrecognized"),
            (("status", "authority"), "value", []),
            (("status",), "observed_at", None),
            (("status",), "readiness", None),
        ]
        args = []
        for index, (path, field, value) in enumerate(invalid):
            fixture = status()
            section = fixture
            for key in path:
                section = section[key]
            if value is None:
                del section[field]
            else:
                section[field] = value
            args.extend(["--status-file", self.saved(str(index), fixture)])

        code, report = self.run_check(*args)
        self.assertEqual(code, 3)
        for profile in report["profiles"]:
            self.assertEqual(profile["verdict"], "unknown")
            self.assertEqual(profile["steps"], [])

    def test_contradictory_status_and_incomplete_authorities_are_unknown(self) -> None:
        cases = [
            status(enrolled=False), status(readiness="recovery_required"), status(recovery=True),
            status(readiness="partial"), status(pending=2**64), status(quarantined=2**64),
            status(authority={"state": "available", "value": {}}),
            status(readiness="partial", authority={"state": "partial", "value": {"missing": [], "observed_at": 0}}),
            status(readiness="partial", authority={"state": "unavailable", "value": {"observed_at": 0}}),
        ]
        for stamp in (2**63, -(2**63) - 1, True):
            invalid = status()
            invalid["status"]["observed_at"] = stamp
            cases.append(invalid)
        for field, value in (("authority_epoch", 0), ("placement_revision", False), ("brain_id", " ")):
            invalid = status()
            invalid["status"]["authority"]["value"]["fence"] = {**FENCE, field: value}
            cases.append(invalid)
        for index, case in enumerate(cases):
            with self.subTest(index=index):
                code, report = self.run_check("--status-file", self.saved("invalid", case))
                self.assertEqual(code, 3)
                self.assertEqual(report["profiles"][0]["verdict"], "unknown")
        partial = status(readiness="partial", authority={"state": "partial", "value": {
            "missing": ["placement_unknown"], "known_fence": FENCE, "observed_at": 1}})
        self.assertEqual(self.run_check("--status-file", self.saved("partial", partial))[0], 0)

    def fake_cli(self, filename: str | None = "status.json") -> Path:
        # Exercise the real subprocess boundary with a launcher the OS can execute.
        script = self.root / "status.py"
        script.write_text(
            "import os, sys\n"
            "from pathlib import Path\n"
            "profile = Path(os.environ['TRACEDECAY_DATA_DIR'])\n"
            "with Path(__file__).with_name('calls.log').open('a', encoding='utf-8') as calls:\n"
            "    print(profile, *sys.argv[1:], file=calls)\n"
            "if sys.argv[1:] != ['remote', 'status', '--json']: sys.exit(64)\n"
            + ("sys.exit('daemon is not running')\n" if filename is None else
               f"sys.stdout.buffer.write((profile / {filename!r}).read_bytes())\n"),
            encoding="utf-8",
        )
        if os.name == "nt":
            fake = self.root / "tracedecay.cmd"
            fake.write_text(f'@"{sys.executable}" "%~dp0status.py" %*\n', encoding="utf-8")
        else:
            fake = self.root / "tracedecay"
            fake.write_text(f'#!/bin/sh\nexec "{sys.executable}" "{script}" "$@"\n', encoding="utf-8")
            fake.chmod(0o700)
        return fake

    def test_invalid_text_is_unknown_for_saved_and_live_status(self) -> None:
        path = self.root / "invalid.json"
        fake = self.fake_cli("invalid.json")
        for raw in (b'{"extra":"\xff"}', b'{"extra":"\\ud800"}'):
            path.write_bytes(raw)
            self.assertEqual(self.run_check("--status-file", str(path))[0], 3)
            self.assertEqual(self.run_check("--tracedecay", str(fake), "--data-dir", str(self.root))[0], 3)

    def test_duplicate_fields_cannot_hide_pending_frames_or_partial_coverage(self) -> None:
        path = self.root / "status.json"
        fake = self.fake_cli()
        clear = json.dumps(status())
        for raw in (
            clear.replace('"pending_count": 0', '"pending_count": 3, "pending_count": 0'),
            '{"coverage": "partial", ' + clear[1:],
        ):
            path.write_text(raw, encoding="utf-8")
            for args in (("--status-file", str(path)), ("--tracedecay", str(fake), "--data-dir", str(self.root))):
                code, report = self.run_check(*args)
                self.assertEqual(code, 3)
                self.assertEqual(report["profiles"][0]["verdict"], "unknown")
                self.assertEqual(report["profiles"][0]["steps"], [])

    def test_reads_each_profile_through_the_installed_cli(self) -> None:
        fixtures = {"node": OFFLINE_NODE, "authority": status(), "unused": {"kind": "unconfigured"}}
        for name, value in fixtures.items():
            (self.root / name).mkdir()
            (self.root / name / "status.json").write_text(json.dumps(value), encoding="utf-8")
        calls = self.root / "calls.log"
        fake = self.fake_cli()
        code, report = self.run_check(
            "--tracedecay", str(fake),
            "--data-dir", str(self.root / "node"),
            "--data-dir", str(self.root / "authority"),
            "--data-dir", str(self.root / "unused"),
        )
        self.assertEqual(code, 2)
        self.assertEqual([p["verdict"] for p in report["profiles"]], ["blocked", "clear", "unused"])
        lines = calls.read_text(encoding="utf-8").splitlines()
        self.assertEqual(lines, [f"{self.root / name} remote status --json" for name in fixtures])

    def test_a_failing_status_read_is_unknown(self) -> None:
        fake = self.fake_cli(None)
        code, report = self.run_check("--tracedecay", str(fake), "--data-dir", str(self.root))
        self.assertEqual(code, 3)
        self.assertIn("daemon is not running", report["profiles"][0]["reasons"][0])


if __name__ == "__main__":
    os.environ.pop("TRACEDECAY_DATA_DIR", None)
    unittest.main()
