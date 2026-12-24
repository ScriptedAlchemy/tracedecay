"""Read the standalone npm package and the release artifacts built from it.

Every release target packs one `@tracedecay/standalone` npm tarball. The
platform archive and the MCPB carry its members byte for byte, so each reader
here returns the same member list for a valid artifact.
"""

from __future__ import annotations

import hashlib
import io
import json
import os
import shutil
import subprocess
import tarfile
import tempfile
import zipfile
from dataclasses import dataclass
from pathlib import Path, PurePosixPath

PACKAGE_NAME = "@tracedecay/standalone"
PACKAGE_ROOT = "package"
MCPB_ROOT = "server"
ENTRY = "plugin/t3/standalone.mjs"
ADDON = "bazel-bin/crates/tracedecay-engine-node/tracedecay_engine_node.node"
MCP_TOOLS = (
    "tracedecay_code_source",
    "tracedecay_file_impact",
    "tracedecay_project_code",
    "tracedecay_survey",
)


@dataclass(frozen=True)
class Member:
    path: str
    data: bytes
    mode: int


def fail(message: str) -> None:
    raise ValueError(f"standalone release: {message}")


def _relative(name: str, root: str) -> str:
    path = PurePosixPath(name.removeprefix("./"))
    if (
        "\\" in name
        or path.is_absolute()
        or len(path.parts) < 2
        or path.parts[0] != root
        or any(part in {"", ".", ".."} for part in path.parts)
    ):
        fail(f"unexpected member {name!r}")
    return PurePosixPath(*path.parts[1:]).as_posix()


def _collect(entries: list[tuple[str, bytes, int]], root: str) -> list[Member]:
    members: dict[str, Member] = {}
    for name, data, mode in entries:
        path = _relative(name, root)
        if path in members:
            fail(f"duplicate member {name!r}")
        members[path] = Member(path, data, 0o755 if mode & 0o111 else 0o644)
    if not members:
        fail("artifact has no package members")
    return [members[path] for path in sorted(members)]


def _tar_members(source: Path | bytes) -> list[Member]:
    entries = []
    stream = io.BytesIO(source) if isinstance(source, bytes) else None
    with tarfile.open(fileobj=stream, name=None if stream else source, mode="r:gz") as archive:
        for entry in archive.getmembers():
            if entry.isdir():
                continue
            if not entry.isfile():
                fail(f"member {entry.name!r} is not a regular file")
            payload = archive.extractfile(entry)
            assert payload is not None
            entries.append((entry.name, payload.read(), entry.mode))
    return _collect(entries, PACKAGE_ROOT)


def _zip_entries(archive: zipfile.ZipFile) -> list[tuple[str, bytes, int]]:
    entries = []
    for entry in archive.infolist():
        if entry.is_dir():
            continue
        mode = entry.external_attr >> 16
        if mode and (mode & 0o170000) not in (0, 0o100000):
            fail(f"member {entry.filename!r} is not a regular file")
        entries.append((entry.filename, archive.read(entry), mode))
    return entries


def package_members(tarball: Path) -> list[Member]:
    """Members of the npm tarball produced by `npm pack`."""
    return _tar_members(tarball)


def archive_members(archive: Path) -> list[Member]:
    """Members of a platform release archive (.tar.gz or .zip)."""
    if archive.name.endswith(".zip"):
        with zipfile.ZipFile(archive) as packaged:
            return _collect(_zip_entries(packaged), PACKAGE_ROOT)
    return _tar_members(archive)


def mcpb_contents(bundle: Path) -> tuple[bytes, list[Member]]:
    """The MCPB manifest and its server members."""
    with zipfile.ZipFile(bundle) as packaged:
        entries = _zip_entries(packaged)
    manifests = [data for name, data, _ in entries if name == "manifest.json"]
    if len(manifests) != 1:
        fail(f"{bundle.name} must contain one manifest.json")
    server = [entry for entry in entries if entry[0] != "manifest.json"]
    return manifests[0], _collect(server, MCPB_ROOT)


