#!/usr/bin/env python3
"""Behavioral tests for planning the rest of a draft release."""

from __future__ import annotations

import json
import subprocess
import tempfile
from pathlib import Path


SCRIPT = Path(__file__).with_name("plan-release-recovery.py")
TARGETS = {
    "include": [
        {
            "name": "linux",
            "runner": "ubuntu",
            "target": "x86_64-linux",
            "archive": "tar.gz",
        },
        {
            "name": "windows",
            "runner": "windows",
            "target": "x86_64-windows",
            "archive": "zip",
        },
    ]
}


def invoke(
    root: Path,
    assets: tuple[str, ...],
    profile: str,
    *,
    with_execution_manifest: bool = True,
    state: str = "draft",
) -> subprocess.CompletedProcess[str]:
    (root / "assets").write_text("\n".join(assets), encoding="utf-8")
    for output in ("github-output", "retained"):
        (root / output).unlink(missing_ok=True)
    execution_arguments = (
        ["--execution-manifest", str(root / "execution-targets.json")]
        if with_execution_manifest
        else []
    )
    return subprocess.run(
        [
            "python3",
            str(SCRIPT),
            "--manifest",
            str(root / "targets.json"),
            *execution_arguments,
            "--tag",
            "v1.2.3",
            "--profile",
            profile,
            "--release-state",
            state,
            "--asset-names",
            str(root / "assets"),
            "--retained-output",
            str(root / "retained"),
            "--github-output",
            str(root / "github-output"),
        ],
        capture_output=True,
        text=True,
    )


def run(
    root: Path, assets: tuple[str, ...], profile: str = "stable"
) -> tuple[str, dict[str, object], list[str]]:
    completed = invoke(root, assets, profile)
    if completed.returncode != 0:
        raise AssertionError(completed.stdout + completed.stderr)
    outputs = dict(
        line.split("=", 1)
        for line in (root / "github-output").read_text(encoding="utf-8").splitlines()
    )
    retained = (root / "retained").read_text(encoding="utf-8").splitlines()
    return outputs["build_required"], json.loads(outputs["matrix"]), retained


def refuses(
    root: Path, assets: tuple[str, ...], reason: str, profile: str = "stable", state: str = "draft"
) -> None:
    completed = invoke(root, assets, profile, state=state)
    if completed.returncode != 1 or completed.stderr != f"{reason}\n":
        raise AssertionError(completed.stdout + completed.stderr)
    if (root / "github-output").exists() or (root / "retained").exists():
        raise AssertionError("a refused plan still wrote release outputs")


def dashboard_recovery_cases(root: Path, profile: str, native_assets: tuple[str, ...]) -> None:
    tarball = "tracedecay-dashboard.tgz"
    inventory = "tracedecay-dashboard.spdx.json"
    checksum = "tracedecay-dashboard.tgz.sha256"
    for dashboard_assets, needs_build in (
        ((), "true"),
        ((inventory, checksum), "true"),
        ((tarball,), "false"),
        ((tarball, inventory, checksum), "false"),
    ):
        # A missing dashboard does not require another native build.
        completed = invoke(root, (*native_assets, *dashboard_assets), profile)
        assert completed.returncode == 0, completed.stderr
        outputs = dict(
            line.split("=", 1)
            for line in (root / "github-output").read_text(encoding="utf-8").splitlines()
        )
        assert outputs["dashboard_build_required"] == needs_build
        assert outputs["build_required"] == "false"
        assert outputs["package_build_required"] == "false"
        assert json.loads(outputs["matrix"]) == {"include": []}
        # The checksum and inventory describe one tarball, so they go with it.
        kept = dashboard_assets if tarball in dashboard_assets else ()
        assert (root / "retained").read_text(encoding="utf-8").splitlines() == sorted(
            set(native_assets + kept) - {"SHA256SUMS", "install.sh"}
        )
    completed = invoke(root, (*native_assets, tarball, "other.tgz"), profile)
    assert completed.returncode == 1
    assert completed.stderr == "unexpected existing release assets: other.tgz\n"

    # A public release is final: complete, or refused without a build.
    complete = (*native_assets, tarball, inventory, checksum)
    completed = invoke(root, complete, profile, state="published")
    assert completed.returncode == 0, completed.stderr
    for absent in complete:
        refuses(
            root,
            tuple(asset for asset in complete if asset != absent),
            f"v1.2.3 is already public without {absent}; public releases are final, so ship the next version",
            profile,
            "published",
        )

    # Native assets alone still owe the release its dashboard package.
    run(root, native_assets, profile)
    assert "dashboard_build_required=true\n" in (root / "github-output").read_text(encoding="utf-8")


