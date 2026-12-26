#!/usr/bin/env python3
"""Behavioral tests for release component inventory scope and artifact digests."""

from __future__ import annotations

import hashlib
import importlib.util
import io
import json
import tarfile
import tempfile
from pathlib import Path

import release_package
import release_package_testing as fixtures

INVENTORY = fixtures.load_script("generate-release-inventory.py")
ARCHIVE = fixtures.load_script("package-release-archive.py")
MCPB = fixtures.load_script("build-mcpb.py")
ENGINE = "//crates/tracedecay-engine-node:tracedecay-engine-node"


def write_package(path: Path, name: str, version: str, license_value: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        f'[package]\nname = "{name}"\nversion = "{version}"\nlicense = "{license_value}"\n',
        encoding="utf-8",
    )


def release_artifacts(root: Path, version: str, files=None) -> tuple[Path, Path]:
    package = fixtures.write_package(root / "standalone.tgz", version, files)
    members = release_package.package_members(package)
    archive = root / f"tracedecay-v{version}-x86_64-linux.tar.gz"
    ARCHIVE.write_tar_gz(archive, members, 1_700_000_000)
    mcpb = root / f"tracedecay-v{version}-x86_64-linux.mcpb"
    MCPB.build_bundle(package, mcpb, version, "x86_64-linux")
    return archive, mcpb


def rejects(message: str, action) -> None:
    try:
        action()
    except ValueError as error:
        assert message in str(error), str(error)
    else:
        raise AssertionError(f"accepted input that should fail with: {message}")


def configured_graph_preserves_target_and_exec_dependency_boundaries() -> None:
    root = f"{ENGINE} (123abc)"
    shared_target = "@@c__shared-1.0.0//:shared (123abc)"
    shared_exec = "@@c__shared-1.0.0//:shared (456def)"
    macro = "@@c__derive-1.0.0//:derive (456def)"
    shipped = "@@c__runtime-only-1.0.0//:runtime_only (123abc)"
    build_only = "@@c__build-only-1.0.0//:build_only (456def)"
    graph = "\n".join(
        f'"{parent}" -> "{child}";'
        for parent, child in (
            (root, shared_target),
            (root, macro),
            (shared_target, shipped),
            (macro, shared_exec),
            (shared_exec, build_only),
        )
    )
    kinds = "\n".join(
        (
            f"rust_shared_library rule {root}",
            f"rust_library rule {shared_target}",
            f"rust_library rule {shared_exec}",
            f"rust_proc_macro rule {macro}",
            f"rust_library rule {shipped}",
            f"rust_library rule {build_only}",
        )
    )
    assert INVENTORY.parse_graph(graph, kinds) == [
        {"label": "//crates/tracedecay-engine-node:tracedecay-engine-node", "kind": "rust_library"},
        {"label": "@@c__runtime-only-1.0.0//:runtime_only", "kind": "rust_library"},
        {"label": "@@c__shared-1.0.0//:shared", "kind": "rust_library"},
    ]

    # Bazel's default DOT output combines equivalent nodes. An externally
    # supplied factored graph must not silently lose all but the first crate.
    factored = f'"{root}" -> "{shared_target}\\n{shipped}";'
    try:
        INVENTORY.parse_graph(factored, kinds)
    except ValueError as error:
        assert "--nograph:factored" in str(error)
    else:
        raise AssertionError("inventory accepted a factored dependency graph")


