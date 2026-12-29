#!/usr/bin/env python3
"""Check the npm release trust boundary, not the commands executed by its builds.

Readiness is established by the build job's real checks and failure propagation.
This check covers immutable source/actions, credentials, protected publication,
and the immutable artifact ID connecting those two jobs. Every job that can
publish to npm follows one set of rules; see PUBLISHERS.
"""

from __future__ import annotations

import re
import sys
from pathlib import Path, PurePosixPath
from typing import Any

import yaml

REPOSITORY_ROOT = Path(__file__).resolve().parents[1]
WORKFLOW_PATH = REPOSITORY_ROOT / ".github/workflows/release.yml"
PUBLISH_ACTION = "./.github/actions/publish-npm"
PUBLISHER_PATH = REPOSITORY_ROOT / "scripts/publish-npm-packages.mjs"
# workflow file: (publishing job, protected environment, job that built its artifact, publication queue)
PUBLISHERS = {
    "release.yml": ("publish-typescript", "npm-tracedecay-sdk", "build-typescript", "npm-publish-sdk"),
    "npm-release.yml": ("publish", "npm-tracedecay-standalone", "packages", "npm-publish-standalone"),
    "t3-companion-release.yml": ("publish", "t3-companion-release", "candidate", "npm-publish-companion"),
}
SOURCE_SHA_REF = "${{ needs.validate-release.outputs.source_sha }}"
REPO_GUARD = "github.repository == 'ScriptedAlchemy/tracedecay'"
RELEASE_JOB = "publish-assets"
BUILD_JOB = "build-typescript"
PUBLISH_JOB = "publish-typescript"
# `!cancelled()` keeps a skipped platform build from skipping the publisher, so
# the publisher names each result it relies on.
PUBLISH_GUARD = " && ".join(
    ("!cancelled()", REPO_GUARD,
     *(f"needs.{job}.result == 'success'" for job in ("validate-release", BUILD_JOB, RELEASE_JOB)))
)


def fail(message: str) -> None:
    raise ValueError(message)


def steps(job: dict[str, Any]) -> list[dict[str, Any]]:
    return job.get("steps", [])


def actions(job_steps: list[dict[str, Any]], action: str) -> list[dict[str, Any]]:
    return [step for step in job_steps if step.get("uses", "").startswith(action + "@")]


def check_build_credentials(definition: dict[str, Any]) -> None:
    if any(secret in str(definition) for secret in ("secrets.", "github.token")):
        fail("SDK build must not receive repository credentials")


def reviewed_steps(job_steps: list[dict[str, Any]], parents: tuple[str, ...] = ()) -> list[dict[str, Any]]:
    """Inspect local composites from the immutable checkout, including nested pins."""
    result = []
    for step in job_steps:
        uses = step.get("uses", "")
        if uses.startswith("./"):
            if not re.fullmatch(r"\./\.github/actions/(?:[A-Za-z0-9_-]+/)*[A-Za-z0-9_-]+", uses) or uses in parents:
                fail(f"invalid or recursive local action: {uses}")
            action_file = REPOSITORY_ROOT.resolve() / uses / "action.yml"
            if action_file.resolve() != action_file:
                fail(f"local action must use its reviewed checkout path: {uses}")
            helper = yaml.safe_load(action_file.read_text())
            if helper["runs"]["using"] != "composite":
                fail(f"local action must be a reviewed composite: {uses}")
            check_build_credentials(helper)
            result.extend(reviewed_steps(helper["runs"]["steps"], (*parents, uses)))
        else:
            if uses and not re.fullmatch(r"[^@]+@[0-9a-f]{40}", uses):
                fail(f"action must be pinned to a commit: {uses}")
            result.append(step)
    return result


def required_minutes() -> int:
    """The publisher can wait twice for npm to show a package. Ten minutes cover the rest."""
    window = re.search(r"NPM_VISIBLE_WITHIN_MS \?\? (\d+) \* 60_000\)", PUBLISHER_PATH.read_text(encoding="utf-8"))
    if not window:
        fail("the shared publisher must state how many minutes it waits for npm")
    return 2 * int(window[1]) + 10