def npm_package_cases(root: Path) -> None:
    """npm packages belong to the build of the target that lists them."""
    targets = [{**TARGETS["include"][0], "npm": ["standalone-linux-x64-gnu", "standalone"]},
               {**TARGETS["include"][1], "npm": ["standalone-win32-x64-msvc"]}]
    for name in ("targets.json", "execution-targets.json"):
        (root / name).write_text(json.dumps({"include": targets}), encoding="utf-8")
    linux = ("tracedecay-v1.2.3-linux.tar.gz", "tracedecay-v1.2.3-linux.mcpb", "tracedecay-v1.2.3-linux.spdx.json",
             "tracedecay-standalone-linux-x64-gnu-1.2.3.tgz", "tracedecay-standalone-1.2.3.tgz")
    windows = ("tracedecay-v1.2.3-windows.zip", "tracedecay-v1.2.3-windows.mcpb", "tracedecay-v1.2.3-windows.spdx.json",
               "tracedecay-standalone-win32-x64-msvc-1.2.3.tgz")
    build_required, matrix, retained = run(root, (*linux, *windows))
    assert (build_required, matrix, retained) == ("false", {"include": []}, sorted((*linux, *windows)))
    for absent in linux[3:]:
        build_required, matrix, retained = run(root, tuple(name for name in (*linux, *windows) if name != absent))
        assert matrix == {"include": [targets[0]]}, "a lost package rebuilds its target"
        assert retained == sorted(windows), "nothing of the replaced build is kept"
    refuses(root, (*linux, *windows, "tracedecay-standalone-freebsd-x64-1.2.3.tgz"),
            "unexpected existing release assets: tracedecay-standalone-freebsd-x64-1.2.3.tgz")
    write = {"include": [{**targets[0], "npm": "standalone"}]}
    (root / "targets.json").write_text(json.dumps(write), encoding="utf-8")
    refuses(root, (), "release target lists invalid npm packages")


def runner_authority_cases(root: Path) -> None:
    source = [
        {
            "name": "macos",
            "runner": "macos-14",
            "target": "aarch64-apple-darwin",
            "archive": "tar.gz",
        },
        *TARGETS["include"],
    ]
    current = [{**source[0], "runner": "macos-26"}, *source[1:]]

    def write_manifests(source_rows=source, current_rows=current) -> None:
        (root / "targets.json").write_text(
            json.dumps({"include": source_rows}), encoding="utf-8"
        )
        (root / "execution-targets.json").write_text(
            json.dumps({"include": current_rows}), encoding="utf-8"
        )

    write_manifests()
    source_bytes = (root / "targets.json").read_bytes()
    for profile, prefix in (("stable", "tracedecay"), ("beta", "tracedecay-beta")):
        build_required, matrix, retained = run(root, (), profile)
        assert build_required == "true"
        assert matrix == {"include": current}
        assert retained == []

        published_other_platforms = tuple(
            f"{prefix}-v1.2.3-{target['name']}.{extension}"
            for target in source[1:]
            for extension in (target["archive"], "mcpb", "spdx.json")
        )
        build_required, matrix, retained = run(root, published_other_platforms, profile)
        assert build_required == "true"
        assert matrix == {"include": [current[0]]}
        assert retained == sorted(published_other_platforms)

        mac_packages = (
            f"{prefix}-v1.2.3-macos.tar.gz",
            f"{prefix}-v1.2.3-macos.mcpb",
        )
        published_packages = (*published_other_platforms, *mac_packages)
        build_required, matrix, retained = run(root, published_packages, profile)
        assert build_required == "true"
        assert matrix == {"include": [{**current[0], "inventory_only": True}]}
        assert retained == sorted(published_packages)
        assert "package_build_required=false\n" in (
            root / "github-output"
        ).read_text(encoding="utf-8")

        # A completed historical roster needs no current execution entry.
        write_manifests(current_rows=current[1:])
        published = (*published_packages, f"{prefix}-v1.2.3-macos.spdx.json")
        build_required, matrix, retained = run(root, published, profile)
        assert build_required == "false"
        assert matrix == {"include": []}
        assert retained == sorted(published)
        write_manifests(current_rows=[{**current[0], "target": "x86_64-apple-darwin"}, *current[1:]])
        build_required, matrix, retained = run(root, published, profile)
        assert build_required == "false"
        assert matrix == {"include": []}
        write_manifests()

    # Later platforms cannot expand an immutable tag's artifact roster.
    added = {**current[1], "name": "future-linux"}
    write_manifests(current_rows=[*current, added])
    _, matrix, _ = run(root, ())
    assert matrix == {"include": current}
    assert (root / "targets.json").read_bytes() == source_bytes

    write_manifests(current_rows=current[1:])
    refuses(root, (), "no execution runner for release target: macos")
    for field, changed in (("target", "x86_64-apple-darwin"), ("archive", "zip")):
        write_manifests(current_rows=[{**current[0], field: changed}, *current[1:]])
        refuses(
            root,
            (),
            f"execution release target macos changes {field}: "
            f"{source[0][field]!r} != {changed!r}",
        )
    write_manifests(current_rows=[*current, current[0]])
    refuses(root, (), "duplicate release target: macos")
    write_manifests(source_rows=[*source, source[0]])
    refuses(root, (), "duplicate release target: macos")
    write_manifests(current_rows=[{**current[0], "runner": ""}, *current[1:]])
    refuses(root, (), "release target is missing required string fields")

    write_manifests()
    completed = invoke(root, (), "stable", with_execution_manifest=False)
    assert completed.returncode == 2
    assert "--execution-manifest" in completed.stderr
    assert not (root / "github-output").exists()
    assert not (root / "retained").exists()
    assert (root / "targets.json").read_bytes() == source_bytes


