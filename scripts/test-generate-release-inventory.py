#!/usr/bin/env python3
"""Behavioral tests for release component inventory scope and artifact digests."""

from __future__ import annotations

import hashlib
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
ADDON = "//engine/node:addon"
BLOOD_URL = "https://github.com/anomalyco/blood/releases/download/v0.0.25/blood-0.0.25-linux-x86_64.tar.gz"
HEADERS_URL = "https://registry.npmjs.org/node-api-headers/-/node-api-headers-1.9.0.tgz"


def write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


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


# The configured graph of the addon, as `bazel cquery --output=graph` prints it.
# T is the target configuration, E the execution configuration.
EDGES = (
    ("//engine/node:addon (T)", "//engine/node:tracedecay_engine_node (T)"),
    ("//engine/node:tracedecay_engine_node (T)", "//engine/node:module.c (null)"),
    ("//engine/node:tracedecay_engine_node (T)", "//engine/node:host (T)"),
    ("//engine/node:tracedecay_engine_node (T)", "@bazel_tools//tools/cpp:malloc (T)"),
    ("@bazel_tools//tools/cpp:malloc (T)", "@bazel_tools//tools/cpp:toolchain_type (T)"),
    ("//engine/node:host (T)", "//engine/node:engine.c (null)"),
    ("//engine/node:host (T)", "//engine/blood:engine (T)"),
    ("//engine/node:host (T)", "@node_api_headers//:headers (T)"),
    ("//engine/node:host (T)", "@tools//:generator (E)"),
    ("@tools//:generator (E)", "@tools//:generator.c (null)"),
    ("@node_api_headers//:headers (T)", "@node_api_headers//:include/node_api.h (null)"),
    ("//engine/blood:engine (T)", "//engine/blood:native (T)"),
    ("//engine/blood:engine (T)", "//engine/grammars:grammars (T)"),
    ("//engine/blood:engine (T)", "//engine/grammars:runtime (T)"),
    ("//engine/grammars:runtime (T)", "@grammar_sources//:runtime (T)"),
    ("@grammar_sources//:runtime (T)", "@grammar_sources//:runtime/src/lib.c (null)"),
    ("//engine/grammars:grammars (T)", "@grammar_sources//:grammar_cpp (T)"),
    ("//engine/grammars:grammars (T)", "@grammar_sources//:grammar_cobol (T)"),
    ("//engine/grammars:grammars (T)", "@grammar_sources//:grammar_wgsl (T)"),
    ("@grammar_sources//:grammar_cpp (T)", "@grammar_sources//:cpp/src/parser.c (null)"),
    ("@grammar_sources//:grammar_cobol (T)", "@grammar_sources//:large/vendor/tree-sitter-cobol/src/parser.c (null)"),
    ("@grammar_sources//:grammar_wgsl (T)", "@grammar_sources//:wgsl/src/parser.c (null)"),
    ("//engine/blood:native (T)", "//engine/blood:libengine.a (T)"),
    ("//engine/blood:libengine.a (T)", "//engine/blood:unix_archive (T)"),
    ("//engine/blood:unix_archive (T)", "//engine/blood:verified_workspace (T)"),
    ("//engine/blood:unix_archive (T)", "//engine/blood:toolchain (E)"),
    ("//engine/blood:verified_workspace (T)", "@blood_verify//:sources (T)"),
    ("@blood_verify//:sources (T)", "@blood_verify//:model.blood (null)"),
    ("//engine/blood:toolchain (E)", "//engine/blood:linux_arm (E)"),
    ("//engine/blood:toolchain (E)", "@blood_linux_x86_64//:compiler (E)"),
)
KINDS = {
    "//engine/node:addon (T)": "genrule",
    "//engine/node:tracedecay_engine_node (T)": "cc_binary",
    "//engine/node:host (T)": "cc_library",
    "@bazel_tools//tools/cpp:malloc (T)": "cc_library",
    "@tools//:generator (E)": "cc_binary",
    "@node_api_headers//:headers (T)": "cc_library",
    "//engine/blood:engine (T)": "cc_library",
    "//engine/blood:native (T)": "cc_import",
    "//engine/grammars:grammars (T)": "cc_library",
    "//engine/grammars:runtime (T)": "alias",
    "@grammar_sources//:runtime (T)": "cc_library",
    "@grammar_sources//:grammar_cpp (T)": "cc_library",
    "@grammar_sources//:grammar_cobol (T)": "cc_library",
    "@grammar_sources//:grammar_wgsl (T)": "cc_library",
    "//engine/blood:unix_archive (T)": "genrule",
    "//engine/blood:verified_workspace (T)": "genrule",
    "@blood_verify//:sources (T)": "filegroup",
    "//engine/blood:toolchain (E)": "alias",
    "//engine/blood:linux_arm (E)": "config_setting",
    "@blood_linux_x86_64//:compiler (E)": "filegroup",
}


