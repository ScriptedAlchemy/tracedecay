#!/usr/bin/env python3
"""Generate a deterministic SPDX inventory for a standalone release target or dashboard npm tarball."""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import re
import subprocess
import tarfile
import tomllib
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath
from urllib.parse import quote

import release_package

# Dashboard inventory is the only command that reads the npm lockfile.
try:
    import yaml
except ImportError:
    yaml = None


TARGET = "//engine/node:addon"
SCOPE_FORMAT = "tracedecay-release-component-scope-v4"
# Blood builds its standard library and runtime into the engine archive, so
# the compiler behind this alias ships in the addon although it is a tool.
BLOOD_TOOLCHAIN = "//engine/blood:toolchain"
# Blood's LICENSE and README declare MIT. THIRD-PARTY-NOTICES.md names the
# works that its standard library and runtime include.
BLOOD_LICENSE = "MIT"
LINKED_KINDS = {"cc_binary", "cc_import", "cc_library"}
LICENSE_TEXT = re.compile(r"(?i)licen[cs]e|copying|notice")
DASHBOARD_TARGET = "//dashboard:npm_package"
DASHBOARD_PACKAGE = "@tracedecay/dashboard"


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for block in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def canonical_json(value: object) -> bytes:
    return (json.dumps(value, indent=2, sort_keys=True, ensure_ascii=False) + "\n").encode()


def source_tree_digest(path: Path) -> str:
    digest = hashlib.sha256()
    for file_path in sorted(item for item in path.rglob("*") if item.is_file()):
        relative = file_path.relative_to(path).as_posix().encode()
        digest.update(len(relative).to_bytes(8, "big"))
        digest.update(relative)
        digest.update(bytes.fromhex(sha256(file_path)))
    return digest.hexdigest()


def license_texts(directory: Path) -> list[dict[str, str]]:
    """The license and notice files that a component carries."""
    return [
        {"path": path.relative_to(directory).as_posix(), "sha256": sha256(path)}
        for path in sorted(directory.rglob("*"))
        if path.is_file()
        and LICENSE_TEXT.search(path.name)
        and "node_modules" not in path.relative_to(directory).parts
    ]


def vendored_component(source_root: Path, directory: str) -> dict[str, object]:
    """A grammar copied into this repository, as its PROVENANCE.md describes it."""
    vendored = source_root / directory
    provenance = f"{directory}/PROVENANCE.md"
    text = (source_root / provenance).read_text(encoding="utf-8")
    repository = re.search(r"(?im)^\|\s*upstream (?:repository|URL)\s*\|\s*<([^>]+)>", text)
    license_match = re.search(r"(?im)^\|\s*licen[cs]e\s*\|\s*([^|]+)\|", text)
    version_match = re.search(
        r"(?im)^\|\s*upstream release current at retrieval\s*\|\s*`?([^|`]+)", text
    ) or re.search(r"(?i)crates\.io package `[^`]+`\s+([0-9][^ )|]*)", text)
    package_checksum = re.search(r"(?im)^\|\s*package sha256\s*\|\s*`?([0-9a-f]{64})", text)
    source_digest = source_tree_digest(vendored)
    version = version_match.group(1).strip() if version_match else "NOASSERTION"
    location = repository.group(1) if repository else "NOASSERTION"
    purl = f"pkg:generic/{quote(vendored.name, safe='')}"
    if version != "NOASSERTION":
        purl += f"@{quote(version, safe='')}"
    return {
        "name": vendored.name,
        "version": version,
        "source": location,
        "downloadLocation": location,
        "sourceInfo": f"Vendored at {directory}; provenance {provenance}; source tree SHA256 {source_digest}",
        "license": license_match.group(1).split("—", 1)[0].strip() if license_match else "NOASSERTION",
        "license_evidence": provenance,
        "license_files": license_texts(vendored),
        "checksum": {
            "algorithm": "SHA256",
            "checksumValue": package_checksum.group(1) if package_checksum else source_digest,
        },
        "purl": purl,
    }


def declared_package(directory: Path) -> tuple[str, dict[str, object]]:
    """The ecosystem and package table of an archive's own Cargo or npm manifest."""
    if (directory / "Cargo.toml").is_file():
        return "cargo", tomllib.loads((directory / "Cargo.toml").read_text(encoding="utf-8")).get("package", {})
    if (directory / "package.json").is_file():
        return "npm", json.loads((directory / "package.json").read_text(encoding="utf-8"))
    return "generic", {}


