"""Write a structurally valid standalone npm tarball for release packager tests."""

from __future__ import annotations

import hashlib
import importlib.util
import io
import json
import tarfile
from pathlib import Path

import release_package


def load_script(name: str):
    spec = importlib.util.spec_from_file_location(
        name.replace("-", "_").removesuffix(".py"), Path(__file__).with_name(name)
    )
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def package_files(version: str, addon: bytes = b"engine addon") -> dict[str, tuple[bytes, int]]:
    manifest = {
        "name": release_package.PACKAGE_NAME,
        "version": version,
        "license": "MIT",
        "bin": {"tracedecay": release_package.ENTRY},
        "dependencies": {"effect": "4.2.1"},
        "bundleDependencies": ["effect"],
        "tracedecayStandalone": {
            "addonSha256": hashlib.sha256(addon).hexdigest(),
            "bundledPackages": [{"name": "typescript", "version": "5.9.3", "license": "Apache-2.0"}],
        },
    }
    return {
        "package.json": (json.dumps(manifest).encode(), 0o644),
        release_package.ENTRY: (b"#!/usr/bin/env node\nconsole.log('cli');\n", 0o755),
        "plugin/t3/engine.mjs": (b"export {};\n", 0o644),
        release_package.ADDON: (addon, 0o644),
        "LICENSE": (b"MIT License\n", 0o644),
        "node_modules/effect/package.json": (
            json.dumps({"name": "effect", "version": "4.2.1", "license": "MIT"}).encode(), 0o644,
        ),
        "node_modules/effect/dist/index.js": (b"export {};\n", 0o644),
    }


def write_package(path: Path, version: str, files: dict[str, tuple[bytes, int]] | None = None) -> Path:
    with tarfile.open(path, "w:gz") as archive:
        for name, (data, mode) in (files or package_files(version)).items():
            entry = tarfile.TarInfo(f"package/{name}")
            entry.size = len(data)
            entry.mode = mode
            archive.addfile(entry, io.BytesIO(data))
    return path
