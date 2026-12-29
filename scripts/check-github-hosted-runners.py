#!/usr/bin/env python3
"""Restrict Actions to GitHub-hosted runners and the owner's Mac for ARM64 jobs."""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path
from typing import Any

import yaml


STANDARD_GITHUB_HOSTED_RUNNERS = frozenset(
    {
        "ubuntu-latest",
        "ubuntu-26.04",
        "ubuntu-26.04-arm",
        "ubuntu-24.04",
        "ubuntu-22.04",
        "ubuntu-24.04-arm",
        "ubuntu-22.04-arm",
        "windows-latest",
        "windows-2025",
        "windows-2022",
        "macos-latest",
        "macos-26",
        "macos-15",
        "macos-15-intel",
        "macos-14",
    }
)
RELEASE_MATRIX_EXPRESSION = "${{ matrix.runner }}"
INLINE_MATRIX_EXPRESSION = "${{ fromJSON(matrix.runner) }}"
LITERAL_RUNNER_EXPRESSION = re.compile(
    r"\$\{\{\s*matrix\.[A-Za-z_][A-Za-z_0-9]*\s*==\s*'[^']*'\s*"
    r"&&\s*'([^']+)'\s*\|\|\s*'([^']+)'\s*\}\}"
)
RELEASE_WORKFLOWS = frozenset({"release.yml", "release-beta.yml"})
OWNER_MAC = (
    "github.repository == 'ScriptedAlchemy/tracedecay' && "
    "github.actor_id == github.repository_owner_id && "
    "(github.event_name == 'workflow_dispatch' || "
    "(github.event_name == 'pull_request' && "
    "github.event.pull_request.user.id == github.repository_owner_id && "
    "github.event.pull_request.head.repo.full_name == github.repository)) && "
    "'tracedecay-m1-pro'"
)
# release-please.yml starts the remotes of a new tag as github-actions[bot], and
# the standalone release of that tag on master. The companion release follows there. Only this repository's workflows
# can start a run as that user.
RELEASE_TAG_MAC = (
    "github.repository == 'ScriptedAlchemy/tracedecay' && "
    "github.actor_id == '41898282' && "
    "github.event_name == 'workflow_dispatch' && "
    "startsWith(github.ref, 'refs/tags/v') && "
    "'tracedecay-m1-pro'"
)
RELEASE_BUILD_MAC = RELEASE_TAG_MAC.replace(
    "startsWith(github.ref, 'refs/tags/v')", "github.ref == 'refs/heads/master'"
)

# Validate the entire selector. Neither a caller nor a release manifest can
# supply the private label directly, even for a job that also runs on macOS.
# A pull request is judged by the checker on master, so a new selector is
# accepted here before a workflow uses it.
MAC_JOBS = {
    ("ci.yml", "macos-test"): (OWNER_MAC + " || 'macos-26'",),
    ("td-remote-t3-bazel.yml", "integration"): (
        OWNER_MAC + " || 'macos-26'",
        RELEASE_TAG_MAC + " || " + OWNER_MAC + " || 'macos-26'",
    ),
    ("t3-companion-rehearsal.yml", "rehearse"): (
        "matrix.target == 'darwin-arm64' && " + OWNER_MAC + " || fromJSON(matrix.runner)",
        "matrix.target == 'darwin-arm64' && " + RELEASE_BUILD_MAC
        + " || matrix.target == 'darwin-arm64' && " + OWNER_MAC + " || fromJSON(matrix.runner)",
    ),
    **{
        (workflow, "build"): (
            "matrix.name == 'aarch64-macos' && " + OWNER_MAC + " || matrix.runner",
            "matrix.name == 'aarch64-macos' && " + RELEASE_BUILD_MAC
            + " || matrix.name == 'aarch64-macos' && " + OWNER_MAC + " || matrix.runner",
        )
        for workflow in RELEASE_WORKFLOWS
    },
}


class PolicyViolation(ValueError):
    """A workflow can route work outside the approved runners."""