def main() -> None:
    configured_graph_preserves_target_and_exec_dependency_boundaries()
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        source = root / "source"
        output_base = root / "bazel"
        (source / "crates/tracedecay/vendor/sample-vendor").mkdir(parents=True)
        (source / "crates/tracedecay-session-memory/src/memory").mkdir(parents=True)
        (source / "patches/tokensave-medium-treesitters").mkdir(parents=True)
        (source / "scripts/bazel/patches").mkdir(parents=True)
        (source / "LICENSE").write_text("MIT License\n", encoding="utf-8")
        (source / "NOTICE").write_text(
            "mnemon (https://github.com/mnemon-dev/mnemon)\n"
            "Licensed under the Apache License, Version 2.0\n"
            "Adapted from crates/tracedecay-session-memory/src/memory/diff.rs\n",
            encoding="utf-8",
        )
        (source / "crates/tracedecay-session-memory/src/memory/diff.rs").write_text(
            "adapted cues\n", encoding="utf-8"
        )
        (source / "crates/tracedecay/vendor/sample-vendor/PROVENANCE.md").write_text(
            "| upstream repository | <https://github.com/vendor/sample-vendor> |\n"
            "| licence | MIT — see LICENSE |\n"
            "| upstream release current at retrieval | `v2.3.4` |\n",
            encoding="utf-8",
        )
        (source / "crates/tracedecay/vendor/sample-vendor/LICENSE").write_text(
            "MIT License\n", encoding="utf-8"
        )
        (source / "scripts/bazel/patches/asupersync-test.patch").write_text("adaptation\n")
        (source / "MODULE.bazel").write_text(
            'patches = ["//scripts:bazel/patches/asupersync-test.patch"]\n', encoding="utf-8"
        )
        (source / "Cargo.toml").write_text(
            '[workspace]\nmembers = ["crates/*"]\n\n'
            '[workspace.package]\nversion = "1.2.3"\n',
            encoding="utf-8",
        )
        write_package(
            source / "crates/tracedecay-engine-node/Cargo.toml",
            "tracedecay-engine-node",
            "0.1.0",
            "MIT",
        )
        (source / "crates/tracedecay/Cargo.toml").write_text(
            '[package]\nname = "tracedecay"\nversion.workspace = true\nlicense = "MIT"\n',
            encoding="utf-8",
        )
        write_package(
            source / "crates/tracedecay-session-memory/Cargo.toml",
            "tracedecay-session-memory",
            "1.2.3",
            "MIT",
        )
        write_package(
            source / "patches/tokensave-medium-treesitters/Cargo.toml",
            "tokensave-medium-treesitters",
            "0.1.0",
            "NOASSERTION",
        )
        (source / "Cargo.lock").write_text(
            """version = 4

[[package]]
name = "tracedecay-engine-node"
version = "0.1.0"
dependencies = ["tracedecay"]

[[package]]
name = "tracedecay"
version = "1.2.3"
dependencies = ["asupersync 0.6.0 (git+https://github.com/vendor/asupersync?rev=abc#abc)", "serde 1.0.0 (registry+https://github.com/rust-lang/crates.io-index)", "tracedecay-session-memory"]

[[package]]
name = "tracedecay-session-memory"
version = "1.2.3"

[[package]]
name = "asupersync"
version = "0.6.0"
source = "git+https://github.com/vendor/asupersync?rev=abc#abc"

[[package]]
name = "serde"
version = "1.0.0"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "0123456789abcdef"

[[package]]
name = "tokensave-medium-treesitters"
version = "0.1.0"
""",
            encoding="utf-8",
        )
        (output_base / "external/c__asupersync-0.6.0").mkdir(parents=True)
        (output_base / "external/c__serde-1.0.0").mkdir(parents=True)
        write_package(
            output_base / "external/c__asupersync-0.6.0/Cargo.toml",
            "asupersync",
            "0.6.0",
            "MIT OR Apache-2.0",
        )
        write_package(
            output_base / "external/c__serde-1.0.0/Cargo.toml",
            "serde",
            "1.0.0",
            "MIT OR Apache-2.0",
        )
        graph = root / "graph.dot"
        graph.write_text(
            '\n'.join(
                (
                    f'"{ENGINE}" -> "//crates/tracedecay:tracedecay";',
                    '"//crates/tracedecay:tracedecay" -> "@@c__serde-1.0.0//:serde";',
                    '"//crates/tracedecay:tracedecay" -> "@@c__asupersync-0.6.0//:asupersync";',
                    '"//crates/tracedecay:tracedecay" -> "//crates/tracedecay-session-memory:tracedecay-session-memory";',
                    '"//crates/tracedecay:tracedecay" -> "//patches/tokensave-medium-treesitters:tokensave-medium-treesitters";',
                    '"//crates/tracedecay:tracedecay" -> "//scripts:build_script_build";',
                    '"//scripts:build_script_build" -> "@@c__build-tool-1.0.0//:build_tool";',
                )
            ),
            encoding="utf-8",
        )
        kinds = root / "kinds.txt"
        kinds.write_text(
            f"""rust_shared_library rule {ENGINE}
rust_library rule //crates/tracedecay:tracedecay
rust_library rule //crates/tracedecay-session-memory:tracedecay-session-memory
rust_library rule @@c__serde-1.0.0//:serde
rust_library rule @@c__asupersync-0.6.0//:asupersync
rust_library rule //patches/tokensave-medium-treesitters:tokensave-medium-treesitters
cargo_build_script rule //scripts:build_script_build
rust_library rule @@c__build-tool-1.0.0//:build_tool
""",
            encoding="utf-8",
        )
        scope = root / "scope.json"
        INVENTORY.scope_inventory(
            source,
            scope,
            "x86_64-linux",
            "a" * 40,
            graph,
            kinds,
            output_base,
        )
        scope_bytes = scope.read_bytes()
        assert scope_bytes == INVENTORY.canonical_json(json.loads(scope_bytes))
        scoped = json.loads(scope_bytes)
        rust = {component["name"]: component for component in scoped["rust_components"]}
        assert {"tracedecay-engine-node", "tracedecay", "serde", "asupersync", "tokensave-medium-treesitters"} <= set(rust)
        assert scoped["bazel_target"] == ENGINE
        assert "build-tool" not in rust
        assert rust["tracedecay"]["version"] == "1.2.3"
        assert rust["tracedecay"]["purl"] == "pkg:cargo/tracedecay@1.2.3"
        assert "https://github.com/vendor/asupersync" in rust["asupersync"]["downloadLocation"]
        embedded = {component["name"]: component for component in scoped["embedded_sources"]}
        assert embedded["sample-vendor"]["version"] == "v2.3.4"
        assert embedded["sample-vendor"]["license"] == "MIT"
        assert embedded["mnemon adapted content cues"]["license"] == "Apache-2.0"
        assert embedded["mnemon adapted content cues"]["version"] == "NOASSERTION"
        assert scoped["adapted_sources"][0]["path"] == (
            "scripts/bazel/patches/asupersync-test.patch"
        )

        reused = root / "reused.json"
        own_versions = {**scoped, "rust_components": [
            component for component in scoped["rust_components"] if component["name"] != "tracedecay"]}
        earlier = root / "earlier.json"
        earlier.write_bytes(INVENTORY.canonical_json(own_versions))
        INVENTORY.reuse_scope(source, earlier, reused, "x86_64-linux", "c" * 40)
        assert json.loads(reused.read_bytes()) == {**own_versions, "source_sha": "c" * 40}
        for change, platform in (({}, "aarch64-linux"), ({"rust_components": []}, "x86_64-linux"),
                                 ({"rust_components": [{**rust["tracedecay-engine-node"], "version": "9.9.9"}]}, "x86_64-linux")):
            earlier.write_bytes(INVENTORY.canonical_json({**own_versions, **change}))
            try:
                INVENTORY.reuse_scope(source, earlier, reused, platform, "c" * 40)
            except ValueError:
                continue
            raise AssertionError(f"reused a scope that does not fit: {change} {platform}")

        archive, mcpb = release_artifacts(root, "1.2.3")
        inventory = root / "inventory.spdx.json"
        arguments = (
            source,
            scope,
            archive,
            mcpb,
            "v1.2.3",
            "a" * 40,
            1_700_000_000,
            "ScriptedAlchemy/tracedecay",
            inventory,
        )
        INVENTORY.release_inventory(*arguments)
        first = inventory.read_bytes()
        INVENTORY.release_inventory(*arguments)
        assert inventory.read_bytes() == first

        document = json.loads(first)
        assert document["spdxVersion"] == "SPDX-2.3"
        packages = {package["name"]: package for package in document["packages"]}
        assert all(not item["fileName"].startswith("dashboard/") for item in document["files"])
        assert packages["tracedecay"]["versionInfo"] == "1.2.3"
        assert packages["tracedecay"]["externalRefs"][0]["referenceLocator"] == (
            "pkg:cargo/tracedecay@1.2.3"
        )
        assert packages["asupersync"]["sourceInfo"].startswith("git+https://github.com/vendor/")
        assert packages["tokensave-medium-treesitters"]["licenseDeclared"] == "NOASSERTION"
        assert packages["sample-vendor"]["licenseDeclared"] == "MIT"
        assert packages["mnemon adapted content cues"]["licenseDeclared"] == "Apache-2.0"
        assert any("tokensave-medium-treesitters" in item["comment"] for item in document["annotations"])
        # Package members share one review item instead of one per file.
        member_comments = [item for item in document["annotations"] if release_package.ENTRY in item["comment"]]
        assert member_comments == []
        assert any(release_package.PACKAGE_NAME in item["comment"] for item in document["annotations"])
        # The bundled runtime and every package the packer inlined are named.
        assert packages["effect"]["externalRefs"][0]["referenceLocator"] == "pkg:npm/effect@4.2.1"
        assert packages["effect"]["licenseDeclared"] == "MIT"
        assert packages["typescript"]["licenseDeclared"] == "Apache-2.0"
        standalone = packages[release_package.PACKAGE_NAME]
        files = {item["fileName"]: item for item in document["files"]}
        members = release_package.package_members(root / "standalone.tgz")
        assert {name for name in files if not name.startswith(("mcpb/", "scripts/"))} == {
            member.path for member in members
        }
        addon = files[release_package.ADDON]
        assert addon["checksums"][1]["checksumValue"] == hashlib.sha256(b"engine addon").hexdigest()
        relationships = {
            (item["spdxElementId"], item["relationshipType"], item["relatedSpdxElement"])
            for item in document["relationships"]
        }
        assert len(relationships) == len(document["relationships"])
        assert ("SPDXRef-Archive", "CONTAINS", standalone["SPDXID"]) in relationships
        assert ("SPDXRef-MCPB", "CONTAINS", standalone["SPDXID"]) in relationships
        assert (standalone["SPDXID"], "DEPENDS_ON", packages["effect"]["SPDXID"]) in relationships
        assert (addon["SPDXID"], "GENERATED_FROM", packages["serde"]["SPDXID"]) in relationships
        assert (addon["SPDXID"], "GENERATED_FROM", packages["effect"]["SPDXID"]) not in relationships
        artifact_checksums = {
            package["name"]: package["checksums"][0]["checksumValue"]
            for package in document["packages"]
            if package["SPDXID"] in {"SPDXRef-Archive", "SPDXRef-MCPB"}
        }
        assert artifact_checksums[archive.name] == INVENTORY.sha256(archive)
        assert artifact_checksums[mcpb.name] == INVENTORY.sha256(mcpb)
        INVENTORY.verify_inventory(inventory, archive, mcpb)
        with tempfile.TemporaryDirectory() as tampered_dir:
            tampered_archive = Path(tampered_dir) / archive.name
            tampered_archive.write_bytes(archive.read_bytes() + b"changed")
            rejects("digest does not match", lambda: INVENTORY.verify_inventory(inventory, tampered_archive, mcpb))

            # An archive and MCPB built from different packages describe
            # different releases, even when each one is internally valid.
            other = fixtures.package_files("1.2.3")
            other["plugin/t3/engine.mjs"] = (b"export const changed = true;\n", 0o644)
            other_archive, _ = release_artifacts(Path(tampered_dir), "1.2.3", other)
            rejects("archive and MCPB members differ", lambda: INVENTORY.release_inventory(
                source, scope, other_archive, mcpb, "v1.2.3", "a" * 40, 1_700_000_000,
                "ScriptedAlchemy/tracedecay", Path(tampered_dir) / "mixed.spdx.json",
            ))

            # A package whose addon differs from its recorded digest is refused.
            unpinned = fixtures.package_files("1.2.3")
            unpinned[release_package.ADDON] = (b"replaced addon", 0o644)
            fixtures.write_package(Path(tampered_dir) / "unpinned.tgz", "1.2.3", unpinned)
            rejects("engine addon differs", lambda: MCPB.build_bundle(
                Path(tampered_dir) / "unpinned.tgz", Path(tampered_dir) / "unpinned.mcpb", "1.2.3", "x86_64-linux",
            ))

            # node_modules the manifest does not declare cannot ship unnamed.
            undeclared = fixtures.package_files("1.2.3")
            undeclared["node_modules/left-pad/package.json"] = (b'{"name":"left-pad","version":"1.0.0"}', 0o644)
            undeclared_archive, undeclared_mcpb = release_artifacts(Path(tampered_dir), "1.2.3", undeclared)
            rejects("undeclared node_modules: left-pad", lambda: INVENTORY.release_inventory(
                source, scope, undeclared_archive, undeclared_mcpb, "v1.2.3", "a" * 40, 1_700_000_000,
                "ScriptedAlchemy/tracedecay", Path(tampered_dir) / "undeclared.spdx.json",
            ))

        tampered = json.loads(first)
        member = next(item for item in tampered["files"] if item["fileName"] == release_package.ENTRY)
        member["checksums"][1]["checksumValue"] = "0" * 64
        inventory.write_bytes(INVENTORY.canonical_json(tampered))
        rejects("member digests do not match", lambda: INVENTORY.verify_inventory(inventory, archive, mcpb))

        (source / "Cargo.lock").write_text(
            (source / "Cargo.lock").read_text(encoding="utf-8").replace(
                "rev=abc#abc", "rev=def#def"
            ),
            encoding="utf-8",
        )
        INVENTORY.scope_inventory(
            source,
            scope,
            "x86_64-linux",
            "a" * 40,
            graph,
            kinds,
            output_base,
        )
        assert scope.read_bytes() != scope_bytes

        rejects("does not match the immutable release source", lambda: INVENTORY.release_inventory(
            source, scope, archive, mcpb, "v1.2.3", "b" * 40, 1_700_000_000,
            "ScriptedAlchemy/tracedecay", inventory,
        ))

    dashboard_inventory_follows_the_npm_archive()
    print("release component inventory tests passed")


