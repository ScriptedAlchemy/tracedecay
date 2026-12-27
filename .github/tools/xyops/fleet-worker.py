#!/usr/bin/env python3
"""The xyOps Shell Script for the fleetrun event."""

from __future__ import annotations

import base64
import contextlib
import fcntl
import hashlib
import json
import os
import platform
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import urllib.request
import zlib
from pathlib import Path

ROOT = Path.home() / ".cache" / "xyops-fleet"
WORKSPACES = ROOT / "workspaces"
MAX_WORKSPACES = 8
MAX_PER_REPO = 4
MAX_AGE = 7 * 86400
MIN_FREE = 5 * 2**30
MAX_PACK = 256 * 2**20
MAX_OBJECTS = 22000  # A SHA-256 inventory must fit in a 1 MiB log tail.
DEFAULT_NODE = "26.15.1"
BAZELISK = "1.31.0"
BAZELISK_DIGEST = {
    ("linux", "x64"): "37c6c243a5a0d2cb6a16a74012c108c47ae9eb5c0455251881e66e7f393a4ce1",
    ("linux", "arm64"): "202bd85dfd6b427187ffa0cf4892dbae7796ddd37a66f69c75519260492c4aaf",
    ("darwin", "x64"): "27d346ae674aed387a9b6b8f3b6ebd2aca43af9cf0f751b9544def0c95aeda67",
    ("darwin", "arm64"): "c3e737c6728970d967a9b0a06d1314fe1b829224f13ffc2360b9b97dae8db0d8",
}
BASE_PATH = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
VERSION = r"\d+\.\d+\.\d+(?:-[\w.-]+)?"


class WorkerError(Exception):
    pass


class Stopped(Exception):
    pass


def stop(_signum, _frame):
    raise Stopped()


def run(args, env, *, cwd=None, stdin=None, capture=False, nonce=None):
    with subprocess.Popen(args, env=env, cwd=cwd, stdin=stdin or subprocess.DEVNULL,
                          stdout=subprocess.PIPE if capture or nonce else None,
                          stderr=subprocess.STDOUT if nonce else None,
                          start_new_session=True) as process:
        try:
            if nonce:
                relay(process.stdout, nonce)
                process.wait()
                output = None
            else:
                output, _ = process.communicate()
        except BaseException:
            # Descendants in this group also receive the stop, even when the
            # process that launched them has already exited.
            with contextlib.suppress(ProcessLookupError):
                os.killpg(process.pid, signal.SIGKILL)
            process.wait()
            raise
        return process.returncode, output


def relay(stream, nonce):
    prefix = f"fleet-output {nonce} ".encode()
    marker = f"fleet-ready {nonce} ".encode()
    for block in iter(lambda: stream.read1(8192), b""):
        *lines, partial = block.split(b"\n")
        for line in lines:
            text = line.strip()
            # xyOps interprets JSON and bare percentages as plugin instructions.
            if (text.startswith(b"{") or re.fullmatch(rb"\d+%", text)
                    or not re.fullmatch(rb"[\x20-\x7e\t]*", line)
                    or line.startswith((prefix, marker))):
                line = prefix + base64.b64encode(line + b"\n")
            sys.stdout.buffer.write(line + b"\n")
        if partial:
            sys.stdout.buffer.write(prefix + base64.b64encode(partial) + b"\n")
        sys.stdout.buffer.flush()


def checked(args, env, **kwargs):
    code, output = run(args, env, **kwargs)
    if code:
        raise WorkerError(f"{args[0]} failed with exit code {code}")
    return output


def git(src, env, *args, **kwargs):
    return checked(["git", "-C", str(src), *args], env, **kwargs)


@contextlib.contextmanager
def lock(path, blocking=True):
    with path.open("a") as file:
        try:
            fcntl.flock(file, fcntl.LOCK_EX | (0 if blocking else fcntl.LOCK_NB))
        except BlockingIOError:
            yield False
        else:
            yield True