def archive_component(
    directory: Path, entry: dict[str, object], notices: list[dict[str, str]]
) -> dict[str, object]:
    """A downloaded archive. The pin names it; its own manifest declares the license."""
    ecosystem, declared = declared_package(directory)
    name = str(entry.get("name") or declared.get("name") or directory.name)
    version = str(entry.get("version") or declared.get("version") or "NOASSERTION")
    license_value = entry.get("license") or declared.get("license")
    location = str(entry.get("url") or "NOASSERTION")
    digest = entry.get("sha256")
    return {
        "name": name,
        "version": version,
        "source": location,
        "downloadLocation": location,
        "license": license_value if isinstance(license_value, str) and license_value else "NOASSERTION",
        "license_files": [*license_texts(directory), *notices],
        "checksum": {"algorithm": "SHA256", "checksumValue": digest} if digest else None,
        "purl": str(entry.get("purl") or f"pkg:{ecosystem}/{quote(name, safe='/')}@{quote(version, safe='')}"),
    }


def configured(node: str) -> tuple[str, str]:
    label, _, configuration = node.rpartition(" (")
    return label, configuration.removesuffix(")")


def linked_sources(graph: str, kinds: str) -> tuple[set[str], dict[str, set[str]], str]:
    """What the addon links: first-party packages, the top directories of each
    external repository's compiled sources, and the Blood repository."""
    kind_of = {node: kind for kind, node in re.findall(r"(?m)^(\S+) rule (.+)$", kinds)}
    edges = re.findall(r'"([^"]+)"\s*->\s*"([^"]+)"', graph)
    if any("\\n" in node or "\n" in node for edge in edges for node in edge):
        raise ValueError("Bazel inventory graph must use --nograph:factored")
    roots = {node for edge in edges for node in edge if configured(node)[0] == TARGET}
    if len(roots) != 1:
        raise ValueError(f"Bazel query did not expose one configured target: {TARGET}")
    target_configuration = configured(roots.pop())[1]
    packages: set[str] = set()
    repositories: dict[str, set[str]] = {}
    blood: set[str] = set()
    for parent, child in edges:
        label, configuration = configured(parent)
        child_label, child_configuration = configured(child)
        repository, _, path = child_label.partition("//")
        if label == BLOOD_TOOLCHAIN and kind_of.get(child) == "filegroup":
            blood.add(repository)
        # C rules of the target configuration are linked. An external
        # repository counts when they compile its sources; Bazel's own default
        # libraries have none.
        if kind_of.get(parent) not in LINKED_KINDS or configuration != target_configuration:
            continue
        if label.startswith("//"):
            packages.add(label[2:].split(":", 1)[0])
        elif child_configuration == "null" and label.startswith(repository + "//"):
            repositories.setdefault(repository, set()).add(path.replace(":", "/").lstrip("/").split("/", 1)[0])
    if len(blood) != 1:
        raise ValueError(f"Bazel query did not expose one compiler behind {BLOOD_TOOLCHAIN}")
    return packages, repositories, blood.pop()


def repository_definitions(text: str) -> dict[str, dict[str, object]]:
    """`bazel mod show_repo --output=streamed_jsonproto`, by apparent and canonical name."""
    definitions: dict[str, dict[str, object]] = {}
    for line in text.splitlines():
        if not line.strip():
            continue
        repository = json.loads(line)
        attributes = {
            item["name"]: item.get("stringListValue", item.get("stringValue"))
            for item in repository.get("attribute", [])
        }
        definition = {
            "canonicalName": repository["canonicalName"],
            # An http_archive downloads `url` or the first of `urls`.
            "url": (attributes.get("urls") or [attributes.get("url")])[0] or None,
            "sha256": attributes.get("sha256") or None,
        }
        definitions[repository["apparentName"]] = definition
        definitions["@@" + repository["canonicalName"]] = definition
    return definitions


def component_id(purl: str, source: object) -> str:
    identity = f"{purl}\0{source or ''}"
    return "SPDXRef-" + hashlib.sha256(identity.encode()).hexdigest()[:24]


def checksum_from_sri(integrity: str) -> dict[str, str] | None:
    for item in integrity.split():
        algorithm, separator, encoded = item.partition("-")
        if not separator or algorithm.lower() not in {"sha1", "sha256", "sha384", "sha512"}:
            continue
        try:
            digest = base64.b64decode(encoded, validate=True).hex()
        except ValueError:
            continue
        return {"algorithm": algorithm.upper().replace("SHA", "SHA"), "checksumValue": digest}
    return None


def npm_component_key(name: str, version: str, package_keys: set[str]) -> str | None:
    exact = f"{name}@{version.split('(', 1)[0]}"
    return exact if exact in package_keys else None


def npm_snapshot_key(name: str, version: str, snapshot_keys: set[str]) -> str | None:
    exact = f"{name}@{version}"
    if exact in snapshot_keys:
        return exact
    base = f"{name}@{version.split('(', 1)[0]}"
    candidates = sorted(key for key in snapshot_keys if key.startswith(base + "("))
    return candidates[0] if candidates else (base if base in snapshot_keys else None)