def graph(edges=EDGES) -> str:
    return "digraph mygraph {\n" + "".join(f'  "{parent}" -> "{child}"\n' for parent, child in edges) + "}\n"


def kinds(extra=()) -> str:
    rows = [f"{kind} rule {node}" for node, kind in {**KINDS, **dict(extra)}.items()]
    return "\n".join([*rows, "source file //engine/node:engine.c (null)", "generated file //engine/blood:libengine.a (T)"]) + "\n"


def show_repo(name: str, canonical: str, rule: str, attributes: dict[str, object]) -> str:
    return json.dumps({
        "canonicalName": canonical,
        "repoRuleName": rule,
        "apparentName": name,
        "attribute": [
            {"name": key, "stringListValue": value} if isinstance(value, list) else {"name": key, "stringValue": value}
            for key, value in attributes.items()
        ],
    })


REPOSITORIES = {
    "@blood_linux_x86_64": show_repo("@blood_linux_x86_64", "+http_archive+blood_linux_x86_64", "http_archive",
                                     {"url": "", "urls": [BLOOD_URL], "sha256": "b" * 64}),
    "@grammar_sources": show_repo("@grammar_sources", "+grammar_sources+grammar_sources", "grammar_sources",
                                  {"wgsl": "//crates/extraction:vendor/tree-sitter-wgsl/LICENSE"}),
    "@node_api_headers": show_repo("@node_api_headers", "+http_archive+node_api_headers", "http_archive",
                                   {"url": "", "urls": [HEADERS_URL], "sha256": "c" * 64}),
}


def write_checkout(source: Path, external: Path) -> None:
    write(source / "LICENSE", "MIT License\n")
    write(source / "NOTICE", "Copyright the tracedecay contributors.\n")
    write(source / "engine/node/engine.c", "int engine;\n")
    write(source / "engine/blood/engine.blood", "engine\n")
    write(source / "engine/grammars/grammars.bzl", "GRAMMARS = {}\n")
    write(source / "engine/grammars/licenses/cpp.txt", "The MIT License (MIT)\n")
    write(source / "engine/grammars/licenses/cobol.txt", "The MIT License (MIT)\n")
    vendored = source / "crates/extraction/vendor/tree-sitter-wgsl"
    write(vendored / "PROVENANCE.md",
          "| upstream repository | <https://github.com/vendor/tree-sitter-wgsl> |\n"
          "| imported from | crates.io package `tree-sitter-wgsl` 0.0.6 (published 2022) |\n"
          "| package sha256 | `" + "d" * 64 + "` |\n"
          "| licence | CC0-1.0 — `LICENSE` is the repository file |\n")
    write(vendored / "LICENSE", "CC0 1.0 Universal\n")
    write(vendored / "src/parser.c", "int wgsl;\n")

    grammars = external / "+grammar_sources+grammar_sources"
    write(grammars / "components.json", json.dumps({
        "runtime": {"name": "tree-sitter", "version": "0.27.3", "purl": "pkg:cargo/tree-sitter@0.27.3",
                    "url": "https://static.crates.io/crates/tree-sitter/tree-sitter-0.27.3.crate", "sha256": "1" * 64},
        "cpp": {"name": "tree-sitter-cpp", "version": "0.23.4", "purl": "pkg:cargo/tree-sitter-cpp@0.23.4",
                "url": "https://static.crates.io/crates/tree-sitter-cpp/tree-sitter-cpp-0.23.4.crate", "sha256": "2" * 64,
                "notices": ["engine/grammars/licenses/cpp.txt"]},
        "large": {"name": "tokensave-large-treesitters", "version": "c" * 40,
                  "purl": "pkg:github/vendor/tokensave-large-treesitters@" + "c" * 40,
                  "url": "https://codeload.github.com/vendor/tokensave-large-treesitters/tar.gz/" + "c" * 40,
                  "sha256": "3" * 64, "notices": ["engine/grammars/licenses/cobol.txt"]},
        "unlinked": {"name": "tree-sitter-unlinked", "version": "1.0.0", "purl": "pkg:cargo/tree-sitter-unlinked@1.0.0",
                     "url": "https://static.crates.io/crates/x.crate", "sha256": "4" * 64},
        "wgsl": {"path": "crates/extraction/vendor/tree-sitter-wgsl"},
    }))
    write(grammars / "runtime/Cargo.toml", '[package]\nname = "tree-sitter"\nversion = "0.27.3"\nlicense = "MIT"\n')
    write(grammars / "runtime/LICENSE", "The MIT License (MIT)\n")
    write(grammars / "runtime/src/unicode/LICENSE", "Unicode License V3\n")
    write(grammars / "runtime/src/lib.c", "int runtime;\n")
    write(grammars / "cpp/Cargo.toml", '[package]\nname = "tree-sitter-cpp"\nversion = "0.23.4"\nlicense = "MIT"\n')
    write(grammars / "cpp/node_modules/LICENSE", "not part of the archive's notices\n")
    # The bundle declares no license, so the inventory asks for a review.
    write(grammars / "large/vendor/tree-sitter-cobol/src/parser.c", "int cobol;\n")
    write(external / "+http_archive+node_api_headers/package.json",
          json.dumps({"name": "node-api-headers", "version": "1.9.0", "license": "MIT"}))
    write(external / "+http_archive+node_api_headers/LICENSE", "The MIT License (MIT)\n")
    blood = external / "+http_archive+blood_linux_x86_64"
    write(blood / "LICENSE", "MIT License\n")
    write(blood / "THIRD-PARTY-NOTICES.md", "# Third-Party Notices\n")
    write(blood / "std-store/std.blood", "std\n")


