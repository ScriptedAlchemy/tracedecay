#!/usr/bin/env python3
"""Pack a completed production TraceDecay dashboard bundle for npm."""

import argparse
import gzip
import io
import json
import os
import shutil
from pathlib import Path
import subprocess
import sys
import tarfile
from tempfile import TemporaryDirectory


PACKAGE_NAME = "@tracedecay/dashboard"
ARCHIVE_NAME = "tracedecay-dashboard.tgz"
ASSET_MANIFEST = "asset-manifest.json"
FONT_LICENSES = {
    "archivo.txt": "@fontsource-variable/archivo",
    "ibm-plex-sans.txt": "@fontsource-variable/ibm-plex-sans",
    "ibm-plex-mono.txt": "@fontsource/ibm-plex-mono",
}


def bundle_inventory(bundle: Path, *, bazel_tree: bool) -> set[str]:
    # A local Bazel sandbox projects the tree as one link per file. Remote
    # actions can receive ordinary files instead. Never follow directory links
    # or a projected file that redirects to another name or tree.
    manifest = bundle / ASSET_MANIFEST
    origin = None
    if bazel_tree and manifest.is_symlink():
        origin = manifest.readlink().parent.resolve(strict=True)
    files = set()
    for entry in bundle.rglob("*"):
        relative = entry.relative_to(bundle).as_posix()
        if entry.is_dir() and not entry.is_symlink():
            continue
        if not entry.is_file():
            raise ValueError(f"Unsupported dashboard bundle entry {relative}")
        if origin is not None:
            expected = origin / relative
            if (
                not entry.is_symlink()
                or entry.readlink() != expected
                or entry.resolve(strict=True) != expected
            ):
                raise ValueError(f"Invalid Bazel dashboard input {relative}")
        elif entry.is_symlink():
            raise ValueError(f"Unsupported dashboard bundle entry {relative}")
        files.add(relative)
    return files


def pack(
    checkout: Path,
    bundle: Path,
    output: Path,
    font_dirs: list[Path] | None,
    *,
    directory: bool = False,
    bazel_tree: bool = False,
) -> Path:
    if output.is_relative_to(bundle):
        raise ValueError("The package output must be outside the dashboard bundle")

    actual = bundle_inventory(bundle, bazel_tree=bazel_tree)
    checker = Path(__file__).with_name("check-dashboard-bundle.py")
    digest = subprocess.check_output(
        [sys.executable, str(checker), str(bundle), "--print-digest"], text=True
    ).strip()
    manifest = json.loads((bundle / ASSET_MANIFEST).read_bytes())
    expected = {ASSET_MANIFEST, *manifest["allFiles"]}
    if actual != expected:
        raise ValueError(
            "Dashboard bundle inventory differs from the manifest. "
            f"Missing {sorted(expected - actual)}. Extra {sorted(actual - expected)}."
        )

    version = (checkout / "version.txt").read_text(encoding="utf-8").strip()
    if not version:
        raise ValueError("version.txt must contain the dashboard release version")
    metadata = {
        "name": PACKAGE_NAME,
        "version": version,
        "description": "Production static assets for the TraceDecay dashboard",
        "license": "MIT",
        "files": ["app-dist", "licenses"],
        "exports": {
            "./package.json": "./package.json",
            "./asset-manifest.json": f"./app-dist/{ASSET_MANIFEST}",
        },
        "tracedecayDashboard": {"formatVersion": 1, "bundleSha256": digest},
    }
    if font_dirs is None:
        modules = checkout / "dashboard" / "node_modules"
        font_dirs = [modules / dependency for dependency in FONT_LICENSES.values()]
    payloads = {f"app-dist/{name}": bundle / name for name in actual}
    payloads["LICENSE"] = checkout / "LICENSE"
    payloads.update(
        (f"licenses/{name}", font_dir / "LICENSE")
        for name, font_dir in zip(FONT_LICENSES, font_dirs, strict=True)
    )
    payloads["package.json"] = (json.dumps(metadata, indent=2) + "\n").encode("utf-8")

    output.mkdir(parents=True, exist_ok=True)
    if directory:
        if any(output.iterdir()):
            raise ValueError("Dashboard output directory must be empty")
        for name, source in payloads.items():
            target = output / name
            target.parent.mkdir(parents=True, exist_ok=True)
            if isinstance(source, Path):
                shutil.copyfile(source, target)
            else:
                target.write_bytes(source)
        return output

    archive = output / ARCHIVE_NAME
    with TemporaryDirectory(prefix="dashboard-pack-", dir=output) as temporary:
        staged = Path(temporary) / ARCHIVE_NAME
        with (
            staged.open("wb") as raw,
            gzip.GzipFile(
                filename="", fileobj=raw, mode="wb", mtime=0, compresslevel=9
            ) as compressed,
            tarfile.open(
                fileobj=compressed, mode="w", format=tarfile.PAX_FORMAT
            ) as tar,
        ):
            for name, source in sorted(payloads.items()):
                contents = source.read_bytes() if isinstance(source, Path) else source
                member = tarfile.TarInfo(f"package/{name}")
                member.mode = 0o644
                member.size = len(contents)
                tar.addfile(member, io.BytesIO(contents))
        os.replace(staged, archive)
    return archive


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("checkout", type=Path, help="TraceDecay source root")
    parser.add_argument(
        "app_dist", type=Path, help="completed production dashboard output"
    )
    parser.add_argument("output_dir", type=Path, help="directory for the npm tarball")
    parser.add_argument(
        "--font-dirs",
        type=Path,
        nargs=len(FONT_LICENSES),
        metavar=("ARCHIVO", "IBM_PLEX_SANS", "IBM_PLEX_MONO"),
        help="font package directories when not using the checkout's node_modules",
    )
    parser.add_argument(
        "--directory", action="store_true", help="stage an unpacked workspace package"
    )
    parser.add_argument(
        "--bazel-tree",
        action="store_true",
        help="accept a sandbox projection of one Bazel tree artifact",
    )
    args = parser.parse_args()
    try:
        print(
            pack(
                args.checkout.resolve(),
                args.app_dist.resolve(),
                args.output_dir.resolve(),
                args.font_dirs,
                directory=args.directory,
                bazel_tree=args.bazel_tree,
            )
        )
    except subprocess.CalledProcessError as error:
        raise SystemExit(error.returncode) from error
    except (OSError, ValueError) as error:
        raise SystemExit(str(error)) from error


if __name__ == "__main__":
    main()