def npm_package_identity(key: str) -> tuple[str, str]:
    delimiter = key.find("@", 1 if key.startswith("@") else 0)
    if delimiter < 0:
        raise ValueError(f"invalid pnpm package key: {key}")
    name = key[:delimiter]
    version = key[delimiter + 1 :].split("(", 1)[0]
    if not name or not version:
        raise ValueError(f"invalid pnpm package key: {key}")
    return name, version


def npm_components(source_root: Path) -> list[dict[str, object]]:
    if yaml is None:
        raise RuntimeError("PyYAML is required to read the locked dashboard package graph")

    documents = yaml.safe_load_all(
        (source_root / "pnpm-lock.yaml").read_text(encoding="utf-8")
    )
    lock = next(
        (
            document
            for document in reversed(list(documents))
            if "dashboard" in document.get("importers", {})
        ),
        None,
    )
    if lock is None:
        raise ValueError("pnpm lockfile has no dashboard importer")
    return npm_components_from_lock(lock)


def npm_components_from_lock(lock: dict[str, object]) -> list[dict[str, object]]:
    dashboard = lock.get("importers", {}).get("dashboard", {})
    roots = dashboard.get("dependencies", {})
    packages = lock.get("packages", {})
    snapshots = lock.get("snapshots", {})
    package_keys = set(packages)
    snapshot_keys = set(snapshots)

    pending: list[tuple[str, str]] = []
    for name, record in roots.items():
        version = record.get("version")
        if version:
            package_key = npm_component_key(name, str(version), package_keys)
            snapshot_key = npm_snapshot_key(name, str(version), snapshot_keys)
            if package_key and snapshot_key:
                pending.append((package_key, snapshot_key))

    visited_packages: set[str] = set()
    visited_snapshots: set[str] = set()
    result: list[dict[str, object]] = []
    while pending:
        package_key, snapshot_key = pending.pop()
        if snapshot_key in visited_snapshots:
            continue
        visited_snapshots.add(snapshot_key)
        metadata = packages.get(package_key, {})
        name, version = npm_package_identity(package_key)
        resolution = metadata.get("resolution", {})
        source = resolution.get("tarball") or "NOASSERTION"
        package = {
            "name": name,
            "version": version,
            "source": source,
            "downloadLocation": source,
            "sourceInfo": (
                f"Dashboard runtime dependency graph in pnpm-lock.yaml; package {package_key}; "
                f"integrity {resolution.get('integrity', 'NOASSERTION')}"
            ),
            "license": "NOASSERTION",
            "license_evidence": None,
            "checksum": checksum_from_sri(
                str(resolution.get("integrity", ""))
            ),
            "purl": f"pkg:npm/{quote(name, safe='/')}@{quote(version, safe='')}",
        }
        if package_key not in visited_packages:
            result.append(package)
            visited_packages.add(package_key)
        node = snapshots.get(snapshot_key, {})
        for group in ("dependencies", "optionalDependencies"):
            for dependency, child_version in node.get(group, {}).items():
                child_package = npm_component_key(
                    dependency, str(child_version), package_keys
                )
                child_snapshot = npm_snapshot_key(
                    dependency, str(child_version), snapshot_keys
                )
                if child_package is None or child_snapshot is None:
                    continue
                constraints = packages.get(child_package, {})
                # The install package carries browser assets and has no platform binaries.
                if any(constraints.get(field) for field in ("os", "cpu", "libc")):
                    continue
                pending.append((child_package, child_snapshot))
    return sorted(result, key=lambda component: str(component["purl"]))


def bazel(source_root: Path, *arguments: str) -> str:
    return subprocess.run(
        ["bazel", *arguments], cwd=source_root, check=True, capture_output=True, text=True
    ).stdout


def repository_components(
    source_root: Path, directory: Path, definition: dict[str, object], tops: set[str]
) -> list[dict[str, object]]:
    """One component per archive. A repository that unpacks several archives
    lists them in components.json, keyed by the directory each one fills."""
    listing = directory / "components.json"
    if not listing.is_file():
        return [archive_component(directory, definition, [])]
    archives = json.loads(listing.read_text(encoding="utf-8"))
    components = []
    for top in sorted(tops):
        entry = archives.get(top)
        if entry is None:
            raise ValueError(f"{listing.parent.name}/components.json does not say where {top} comes from")
        if "path" in entry:
            components.append(vendored_component(source_root, entry["path"]))
            continue
        notices = [{"path": path, "sha256": sha256(source_root / path)} for path in entry.get("notices", [])]
        components.append(archive_component(directory / top, entry, notices))
    return components