def fake_bazel(output_base: Path, edges=EDGES, extra_kinds=()):
    calls = []

    def query(source_root: Path, command: str, *arguments: str) -> str:
        calls.append((command, *arguments))
        if command == "cquery":
            assert f"deps({ADDON})" in arguments and "--config=dist" in arguments
            return graph(edges) if "--output=graph" in arguments else kinds(extra_kinds)
        if command == "mod":
            names = [argument for argument in arguments[1:] if argument.startswith("@")]
            return "\n".join(REPOSITORIES[name] for name in names) + "\n"
        assert command == "info" and arguments[-1] == "output_base"
        return f"{output_base}\n"

    return query, calls


def scope_lists_what_the_addon_links(root: Path) -> tuple[Path, Path, dict[str, object]]:
    source = root / "source"
    output_base = root / "bazel"
    write_checkout(source, output_base / "external")
    query, calls = fake_bazel(output_base)
    scope = root / "scope.json"
    INVENTORY.scope_inventory(source, scope, "x86_64-linux", "a" * 40, query)
    scope_bytes = scope.read_bytes()
    assert scope_bytes == INVENTORY.canonical_json(json.loads(scope_bytes))
    scoped = json.loads(scope_bytes)
    assert scoped["format"] == "tracedecay-release-component-scope-v4"
    assert scoped["bazel_target"] == ADDON
    # Only the repositories that the addon compiles from reach Bazel's metadata query.
    assert ("mod", "show_repo", "@blood_linux_x86_64", "@grammar_sources", "@node_api_headers",
            "--output=streamed_jsonproto") in calls
    assert [item["package"] for item in scoped["first_party"]] == ["engine/blood", "engine/grammars", "engine/node"]
    assert scoped["first_party"][2]["source_digest"] == INVENTORY.source_tree_digest(source / "engine/node")
    components = {component["name"]: component for component in scoped["components"]}
    # Execution tools, empty default libraries, verification inputs and archives
    # the addon does not compile are not shipped.
    assert set(components) == {
        "blood", "node-api-headers", "tokensave-large-treesitters", "tree-sitter", "tree-sitter-cpp", "tree-sitter-wgsl",
    }
    blood = components["blood"]
    assert (blood["version"], blood["license"], blood["purl"]) == ("0.0.25", "MIT", "pkg:github/anomalyco/blood@v0.0.25")
    assert blood["downloadLocation"] == BLOOD_URL
    assert blood["checksum"] == {"algorithm": "SHA256", "checksumValue": "b" * 64}
    assert [item["path"] for item in blood["license_files"]] == ["LICENSE", "THIRD-PARTY-NOTICES.md"]
    runtime = components["tree-sitter"]
    assert (runtime["version"], runtime["license"], runtime["purl"]) == ("0.27.3", "MIT", "pkg:cargo/tree-sitter@0.27.3")
    assert [item["path"] for item in runtime["license_files"]] == ["LICENSE", "src/unicode/LICENSE"]
    assert runtime["license_files"][0]["sha256"] == hashlib.sha256(b"The MIT License (MIT)\n").hexdigest()
    # An archive without its own notice carries the one kept in this repository.
    assert components["tree-sitter-cpp"]["license_files"] == [{
        "path": "engine/grammars/licenses/cpp.txt",
        "sha256": INVENTORY.sha256(source / "engine/grammars/licenses/cpp.txt"),
    }]
    large = components["tokensave-large-treesitters"]
    assert (large["version"], large["license"]) == ("c" * 40, "NOASSERTION")
    wgsl = components["tree-sitter-wgsl"]
    assert (wgsl["version"], wgsl["license"]) == ("0.0.6", "CC0-1.0")
    assert wgsl["downloadLocation"] == "https://github.com/vendor/tree-sitter-wgsl"
    assert wgsl["license_evidence"] == "crates/extraction/vendor/tree-sitter-wgsl/PROVENANCE.md"
    assert wgsl["checksum"]["checksumValue"] == "d" * 64
    headers = components["node-api-headers"]
    assert (headers["version"], headers["license"], headers["purl"]) == ("1.9.0", "MIT", "pkg:npm/node-api-headers@1.9.0")
    assert headers["downloadLocation"] == HEADERS_URL

    # Bazel's default DOT output combines equivalent nodes, which would hide
    # all but the first of them.
    factored = graph() + '  "//engine/node:host (T)" -> "@a//:a (T)\\n@b//:b (T)"\n'
    rejects("--nograph:factored", lambda: INVENTORY.linked_sources(factored, kinds()))
    rejects("one compiler behind //engine/blood:toolchain", lambda: INVENTORY.linked_sources(
        graph(EDGES[:-1]), kinds()))
    # A directory that the repository cannot attribute to an archive is refused.
    mystery = (("@grammar_sources//:grammar_cpp (T)", "@grammar_sources//:mystery/parser.c (null)"),)
    query, _ = fake_bazel(output_base, EDGES + mystery)
    rejects("does not say where mystery comes from", lambda: INVENTORY.scope_inventory(
        source, root / "mystery.json", "x86_64-linux", "a" * 40, query))

    reused = root / "reused.json"
    INVENTORY.reuse_scope(scope, reused, "x86_64-linux", "c" * 40)
    assert json.loads(reused.read_bytes()) == {**scoped, "source_sha": "c" * 40}
    earlier = root / "earlier.json"
    for change, platform in (({}, "aarch64-linux"), ({"components": []}, "x86_64-linux"),
                             ({"format": "tracedecay-release-component-scope-v3"}, "x86_64-linux")):
        earlier.write_bytes(INVENTORY.canonical_json({**scoped, **change}))
        rejects("cannot reuse", lambda: INVENTORY.reuse_scope(earlier, reused, platform, "c" * 40))
    return source, scope, scoped


