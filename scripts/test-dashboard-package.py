#!/usr/bin/env python3
"""Verify deterministic packing and an offline install of the dashboard tarball."""

import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
from tempfile import TemporaryDirectory


PACKAGE_NAME = "@tracedecay/dashboard"
ARCHIVE_NAME = "tracedecay-dashboard.tgz"
ASSET_MANIFEST = "asset-manifest.json"
DEPENDENCY_FIELDS = {
    "dependencies",
    "devDependencies",
    "optionalDependencies",
    "peerDependencies",
    "peerDependenciesMeta",
    "bundleDependencies",
    "bundledDependencies",
}


def require(condition: bool, detail: str) -> None:
    if not condition:
        raise ValueError(detail)


def validate_bundle(checker: Path, bundle: Path) -> str:
    return subprocess.check_output(
        [sys.executable, str(checker), str(bundle), "--print-digest"], text=True
    ).strip()


def check_sandbox_inputs(
    packer: Path, checkout: Path, source: Path, assets: set[str], reference: Path
) -> None:
    # The local Bazel sandbox links every file to its declared path. A plain
    # checkout or a link to a different tree must still be refused.
    staging = reference.parent
    tree = staging / "sandbox"
    for name in assets:
        entry = tree / name
        entry.parent.mkdir(parents=True, exist_ok=True)
        entry.symlink_to(source / name)
    output = staging / "sandbox-output"
    command = [sys.executable, str(packer), str(checkout), str(tree), str(output)]
    direct = subprocess.run(command, capture_output=True)
    require(
        direct.returncode != 0
        and b"Unsupported dashboard bundle entry" in direct.stderr,
        "Ordinary packing accepted a linked bundle",
    )
    command.append("--bazel-tree")
    subprocess.run(command, check=True, stdout=subprocess.DEVNULL)
    require(
        (output / ARCHIVE_NAME).read_bytes() == reference.read_bytes(),
        "The sandbox changed the dashboard archive",
    )

    # Identical bytes must not make a redirected input acceptable.
    index = tree / "index.html"
    other = staging / "index.html"
    shutil.copyfile(index, other)
    index.unlink()
    index.symlink_to(other)
    redirected = subprocess.run(command, capture_output=True)
    require(
        redirected.returncode != 0
        and b"Invalid Bazel dashboard input index.html" in redirected.stderr,
        "Sandbox packing accepted a redirected input",
    )


def check_archive(
    archive: Path, files: dict[str, Path], version: str, digest: str
) -> bytes:
    expected_members = {f"package/{name}" for name in files} | {"package/package.json"}
    with tarfile.open(archive, "r:gz") as tar:
        members = tar.getmembers()
        require(
            all(entry.isfile() for entry in members),
            "Tarball contains a non-regular entry",
        )
        require(
            {entry.name for entry in members} == expected_members
            and len(members) == len(expected_members),
            "Tarball inventory differs from the dashboard package inputs",
        )
        for name, source in files.items():
            with tar.extractfile(f"package/{name}") as contents:
                require(
                    contents.read() == source.read_bytes(),
                    f"Tarball bytes differ for {name}",
                )
        with tar.extractfile("package/package.json") as contents:
            package_json = contents.read()

    metadata = json.loads(package_json)
    require(metadata["name"] == PACKAGE_NAME, "Unexpected npm package name")
    require(
        metadata["version"] == version,
        "npm package release version differs from version.txt",
    )
    contract = metadata["tracedecayDashboard"]
    require(
        type(contract["formatVersion"]) is int and contract["formatVersion"] == 1,
        "Unexpected dashboard package format version",
    )
    require(contract["bundleSha256"] == digest, "Wrong dashboard bundle digest")
    require(
        not DEPENDENCY_FIELDS.intersection(metadata),
        "Dashboard declares npm dependencies",
    )
    require("scripts" not in metadata, "Dashboard declares lifecycle scripts")
    return package_json


