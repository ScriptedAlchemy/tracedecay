#!/usr/bin/env python3
"""Build, verify and exercise the MCPB that runs the standalone MCP server."""

import argparse
import json
import stat
import tempfile
import zipfile
from pathlib import Path

import release_package

PLATFORMS = {
    "aarch64-macos": "darwin",
    "x86_64-linux": "linux",
    "aarch64-linux": "linux",
    "x86_64-windows": "win32",
}
ZIP_TIMESTAMP = (2025, 1, 1, 0, 0, 0)
ENTRY_POINT = f"{release_package.MCPB_ROOT}/{release_package.ENTRY}"


def fail(message: str) -> None:
    raise RuntimeError(f"MCPB acceptance: {message}")


def manifest(version: str, platform: str) -> dict[str, object]:
    try:
        compatibility = PLATFORMS[platform]
    except KeyError:
        fail(f"unsupported release platform {platform!r}")
    return {
        "manifest_version": "0.3",
        "name": "tracedecay",
        "version": version,
        "description": (
            "Read-only TraceDecay source, impact, test and survey tools "
            "for one Git checkout."
        ),
        "author": {
            "name": "ScriptedAlchemy",
            "url": "https://github.com/ScriptedAlchemy",
        },
        "repository": "https://github.com/ScriptedAlchemy/tracedecay",
        "homepage": "https://github.com/ScriptedAlchemy/tracedecay",
        "license": "MIT",
        "tools_generated": True,
        "server": {
            "type": "node",
            "entry_point": ENTRY_POINT,
            "mcp_config": {
                "command": "node",
                "args": [
                    f"${{__dirname}}/{ENTRY_POINT}",
                    "${user_config.checkout}",
                    "--mcp",
                ],
                "env": {"TRACEDECAY_MCP_ANSWERS": "text"},
            },
        },
        "user_config": {
            "checkout": {
                "type": "directory",
                "title": "Git checkout",
                "description": "The Git checkout this server reads.",
                "required": True,
            }
        },
        "compatibility": {
            "platforms": [compatibility],
            "runtimes": {"node": ">=26.0.0"},
        },
    }


def archive_entry(name: str, *, executable: bool = False) -> zipfile.ZipInfo:
    entry = zipfile.ZipInfo(name, ZIP_TIMESTAMP)
    mode = stat.S_IFREG | (0o755 if executable else 0o644)
    entry.external_attr = mode << 16
    entry.compress_type = zipfile.ZIP_DEFLATED
    return entry


def build_bundle(package: Path, output: Path, version: str, platform: str) -> None:
    members = release_package.package_members(package)
    release_package.describe(members, version)
    rendered_manifest = (
        json.dumps(manifest(version, platform), indent=2, sort_keys=True) + "\n"
    ).encode()
    output.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(output, "w") as archive:
        archive.writestr(archive_entry("manifest.json"), rendered_manifest)
        for member in members:
            archive.writestr(
                archive_entry(
                    f"{release_package.MCPB_ROOT}/{member.path}",
                    executable=member.mode == 0o755,
                ),
                member.data,
            )
    verify_bundle(output, version, platform)


def verify_bundle(bundle: Path, version: str, platform: str) -> list[release_package.Member]:
    if not bundle.is_file() or bundle.stat().st_size == 0:
        fail(f"bundle is missing or empty: {bundle}")
    packaged_manifest, members = release_package.mcpb_contents(bundle)
    if json.loads(packaged_manifest) != manifest(version, platform):
        fail(f"{bundle} manifest does not match canonical release metadata")
    release_package.describe(members, version)
    return members


def exercise_bundle(bundle: Path, version: str, platform: str) -> None:
    """Run the bundle's own MCP command the way a host launches it."""
    members = verify_bundle(bundle, version, platform)
    config = manifest(version, platform)["server"]["mcp_config"]
    with tempfile.TemporaryDirectory(prefix="td-mcpb-") as scratch:
        root = Path(scratch)
        release_package.extract(members, root / release_package.MCPB_ROOT)
        command = [config["command"], *(
            argument.replace("${__dirname}", root.as_posix()) for argument in config["args"]
        )]
        release_package.mcp_handshake(command, version)


def main() -> None:
    parser = argparse.ArgumentParser()
    subcommands = parser.add_subparsers(dest="action", required=True)
    build = subcommands.add_parser("build")
    build.add_argument("--package", required=True, type=Path)
    build.add_argument("--output", required=True, type=Path)
    for name in ("verify", "exercise"):
        command = subcommands.add_parser(name)
        command.add_argument("--bundle", required=True, type=Path)
    for command in subcommands.choices.values():
        command.add_argument("--version", required=True)
        command.add_argument("--platform", required=True, choices=sorted(PLATFORMS))
    arguments = parser.parse_args()
    if arguments.action == "build":
        build_bundle(arguments.package, arguments.output, arguments.version, arguments.platform)
    elif arguments.action == "verify":
        verify_bundle(arguments.bundle, arguments.version, arguments.platform)
    else:
        exercise_bundle(arguments.bundle, arguments.version, arguments.platform)


if __name__ == "__main__":
    main()