@contextlib.contextmanager
def workspace(repo):
    WORKSPACES.mkdir(parents=True, exist_ok=True)
    with contextlib.ExitStack() as lease:
        with lock(ROOT / "workspace.lock"):
            slots = sorted(WORKSPACES.iterdir(), key=lambda p: p.stat().st_mtime, reverse=True)
            chosen = None
            for slot in slots:
                if not slot.name.startswith(repo + "-"):
                    continue
                attempt = lock(slot / "lock", blocking=False)
                if attempt.__enter__():
                    lease.callback(attempt.__exit__, None, None, None)
                    chosen = slot
                    break
                attempt.__exit__(None, None, None)
            for slot in reversed(slots):
                if slot == chosen:
                    continue
                expired = time.time() - slot.stat().st_mtime > MAX_AGE
                full = chosen is None and len(slots) >= MAX_WORKSPACES
                low_space = shutil.disk_usage(WORKSPACES).free < MIN_FREE
                if expired or full or low_space:
                    with lock(slot / "lock", blocking=False) as idle:
                        if idle:
                            shutil.rmtree(slot)
                            slots.remove(slot)
            if shutil.disk_usage(WORKSPACES).free < MIN_FREE:
                raise WorkerError("worker has less than 5 GiB free")
            if chosen is None:
                if len(slots) >= MAX_WORKSPACES:
                    raise WorkerError("all fleet workspaces are in use")
                for number in range(MAX_PER_REPO):
                    slot = WORKSPACES / f"{repo}-{number}"
                    if not slot.exists():
                        slot.mkdir(mode=0o700)
                        lease.enter_context(lock(slot / "lock"))
                        chosen = slot
                        break
                if chosen is None:
                    raise WorkerError("all workspaces for this repository are in use")
            os.utime(chosen)
        try:
            yield chosen
        finally:
            os.utime(chosen)


def download(url, dest, *, maximum=None):
    with urllib.request.urlopen(url, timeout=30) as response, dest.open("wb") as file:
        count = 0
        for block in iter(lambda: response.read(1024 * 1024), b""):
            count += len(block)
            if maximum is not None and count > maximum:
                raise WorkerError("download exceeded the pack size limit")
            file.write(block)


def digest(file, algorithm):
    checksum = hashlib.new(algorithm)
    with file.open("rb") as source:
        for block in iter(lambda: source.read(1024 * 1024), b""):
            checksum.update(block)
    return checksum


