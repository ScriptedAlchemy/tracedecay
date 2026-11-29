#!/usr/bin/env python3
"""Reject misleading evidence in the paired grammar qualification runner."""

from __future__ import annotations

import contextlib
import hashlib
import importlib.util
import io
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

SCRIPT = Path(__file__).with_name("qualify-grammar-profiles.py")
SPEC = importlib.util.spec_from_file_location("grammar_qualification", SCRIPT)
assert SPEC is not None and SPEC.loader is not None
QUALIFY = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(QUALIFY)


class GrammarQualificationTests(unittest.TestCase):
    def test_artifact_identity_comes_from_actual_bytes(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            artifact = Path(directory) / "tracedecay"
            artifact.write_bytes(b"Medium with TOML\n")
            first = QUALIFY.artifact_identity(artifact)
            self.assertEqual(first["bytes"], 17)
            self.assertEqual(first["sha256"], hashlib.sha256(artifact.read_bytes()).hexdigest())
            artifact.write_bytes(b"Full with optional grammars\n")
            self.assertNotEqual(first, QUALIFY.artifact_identity(artifact))
            artifact.write_bytes(b"")
            with self.assertRaises(ValueError):
                QUALIFY.artifact_identity(artifact)

    def test_bep_retains_cost_evidence_without_expanded_command_lines(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            events = Path(directory) / "events.json"
            events.write_text("\n".join(json.dumps(event) for event in (
                {"structuredCommandLine": {"secret": "must-not-be-published"}},
                {"buildMetrics": {"actionSummary": {"actionsExecuted": 3}}},
                {"id": {"testSummary": {"label": "//quality:core"}},
                 "testSummary": {"overallStatus": "PASSED", "totalRunCount": 1}},
            )), encoding="utf-8")
            selected = QUALIFY.selected_build_events(events)
            self.assertEqual(selected["build_metrics"]["actionSummary"]["actionsExecuted"], 3)
            self.assertEqual(selected["test_summaries"][0]["label"], "//quality:core")
            self.assertNotIn("must-not-be-published", json.dumps(selected))

    def test_zero_or_missing_test_cases_cannot_qualify_a_profile(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            log = Path(directory) / "test.log"
            log.write_text(
                "test result: ok. 14 passed; 0 failed; 3 ignored; 0 measured; 0 filtered out;\n",
                encoding="utf-8",
            )
            self.assertEqual(
                QUALIFY.rust_test_counts(log), {"passed": 14, "failed": 0, "ignored": 3}
            )
            for text in (
                "test result: ok. 0 passed; 0 failed; 14 ignored;",
                "the test target compiled but did not execute",
                "test result: FAILED. 12 passed; 2 failed; 0 ignored;",
            ):
                log.write_text(text, encoding="utf-8")
                with self.subTest(text=text), self.assertRaises(ValueError):
                    QUALIFY.rust_test_counts(log)

    def test_quality_requires_fresh_successful_bep_results_for_every_target(self) -> None:
        entries = [
            {"label": target, "summary": {"overallStatus": "PASSED", "totalRunCount": 1}}
            for target in QUALIFY.QUALITY_TARGETS
        ]
        QUALIFY.require_quality_summaries({"returncode": 0, "test_summaries": entries})
        for invalid in ([], entries[:-1], [*entries, entries[0]]):
            with self.subTest(entries=invalid), self.assertRaises(ValueError):
                QUALIFY.require_quality_summaries({"returncode": 0, "test_summaries": invalid})
        for changed in (
            {"overallStatus": "FAILED"}, {"totalRunCount": 0}, {"totalNumCached": 1},
        ):
            invalid = json.loads(json.dumps(entries))
            invalid[0]["summary"].update(changed)
            with self.subTest(summary=changed), self.assertRaises(ValueError):
                QUALIFY.require_quality_summaries({"returncode": 0, "test_summaries": invalid})

    def test_launch_pairs_alternate_order_and_keep_every_sample(self) -> None:
        with patch.object(QUALIFY.subprocess, "run") as run:
            run.return_value = SimpleNamespace(stdout="tracedecay 1.2.3\n")
            result = QUALIFY.version_launches(
                {"medium": Path("/medium"), "full": Path("/full")}, 3
            )
        self.assertEqual(
            [call.args[0][0] for call in run.call_args_list],
            ["/medium", "/full", "/full", "/medium", "/medium", "/full"],
        )
        self.assertEqual(len(result["medium"]["samples_ms"]), 3)
        self.assertEqual(len(result["full"]["samples_ms"]), 3)

    def test_different_versions_and_failed_launches_are_refused(self) -> None:
        artifacts = {"medium": Path("/medium"), "full": Path("/full")}
        with patch.object(QUALIFY.subprocess, "run") as run:
            run.side_effect = [
                SimpleNamespace(stdout=f"tracedecay {name}\n")
                for name in ("medium", "full", "full", "medium", "medium", "full")
            ]
            with self.assertRaises(ValueError):
                QUALIFY.version_launches(artifacts, 3)
        with patch.object(QUALIFY.subprocess, "run") as run:
            run.side_effect = subprocess.CalledProcessError(2, ["/medium", "--version"])
            with self.assertRaises(subprocess.CalledProcessError):
                QUALIFY.version_launches(artifacts, 3)

    def test_failed_build_keeps_partial_evidence_without_claiming_qualification(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory)
            with (
                patch.object(QUALIFY, "capture", side_effect=["commit", "tree", "", "bazel 9"]),
                patch.object(QUALIFY, "bazel_measure") as build,
                contextlib.redirect_stdout(io.StringIO()),
            ):
                build.return_value = {"returncode": 7, "elapsed_seconds": 1.25}
                result = QUALIFY.qualify(output, 3)
            saved = json.loads((output / "grammar-profiles.json").read_text(encoding="utf-8"))
            self.assertEqual(saved, result)
            self.assertEqual(result["status"], "failed")
            self.assertEqual(result["profiles"]["medium"]["initial"]["returncode"], 7)
            self.assertNotIn("artifact", result["profiles"]["medium"])
            self.assertNotIn("quality_counts", result)
            self.assertEqual(build.call_count, 1)


if __name__ == "__main__":
    unittest.main()
