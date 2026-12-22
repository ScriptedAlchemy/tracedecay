#!/usr/bin/env python3
"""Focused tests for exact release artifact coverage."""

from __future__ import annotations

import json
from pathlib import Path
import subprocess
import sys
import tempfile


SCRIPT = Path(__file__).with_name("check-release-artifacts.py")


def run(
    root: Path, profile: str = "stable", *, dashboard: bool = False
) -> subprocess.CompletedProcess[str]:
    dashboard_args = ["--dashboard", str(root / "dashboard")] if dashboard else []
    if (root / "npm").is_dir():
        dashboard_args += ["--npm", str(root / "npm")]
    return subprocess.run(
        [
            sys.executable,
            str(SCRIPT),
            "--manifest",
            str(root / "targets.json"),
            "--tag",
            "v1.2.3",
            "--profile",
            profile,
            "--binaries",
            str(root / "binaries"),
            "--mcpbs",
            str(root / "mcpbs"),
            "--inventories",
            str(root / "inventories"),
            *dashboard_args,
        ],
        capture_output=True,
        text=True,
    )


def expect(
    root: Path,
    status: int,
    message: str,
    profile: str = "stable",
    *,
    dashboard: bool = False,
) -> None:
    """Success reports on stdout and a refusal on stderr, each as one line."""
    completed = run(root, profile, dashboard=dashboard)
    output = completed.stdout if status == 0 else completed.stderr
    if completed.returncode != status or output != f"{message}\n":
        raise AssertionError(completed.stdout + completed.stderr)


def main() -> int:
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        manifest = {
            "include": [
                {
                    "name": "linux",
                    "runner": "linux",
                    "target": "linux",
                    "archive": "tar.gz",
                },
                {
                    "name": "windows",
                    "runner": "windows",
                    "target": "windows",
                    "archive": "zip",
                },
            ]
        }
        (root / "targets.json").write_text(json.dumps(manifest), encoding="utf-8")
        for child in ("binaries", "mcpbs", "inventories"):
            (root / child).mkdir()
        expected = {
            "binaries": (
                "tracedecay-v1.2.3-linux.tar.gz",
                "tracedecay-v1.2.3-windows.zip",
            ),
            "mcpbs": (
                "tracedecay-v1.2.3-linux.mcpb",
                "tracedecay-v1.2.3-windows.mcpb",
            ),
            "inventories": (
                "tracedecay-v1.2.3-linux.spdx.json",
                "tracedecay-v1.2.3-windows.spdx.json",
            ),
        }
        for child, names in expected.items():
            for name in names:
                (root / child / name).write_bytes(b"artifact")
        expect(root, 0, "release artifact coverage matches target manifest")
        dashboard = root / "dashboard"
        dashboard.mkdir()
        archive = dashboard / "tracedecay-dashboard.tgz"
        checksum = dashboard / "tracedecay-dashboard.tgz.sha256"
        inventory = dashboard / "tracedecay-dashboard.spdx.json"
        for path in (archive, checksum):
            path.write_bytes(b"artifact")
        expect(
            root, 1, f"dashboard coverage mismatch: missing {inventory.name}", dashboard=True
        )
        inventory.touch()
        expect(root, 1, f"empty release artifacts: {inventory.name}", dashboard=True)
        inventory.write_bytes(b"artifact")
        expect(root, 0, "release artifact coverage matches target manifest", dashboard=True)
        # Targets that list npm packages must have exactly those.
        npm = root / "npm"
        npm.mkdir()
        listed = {"include": [{**manifest["include"][0], "npm": ["standalone"]}, manifest["include"][1]]}
        (root / "targets.json").write_text(json.dumps(listed), encoding="utf-8")
        expect(root, 1, "npm package coverage mismatch: missing tracedecay-standalone-1.2.3.tgz", dashboard=True)
        (npm / "tracedecay-standalone-1.2.3.tgz").write_bytes(b"artifact")
        expect(root, 0, "release artifact coverage matches target manifest", dashboard=True)
        (root / "targets.json").write_text(json.dumps(manifest), encoding="utf-8")
        expect(root, 1, "npm package coverage mismatch: unexpected tracedecay-standalone-1.2.3.tgz", dashboard=True)
        (npm / "tracedecay-standalone-1.2.3.tgz").unlink()
        (dashboard / "extra.tgz").write_bytes(b"artifact")
        expect(root, 1, "dashboard coverage mismatch: unexpected extra.tgz", dashboard=True)
        (root / "inventories" / expected["inventories"][0]).unlink()
        expect(
            root,
            1,
            "component inventory coverage mismatch: missing tracedecay-v1.2.3-linux.spdx.json",
        )
        (root / "inventories" / expected["inventories"][0]).write_bytes(b"inventory")
        (root / "mcpbs" / expected["mcpbs"][0]).unlink()
        expect(root, 1, "MCPB coverage mismatch: missing tracedecay-v1.2.3-linux.mcpb")
        (root / "mcpbs" / expected["mcpbs"][0]).write_bytes(b"artifact")
        (root / "binaries" / "unexpected.zip").write_bytes(b"artifact")
        expect(root, 1, "binary coverage mismatch: unexpected unexpected.zip")
        for item in (root / "binaries").iterdir():
            item.unlink()
        for item in (root / "mcpbs").iterdir():
            item.unlink()
        for item in (root / "inventories").iterdir():
            item.unlink()
        for target in manifest["include"]:
            (root / "binaries" / (
                f"tracedecay-beta-v1.2.3-{target['name']}.{target['archive']}"
            )).write_bytes(b"artifact")
            (root / "mcpbs" / (
                f"tracedecay-beta-v1.2.3-{target['name']}.mcpb"
            )).write_bytes(b"artifact")
            (root / "inventories" / (
                f"tracedecay-beta-v1.2.3-{target['name']}.spdx.json"
            )).write_bytes(b"inventory")
        expect(root, 0, "release artifact coverage matches target manifest", profile="beta")
        (root / "binaries" / "tracedecay-beta-v1.2.3-linux.tar.gz").unlink()
        expect(
            root,
            1,
            "binary coverage mismatch: missing tracedecay-beta-v1.2.3-linux.tar.gz",
            profile="beta",
        )

        # A whole missing target (beta.86 lost macOS, #3756) is refused too.
        (root / "mcpbs" / "tracedecay-beta-v1.2.3-linux.mcpb").unlink()
        expect(
            root,
            1,
            "binary coverage mismatch: missing tracedecay-beta-v1.2.3-linux.tar.gz",
            profile="beta",
        )
        # An MCPB that leaked into the binaries directory (a `tracedecay-beta-*`
        # artifact glob did this) is foreign there.
        for child in ("binaries", "mcpbs", "inventories"):
            for item in (root / child).iterdir():
                item.unlink()
        for target in manifest["include"]:
            (root / "binaries" / (
                f"tracedecay-beta-v1.2.3-{target['name']}.{target['archive']}"
            )).write_bytes(b"artifact")
            (root / "mcpbs" / (
                f"tracedecay-beta-v1.2.3-{target['name']}.mcpb"
            )).write_bytes(b"artifact")
            (root / "inventories" / (
                f"tracedecay-beta-v1.2.3-{target['name']}.spdx.json"
            )).write_bytes(b"inventory")
        (root / "binaries" / "tracedecay-beta-v1.2.3-linux.mcpb").write_bytes(b"artifact")
        expect(
            root,
            1,
            "binary coverage mismatch: unexpected tracedecay-beta-v1.2.3-linux.mcpb",
            profile="beta",
        )
    print("release artifact validator tests passed")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