def main() -> None:
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        source, scope, scoped = scope_lists_what_the_addon_links(root)
        scope_bytes = scope.read_bytes()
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
        # The addon's own sources carry the release version and the package license.
        engine = packages["//engine/node"]
        assert (engine["versionInfo"], engine["licenseDeclared"]) == ("1.2.3", "MIT")
        assert engine["downloadLocation"] == "git+https://github.com/ScriptedAlchemy/tracedecay@" + "a" * 40 + "#engine/node"
        assert engine["sourceInfo"].endswith(f"local source tree SHA256 {scoped['first_party'][2]['source_digest']}")
        assert packages["tree-sitter"]["externalRefs"][0]["referenceLocator"] == "pkg:cargo/tree-sitter@0.27.3"
        assert packages["tree-sitter"]["checksums"] == [{"algorithm": "SHA256", "checksumValue": "1" * 64}]
        assert packages["tree-sitter"]["sourceInfo"].startswith("license texts LICENSE SHA256 ")
        assert "engine/grammars/licenses/cpp.txt SHA256" in packages["tree-sitter-cpp"]["sourceInfo"]
        assert packages["blood"]["licenseDeclared"] == "MIT"
        assert packages["tree-sitter-wgsl"]["licenseDeclared"] == "CC0-1.0"
        assert packages["tokensave-large-treesitters"]["licenseDeclared"] == "NOASSERTION"
        assert any("tokensave-large-treesitters" in item["comment"] for item in document["annotations"])
        assert not any("blood" in item["comment"] or "//engine" in item["comment"] for item in document["annotations"])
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
        for name in ("//engine/node", "blood", "tree-sitter", "tree-sitter-wgsl", "node-api-headers"):
            assert (addon["SPDXID"], "GENERATED_FROM", packages[name]["SPDXID"]) in relationships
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

        listing = root / "bazel/external/+grammar_sources+grammar_sources/components.json"
        listing.write_text(listing.read_text(encoding="utf-8").replace("1" * 64, "5" * 64), encoding="utf-8")
        INVENTORY.scope_inventory(source, scope, "x86_64-linux", "a" * 40, fake_bazel(root / "bazel")[0])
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