def check_publisher(name: str, publish: dict[str, Any], environment: str, build: str, queue: str) -> None:
    """A publisher runs reviewed code on one build's artifact, and nothing else."""
    if publish.get("environment") != environment:
        fail(f"{name} must use the protected {environment} environment")
    concurrency = publish.get("concurrency")
    if (not isinstance(concurrency, dict) or concurrency.get("group") != queue
            or concurrency.get("queue") != "max" or concurrency.get("cancel-in-progress") is True):
        fail(f"{name} must queue npm publications in its own {queue} group with queue: max and cancel-in-progress not true")
    if publish.get("permissions") != {"contents": "read", "id-token": "write"}:
        fail(f"{name} must grant only contents: read and id-token: write")
    if any(token in str(publish) for token in ("secrets.", "NPM_TOKEN", "NODE_AUTH_TOKEN", "_authToken", ".npmrc")):
        fail(f"{name} must remain tokenless for OIDC trusted publishing")
    if publish.get("timeout-minutes", 360) < required_minutes():
        fail(f"{name} must allow {required_minutes()} minutes, because npm can take long to show a package")
    publish_steps = steps(publish)
    for step in publish_steps:
        uses = step.get("uses", "")
        if uses and uses != PUBLISH_ACTION and not uses.startswith(
                ("actions/download-artifact@", "actions/setup-node@", "actions/checkout@")):
            fail(f"{name} may only download the verified artifact, set up Node and run the shared publisher")
    checkouts = actions(publish_steps, "actions/checkout")
    options = checkouts[0].get("with", {}) if checkouts else {}
    if (len(checkouts) != 1 or checkouts[0] is not publish_steps[0] or checkouts[0].get("if")
            or options.get("ref") != "${{ github.workflow_sha }}" or options.get("persist-credentials") is not False
            or any(key in options for key in ("repository", "path")) or not options.get("sparse-checkout")):
        fail(f"{name} must first check out only its publishing scripts from the workflow revision")
    if [step.get("uses") for step in publish_steps].count(PUBLISH_ACTION) != 1 or publish_steps[-1].get("uses") != PUBLISH_ACTION:
        fail(f"{name} must publish through {PUBLISH_ACTION} as its last step")
    if publish_steps[-1].get("with", {}).get("environment") != environment:
        fail(f"{name} must report its own environment to the shared publisher")
    for step in reviewed_steps(publish_steps):
        if "registry-url" in step.get("with", {}):
            fail(f"{name} must not configure registry token authentication")
        if re.search(r"\b(?:npm\s+(?:install|ci|i)|npx|pnpm)\b", step.get("run", "")):
            fail(f"{name} must not install executable packages with publish authority")
    downloaded = actions(publish_steps, "actions/download-artifact")
    if len(downloaded) != 1:
        fail(f"{name} must hand off one identified build artifact")
    download = downloaded[0]
    if download.get("if") or download.get("continue-on-error"):
        fail(f"{name}: artifact handoff must propagate failure")
    source = download.get("with", {})
    if (source.get("artifact-ids") != "${{ needs." + build + ".outputs.artifact_id }}"
            or any(key in source for key in ("name", "pattern", "repository", "run-id", "github-token"))
            or source.get("digest-mismatch", "error") != "error"):
        fail(f"{name} must download only this build's artifact ID and reject digest mismatch")


def check_sole_publishers(workflows: dict[str, dict[str, Any]]) -> None:
    """Only the listed jobs may run the publisher, and each follows the same rules."""
    for file, workflow in workflows.items():
        for name, job in workflow.get("jobs", {}).items():
            publishes = any(step.get("uses") == PUBLISH_ACTION for step in steps(job))
            expected = PUBLISHERS.get(file, (None,))[0] == name
            if publishes and not expected:
                fail(f"{file} job {name} may not publish to npm")
            if expected:
                check_publisher(f"{file} job {name}", job, *PUBLISHERS[file][1:])
    missing = PUBLISHERS.keys() - workflows.keys()
    if missing:
        fail(f"missing publisher workflow: {', '.join(sorted(missing))}")