def install_offline(archive: Path, consumer: Path, version: str) -> Path:
    consumer.mkdir()
    (consumer / "package.json").write_text(
        '{"name":"dashboard-consumer","private":true}\n', encoding="utf-8"
    )
    # Install a relocated copy using a fresh cache and empty configuration.
    shutil.copyfile(archive, consumer / "dashboard.tgz")
    user_config = consumer / "user.npmrc"
    global_config = consumer / "global.npmrc"
    user_config.touch()
    global_config.touch()
    env = {
        key: value
        for key, value in os.environ.items()
        if not key.lower().startswith("npm_config_")
    }
    env.pop("NODE_PATH", None)
    env.pop("NODE_OPTIONS", None)
    subprocess.run(
        [
            "npm",
            "install",
            "--offline",
            "--ignore-scripts",
            "--omit=dev",
            "--no-audit",
            "--no-fund",
            "--no-update-notifier",
            "--package-lock",
            "--no-global",
            "--cache",
            str(consumer / "empty-npm-cache"),
            "--userconfig",
            str(user_config),
            "--globalconfig",
            str(global_config),
            "./dashboard.tgz",
        ],
        cwd=consumer,
        env=env,
        check=True,
    )
    lock = json.loads((consumer / "package-lock.json").read_bytes())
    installed_key = f"node_modules/{PACKAGE_NAME}"
    require(
        set(lock["packages"]) == {"", installed_key}, "npm installed other packages"
    )
    require(
        lock["packages"][installed_key]["version"] == version,
        "npm installed a different version",
    )

    paths = subprocess.check_output(
        [
            "node",
            "--input-type=module",
            "-e",
            "import { fileURLToPath } from 'node:url'; "
            "console.log(JSON.stringify(process.argv.slice(1).map(specifier => "
            "fileURLToPath(import.meta.resolve(specifier)))));",
            f"{PACKAGE_NAME}/package.json",
            f"{PACKAGE_NAME}/{ASSET_MANIFEST}",
        ],
        cwd=consumer,
        env=env,
        text=True,
    )
    metadata, manifest = map(Path, json.loads(paths))
    package = consumer / installed_key
    require(
        metadata == package / "package.json",
        "Node resolved package.json outside the install",
    )
    require(
        manifest == package / "app-dist" / ASSET_MANIFEST,
        "Node resolved the wrong manifest",
    )
    return package


def verify_package(
    checkout: Path, source: Path, workspace: Path, archive: Path, scratch: Path | None
) -> None:
    version = (checkout / "version.txt").read_text(encoding="utf-8").strip()
    checker = checkout / "scripts" / "check-dashboard-bundle.py"
    packer = checkout / "scripts" / "package-dashboard.py"
    digest = validate_bundle(checker, source)
    manifest = json.loads((source / ASSET_MANIFEST).read_bytes())
    assets = {ASSET_MANIFEST, *manifest["allFiles"]}
    actual = {
        p.relative_to(source).as_posix() for p in source.rglob("*") if p.is_file()
    }
    require(
        assets == actual,
        "The production bundle inventory differs from the asset manifest",
    )
    fonts = checkout / "dashboard" / "node_modules"
    files = {f"app-dist/{name}": source / name for name in assets}
    files.update(
        {
            "LICENSE": checkout / "LICENSE",
            "licenses/archivo.txt": fonts / "@fontsource-variable/archivo/LICENSE",
            "licenses/ibm-plex-sans.txt": fonts
            / "@fontsource-variable/ibm-plex-sans/LICENSE",
            "licenses/ibm-plex-mono.txt": fonts / "@fontsource/ibm-plex-mono/LICENSE",
        }
    )
    metadata = check_archive(archive, files, version, digest)

    with TemporaryDirectory(prefix="dashboard-package-test-", dir=scratch) as temporary:
        staging = Path(temporary).resolve()
        first, second = staging / "first", staging / "second"
        for output in (first, second):
            subprocess.run(
                [sys.executable, str(packer), str(checkout), str(source), str(output)],
                check=True,
                stdout=subprocess.DEVNULL,
            )
        require(
            (first / ARCHIVE_NAME).read_bytes() == (second / ARCHIVE_NAME).read_bytes(),
            "Packing is not deterministic",
        )
        if os.name == "posix":
            check_sandbox_inputs(packer, checkout, source, assets, first / ARCHIVE_NAME)
        package = install_offline(archive, staging / "consumer", version)
        workspace_files = {
            p.relative_to(workspace) for p in workspace.rglob("*") if p.is_file()
        }
        require(
            workspace_files == {Path(name) for name in files} | {Path("package.json")},
            "Unexpected workspace package inventory",
        )
        for name in workspace_files:
            require(
                (workspace / name).read_bytes() == (package / name).read_bytes(),
                f"Workspace package and npm installation differ for {name}",
            )
        installed = {
            p.relative_to(package).as_posix() for p in package.rglob("*") if p.is_file()
        }
        require(
            installed == set(files) | {"package.json"},
            "Installed file inventory differs",
        )
        require(
            (package / "package.json").read_bytes() == metadata,
            "Installed metadata differs",
        )
        for name, origin in files.items():
            require(
                (package / name).read_bytes() == origin.read_bytes(),
                f"Installed bytes differ for {name}",
            )
        require(
            validate_bundle(checker, package / "app-dist") == digest,
            "Installed digest differs",
        )

    print(
        f"Verified {PACKAGE_NAME}@{version} ({len(files) + 1} files, bundle SHA-256 {digest})"
    )


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("checkout", type=Path, help="TraceDecay source root")
    parser.add_argument(
        "app_dist", type=Path, help="completed production dashboard output"
    )
    parser.add_argument(
        "workspace_package", type=Path, help="unpacked Bazel dashboard package"
    )
    parser.add_argument("archive", type=Path, help="npm tarball to test")
    parser.add_argument(
        "scratch", type=Path, nargs="?", help="directory for temporary files"
    )
    args = parser.parse_args()
    verify_package(
        args.checkout.resolve(),
        args.app_dist.resolve(),
        args.workspace_package.resolve(),
        args.archive.resolve(),
        args.scratch,
    )


if __name__ == "__main__":
    main()