def dashboard_inventory_follows_the_npm_archive() -> None:
    with tempfile.TemporaryDirectory() as temporary:
        source = Path(temporary)
        npm_lock = {
            "importers": {
                "dashboard": {
                    "dependencies": {
                        "react": {"version": "19.0.0"},
                        "react-dom": {"version": "19.0.0(react@19.0.0)"},
                    },
                    "devDependencies": {"playwright": {"version": "1.0.0"}},
                }
            },
            "packages": {
                "react@19.0.0": {
                    "resolution": {"integrity": "sha512-cmVhY3Q="}
                },
                "react-dom@19.0.0": {
                    "resolution": {"integrity": "sha512-cmVhY3Qy"
                    }
                },
                "scheduler@0.23.2": {
                    "resolution": {"integrity": "sha512-c2NoZWR1bGVy"}
                },
                "playwright@1.0.0": {
                    "resolution": {"integrity": "sha512-cGxheXdyaWdodA=="}
                },
            },
            "snapshots": {
                "react@19.0.0": {"dependencies": {"scheduler": "0.23.2"}},
                "react-dom@19.0.0(react@19.0.0)": {
                    "dependencies": {"react": "19.0.0"}
                },
                "scheduler@0.23.2": {},
                "playwright@1.0.0": {},
            },
        }
        version = "1.2.3-beta.1"
        bundle_digest = "a" * 64
        metadata = {
            "name": "@tracedecay/dashboard", "version": version, "license": "MIT",
            "tracedecayDashboard": {"formatVersion": 1, "bundleSha256": bundle_digest},
        }
        files = {
            "package.json": json.dumps(metadata).encode(),
            "app-dist/asset-manifest.json": b'{"allFiles": ["index.js", "gate.glb.pack"]}',
            "app-dist/index.js": b"bundled npm",
            "app-dist/gate.glb.pack": b"model bytes",
            "LICENSE": b"MIT License",
        }
        archive = source / "tracedecay-dashboard.tgz"
        with tarfile.open(archive, "w:gz") as packed:
            for name, contents in files.items():
                entry = tarfile.TarInfo(f"package/{name}")
                entry.size = len(contents)
                packed.addfile(entry, io.BytesIO(contents))
        output = source / "tracedecay-dashboard.spdx.json"
        original_components = INVENTORY.npm_components
        INVENTORY.npm_components = lambda _: INVENTORY.npm_components_from_lock(npm_lock)
        arguments = (source, archive, "v" + version, "b" * 40, 1_700_000_000, output)
        try:
            INVENTORY.dashboard_inventory(*arguments)
            first = output.read_bytes()
            INVENTORY.dashboard_inventory(*arguments)
            assert output.read_bytes() == first
            document = json.loads(first)
            packages = {package["name"]: package for package in document["packages"]}
            assert set(packages) == {
                "@tracedecay/dashboard", "react", "react-dom", "scheduler",
            }
            package = packages["@tracedecay/dashboard"]
            assert package["versionInfo"] == version
            assert package["checksums"][0]["checksumValue"] == INVENTORY.sha256(archive)
            assert bundle_digest in package["sourceInfo"]
            assert package["downloadLocation"] == "NOASSERTION"
            assert {
                entry["fileName"]: entry["checksums"][0]["checksumValue"]
                for entry in document["files"]
            } == {name: hashlib.sha256(contents).hexdigest() for name, contents in files.items()}
            assert {
                item["relatedSpdxElement"] for item in document["relationships"]
                if item["spdxElementId"] == package["SPDXID"] and item["relationshipType"] == "GENERATED_FROM"
            } == {component["SPDXID"] for name, component in packages.items() if name != "@tracedecay/dashboard"}
            npm_lock["packages"]["react@19.0.0"]["resolution"]["integrity"] = "sha512-cmVhY3Qx"
            INVENTORY.dashboard_inventory(*arguments)
            assert output.read_bytes() != first
            try:
                INVENTORY.dashboard_inventory(source, archive, "v1.2.3", "b" * 40, 1_700_000_000, output)
            except ValueError as error:
                assert "release identity" in str(error)
            else:
                raise AssertionError("beta dashboard tarball accepted as a stable release")
            with tarfile.open(archive, "w:gz") as packed:
                for name, contents in files.items():
                    if name == "app-dist/index.js":
                        continue
                    entry = tarfile.TarInfo(f"package/{name}")
                    entry.size = len(contents)
                    packed.addfile(entry, io.BytesIO(contents))
            try:
                INVENTORY.dashboard_inventory(*arguments)
            except ValueError as error:
                assert "missing files" in str(error)
            else:
                raise AssertionError("inventory accepted a tarball missing a declared asset")
        finally:
            INVENTORY.npm_components = original_components


if __name__ == "__main__":
    main()