def main() -> None:
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        (root / "targets.json").write_text(json.dumps(TARGETS), encoding="utf-8")
        (root / "execution-targets.json").write_text(
            json.dumps(TARGETS), encoding="utf-8"
        )

        build_required, matrix, retained = run(root, ())
        assert build_required == "true"
        assert matrix == TARGETS
        assert retained == []

        linux_binary = "tracedecay-v1.2.3-linux.tar.gz"
        linux_mcpb = "tracedecay-v1.2.3-linux.mcpb"
        build_required, matrix, retained = run(root, (linux_binary,))
        assert build_required == "true"
        assert matrix == TARGETS
        # The rebuild replaces a lone archive instead of pairing with it.
        assert retained == []

        build_required, matrix, retained = run(root, (linux_binary, linux_mcpb))
        assert build_required == "true"
        assert matrix == {
            "include": [
                {**TARGETS["include"][0], "inventory_only": True},
                TARGETS["include"][1],
            ]
        }
        assert retained == sorted((linux_binary, linux_mcpb))

        stable_assets = (
            linux_binary,
            linux_mcpb,
            "tracedecay-v1.2.3-linux.spdx.json",
            "tracedecay-v1.2.3-windows.zip",
            "tracedecay-v1.2.3-windows.mcpb",
            "tracedecay-v1.2.3-windows.spdx.json",
            "SHA256SUMS",
            "install.sh",
        )
        build_required, matrix, retained = run(root, stable_assets)
        assert build_required == "false"
        assert matrix == {"include": []}
        assert retained == sorted(
            (
                linux_mcpb,
                linux_binary,
                "tracedecay-v1.2.3-linux.spdx.json",
                "tracedecay-v1.2.3-windows.mcpb",
                "tracedecay-v1.2.3-windows.zip",
                "tracedecay-v1.2.3-windows.spdx.json",
            )
        )

        # A draft's checksums and installer are rewritten, so they block nothing.
        build_required, matrix, retained = run(root, (linux_binary, "SHA256SUMS", "install.sh"))
        assert (matrix, retained) == (TARGETS, [])
        build_required, matrix, retained = run(
            root,
            (
                linux_binary,
                linux_mcpb,
                "tracedecay-v1.2.3-windows.zip",
                "tracedecay-v1.2.3-windows.mcpb",
                "SHA256SUMS",
                "install.sh",
            ),
        )
        assert build_required == "true"
        assert matrix == {
            "include": [
                {**TARGETS["include"][0], "inventory_only": True},
                {**TARGETS["include"][1], "inventory_only": True},
            ]
        }
        assert retained == sorted((linux_binary, linux_mcpb,
            "tracedecay-v1.2.3-windows.zip", "tracedecay-v1.2.3-windows.mcpb"))
        refuses(
            root, ("unexpected.tar.gz",), "unexpected existing release assets: unexpected.tar.gz"
        )

        beta_linux = "tracedecay-beta-v1.2.3-linux.tar.gz"
        beta_linux_mcpb = "tracedecay-beta-v1.2.3-linux.mcpb"
        build_required, matrix, retained = run(
            root,
            (beta_linux, beta_linux_mcpb),
            profile="beta",
        )
        assert build_required == "true"
        assert matrix == {
            "include": [
                {**TARGETS["include"][0], "inventory_only": True},
                TARGETS["include"][1],
            ]
        }
        assert retained == sorted((beta_linux, beta_linux_mcpb))

        beta_assets = (
            beta_linux,
            beta_linux_mcpb,
            "tracedecay-beta-v1.2.3-linux.spdx.json",
            "tracedecay-beta-v1.2.3-windows.zip",
            "tracedecay-beta-v1.2.3-windows.mcpb",
            "tracedecay-beta-v1.2.3-windows.spdx.json",
            "SHA256SUMS",
            "install.sh",
        )
        build_required, matrix, retained = run(root, beta_assets, profile="beta")
        assert build_required == "false"
        assert matrix == {"include": []}
        assert retained == sorted(
            (
                beta_linux_mcpb,
                beta_linux,
                "tracedecay-beta-v1.2.3-linux.spdx.json",
                "tracedecay-beta-v1.2.3-windows.mcpb",
                "tracedecay-beta-v1.2.3-windows.zip",
                "tracedecay-beta-v1.2.3-windows.spdx.json",
            )
        )

        dashboard_recovery_cases(root, "stable", stable_assets)
        dashboard_recovery_cases(root, "beta", beta_assets)
        runner_authority_cases(root)
        npm_package_cases(root)

    print("release recovery planner tests passed")


if __name__ == "__main__":
    main()
