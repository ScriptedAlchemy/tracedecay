#!/usr/bin/env python3
"""Behavioral tests for the MCPB built from the standalone package."""

import json
import tempfile
import zipfile
from pathlib import Path

import release_package
import release_package_testing as fixtures

MODULE = fixtures.load_script("build-mcpb.py")


def rejects(message: str, action) -> None:
    try:
        action()
    except (RuntimeError, ValueError) as error:
        assert message in str(error), str(error)
    else:
        raise AssertionError(f"accepted input that should fail with: {message}")


def main() -> None:
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        package = fixtures.write_package(root / "standalone.tgz", "0.0.67")
        members = release_package.package_members(package)
        for platform, compatibility in sorted(MODULE.PLATFORMS.items()):
            output = root / f"tracedecay-v0.0.67-{platform}.mcpb"
            MODULE.build_bundle(package, output, "0.0.67", platform)
            MODULE.verify_bundle(output, "0.0.67", platform)
            rejects("manifest does not match", lambda: MODULE.verify_bundle(output, "0.0.68", platform))

            with zipfile.ZipFile(output) as archive:
                assert set(archive.namelist()) == {"manifest.json"} | {
                    f"server/{member.path}" for member in members
                }
                for member in members:
                    entry = archive.getinfo(f"server/{member.path}")
                    assert archive.read(entry) == member.data
                    assert entry.external_attr >> 16 & 0o777 == member.mode
                manifest = json.loads(archive.read("manifest.json"))
            server = manifest["server"]
            assert server["type"] == "node"
            assert server["entry_point"] == f"server/{release_package.ENTRY}"
            # Hosts launch the packaged entry against the checkout the user picks.
            assert server["mcp_config"]["command"] == "node"
            assert server["mcp_config"]["args"] == [
                "${__dirname}/server/" + release_package.ENTRY, "${user_config.checkout}", "--mcp",
            ]
            assert server["mcp_config"]["env"] == {"TRACEDECAY_MCP_ANSWERS": "text"}
            assert manifest["user_config"]["checkout"]["type"] == "directory"
            assert manifest["user_config"]["checkout"]["required"] is True
            assert manifest["compatibility"] == {
                "platforms": [compatibility], "runtimes": {"node": ">=26.0.0"},
            }

        # A package built for another version cannot be bundled as this one.
        rejects("expected @tracedecay/standalone@0.0.68", lambda: MODULE.build_bundle(
            package, root / "wrong-version.mcpb", "0.0.68", "x86_64-linux",
        ))

        # Every member must stay exactly as packed, including the executable entry.
        bundle = root / "tracedecay-v0.0.67-x86_64-linux.mcpb"
        for name, change in (
            (f"server/{release_package.ADDON}", lambda entry, data: (entry, b"other addon")),
            (f"server/{release_package.ENTRY}", lambda entry, data: (
                fixtures_entry(entry, 0o644), data,
            )),
        ):
            tampered = root / "tampered.mcpb"
            with zipfile.ZipFile(bundle) as source, zipfile.ZipFile(tampered, "w") as target:
                for entry in source.infolist():
                    data = source.read(entry)
                    if entry.filename == name:
                        entry, data = change(entry, data)
                    target.writestr(entry, data)
            rejects(
                "engine addon differs" if name.endswith(".node") else "is not executable",
                lambda: MODULE.verify_bundle(tampered, "0.0.67", "x86_64-linux"),
            )

        # A bundle that escapes its server root is refused before extraction.
        escaping = root / "escaping.mcpb"
        with zipfile.ZipFile(bundle) as source, zipfile.ZipFile(escaping, "w") as target:
            for entry in source.infolist():
                target.writestr(entry, source.read(entry))
            target.writestr("server/../outside", b"x")
        rejects("unexpected member", lambda: MODULE.verify_bundle(escaping, "0.0.67", "x86_64-linux"))

    print("MCPB build acceptance passed")


def fixtures_entry(entry: zipfile.ZipInfo, mode: int) -> zipfile.ZipInfo:
    entry.external_attr = (0o100000 | mode) << 16
    return entry


if __name__ == "__main__":
    main()
