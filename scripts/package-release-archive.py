#!/usr/bin/env python3
"""Repack the verified standalone npm package as a byte-reproducible release archive."""

from __future__ import annotations

import argparse
import gzip
import io
import stat
import tarfile
import time
import zipfile
from pathlib import Path

import release_package


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser()
    parser.add_argument("--package", type=Path, required=True)
    parser.add_argument("--version", required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--format", choices=("tar.gz", "zip"), required=True)
    parser.add_argument("--epoch", type=int, required=True)
    return parser.parse_args()


def write_tar_gz(output: Path, entries: list[release_package.Member], epoch: int) -> None:
    with output.open("wb") as raw:
        with gzip.GzipFile(
            filename="", mode="wb", fileobj=raw, compresslevel=9, mtime=epoch
        ) as compressed:
            with tarfile.open(fileobj=compressed, mode="w", format=tarfile.PAX_FORMAT) as archive:
                for member in entries:
                    entry = tarfile.TarInfo(f"{release_package.PACKAGE_ROOT}/{member.path}")
                    entry.size = len(member.data)
                    entry.mode = member.mode
                    entry.uid = 0
                    entry.gid = 0
                    entry.uname = ""
                    entry.gname = ""
                    entry.mtime = epoch
                    archive.addfile(entry, io.BytesIO(member.data))


def write_zip(output: Path, entries: list[release_package.Member], epoch: int) -> None:
    timestamp = time.gmtime(epoch)[:6]
    if timestamp[0] < 1980 or timestamp[0] > 2107:
        raise ValueError("ZIP epoch must be between 1980 and 2107")
    timestamp = (*timestamp[:5], timestamp[5] - timestamp[5] % 2)
    with zipfile.ZipFile(output, mode="w") as archive:
        for member in entries:
            entry = zipfile.ZipInfo(f"{release_package.PACKAGE_ROOT}/{member.path}", timestamp)
            entry.create_system = 3
            entry.external_attr = (stat.S_IFREG | member.mode) << 16
            entry.compress_type = zipfile.ZIP_DEFLATED
            archive.writestr(entry, member.data)


def main() -> None:
    args = parse_args()
    if args.epoch < 0:
        raise ValueError("epoch must be nonnegative")
    members = release_package.package_members(args.package)
    release_package.describe(members, args.version)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    if args.format == "tar.gz":
        write_tar_gz(args.output, members, args.epoch)
    else:
        write_zip(args.output, members, args.epoch)
    release_package.same_members(
        release_package.archive_members(args.output), members, "archive and package members"
    )


if __name__ == "__main__":
    main()
