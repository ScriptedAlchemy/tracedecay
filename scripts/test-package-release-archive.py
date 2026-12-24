#!/usr/bin/env python3
"""Behavioral tests for deterministic release archives built from the standalone package."""

from __future__ import annotations

import subprocess
import sys
import tarfile
import tempfile
import time
import zipfile
from pathlib import Path

import release_package
import release_package_testing as fixtures

PACKAGER = Path(__file__).with_name("package-release-archive.py")
EPOCH = 1_700_000_001


def package(source: Path, output: Path, archive_format: str, version: str = "1.2.3") -> subprocess.CompletedProcess:
    return subprocess.run(
        [
            sys.executable, str(PACKAGER),
            "--package", str(source), "--version", version, "--output", str(output),
            "--format", archive_format, "--epoch", str(EPOCH),
        ],
        capture_output=True,
        text=True,
        check=False,
    )


def main() -> None:
    with tempfile.TemporaryDirectory() as temp_name:
        temp = Path(temp_name)
        source = fixtures.write_package(temp / "standalone.tgz", "1.2.3")
        members = release_package.package_members(source)
        for archive_format in ("tar.gz", "zip"):
            first = temp / f"first.{archive_format}"
            second = temp / f"second.{archive_format}"
            assert package(source, first, archive_format).returncode == 0
            # A repack of the same package yields the same bytes.
            fixtures.write_package(temp / "repacked.tgz", "1.2.3")
            assert package(temp / "repacked.tgz", second, archive_format).returncode == 0
            assert first.read_bytes() == second.read_bytes()
            assert release_package.archive_members(first) == members

            if archive_format == "tar.gz":
                with tarfile.open(first, "r:gz") as archive:
                    for entry in archive.getmembers():
                        assert entry.name.startswith("package/")
                        assert entry.uid == 0 and entry.gid == 0
                        assert entry.uname == "" and entry.gname == ""
                        assert entry.mtime == EPOCH
                    assert archive.getmember(f"package/{release_package.ENTRY}").mode == 0o755
            else:
                expected_time = list(time.gmtime(EPOCH)[:6])
                expected_time[5] -= expected_time[5] % 2
                with zipfile.ZipFile(first) as archive:
                    for entry in archive.infolist():
                        assert entry.filename.startswith("package/")
                        assert entry.date_time == tuple(expected_time)
                    entry = archive.getinfo(f"package/{release_package.ENTRY}")
                    assert entry.external_attr >> 16 & 0o777 == 0o755

        # Windows npm pack loses the executable bit even after chmod on the staging file.
        files = fixtures.package_files("1.2.3")
        files[release_package.ENTRY] = (files[release_package.ENTRY][0], 0o644)
        windows = fixtures.write_package(temp / "windows.tgz", "1.2.3", files)
        refused = package(windows, temp / "broken.zip", "zip")
        assert refused.returncode != 0 and "not executable" in refused.stderr
        subprocess.run([sys.executable, PACKAGER.with_name("restore-windows-bin-mode.py"), windows], check=True)
        assert release_package.package_members(windows) == members
        assert package(windows, temp / "windows.zip", "zip").returncode == 0
        assert release_package.archive_members(temp / "windows.zip") == members

        # A package for another version is not repacked under this release.
        wrong = package(source, temp / "wrong.tar.gz", "tar.gz", "1.2.4")
        assert wrong.returncode != 0 and "expected @tracedecay/standalone@1.2.4" in wrong.stderr
        assert not (temp / "wrong.tar.gz").exists()

        # A package whose addon no longer matches its recorded digest is refused.
        files = fixtures.package_files("1.2.3")
        files[release_package.ADDON] = (b"swapped", 0o644)
        fixtures.write_package(temp / "swapped.tgz", "1.2.3", files)
        swapped = package(temp / "swapped.tgz", temp / "swapped.tar.gz", "tar.gz")
        assert swapped.returncode != 0 and "engine addon differs" in swapped.stderr

        # Members outside the npm package root cannot reach the release archive.
        with tarfile.open(temp / "escaping.tgz", "w:gz") as archive:
            entry = tarfile.TarInfo("package/../escape")
            entry.size = 0
            archive.addfile(entry)
        escaping = package(temp / "escaping.tgz", temp / "escaping.tar.gz", "tar.gz")
        assert escaping.returncode != 0 and "unexpected member" in escaping.stderr
    print("release archive packaging tests passed")


if __name__ == "__main__":
    main()
