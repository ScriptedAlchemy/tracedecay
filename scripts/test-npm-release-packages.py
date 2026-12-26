#!/usr/bin/env python3
"""Check that npm packages of a release hold exactly the tested application."""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import release_package
from release_package_testing import package_files, write_package

SCRIPTS = Path(__file__).resolve().parent
ROOT = SCRIPTS.parent
TAG, VERSION = "v1.2.3-beta.4", "1.2.3-beta.4"
TARGETS = [
    {"name": "x86_64-linux", "runner": "ubuntu", "target": "x86_64-linux", "archive": "tar.gz",
     "npm": ["standalone-linux-x64-gnu", "standalone"]},
    {"name": "aarch64-macos", "runner": "macos", "target": "aarch64-macos", "archive": "tar.gz",
     "npm": ["standalone-darwin-arm64"]},
]
HOSTS = {"x86_64-linux": ("linux", "x64"), "aarch64-macos": ("darwin", "arm64")}


class NpmReleasePackagesTest(unittest.TestCase):
    def setUp(self) -> None:
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        for name in ("npm", "archives"):
            (self.root / name).mkdir()
        self.write_targets(TARGETS)
        for target in TARGETS:
            system, cpu = HOSTS[target["name"]]
            files = package_files(VERSION, addon=target["name"].encode())
            manifest = {**json.loads(files["package.json"][0]), "os": [system], "cpu": [cpu]}
            files["package.json"] = (json.dumps(manifest).encode(), 0o644)
            write_package(self.root / "archives" / f"tracedecay-beta-{TAG}-{target['name']}.tar.gz", VERSION, files)
            self.write_platform(files, {"name": f"@tracedecay/standalone-{system}-{cpu}{'-gnu' if system == 'linux' else ''}"})
        self.write_main({"@tracedecay/standalone-linux-x64-gnu": VERSION, "@tracedecay/standalone-darwin-arm64": VERSION})

    def write_targets(self, targets: list[dict]) -> None:
        (self.root / "targets.json").write_text(json.dumps({"include": targets}))

    def write_platform(self, files: dict, change: dict, extra: dict | None = None) -> None:
        manifest = {**json.loads(files["package.json"][0]), **change}
        manifest.pop("bin", None)
        abi = "-gnu" if manifest["os"] == ["linux"] else ""
        name = f"tracedecay-standalone-{manifest['os'][0]}-{manifest['cpu'][0]}{abi}-{VERSION}.tgz"
        write_package(self.root / "npm" / name, VERSION,
                      {**files, **(extra or {}), "package.json": (json.dumps(manifest).encode(), 0o644)})

    def write_main(self, dependencies: dict[str, str]) -> None:
        manifest = {"name": release_package.PACKAGE_NAME, "version": VERSION, "optionalDependencies": dependencies}
        write_package(self.root / "npm" / f"tracedecay-standalone-{VERSION}.tgz", VERSION,
                      {"package.json": (json.dumps(manifest).encode(), 0o644)})

    def script(self, command: str, *arguments: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [sys.executable, str(SCRIPTS / "npm-release-packages.py"), command, "--manifest", str(self.root / "targets.json"),
             "--tag", TAG, *arguments], capture_output=True, text=True, check=False)

    def verify(self) -> subprocess.CompletedProcess[str]:
        return self.script("verify", "--prefix", "tracedecay-beta", "--npm", str(self.root / "npm"),
                           "--archives", str(self.root / "archives"))

    def assert_refused(self, reason: str) -> None:
        result = self.verify()
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn(reason, result.stderr)

    def linux_files(self) -> dict:
        members = release_package.archive_members(self.root / "archives" / f"tracedecay-beta-{TAG}-x86_64-linux.tar.gz")
        return {member.path: (member.data, member.mode) for member in members}

    def test_the_main_package_is_published_last(self) -> None:
        self.assertEqual(self.script("names").stdout.split(), [
            f"tracedecay-standalone-darwin-arm64-{VERSION}.tgz", f"tracedecay-standalone-linux-x64-gnu-{VERSION}.tgz",
            f"tracedecay-standalone-{VERSION}.tgz"])
        self.write_targets([{key: value for key, value in target.items() if key != "npm"} for target in TARGETS])
        self.assertIn("has no npm packages", self.script("names").stderr)

    def test_packages_must_hold_the_archived_application(self) -> None:
        result = self.verify()
        self.assertEqual(result.returncode, 0, result.stderr)
        files, name = self.linux_files(), {"name": "@tracedecay/standalone-linux-x64-gnu"}
        self.write_platform(files, name, {release_package.ADDON: (b"another engine", 0o644)})
        self.assert_refused("standalone-linux-x64-gnu and the x86_64-linux archive differ")
        self.write_platform(files, name, {"postinstall.mjs": (b"", 0o644)})
        self.assert_refused("standalone-linux-x64-gnu and the x86_64-linux archive differ")
        self.write_platform(files, {**name, "libc": ["musl"]})
        self.assert_refused("standalone-linux-x64-gnu does not describe the x86_64-linux application")

    def test_the_main_package_pins_every_platform_exactly(self) -> None:
        for dependencies in ({"@tracedecay/standalone-linux-x64-gnu": VERSION},
                             {"@tracedecay/standalone-linux-x64-gnu": "^" + VERSION, "@tracedecay/standalone-darwin-arm64": VERSION}):
            self.write_main(dependencies)
            self.assert_refused("the main package does not pin exactly")

    def test_the_repository_ships_every_advertised_platform(self) -> None:
        targets = json.loads((ROOT / ".github/release-targets.json").read_text())["include"]
        self.assertEqual({target["name"]: target["npm"] for target in targets}, {
            "aarch64-macos": ["standalone-darwin-arm64"], "x86_64-linux": ["standalone-linux-x64-gnu", "standalone"],
            "aarch64-linux": ["standalone-linux-arm64-gnu"], "x86_64-windows": ["standalone-win32-x64-msvc"]})


if __name__ == "__main__":
    unittest.main()