def blood_component(directory: Path, definition: dict[str, object]) -> dict[str, object]:
    location = str(definition["url"])
    release = re.match(r"https://github\.com/([^/]+/[^/]+)/releases/download/v([^/]+)/", location)
    if release is None:
        raise ValueError(f"the Blood toolchain is not a GitHub release asset: {location}")
    return archive_component(directory, {
        "name": "blood",
        "version": release.group(2),
        "purl": f"pkg:github/{release.group(1)}@v{release.group(2)}",
        "url": location,
        "sha256": definition["sha256"],
        "license": BLOOD_LICENSE,
    }, [])


def scope_inventory(source_root: Path, output: Path, platform: str, source_sha: str, query=bazel) -> None:
    if platform not in {
        "aarch64-macos",
        "x86_64-linux",
        "aarch64-linux",
        "x86_64-windows",
    }:
        raise ValueError(f"unsupported release platform: {platform}")
    configs = ("--config=dist", "--config=ci")
    graph = query(
        source_root, "cquery", *configs, f"deps({TARGET})",
        "--output=graph", "--nograph:factored", "--graph:node_limit=-1",
    )
    kinds = query(source_root, "cquery", *configs, f"deps({TARGET})", "--output=label_kind")
    packages, repositories, blood = linked_sources(graph, kinds)
    definitions = repository_definitions(
        query(source_root, "mod", "show_repo", *sorted({*repositories, blood}), "--output=streamed_jsonproto")
    )
    external = Path(query(source_root, "info", *configs, "output_base").strip()) / "external"
    directory = lambda name: external / str(definitions[name]["canonicalName"])
    components = [
        component
        for name in sorted(repositories)
        for component in repository_components(source_root, directory(name), definitions[name], repositories[name])
    ]
    components.append(blood_component(directory(blood), definitions[blood]))
    scope = {
        "format": SCOPE_FORMAT,
        "platform": platform,
        "bazel_target": TARGET,
        "source_sha": source_sha,
        "first_party": [
            {"package": package, "source_digest": source_tree_digest(source_root / package)}
            for package in sorted(packages)
        ],
        "components": sorted(components, key=lambda component: str(component["purl"])),
    }
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_bytes(canonical_json(scope))


def reuse_scope(earlier: Path, output: Path, platform: str, source_sha: str) -> None:
    """Write an earlier release's scope for this source. The caller matched every
    input of the engine, and no component takes the product version."""
    scope = json.loads(earlier.read_text(encoding="utf-8"))
    found = (scope["format"], scope["platform"], scope["bazel_target"])
    if found != (SCOPE_FORMAT, platform, TARGET) or not scope["components"]:
        raise ValueError(f"cannot reuse the component scope of {found}")
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_bytes(canonical_json({**scope, "source_sha": source_sha}))


def members_digest(members: list[release_package.Member]) -> str:
    digest = hashlib.sha256()
    for member in members:
        path = member.path.encode()
        digest.update(len(path).to_bytes(8, "big"))
        digest.update(path)
        digest.update(hashlib.sha256(member.data).digest())
    return digest.hexdigest()


def verification_code(members: list[release_package.Member]) -> str:
    """SPDX 2.3 package verification code over the package's files."""
    hashes = sorted(hashlib.sha1(member.data).hexdigest() for member in members)
    return hashlib.sha1("".join(hashes).encode()).hexdigest()


def standalone_components(members: list[release_package.Member], manifest: dict[str, object]) -> list[dict[str, object]]:
    """npm packages the standalone package ships: bundled modules and inlined code."""
    components = []
    bundled: dict[str, list[release_package.Member]] = {}
    for member in members:
        parts = member.path.split("/")
        if parts[0] == "node_modules" and len(parts) > 2:
            name = "/".join(parts[1:3]) if parts[1].startswith("@") else parts[1]
            bundled.setdefault(name, []).append(member)
    for name in manifest.get("bundleDependencies", []):
        files = bundled.pop(name, None)
        if not files:
            raise ValueError(f"standalone package does not contain its bundled dependency {name}")
        root = f"node_modules/{name}/"
        metadata = json.loads(next(item.data for item in files if item.path == root + "package.json"))
        version = str(metadata.get("version") or "NOASSERTION")
        components.append({
            "name": name,
            "version": version,
            "source": "NOASSERTION",
            "downloadLocation": "NOASSERTION",
            "sourceInfo": f"Bundled npm dependency at {root}; member digest over its {len(files)} packaged files",
            "license": metadata.get("license") or "NOASSERTION",
            "checksum": {"algorithm": "SHA256", "checksumValue": members_digest(files)},
            "purl": f"pkg:npm/{quote(name, safe='/')}@{quote(version, safe='')}",
        })
    if bundled:
        raise ValueError("standalone package ships undeclared node_modules: " + ", ".join(sorted(bundled)))
    for item in manifest["tracedecayStandalone"]["bundledPackages"]:
        name, version = str(item["name"]), str(item["version"])
        components.append({
            "name": name,
            "version": version,
            "source": "NOASSERTION",
            "downloadLocation": "NOASSERTION",
            "sourceInfo": "Inlined into the plugin/t3 module bundles by the standalone packer",
            "license": item.get("license") or "NOASSERTION",
            "checksum": None,
            "purl": f"pkg:npm/{quote(name, safe='/')}@{quote(version, safe='')}",
        })
    return components