def describe(members: list[Member], version: str) -> dict[str, object]:
    """Check the package identity and its addon digest; return package.json."""
    by_path = {member.path: member for member in members}
    if "package.json" not in by_path:
        fail("package.json is missing")
    manifest = json.loads(by_path["package.json"].data)
    if manifest.get("name") != PACKAGE_NAME or manifest.get("version") != version:
        fail(
            f"package is {manifest.get('name')}@{manifest.get('version')}, "
            f"expected {PACKAGE_NAME}@{version}"
        )
    if manifest.get("bin") != {"tracedecay": ENTRY} or by_path.get(ENTRY) is None:
        fail(f"package does not expose tracedecay as {ENTRY}")
    if by_path[ENTRY].mode != 0o755:
        fail(f"{ENTRY} is not executable")
    record = manifest.get("tracedecayStandalone")
    addon = by_path.get(ADDON)
    if not isinstance(record, dict) or addon is None:
        fail("package does not record its engine addon")
    if hashlib.sha256(addon.data).hexdigest() != record.get("addonSha256"):
        fail("engine addon differs from the digest the package records")
    if not isinstance(record.get("bundledPackages"), list):
        fail("package does not record its bundled npm packages")
    return manifest


def same_members(left: list[Member], right: list[Member], what: str) -> None:
    if left != right:
        left_paths = {member.path for member in left}
        right_paths = {member.path for member in right}
        changed = sorted(
            member.path
            for member in left
            if member.path in right_paths and member not in right
        )
        details = sorted(left_paths ^ right_paths) + changed
        fail(f"{what} differ: {', '.join(details[:10])}")


def extract(members: list[Member], destination: Path) -> None:
    for member in members:
        path = destination / member.path
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(member.data)
        path.chmod(member.mode)


def mcp_handshake(command: list[str], version: str) -> None:
    """Initialize an MCP stdio server on a fresh Git checkout, list its tools
    and read a declaration through the engine worker and native addon."""
    node = shutil.which(command[0]) if command[0] == "node" else command[0]
    if node is None:
        fail("node is not on PATH")
    with tempfile.TemporaryDirectory(prefix="td-release-mcp-") as scratch:
        checkout = Path(scratch) / "checkout"
        checkout.mkdir()
        # The source read preserves line endings, including CRLF on Windows.
        declaration = "pub fn target() {}\n"
        (checkout / "lib.rs").write_bytes(declaration.encode("utf-8"))
        environment = {
            **os.environ,
            "GIT_CONFIG_GLOBAL": os.devnull,
            "GIT_CONFIG_NOSYSTEM": "1",
        }
        git = ["git", "-C", str(checkout), "-c", "user.name=Release", "-c", "user.email=release@example.invalid"]
        subprocess.run([*git, "init", "-q"], check=True, env=environment)
        subprocess.run([*git, "add", "lib.rs"], check=True, env=environment)
        subprocess.run([*git, "-c", "commit.gpgsign=false", "commit", "-qm", "fixture"], check=True, env=environment)
        resolved = [node, *(item.replace("${user_config.checkout}", str(checkout)) for item in command[1:])]
        messages = [
            {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
                "protocolVersion": "2025-11-25", "capabilities": {},
                "clientInfo": {"name": "release-check", "version": "1"},
            }},
            {"jsonrpc": "2.0", "method": "notifications/initialized"},
            {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
            {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {
                "name": "tracedecay_code_source",
                "arguments": {"symbol": {"name": "target", "filePath": "lib.rs"}},
            }},
        ]
        completed = subprocess.run(
            resolved,
            input="".join(json.dumps(message) + "\n" for message in messages),
            capture_output=True,
            text=True,
            timeout=120,
            env=environment,
            check=False,
        )
    if completed.returncode != 0:
        fail(f"MCP server exited {completed.returncode}: {completed.stderr.strip()}")
    replies = {reply.get("id"): reply for reply in map(json.loads, completed.stdout.splitlines())}
    if set(replies) != {1, 2, 3}:
        fail(f"MCP server replied to {sorted(map(str, replies))}, expected initialize, tools/list and tools/call")
    info = replies[1].get("result", {}).get("serverInfo")
    if info != {"name": "TraceDecay", "version": version}:
        fail(f"MCP server reports {info}, expected TraceDecay {version}")
    tools = sorted(tool["name"] for tool in replies[2].get("result", {}).get("tools", []))
    if tools != sorted(MCP_TOOLS):
        fail(f"MCP server lists {tools}, expected {sorted(MCP_TOOLS)}")
    source = replies[3].get("result", {})
    if source.get("isError") is not False or source.get("structuredContent", {}).get("text") != declaration:
        fail(f"MCP source read failed: {json.dumps(replies[3])[:400]}")
