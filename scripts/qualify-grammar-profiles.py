#!/usr/bin/env python3
"""Qualify the current Medium and Full grammar artifacts through Bazel."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import re
import statistics
import subprocess
import sys
import tempfile
import time
from pathlib import Path

PROFILES = (
    ("medium", "//crates/tracedecay-cli:tracedecay", "crates/tracedecay-cli/tracedecay"),
    ("full", "//crates/tracedecay-cli:tracedecay-full", "crates/tracedecay-cli/full/tracedecay"),
)
QUALITY_TARGETS = (
    "//crates/tracedecay-code-index:code_index_suite",
    "//crates/tracedecay-code-index:unit_test",
    "//crates/tracedecay-code-extraction:main",
)
BUILD_FLAGS = ("--config=dist", "--config=ci")
CACHE_LIMIT = (
    "Initial means the first invocation in this job, with the configured restored "
    "repository/action caches. Full follows Medium and may reuse shared actions. "
    "Warm means an immediate unchanged repeat. Neither is a clean-build measurement."
)
STARTUP_LIMIT = (
    "Paired --version measurements cover process launch after build and hashing, "
    "with an uncontrolled warm OS cache. They do not measure daemon or index startup."
)


def capture(command: list[str]) -> str:
    return subprocess.run(command, check=True, text=True, stdout=subprocess.PIPE).stdout.strip()


def artifact_identity(path: Path) -> dict:
    digest = hashlib.sha256()
    length = 0
    with path.open("rb") as handle:
        while chunk := handle.read(1024 * 1024):
            digest.update(chunk)
            length += len(chunk)
    if length == 0:
        raise ValueError(f"empty artifact: {path}")
    return {"bytes": length, "sha256": digest.hexdigest()}


def selected_build_events(path: Path) -> dict:
    """Retain cost/test evidence, never expanded command lines or credentials."""
    evidence: dict = {"build_metrics": None, "test_summaries": []}
    if not path.exists():
        return evidence
    with path.open(encoding="utf-8") as handle:
        for line in handle:
            if not line.strip():
                continue
            event = json.loads(line)
            if "buildMetrics" in event:
                evidence["build_metrics"] = event["buildMetrics"]
            if "testSummary" in event:
                evidence["test_summaries"].append({
                    "label": event.get("id", {}).get("testSummary", {}).get("label"),
                    "summary": event["testSummary"],
                })
    return evidence


def bazel_measure(command: list[str], event_file: Path) -> dict:
    started = time.perf_counter()
    completed = subprocess.run(
        [*command, f"--build_event_json_file={event_file}"],
        check=False,
    )
    return {
        "command": command,
        "elapsed_seconds": time.perf_counter() - started,
        "returncode": completed.returncode,
        **selected_build_events(event_file),
    }


def rust_test_counts(path: Path) -> dict:
    text = re.sub(r"\x1b\[[0-9;]*m", "", path.read_text(encoding="utf-8"))
    summaries = re.findall(
        r"test result: ok\. (\d+) passed; (\d+) failed; (\d+) ignored;",
        text,
    )
    if not summaries:
        raise ValueError(f"missing Rust test result in {path}")
    passed, failed, ignored = (
        sum(int(row[index]) for row in summaries) for index in range(3)
    )
    if passed == 0 or failed:
        raise ValueError(f"qualification requires nonzero passing tests in {path}")
    return {"passed": passed, "failed": failed, "ignored": ignored}


def require_quality_summaries(measurement: dict) -> None:
    """Require fresh successful executions of all three selected targets."""
    if measurement["returncode"] != 0:
        raise ValueError("the quality Bazel invocation failed")
    for target in QUALITY_TARGETS:
        entries = [
            entry["summary"] for entry in measurement["test_summaries"]
            if entry["label"] == target
        ]
        if len(entries) != 1:
            raise ValueError(f"expected one current test summary for {target}")
        summary = entries[0]
        runs = summary.get("totalRunCount")
        if (summary.get("overallStatus") != "PASSED" or type(runs) is not int
                or runs <= 0 or summary.get("totalNumCached", 0) != 0):
            raise ValueError(f"missing successful uncached test execution for {target}")


def version_launches(artifacts: dict[str, Path], samples: int) -> dict:
    if samples < 3:
        raise ValueError("at least three paired launch samples are required")
    values: dict = {name: {"samples_ms": [], "stdout": None} for name in artifacts}
    order = list(artifacts)
    for trial in range(samples):
        trial_order = order if trial % 2 == 0 else reversed(order)
        for name in trial_order:
            started = time.perf_counter()
            completed = subprocess.run(
                [str(artifacts[name]), "--version"],
                check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                text=True, timeout=30,
            )
            elapsed_ms = (time.perf_counter() - started) * 1000
            output = completed.stdout.strip()
            if not output or values[name]["stdout"] not in (None, output):
                raise ValueError(f"inconsistent --version output for {name}")
            values[name]["stdout"] = output
            values[name]["samples_ms"].append(elapsed_ms)
    if len({value["stdout"] for value in values.values()}) != 1:
        raise ValueError("the two artifacts do not identify the same product version")
    for value in values.values():
        measured = value["samples_ms"]
        value.update(median_ms=statistics.median(measured), min_ms=min(measured), max_ms=max(measured))
    return values


def markdown(report: dict) -> str:
    lines = [
        "# Grammar profile qualification",
        "",
        f"Status: {report['status']}",
        f"Source: {report.get('source_commit', 'unavailable')}",
        f"Run: {report.get('run_url') or 'local invocation'}",
        "",
        "| Profile | Artifact bytes | SHA-256 | Initial build (s) | Warm build (s) | --version median (ms) |",
        "| --- | ---: | --- | ---: | ---: | ---: |",
    ]
    def number(value):
        return f"{value:.3f}" if value is not None else "unavailable"

    for name, result in report.get("profiles", {}).items():
        artifact = result.get("artifact", {})
        initial = result.get("initial", {}).get("elapsed_seconds")
        warm = result.get("warm", {}).get("elapsed_seconds")
        launch = result.get("launch", {}).get("median_ms")
        lines.append(
            f"| {name} | {artifact.get('bytes', 'unavailable')} | "
            f"{artifact.get('sha256', 'unavailable')} | {number(initial)} | "
            f"{number(warm)} | {number(launch)} |"
        )
    comparison = report.get("artifact_comparison")
    if comparison:
        lines.extend([
            "",
            f"Full minus Medium: {comparison['full_minus_medium_bytes']} bytes "
            f"({comparison['medium_reduction_percent_of_full']:.3f}% of Full).",
        ])
    lines.extend(["", "| Quality target | Passed | Ignored |", "| --- | ---: | ---: |"])
    for target, counts in report.get("quality_counts", {}).items():
        lines.append(f"| {target} | {counts['passed']} | {counts['ignored']} |")
    lines.extend(["", CACHE_LIMIT, "", STARTUP_LIMIT])
    if report.get("error"):
        lines.extend(["", f"Failure: {report['error']}"])
    return "\n".join(lines) + "\n"


def save_report(report: dict, output: Path) -> None:
    (output / "grammar-profiles.json").write_text(
        json.dumps(report, indent=2, sort_keys=True) + "\n", encoding="utf-8"
    )
    (output / "grammar-profiles.md").write_text(markdown(report), encoding="utf-8")


def qualify(output: Path, samples: int) -> dict:
    output.mkdir(parents=True, exist_ok=True)
    report: dict = {
        "schema_version": 1, "status": "running", "profiles": {},
        "build_flags": list(BUILD_FLAGS), "profile_order": [item[0] for item in PROFILES],
        "cache_limit": CACHE_LIMIT, "startup_limit": STARTUP_LIMIT,
        "host": {"platform": platform.platform(), "machine": platform.machine()},
    }
    try:
        report["source_commit"] = capture(["git", "rev-parse", "HEAD"])
        report["source_tree"] = capture(["git", "rev-parse", "HEAD^{tree}"])
        if capture(["git", "status", "--porcelain", "--untracked-files=no"]):
            raise ValueError("tracked source changes prevent an immutable artifact comparison")
        report["bazel_version"] = capture(["bazel", "--version"])
        server, repository, run_id = (
            os.environ.get(name) for name in ("GITHUB_SERVER_URL", "GITHUB_REPOSITORY", "GITHUB_RUN_ID")
        )
        report["run_url"] = f"{server}/{repository}/actions/runs/{run_id}" if run_id else None
        save_report(report, output)
        artifacts = {}
        with tempfile.TemporaryDirectory(prefix="tracedecay-grammar-events-") as directory:
            temporary = Path(directory)
            for name, target, relative in PROFILES:
                measured: dict = {"target": target, "bazel_output": relative}
                report["profiles"][name] = measured
                for phase in ("initial", "warm"):
                    measured[phase] = bazel_measure(
                        ["bazel", "build", *BUILD_FLAGS, target],
                        temporary / f"{name}-{phase}.json",
                    )
                    save_report(report, output)
                    if measured[phase]["returncode"] != 0:
                        raise RuntimeError(f"{name} {phase} Bazel build failed")
                binary_root = Path(capture(["bazel", "info", *BUILD_FLAGS, "bazel-bin"]))
                suffix = ".exe" if os.name == "nt" else ""
                artifacts[name] = binary_root / f"{relative}{suffix}"
                measured["artifact"] = artifact_identity(artifacts[name])
                save_report(report, output)

            launches = version_launches(artifacts, samples)
            for name, path in artifacts.items():
                if artifact_identity(path) != report["profiles"][name]["artifact"]:
                    raise ValueError(f"{name} artifact changed during qualification")
                report["profiles"][name]["launch"] = launches[name]
            medium = report["profiles"]["medium"]["artifact"]["bytes"]
            full = report["profiles"]["full"]["artifact"]["bytes"]
            report["artifact_comparison"] = {
                "full_minus_medium_bytes": full - medium,
                "medium_reduction_percent_of_full": (full - medium) * 100 / full,
            }
            report["quality"] = bazel_measure(
                ["bazel", "test", "--config=ci", "--nocache_test_results",
                 "--test_output=errors", *QUALITY_TARGETS],
                temporary / "quality.json",
            )
            save_report(report, output)
            if report["quality"]["returncode"] != 0:
                raise RuntimeError("grammar quality suites failed")
            require_quality_summaries(report["quality"])
            test_root = Path(capture(["bazel", "info", "--config=ci", "bazel-testlogs"]))
            report["quality_counts"] = {
                target: rust_test_counts(
                    test_root / target.removeprefix("//").replace(":", "/") / "test.log"
                )
                for target in QUALITY_TARGETS
            }
        report["status"] = "passed"
    except (Exception, KeyboardInterrupt) as error:
        report["status"] = "failed"
        report["error"] = f"{type(error).__name__}: {error}"
    save_report(report, output)
    print(markdown(report), flush=True)
    print("GRAMMAR_PROFILE_RESULT_BEGIN", flush=True)
    print(json.dumps(report, sort_keys=True), flush=True)
    print("GRAMMAR_PROFILE_RESULT_END", flush=True)
    return report


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--samples", type=int, default=7)
    args = parser.parse_args(argv)
    if args.samples < 3:
        parser.error("--samples must be at least 3")
    return 0 if qualify(args.output.resolve(), args.samples)["status"] == "passed" else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
