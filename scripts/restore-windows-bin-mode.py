"""Restore the Unix executable bit lost by npm pack on Windows before testing."""

import gzip
import sys
import tarfile
import tempfile
from pathlib import Path

from release_package import ENTRY, PACKAGE_ROOT


def restore(package: Path) -> None:
    with tempfile.TemporaryDirectory(dir=package.parent) as directory:
        output = Path(directory) / package.name
        with tarfile.open(package, "r:gz") as source:
            matches = [entry for entry in source if entry.name == f"{PACKAGE_ROOT}/{ENTRY}"]
            if len(matches) != 1 or not matches[0].isfile():
                raise ValueError(f"{package} must contain exactly one regular {ENTRY}")
            if matches[0].mode == 0o755:
                return
            matches[0].mode = 0o755
            with output.open("wb") as raw, gzip.GzipFile(filename="", mode="wb", fileobj=raw, mtime=0) as stream:
                with tarfile.open(fileobj=stream, mode="w") as target:
                    for entry in source.getmembers():
                        target.addfile(entry, source.extractfile(entry) if entry.isfile() else None)
        output.replace(package)


if __name__ == "__main__":
    for filename in sys.argv[1:]:
        restore(Path(filename))
