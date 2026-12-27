#!/usr/bin/env python3
"""Plan which release files a draft still needs, and which stored ones to keep."""

from __future__ import annotations

import argparse
import importlib.util
import json
from pathlib import Path


def load_validator():
    # Planning and final artifact coverage share the target and dashboard rosters.
    spec = importlib.util.spec_from_file_location(
        "release_artifacts", Path(__file__).with_name("check-release-artifacts.py")
    )
    if spec is None or spec.loader is None:
        raise SystemExit("release target validator is unavailable")
    validator = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(validator)
    return validator


validator = load_validator()
DASHBOARD_ARCHIVE = validator.DASHBOARD_ARCHIVE


def execution_matrix(
    missing: list[dict[str, str]], current: list[dict[str, str]]
) -> list[dict[str, str]]:
    """Select current runners without changing an immutable release's identity."""
    by_name = {target["name"]: target for target in current}
    result = []
    for target in missing:
        name = target["name"]
        execution = by_name.get(name)
        if execution is None:
            raise SystemExit(f"no execution runner for release target: {name}")
        for field in ("target", "archive"):
            if execution[field] != target[field]:
                raise SystemExit(
                    f"execution release target {name} changes {field}: "
                    f"{target[field]!r} != {execution[field]!r}"
                )
        result.append({**target, "runner": execution["runner"]})
    return result


def package_assets(
    target: dict[str, str], tag: str, profile: str
) -> tuple[str, ...]:
    """Files that carry one build of the application."""
    name = target["name"]
    archive = target["archive"]
    prefix = "tracedecay-beta" if profile == "beta" else "tracedecay"
    return (
        f"{prefix}-{tag}-{name}.{archive}",
        f"{prefix}-{tag}-{name}.mcpb",
        *(validator.npm_asset(package, tag) for package in target.get("npm", [])),
    )


def inventory_asset(target: dict[str, str], tag: str, profile: str) -> str:
    prefix = "tracedecay-beta" if profile == "beta" else "tracedecay"
    return f"{prefix}-{tag}-{target['name']}.spdx.json"


def target_assets(
    target: dict[str, str], tag: str, profile: str
) -> tuple[str, ...]:
    return (*package_assets(target, tag, profile), inventory_asset(target, tag, profile))


def plan(
    targets: list[dict[str, str]],
    tag: str,
    profile: str,
    existing: set[str],
    dashboard_assets: set[str],
    release_state: str,
) -> tuple[list[dict[str, str]], list[str]]:
    expected = {
        asset
        for target in targets
        for asset in target_assets(target, tag, profile)
    } | dashboard_assets
    # Every run regenerates these two, so a draft's copies are never kept.
    metadata = {"SHA256SUMS", "install.sh"}
    # release-draft.py adds the companion record after publication.
    later = {"t3-companion.json"} if release_state == "published" else set()
    unexpected = sorted(existing - expected - metadata - later)
    if unexpected:
        raise SystemExit(
            "unexpected existing release assets: " + ", ".join(unexpected)
        )
    absent = sorted((expected | metadata) - existing)
    if release_state == "published" and absent:
        raise SystemExit(
            f"{tag} is already public without {', '.join(absent)}; "
            "public releases are final, so ship the next version"
        )

    missing_packages = {
        target["name"]: any(
            asset not in existing
            for asset in package_assets(target, tag, profile)
        )
        for target in targets
    }
    missing_targets = [
        {
            **target,
            **(
                {"inventory_only": True}
                if not missing_packages[target["name"]]
                else {}
            ),
        }
        for target in targets
        if missing_packages[target["name"]]
        or inventory_asset(target, tag, profile) not in existing
    ]
    # An archive, its MCPB, npm packages and inventory come from one build. If a partial
    # upload left only some of them, the rebuild replaces the whole set.
    replaced = {
        asset
        for target in targets
        if missing_packages[target["name"]]
        for asset in target_assets(target, tag, profile)
    }
    if DASHBOARD_ARCHIVE not in existing:
        replaced |= dashboard_assets
    return missing_targets, sorted((existing & expected) - replaced)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--manifest", type=Path, required=True)
    parser.add_argument(
        "--execution-manifest",
        type=Path,
        required=True,
        help="release target manifest from the running workflow revision",
    )
    parser.add_argument("--tag", required=True)
    parser.add_argument("--profile", choices=("stable", "beta"), default="stable")
    parser.add_argument("--release-state", choices=("draft", "published"), required=True)
    parser.add_argument("--asset-names", type=Path, required=True)
    parser.add_argument("--retained-output", type=Path, required=True)
    parser.add_argument("--github-output", type=Path, required=True)
    arguments = parser.parse_args()

    targets = validator.target_matrix(arguments.manifest)
    execution_targets = validator.target_matrix(arguments.execution_manifest)
    existing = {
        line
        for line in arguments.asset_names.read_text(encoding="utf-8").splitlines()
        if line
    }
    dashboard_assets = validator.DASHBOARD_ASSETS
    missing, retained = plan(
        targets, arguments.tag, arguments.profile, existing, dashboard_assets, arguments.release_state
    )
    missing = execution_matrix(missing, execution_targets)
    arguments.retained_output.write_text(
        "".join(f"{asset}\n" for asset in retained),
        encoding="utf-8",
    )
    matrix = json.dumps({"include": missing}, separators=(",", ":"))
    package_build_required = any(
        not target.get("inventory_only", False) for target in missing
    )
    with arguments.github_output.open("a", encoding="utf-8") as output:
        output.write(f"matrix={matrix}\n")
        output.write(f"build_required={'true' if missing else 'false'}\n")
        output.write(
            f"package_build_required={'true' if package_build_required else 'false'}\n"
        )
        dashboard_build_required = DASHBOARD_ARCHIVE not in existing
        output.write(f"dashboard_build_required={'true' if dashboard_build_required else 'false'}\n")


if __name__ == "__main__":
    main()