def release_members(archive: Path, mcpb: Path) -> list[release_package.Member]:
    members = release_package.archive_members(archive)
    release_package.same_members(members, release_package.mcpb_contents(mcpb)[1], "archive and MCPB members")
    return members


def spdx_package(record: dict[str, object]) -> dict[str, object]:
    purl = str(record["purl"])
    source = record.get("source")
    license_value = str(record.get("license") or "NOASSERTION")
    package: dict[str, object] = {
        "name": record["name"],
        "SPDXID": component_id(purl, source),
        "versionInfo": str(record.get("version") or "NOASSERTION"),
        "downloadLocation": str(record.get("downloadLocation") or record.get("source") or "NOASSERTION"),
        "filesAnalyzed": False,
        "licenseConcluded": "NOASSERTION",
        "licenseDeclared": license_value,
        "copyrightText": "NOASSERTION",
        "externalRefs": [
            {
                "referenceCategory": "PACKAGE-MANAGER",
                "referenceType": "purl",
                "referenceLocator": purl,
            }
        ],
    }
    checksum = record.get("checksum")
    if isinstance(checksum, dict):
        package["checksums"] = [checksum]
    elif isinstance(checksum, str) and checksum:
        package["checksums"] = [{"algorithm": "SHA256", "checksumValue": checksum}]
    source_info = record.get("sourceInfo") or record.get("source")
    notes = [str(source_info)] if source_info and source_info != package["downloadLocation"] else []
    if record.get("source_digest"):
        notes.append(f"local source tree SHA256 {record['source_digest']}")
    if record.get("license_evidence"):
        notes.append(f"license metadata recorded in {record['license_evidence']}")
    if record.get("license_files"):
        notes.append("license texts " + ", ".join(
            f"{item['path']} SHA256 {item['sha256']}" for item in record["license_files"]
        ))
    if notes:
        package["sourceInfo"] = "; ".join(notes)
    return package


