#!/usr/bin/env python3
"""The npm packages of a release: their names, and proof they hold the tested files.

  names   print the tarball names in publishing order, the main package last
  verify  check collected tarballs against the platform archives

`release-targets.json` lists the packages each target contributes. A tag whose
manifest lists none has no npm packages.
"""

from __future__ import annotations

import argparse
import importlib.util
import json
from pathlib import Path

import release_package

MAIN = "standalone"
# NAPI-RS names a platform package <name>-<os>-<cpu>-<abi>. macOS has a single ABI.
ABI = {"linux": "-gnu", "win32": "-msvc"}


def load_artifacts():
    spec = importlib.util.spec_from_file_location(
        "release_artifacts", Path(__file__).with_name("check-release-artifacts.py"))
    if spec is None or spec.loader is None:
        raise SystemExit("release target validator is unavailable")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


artifacts = load_artifacts()


def fail(message: str) -> None:
    raise SystemExit(f"npm release packages: {message}")


def ordered_names(targets: list[dict], tag: str) -> list[str]:
    packages = sorted((name for target in targets for name in target.get("npm", [])), key=lambda name: (name == MAIN, name))
    if not packages:
        fail(f"{tag} has no npm packages")
    if packages.count(MAIN) != 1 or len(set(packages)) != len(packages):
        fail("list each package once, and exactly one main package")
    return [artifacts.npm_asset(name, tag) for name in packages]


def manifest_of(members: list[release_package.Member]) -> dict:
    return json.loads(next(member.data for member in members if member.path == "package.json"))


def verify(targets: list[dict], tag: str, prefix: str, npm: Path, archives: Path) -> None:
    """Each platform package is its archive with another package.json."""
    version = tag.removeprefix("v")
    names = ordered_names(targets, tag)
    main = manifest_of(release_package.package_members(npm / names[-1]))
    platforms = [name for target in targets for name in target["npm"] if name != MAIN]
    expected = {f"@tracedecay/{name}": version for name in platforms}
    if (main["name"], main["version"], main.get("optionalDependencies")) != (release_package.PACKAGE_NAME, version, expected):
        fail(f"the main package does not pin exactly {', '.join(sorted(expected))} at {version}")
    for target in targets:
        archive = release_package.archive_members(archives / f"{prefix}-{tag}-{target['name']}.{target['archive']}")
        application = release_package.describe(archive, version)
        for name in target["npm"]:
            if name == MAIN:
                continue
            members = release_package.package_members(npm / artifacts.npm_asset(name, tag))
            manifest = manifest_of(members)
            without = [[member for member in side if member.path != "package.json"] for side in (members, archive)]
            release_package.same_members(*without, f"{name} and the {target['name']} archive")
            same = ("version", "os", "cpu", "libc", "engines", "dependencies", "tracedecayStandalone")
            if manifest["name"] != f"@tracedecay/{name}" or any(manifest.get(key) != application.get(key) for key in same):
                fail(f"{name} does not describe the {target['name']} application")
            if name != f"standalone-{manifest['os'][0]}-{manifest['cpu'][0]}{ABI.get(manifest['os'][0], '')}":
                fail(f"{name} was built for {manifest['os'][0]}-{manifest['cpu'][0]}")
    print(f"npm packages match the {len(targets)} platform archives of {tag}")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("command", choices=("names", "verify"))
    parser.add_argument("--manifest", type=Path, required=True)
    parser.add_argument("--tag", required=True)
    parser.add_argument("--prefix", help="verify: archive name prefix of the channel")
    parser.add_argument("--npm", type=Path, help="verify: directory of npm tarballs")
    parser.add_argument("--archives", type=Path, help="verify: directory of platform archives")
    arguments = parser.parse_args()
    targets = artifacts.target_matrix(arguments.manifest)
    if arguments.command == "names":
        print("\n".join(ordered_names(targets, arguments.tag)))
    else:
        verify(targets, arguments.tag, arguments.prefix, arguments.npm, arguments.archives)


if __name__ == "__main__":
    main()