def validate(workflow: dict[str, Any]) -> None:
    if workflow.get("permissions") != {"contents": "read"}:
        fail("workflow must grant contents: read only")
    triggers = workflow.get("on", workflow.get(True, {}))
    if not isinstance(triggers, dict) or set(triggers) != {"workflow_dispatch"}:
        fail("release publication must retain its validated dispatch entry point")
    dispatch = triggers["workflow_dispatch"]
    inputs = dispatch.get("inputs") if isinstance(dispatch, dict) else None
    release_tag = inputs.get("release_tag") if isinstance(inputs, dict) else None
    if (not isinstance(release_tag, dict) or release_tag.get("required") is not True
            or release_tag.get("type") != "string"):
        fail("release dispatch must require a string release_tag input")
    jobs = workflow.get("jobs", {})
    if not {"validate-release", RELEASE_JOB, BUILD_JOB, PUBLISH_JOB} <= jobs.keys():
        fail("source validation, release publication, SDK build and publisher are required")
    build, publish = jobs[BUILD_JOB], jobs[PUBLISH_JOB]
    for name, job, guard in ((BUILD_JOB, build, REPO_GUARD), (PUBLISH_JOB, publish, PUBLISH_GUARD)):
        if " ".join(str(job.get("if", "")).split()) != guard or job.get("continue-on-error", False) is not False:
            fail(f"{name} must require successful dependencies in the owning repository")
    if build.get("needs") != "validate-release" or build.get("permissions") != {"contents": "read"}:
        fail("SDK build must depend on source validation and have read-only permissions")
    if "environment" in build:
        fail("SDK build must not hold protected-environment authority")
    build_steps = reviewed_steps(steps(build))
    checkouts = actions(build_steps, "actions/checkout")
    if len(checkouts) != 1 or not build_steps or checkouts[0] is not build_steps[0]:
        fail("SDK build must first and only check out the validated source")
    checkout = checkouts[0]
    options = checkout.get("with", {})
    if (options.get("ref") != SOURCE_SHA_REF or options.get("persist-credentials") is not False
            or "repository" in options or checkout.get("if") or checkout.get("continue-on-error")):
        fail("SDK checkout must use the validated source SHA without persisted credentials")
    checkout_path = options.get("path", ".")
    if not isinstance(checkout_path, str) or PurePosixPath(checkout_path) != PurePosixPath("."):
        fail("SDK checkout must place the validated source at the workspace root")
    check_build_credentials(build)

    if set(publish.get("needs", [])) != {"validate-release", RELEASE_JOB, BUILD_JOB}:
        fail("SDK publisher must depend on source validation, release publication and the SDK build")
    check_publisher("SDK publisher", publish, *PUBLISHERS["release.yml"][1:])

    uploaded = actions(steps(build), "actions/upload-artifact")
    if len(uploaded) != 1 or not uploaded[0].get("id"):
        fail("SDK release must hand off one identified build artifact")
    upload = uploaded[0]
    if upload.get("if") or upload.get("continue-on-error"):
        fail("SDK artifact handoff must propagate failure")
    artifact_id = "${{ steps." + upload["id"] + ".outputs.artifact-id }}"
    if build.get("outputs", {}).get("artifact_id") != artifact_id:
        fail("SDK build must export the immutable upload artifact ID")


def main() -> None:
    try:
        validate(yaml.safe_load(WORKFLOW_PATH.read_text(encoding="utf-8")))
        check_sole_publishers({path.name: yaml.safe_load(path.read_text(encoding="utf-8"))
                               for path in sorted(WORKFLOW_PATH.parent.glob("*.yml"))})
    except (ValueError, KeyError, TypeError, OSError) as error:
        print(f"npm publication policy violation: {error}", file=sys.stderr)
        raise SystemExit(1) from error
    print("npm release sources, publication authority and immutable artifact handoffs are valid.")


if __name__ == "__main__":
    main()