def release_inventory(
    source_root: Path,
    scope_path: Path,
    archive: Path,
    mcpb: Path,
    tag: str,
    source_sha: str,
    source_epoch: int,
    repository: str,
    output: Path,
) -> None:
    scope = json.loads(scope_path.read_text(encoding="utf-8"))
    platform = str(scope["platform"])
    if scope.get("format") != SCOPE_FORMAT:
        raise ValueError("component scope has an unsupported format")
    if scope.get("source_sha") != source_sha:
        raise ValueError("component scope does not match the immutable release source")
    if not archive.is_file() or not mcpb.is_file():
        raise FileNotFoundError("final archive and MCPB are required to generate an inventory")
    members = release_members(archive, mcpb)
    manifest = release_package.describe(members, tag.removeprefix("v"))
    manifest_bytes = release_package.mcpb_contents(mcpb)[0]
    license_value = str(manifest.get("license") or "NOASSERTION")
    # This repository's sources carry the package's license and the release version.
    first_party = [
        {
            "name": f"//{item['package']}",
            "version": tag.removeprefix("v"),
            "source": f"{item['package']} at the release source revision",
            "downloadLocation": f"git+https://github.com/{repository}@{source_sha}#{item['package']}",
            "license": license_value,
            "purl": f"pkg:github/{repository}@{source_sha}#{item['package']}",
            "source_digest": item["source_digest"],
        }
        for item in scope["first_party"]
    ]
    addon_packages = [spdx_package(item) for item in [*first_party, *scope["components"]]]
    npm_packages = [spdx_package(item) for item in standalone_components(members, manifest)]
    package_map = {str(package["SPDXID"]): package for package in [*addon_packages, *npm_packages]}
    packages = list(package_map.values())
    archive_package_id = "SPDXRef-Archive"
    mcpb_package_id = "SPDXRef-MCPB"
    package_id = "SPDXRef-Standalone-Package"
    asset_package = lambda name, path, identifier: {
        "name": name,
        "SPDXID": identifier,
        "versionInfo": tag.removeprefix("v"),
        "downloadLocation": f"https://github.com/{repository}/releases/download/{quote(tag, safe='')}/{quote(path.name, safe='.-_')}",
        "filesAnalyzed": False,
        "licenseConcluded": "NOASSERTION",
        "licenseDeclared": license_value,
        "copyrightText": "NOASSERTION",
        "sourceInfo": (
            f"Root LICENSE SHA256 {sha256(source_root / 'LICENSE')}; "
            f"root NOTICE SHA256 {sha256(source_root / 'NOTICE')}"
            if (source_root / "LICENSE").is_file()
            and (source_root / "NOTICE").is_file()
            else "Root LICENSE or NOTICE file is unavailable"
        ),
        "checksums": [{"algorithm": "SHA256", "checksumValue": sha256(path)}],
    }
    packages.extend(
        [
            asset_package(archive.name, archive, archive_package_id),
            asset_package(mcpb.name, mcpb, mcpb_package_id),
            {
                "name": release_package.PACKAGE_NAME,
                "SPDXID": package_id,
                "versionInfo": tag.removeprefix("v"),
                "downloadLocation": f"https://github.com/{repository}",
                "filesAnalyzed": True,
                "packageVerificationCode": {"packageVerificationCodeValue": verification_code(members)},
                "licenseConcluded": "NOASSERTION",
                "licenseInfoFromFiles": ["NOASSERTION"],
                "licenseDeclared": license_value,
                "copyrightText": "NOASSERTION",
                "sourceInfo": f"Standalone npm package members; addon SHA256 {manifest['tracedecayStandalone']['addonSha256']}",
                "externalRefs": [{
                    "referenceCategory": "PACKAGE-MANAGER",
                    "referenceType": "purl",
                    "referenceLocator": f"pkg:npm/%40tracedecay/standalone@{quote(tag.removeprefix('v'), safe='')}",
                }],
            },
        ]
    )
    file_entry = lambda name, identifier, data: {
        "fileName": name,
        "SPDXID": identifier,
        "checksums": [
            {"algorithm": "SHA1", "checksumValue": hashlib.sha1(data).hexdigest()},
            {"algorithm": "SHA256", "checksumValue": hashlib.sha256(data).hexdigest()},
        ],
        "licenseConcluded": "NOASSERTION",
        "licenseInfoInFiles": ["NOASSERTION"],
        "copyrightText": "NOASSERTION",
    }
    member_ids = {
        member.path: "SPDXRef-Member-" + hashlib.sha256(member.path.encode()).hexdigest()[:20]
        for member in members
    }
    member_files = [file_entry(member.path, member_ids[member.path], member.data) for member in members]
    manifest_file_id = "SPDXRef-MCPB-Manifest"
    file_entries = [file_entry("mcpb/manifest.json", manifest_file_id, manifest_bytes), *member_files]
    addon_id = member_ids[release_package.ADDON]
    relationships = [
        {"spdxElementId": archive_package_id, "relationshipType": "CONTAINS", "relatedSpdxElement": package_id},
        {"spdxElementId": mcpb_package_id, "relationshipType": "CONTAINS", "relatedSpdxElement": package_id},
        {"spdxElementId": mcpb_package_id, "relationshipType": "CONTAINS", "relatedSpdxElement": manifest_file_id},
        *(
            {"spdxElementId": package_id, "relationshipType": "CONTAINS", "relatedSpdxElement": identifier}
            for identifier in member_ids.values()
        ),
        *(
            {"spdxElementId": package_id, "relationshipType": "DEPENDS_ON", "relatedSpdxElement": package["SPDXID"]}
            for package in npm_packages
        ),
        *(
            {"spdxElementId": addon_id, "relationshipType": "GENERATED_FROM", "relatedSpdxElement": package["SPDXID"]}
            for package in addon_packages
        ),
    ]
    write_inventory(
        output, f"TraceDecay {tag} {platform} component inventory", source_sha,
        source_epoch, str(scope["bazel_target"]), [sha256(archive), sha256(mcpb)],
        packages, file_entries, relationships,
    )