def require_hosted_label(label: object, authority: str) -> None:
    if not isinstance(label, str) or label not in STANDARD_GITHUB_HOSTED_RUNNERS:
        raise PolicyViolation(
            f"{authority} resolves to {label!r}; use a standard GitHub-hosted runner"
        )


def inline_matrix_runners(job: dict[str, Any], authority: str) -> list[str]:
    strategy = job.get("strategy")
    matrix = strategy.get("matrix") if isinstance(strategy, dict) else None
    includes = matrix.get("include") if isinstance(matrix, dict) else None
    if not isinstance(includes, list) or not includes:
        raise PolicyViolation(f"{authority} has no auditable inline matrix entries")

    runners: list[str] = []
    for index, entry in enumerate(includes):
        encoded = entry.get("runner") if isinstance(entry, dict) else None
        if not isinstance(encoded, str):
            raise PolicyViolation(f"{authority} matrix entry {index} has no runner")
        try:
            runner = json.loads(encoded)
        except json.JSONDecodeError as error:
            raise PolicyViolation(
                f"{authority} matrix entry {index} is not a JSON runner label"
            ) from error
        require_hosted_label(runner, f"{authority} matrix entry {index}")
        runners.append(runner)
    return runners


def validate_release_manifest(root: Path) -> None:
    manifest_path = root / ".github/release-targets.json"
    document = json.loads(manifest_path.read_text(encoding="utf-8"))
    includes = document.get("include") if isinstance(document, dict) else None
    if not isinstance(includes, list) or not includes:
        raise PolicyViolation(".github/release-targets.json has no release targets")
    for index, entry in enumerate(includes):
        runner = entry.get("runner") if isinstance(entry, dict) else None
        require_hosted_label(runner, f"release target {index}")


def validate_workflow(path: Path) -> None:
    document = yaml.safe_load(path.read_text(encoding="utf-8"))
    jobs = document.get("jobs") if isinstance(document, dict) else None
    if not isinstance(jobs, dict):
        raise PolicyViolation(f"{path.name} has no jobs mapping")

    for name, job in jobs.items():
        if not isinstance(job, dict) or "runs-on" not in job:
            continue
        runner = job["runs-on"]
        authority = f"{path.name} job {name!r}"
        if not isinstance(runner, str):
            raise PolicyViolation(
                f"{authority} uses runner labels/groups instead of one hosted label"
            )
        if any(runner == "${{ " + mac + " }}" for mac in MAC_JOBS.get((path.name, name), ())):
            if "fromJSON(matrix.runner)" in runner:
                inline_matrix_runners(job, authority)
        elif "${{" not in runner:
            require_hosted_label(runner, authority)
        elif runner == RELEASE_MATRIX_EXPRESSION and path.name in RELEASE_WORKFLOWS:
            # The shared release manifest is validated independently.
            continue
        elif runner == INLINE_MATRIX_EXPRESSION:
            inline_matrix_runners(job, authority)
        elif match := LITERAL_RUNNER_EXPRESSION.fullmatch(runner):
            for label in match.groups():
                require_hosted_label(label, authority)
        else:
            raise PolicyViolation(
                f"{authority} uses unaudited dynamic runner expression {runner!r}"
            )


def validate_repository(root: Path) -> None:
    validate_release_manifest(root)
    workflow_paths = sorted((root / ".github/workflows").glob("*.y*ml"))
    if not workflow_paths:
        raise PolicyViolation("repository has no GitHub Actions workflows")
    for path in workflow_paths:
        validate_workflow(path)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--root",
        type=Path,
        default=Path(__file__).resolve().parents[1],
    )
    args = parser.parse_args()
    try:
        validate_repository(args.root.resolve())
    except (OSError, json.JSONDecodeError, yaml.YAMLError, PolicyViolation) as error:
        print(f"Runner policy violation: {error}", file=sys.stderr)
        raise SystemExit(1) from error
    print("all Actions jobs use approved runners")


if __name__ == "__main__":
    main()