def toolchain(src, cwd, env, system, arch):
    manifests = [folder / "package.json" for folder in [cwd, *cwd.parents] if folder == src or src in folder.parents]
    packages = [json.loads(path.read_text()) for path in manifests if path.is_file()]
    node = None
    for folder in [cwd, *cwd.parents]:
        if folder != src and src not in folder.parents:
            break
        for name in (".node-version", ".nvmrc"):
            file = folder / name
            if file.is_file():
                value = file.read_text().strip().removeprefix("v")
                if re.fullmatch(VERSION, value):
                    node = value
                    break
        if node:
            break
    if not node:
        node = next((p["engines"]["node"].removeprefix("v") for p in packages
                     if re.fullmatch("v?" + VERSION, p.get("engines", {}).get("node", ""))),
                    DEFAULT_NODE)
    manager = next((p["packageManager"] for p in packages if "packageManager" in p), "")
    pnpm = re.fullmatch(r"pnpm@(" + VERSION + r")(?:\+sha512\.([0-9a-f]{128}))?", manager)
    if manager.startswith("pnpm@") and not pnpm:
        raise WorkerError(f"unsupported pnpm pin {manager!r}")

    tools = ROOT / "tools"
    tools.mkdir(exist_ok=True)
    with lock(tools / "install.lock"), tempfile.TemporaryDirectory(dir=tools) as stage:
        stage = Path(stage)
        node_dir = tools / f"node-{node}"
        if not (node_dir / "bin" / "node").is_file():
            print(f"fleet worker: installing Node {node}", flush=True)
            artifact = f"node-v{node}-{system}-{arch}.tar.gz"
            source = f"https://nodejs.org/dist/v{node}"
            archive = stage / artifact
            sums = stage / "SHASUMS256.txt"
            download(f"{source}/{artifact}", archive)
            download(f"{source}/SHASUMS256.txt", sums)
            if f"{digest(archive, 'sha256').hexdigest()}  {artifact}" not in sums.read_text().splitlines():
                raise WorkerError("Node checksum mismatch")
            checked(["tar", "-xzf", str(archive), "-C", str(stage)], env)
            (stage / f"node-v{node}-{system}-{arch}").rename(node_dir)
        env["PATH"] = f"{node_dir / 'bin'}:{env['PATH']}"

        if pnpm:
            version, expected = pnpm.groups()
            pnpm_dir = tools / f"pnpm-{version}-{expected or 'registry'}"
            if not (pnpm_dir / "node_modules" / ".bin" / "pnpm").is_file():
                print(f"fleet worker: installing pnpm {version}", flush=True)
                with urllib.request.urlopen(f"https://registry.npmjs.org/pnpm/{version}", timeout=30) as response:
                    dist = json.load(response)["dist"]
                archive = stage / "pnpm.tgz"
                download(f"https://registry.npmjs.org/pnpm/-/pnpm-{version}.tgz", archive)
                checksum = digest(archive, "sha512")
                integrity = "sha512-" + base64.b64encode(checksum.digest()).decode()
                if integrity != dist["integrity"] or (expected and checksum.hexdigest() != expected):
                    raise WorkerError("pnpm checksum mismatch")
                install = stage / "pnpm"
                checked(["npm", "install", "--prefix", str(install), "--ignore-scripts",
                         "--no-audit", "--no-fund", "--registry=https://registry.npmjs.org",
                         str(archive)], {k: v for k, v in env.items() if k != "npm_config_store_dir"})
                install.rename(pnpm_dir)
            env["PATH"] = f"{pnpm_dir / 'node_modules' / '.bin'}:{env['PATH']}"

        bazel_dir = tools / f"bazelisk-{BAZELISK}"
        bazel_dir.mkdir(exist_ok=True)
        bazel = bazel_dir / "bazel"
        if not bazel.is_file():
            print(f"fleet worker: installing Bazelisk {BAZELISK}", flush=True)
            name = f"bazelisk-{system}-{'amd64' if arch == 'x64' else arch}"
            executable = stage / "bazel"
            download(f"https://github.com/bazelbuild/bazelisk/releases/download/v{BAZELISK}/{name}", executable)
            if digest(executable, "sha256").hexdigest() != BAZELISK_DIGEST[(system, arch)]:
                raise WorkerError("Bazelisk checksum mismatch")
            executable.chmod(0o755)
            executable.rename(bazel)
        bazelisk = bazel_dir / "bazelisk"
        if not bazelisk.exists():
            bazelisk.symlink_to("bazel")
        env["PATH"] = f"{bazel_dir}:{env['PATH']}"


def load_manifest():
    system = platform.system().lower()
    host = platform.node().lower().split(".", 1)[0]
    if system != "linux" and (system != "darwin" or host != "zacks-m1-pro-4"):
        raise WorkerError("this host is unavailable for fleet")
    manifest = json.loads(base64.b64decode(os.environ["data_fleet"], validate=True))
    fmt = manifest["format"]
    width = {"sha1": 40, "sha256": 64}.get(fmt)
    if not width or not all(len(manifest[key]) == width and re.fullmatch(r"[0-9a-f]+", manifest[key])
                            for key in ("head", "base", "tree", "index")):
        raise WorkerError("invalid Git object ID")
    if not re.fullmatch(r"[0-9a-f]{64}", manifest["repo"]):
        raise WorkerError("invalid repository identity")
    nonce = manifest["nonce"]
    if not re.fullmatch(r"[0-9a-f]{32}", nonce) or not re.fullmatch(
        rf"/files/user/[\w.-]+/fleet-{nonce}\.pack", manifest["upload"]
    ):
        raise WorkerError("invalid upload location")
    argv = manifest["argv"]
    if not isinstance(argv, list) or not argv or not all(isinstance(arg, str) and "\0" not in arg for arg in argv):
        raise WorkerError("invalid command arguments")
    arch = {"x86_64": "x64", "aarch64": "arm64", "arm64": "arm64"}.get(platform.machine())
    if (system, arch) not in BAZELISK_DIGEST:
        raise WorkerError("worker architecture is unavailable")
    return manifest, system, arch