def write_inventory(
    output: Path,
    document_name: str,
    source_sha: str,
    source_epoch: int,
    bazel_target: str,
    artifact_digests: list[str],
    packages: list[dict[str, object]],
    file_entries: list[dict[str, object]],
    relationships: list[dict[str, object]],
) -> None:
    created = datetime.fromtimestamp(source_epoch, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    review_items = sorted(
        f"{package['name']}@{package.get('versionInfo', 'NOASSERTION')}"
        for package in packages
        if package.get("licenseDeclared") == "NOASSERTION"
        or package.get("downloadLocation") == "NOASSERTION"
        or package.get("licenseInfoFromFiles") == ["NOASSERTION"]
    )
    # A package's member files share its one review item.
    review_items.extend(
        str(item["fileName"])
        for item in file_entries
        if "NOASSERTION" in item.get("licenseInfoInFiles", [])
        and not str(item["SPDXID"]).startswith("SPDXRef-Member-")
    )
    review_items.sort()
    annotations = [
        {
            "annotationDate": created,
            "annotationType": "OTHER",
            "annotator": "Tool: tracedecay-release-inventory",
            "comment": f"Review required: license or source metadata is unknown for {item}.",
        }
        for item in review_items
    ]
    namespace = (
        "https://spdx.org/spdxdocs/"
        + quote(document_name.replace(" ", "-"), safe="-_.")
        + "/"
        + hashlib.sha256("".join([source_sha, *artifact_digests]).encode()).hexdigest()
    )
    unique_relationships = {
        (item["spdxElementId"], item["relationshipType"], item["relatedSpdxElement"]): item
        for item in relationships
    }
    document = {
        "spdxVersion": "SPDX-2.3",
        "dataLicense": "CC0-1.0",
        "SPDXID": "SPDXRef-DOCUMENT",
        "name": document_name,
        "documentNamespace": namespace,
        "creationInfo": {
            "creators": ["Tool: tracedecay-release-inventory"],
            "created": created,
            "comment": f"Source revision {source_sha}; Bazel target {bazel_target}. Unknown metadata is called out in annotations.",
        },
        "packages": sorted(packages, key=lambda package: str(package["SPDXID"])),
        "files": sorted(file_entries, key=lambda item: str(item["SPDXID"])),
        "relationships": sorted(
            unique_relationships.values(),
            key=lambda item: (
                item["spdxElementId"],
                item["relationshipType"],
                item["relatedSpdxElement"],
            ),
        ),
        "annotations": annotations,
    }
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_bytes(canonical_json(document))


def dashboard_inventory(
    source_root: Path,
    archive: Path,
    tag: str,
    source_sha: str,
    source_epoch: int,
    output: Path,
) -> None:
    version = tag.removeprefix("v")
    with tarfile.open(archive, "r:gz") as packaged:
        members = packaged.getmembers()
        paths = {member.name for member in members}
        if len(paths) != len(members):
            raise ValueError("dashboard npm package contains duplicate members")
        for member in members:
            path = PurePosixPath(member.name)
            if (
                not member.isfile()
                or not member.name.startswith("package/")
                or path.as_posix() != member.name
                or ".." in path.parts
                or "\\" in member.name
            ):
                raise ValueError(f"unexpected dashboard npm package member: {member.name}")
        metadata = json.load(packaged.extractfile("package/package.json"))
        if metadata.get("name") != DASHBOARD_PACKAGE or metadata.get("version") != version:
            raise ValueError("dashboard npm package does not match the release identity")
        dashboard = metadata.get("tracedecayDashboard", {})
        bundle_digest = dashboard.get("bundleSha256", "")
        if (
            type(dashboard.get("formatVersion")) is not int
            or dashboard["formatVersion"] != 1
            or not isinstance(bundle_digest, str)
            or not re.fullmatch(r"[0-9a-f]{64}", bundle_digest)
        ):
            raise ValueError("dashboard npm package has invalid bundle metadata")
        manifest_path = "package/app-dist/asset-manifest.json"
        manifest = json.load(packaged.extractfile(manifest_path))
        expected_paths = {
            "package/package.json",
            "package/LICENSE",
            manifest_path,
            *(f"package/app-dist/{path}" for path in manifest["allFiles"]),
        }
        if expected_paths != paths:
            raise ValueError("dashboard npm package contains unexpected or missing files")

        file_entries = []
        for member in members:
            with packaged.extractfile(member) as payload:
                digest = hashlib.file_digest(payload, "sha256").hexdigest()
            filename = member.name.removeprefix("package/")
            license_value = "MIT" if filename in {"LICENSE", "package.json"} else "NOASSERTION"
            file_entries.append({
                "fileName": filename,
                "SPDXID": "SPDXRef-Asset-" + hashlib.sha256(filename.encode()).hexdigest()[:20],
                "checksums": [{"algorithm": "SHA256", "checksumValue": digest}],
                "licenseConcluded": "NOASSERTION",
                "licenseInfoInFiles": [license_value],
                "copyrightText": "NOASSERTION",
            })

    digest = sha256(archive)
    package = spdx_package({
        "name": DASHBOARD_PACKAGE,
        "version": version,
        "purl": f"pkg:npm/%40tracedecay/dashboard@{quote(version, safe='')}",
        "license": metadata.get("license"),
        "checksum": digest,
        "sourceInfo": f"{archive.name}; dashboard bundle SHA256 {bundle_digest}",
    })
    components = [spdx_package(item) for item in npm_components(source_root)]
    relationships = [
        {
            "spdxElementId": "SPDXRef-DOCUMENT",
            "relationshipType": "DESCRIBES",
            "relatedSpdxElement": package["SPDXID"],
        },
        *(
            {"spdxElementId": package["SPDXID"], "relationshipType": "CONTAINS", "relatedSpdxElement": file["SPDXID"]}
            for file in file_entries
        ),
        *(
            {"spdxElementId": package["SPDXID"], "relationshipType": "GENERATED_FROM", "relatedSpdxElement": component["SPDXID"]}
            for component in components
        ),
    ]
    write_inventory(
        output, f"TraceDecay {tag} dashboard npm component inventory", source_sha,
        source_epoch, DASHBOARD_TARGET, [digest], [package, *components], file_entries, relationships,
    )


def verify_inventory(inventory: Path, archive: Path, mcpb: Path) -> None:
    document = json.loads(inventory.read_text(encoding="utf-8"))
    by_id = {package["SPDXID"]: package for package in document.get("packages", [])}
    expected = {
        "SPDXRef-Archive": archive,
        "SPDXRef-MCPB": mcpb,
    }
    for identifier, path in expected.items():
        package = by_id.get(identifier)
        if package is None or package.get("name") != path.name:
            raise ValueError(f"inventory does not identify the expected artifact: {path.name}")
        checksums = {
            checksum.get("algorithm"): checksum.get("checksumValue")
            for checksum in package.get("checksums", [])
        }
        if checksums.get("SHA256") != sha256(path):
            raise ValueError(f"inventory digest does not match the final artifact: {path.name}")
    members = release_members(archive, mcpb)
    package = by_id.get("SPDXRef-Standalone-Package", {})
    if package.get("packageVerificationCode", {}).get("packageVerificationCodeValue") != verification_code(members):
        raise ValueError("inventory does not describe the packaged standalone members")
    recorded = {
        item["fileName"]: {checksum["algorithm"]: checksum["checksumValue"] for checksum in item["checksums"]}.get("SHA256")
        for item in document.get("files", [])
        if item["SPDXID"].startswith("SPDXRef-Member-")
    }
    actual = {member.path: hashlib.sha256(member.data).hexdigest() for member in members}
    if recorded != actual:
        raise ValueError("inventory member digests do not match the packaged standalone members")


def main() -> None:
    parser = argparse.ArgumentParser()
    commands = parser.add_subparsers(dest="command", required=True)
    scope = commands.add_parser("scope")
    scope.add_argument("--source-root", type=Path, default=Path("."))
    scope.add_argument("--platform", required=True)
    scope.add_argument("--source-sha", required=True)
    scope.add_argument("--output", type=Path, required=True)
    scope.add_argument("--reuse", type=Path, help="scope of an earlier release built from the same engine inputs")
    document = commands.add_parser("document")
    document.add_argument("--source-root", type=Path, default=Path("."))
    document.add_argument("--scope", type=Path, required=True)
    document.add_argument("--archive", type=Path, required=True)
    document.add_argument("--mcpb", type=Path, required=True)
    document.add_argument("--tag", required=True)
    document.add_argument("--source-sha", required=True)
    document.add_argument("--source-epoch", type=int, required=True)
    document.add_argument("--repository", required=True)
    document.add_argument("--output", type=Path, required=True)
    dashboard = commands.add_parser("dashboard")
    dashboard.add_argument("--source-root", type=Path, default=Path("."))
    dashboard.add_argument("--archive", type=Path, required=True)
    dashboard.add_argument("--tag", required=True)
    dashboard.add_argument("--source-sha", required=True)
    dashboard.add_argument("--source-epoch", type=int, required=True)
    dashboard.add_argument("--output", type=Path, required=True)
    verify = commands.add_parser("verify")
    verify.add_argument("--inventory", type=Path, required=True)
    verify.add_argument("--archive", type=Path, required=True)
    verify.add_argument("--mcpb", type=Path, required=True)
    args = parser.parse_args()
    if args.command == "scope" and args.reuse:
        reuse_scope(args.reuse, args.output, args.platform, args.source_sha)
    elif args.command == "scope":
        scope_inventory(args.source_root, args.output, args.platform, args.source_sha)
    elif args.command == "document":
        release_inventory(
            args.source_root,
            args.scope,
            args.archive,
            args.mcpb,
            args.tag,
            args.source_sha,
            args.source_epoch,
            args.repository,
            args.output,
        )
    elif args.command == "dashboard":
        dashboard_inventory(
            args.source_root, args.archive, args.tag, args.source_sha,
            args.source_epoch, args.output,
        )
    else:
        verify_inventory(args.inventory, args.archive, args.mcpb)


if __name__ == "__main__":
    main()