def receive_pack(manifest, src, env, job_dir):
    objects = git(src, env, "cat-file", "--batch-all-objects", "--batch-check=%(objectname)",
                  capture=True).splitlines()
    cache = b"".join(bytes.fromhex(oid.decode()) for oid in objects[:MAX_OBJECTS])
    inventory = base64.b64encode(zlib.compress(cache)).decode()
    print(f"fleet-ready {manifest['nonce']} {inventory}", flush=True)
    url = os.environ["JOB_BASE_URL"].rstrip("/") + manifest["upload"]
    pack = job_dir / "fleet.pack"
    deadline = time.monotonic() + 240
    while time.monotonic() < deadline:
        download(url, pack, maximum=MAX_PACK)
        with pack.open("rb", buffering=0) as data:
            if data.read(4) == b"PACK":
                data.seek(0)
                git(src, env, "index-pack", "--stdin", stdin=data, capture=True)
                return
        time.sleep(0.5)
    raise WorkerError("the client did not upload its Git pack within four minutes")


def execute():
    manifest, system, arch = load_manifest()
    os.umask(0o077)
    job_dir = Path.cwd()
    with workspace(manifest["repo"]) as slot:
        src = slot / "src"
        home = slot / "home"
        home.mkdir(exist_ok=True)
        env = {
            "HOME": str(home), "PATH": BASE_PATH, "CI": "true",
            "TMPDIR": str(job_dir), "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": os.devnull, "GIT_TERMINAL_PROMPT": "0",
            "BAZELISK_HOME": str(home / "bazelisk"),
            "npm_config_store_dir": str(home / "pnpm-store"),
            "PYTHONUNBUFFERED": "1",
        }
        if not (src / ".git").is_dir():
            checked(["git", "init", "-q", "--object-format=" + manifest["format"], str(src)], env)
            git(src, env, "config", "core.hooksPath", os.devnull)
            git(src, env, "config", "gc.auto", "0")
        receive_pack(manifest, src, env, job_dir)
        head = src / ".git" / "HEAD"
        if not head.read_text().startswith("ref:"):
            git(src, env, "reset", "-q", "--hard")
        git(src, env, "clean", "-ffdq")
        (src / ".git" / "shallow").write_text(manifest["head"] + "\n")
        git(src, env, "update-ref", "--no-deref", "HEAD", manifest["head"])
        git(src, env, "read-tree", "--reset", "-u", manifest["tree"])
        git(src, env, "read-tree", manifest["index"])
        cwd = (src / manifest["cwd"]).resolve()
        if (cwd != src and src not in cwd.parents) or not cwd.is_dir():
            raise WorkerError("working directory is outside the snapshot or missing")
        toolchain(src, cwd, env, system, arch)
        try:
            code, _ = run(manifest["argv"], env, cwd=cwd, nonce=manifest["nonce"])
        except FileNotFoundError:
            print(f"fleet worker: command not found: {manifest['argv'][0]}", file=sys.stderr)
            return 127
        except PermissionError:
            print(f"fleet worker: command is not executable: {manifest['argv'][0]}", file=sys.stderr)
            return 126
        return code if code >= 0 else 128 - code


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    try:
        sys.exit(execute())
    except Stopped:
        sys.exit(130)
    except (WorkerError, OSError, ValueError, KeyError) as error:
        print(f"fleet worker: {error}", file=sys.stderr, flush=True)
        sys.exit(1)
