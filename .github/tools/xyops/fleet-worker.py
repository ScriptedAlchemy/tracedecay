#!/usr/bin/env python3
"""The xyOps Shell Script for the fleetrun event."""

from __future__ import annotations

import base64
import contextlib
import fcntl
import getpass
import hashlib
import json
import os
import platform
import pwd
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
from pathlib import Path

ROOT = Path.home() / ".cache" / "xyops-fleet"
WORKSPACES = ROOT / "workspaces"
WORKSPACE_CACHE_SIZE = 2 if sys.platform == "darwin" else 12  # One can take 13 GB, and the Macs are small.
MAX_AGE = 7 * 86400
MIN_FREE = 20 * 2**30
# Evict well before MIN_FREE. xyOps sends no job to a Mac below that, so no job could clean it up.
TRIM_BELOW = 80 * 2**30
MAX_PACK = 256 * 2**20
MAX_KNOWN = 15000  # The list of known objects must fit in a 1 MiB log tail.
KEPT_SNAPSHOTS = 20
NO_BROWSER = "k3xjyyyx7h"
MACBOOK_IP = "100.92.175.123"
# On a Mac with this account, jobs run as it and cannot read the owner's keys and logins.
JOB_ACCOUNT = "xyops-ci"
SWITCH_ACCOUNT = "/usr/local/libexec/xyops-mac-fleet"
ADMIT = "/usr/local/bin/ci-admit"  # ci-admit.py, on ubuntu-main only
SETUP_FILE = ".fleet-setup"
JS_SETUPS = {
    "pnpm-lock.yaml": "pnpm install --frozen-lockfile",
    "package-lock.json": "npm ci",
    "npm-shrinkwrap.json": "npm ci",
    "yarn.lock": "if grep -q ^__metadata: yarn.lock; then yarn install --immutable; "
                 "else yarn install --frozen-lockfile; fi",
    "bun.lock": "bun install --frozen-lockfile",
    "bun.lockb": "bun install --frozen-lockfile",
}
SETUP_INPUTS = re.compile(
    rb"(^|/)(package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.pnpmfile\.\w+|\.npmrc|"
    rb"package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|\.yarnrc(\.yml)?|bun\.lockb?|bunfig\.toml|"
    rb"pyproject\.toml|uv\.lock|uv\.toml|\.python-version|Cargo\.lock|rust-toolchain(\.toml)?|"
    rb"\.node-version|\.nvmrc|\.fleet-setup)$|(^|/)(patches|\.yarn)/")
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
    marker = f"fleet-ready {nonce}".encode()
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


def lock(path, wait=True):
    """Return the locked file, which releases the lock when closed, or None if it is taken."""
    file = path.open("a")
    try:
        fcntl.flock(file, fcntl.LOCK_EX | (0 if wait else fcntl.LOCK_NB))
    except BlockingIOError:
        file.close()
        return None
    return file


def discard(path):
    try:
        shutil.rmtree(path)
    except PermissionError:
        # Bazel can leave read-only directories. Avoid a second tree walk otherwise.
        subprocess.run(["chmod", "-R", "u+rwX", str(path)], stderr=subprocess.DEVNULL)
        shutil.rmtree(path)


def low_space(minimum):
    return shutil.disk_usage(WORKSPACES).free < minimum


def package_store():
    """Return the pnpm store that all workspaces share, so an install links files instead of writing them.

    A new store each week bounds its size. The last one stays for jobs that began before the change.
    """
    stores = ROOT / "pnpm-stores"
    current = stores / time.strftime("%G-%V")
    current.mkdir(parents=True, exist_ok=True)
    for old in sorted(stores.iterdir())[:-2]:
        with contextlib.suppress(OSError):  # Another job may have moved it.
            old.rename(ROOT / "retired" / f"store-{old.name}")
    return current


def by_age():
    return sorted(WORKSPACES.iterdir(), key=lambda p: p.stat().st_mtime)


def retire(keep, spare=None):
    """Move idle workspaces out of the cache, oldest first. The caller holds workspace.lock."""
    retired = ROOT / "retired"
    retired.mkdir(exist_ok=True)
    slots = by_age()
    remaining = len(slots)
    for old in slots:
        expired = time.time() - old.stat().st_mtime > MAX_AGE
        if old == spare or not (expired or low_space(TRIM_BELOW) or remaining > keep):
            continue
        idle = lock(old / "lock", wait=False)
        if idle:
            # WSL1 cannot rename a directory with an open lease file.
            # The global lock still prevents anyone acquiring this slot.
            idle.close()
            # It also refuses while a stopped job's process has a file open.
            # Leave that workspace for a later run. This job does not need it.
            with contextlib.suppress(OSError):
                old.rename(retired / old.name)
                remaining -= 1


def delete_retired():
    """Delete in the background, because a large checkout takes minutes and no job should wait."""
    cleaner = lock(ROOT / "cleanup.lock", wait=False)
    if cleaner:
        with cleaner:
            # The child keeps the lock. If it is stopped, the next job continues its work.
            # Bazel leaves read-only directories, which need a second try.
            return subprocess.Popen(
                ["nice", "sh", "-c", 'for old in "$1"/*; do rm -rf "$old" || '
                 '{ chmod -R u+rwX "$old"; rm -rf "$old"; }; done', "cleanup", str(ROOT / "retired")],
                pass_fds=[cleaner.fileno()], start_new_session=True,
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


@contextlib.contextmanager
def workspace(repo, clean):
    WORKSPACES.mkdir(parents=True, exist_ok=True)
    with lock(ROOT / "workspace.lock"):
        lease = None
        for slot in reversed(by_age()):
            if slot.name.startswith(repo + "-"):
                lease = lock(slot / "lock", wait=False)
                if lease:
                    break
        # Keep the warm cache small, but never reject a dispatch because
        # every existing checkout is leased. Each job trims the burst as it ends.
        retire(WORKSPACE_CACHE_SIZE if lease else WORKSPACE_CACHE_SIZE - 1, slot if lease else None)
        if not lease:
            slot = Path(tempfile.mkdtemp(prefix=repo + "-", dir=WORKSPACES))
            lease = lock(slot / "lock")
    delete_retired()
    try:
        with lease:
            if low_space(MIN_FREE):
                raise WorkerError(f"worker has less than {MIN_FREE // 2**30} GiB free")
            os.utime(slot)
            if clean:
                for path in slot.iterdir():
                    if path.is_dir():
                        discard(path)
                    elif path.name != "lock":
                        path.unlink()
            try:
                yield slot
            finally:
                os.utime(slot)
                # Bazel and other servers outlive their command. Their paths name the workspace.
                subprocess.run(["pkill", "-f", slot.name], check=False)
    finally:
        with lock(ROOT / "workspace.lock"):
            retire(WORKSPACE_CACHE_SIZE)
        delete_retired()


@contextlib.contextmanager
def temporary_folder(slot):
    path = ROOT / "tmp" / slot.name[-8:]  # Short, because socket paths have a limit.
    if path.exists():  # A killed job left it.
        discard(path)
    path.mkdir(parents=True)
    try:
        yield path
    finally:
        with contextlib.suppress(OSError):
            discard(path)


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


def upward(src, cwd):
    folders = [cwd, *cwd.parents]
    return folders[:folders.index(src) + 1]


def toolchain(src, cwd, env, system, arch):
    folders = upward(src, cwd)
    packages = [json.loads((folder / "package.json").read_text())
                for folder in folders if (folder / "package.json").is_file()]
    pins = [(folder / name).read_text().strip().removeprefix("v")
            for folder in folders for name in (".node-version", ".nvmrc") if (folder / name).is_file()]
    node = next((pin for pin in pins if re.fullmatch(VERSION, pin)), None)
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


def run_as_job_account():
    """Run this script in the job account. That job stops when its input closes, even if we are killed."""
    job = {"script": Path(__file__).read_text(),
           "env": {name: os.environ[name] for name in ("data_fleet", "JOB_BASE_URL")}}
    # The job account cannot traverse the worker’s private working directory.
    with subprocess.Popen(["sudo", "-n", "-H", "-u", JOB_ACCOUNT, SWITCH_ACCOUNT],
                          cwd="/", stdin=subprocess.PIPE) as process:
        process.stdin.write(json.dumps(job).encode() + b"\n")
        process.stdin.flush()
        return process.wait()


def stop_when_input_closes():
    def watch():
        while os.read(0, 4096):  # Python cannot exit while a thread is inside sys.stdin.read().
            pass
        os.kill(os.getpid(), signal.SIGTERM)

    threading.Thread(target=watch, daemon=True).start()


def worker_host(system):
    if system == "linux":
        return platform.node().lower().split(".", 1)[0]
    if system == "darwin":
        # Bonjour can rename the MacBook. Match a local IPv4 address before
        # considering any hostname, including the other Mac's name.
        interfaces = subprocess.check_output(["/sbin/ifconfig"], text=True, timeout=5)
        if MACBOOK_IP in re.findall(r"^\s*inet\s+(\S+)", interfaces, re.MULTILINE):
            if pwd.getpwuid(os.geteuid()).pw_name != JOB_ACCOUNT or not os.path.isfile(SWITCH_ACCOUNT):
                raise WorkerError("the MacBook requires the isolated fleet launcher")
            return MACBOOK_IP
        if platform.node().lower().split(".", 1)[0] == NO_BROWSER:
            return NO_BROWSER
    raise WorkerError("this host is unavailable for fleet")


def load_manifest():
    system = platform.system().lower()
    host = worker_host(system)
    manifest = json.loads(base64.b64decode(os.environ["data_fleet"], validate=True))
    if not all(re.fullmatch(r"[0-9a-f]{40}|[0-9a-f]{64}", manifest[key])
               for key in ("head", "tree", "index")):
        raise WorkerError("invalid Git object ID")
    if not re.fullmatch(r"[0-9a-f]{64}", manifest["repo"]):
        raise WorkerError("invalid repository identity")
    nonce = manifest["nonce"]
    if not re.fullmatch(r"[0-9a-f]{32}", nonce) or not re.fullmatch(
        rf"/files/user/[\w.-]+/fleet-{nonce}\.pack", manifest["upload"]
    ):
        raise WorkerError("invalid upload location")
    arch = {"x86_64": "x64", "aarch64": "arm64", "arm64": "arm64"}.get(platform.machine())
    if (system, arch) not in BAZELISK_DIGEST:
        raise WorkerError("worker architecture is unavailable")
    return manifest, system, arch, host


def known_objects(snapshots, src, env):
    """List the commits here, and what recent uncommitted trees add to them."""
    objects = git(src, env, "cat-file", "--batch-all-objects", "--batch-check=%(objecttype) %(objectname)",
                  capture=True).decode().splitlines()
    commits = [line[7:] for line in objects if line.startswith("commit ")][:MAX_KNOWN // 2]
    added = []
    if snapshots.is_file():
        recent = [line.split() for line in snapshots.read_text().splitlines()[-KEPT_SNAPSHOTS:]]
        trees = {tree for _, *dirty in recent for tree in dirty}
        added = git(src, env, "rev-list", "--objects", "--no-object-names", *trees, "--not",
                    *{head + "^{tree}" for head, _, _ in recent}, capture=True).decode().split()
    return commits, added[:MAX_KNOWN // 2]


def share_packs(repo, snapshots, src):
    """Link the Git packs of this repository's newest workspace, so they are not sent again."""
    with contextlib.suppress(FileNotFoundError):  # Its job may be clearing it.
        siblings = sorted(WORKSPACES.glob(repo + "-*/snapshots"), key=lambda p: p.stat().st_mtime)
        if siblings:
            listed = siblings[-1].read_text()
            for pack in siblings[-1].parent.glob("src/.git/objects/pack/pack-*"):
                os.link(pack, src / ".git" / "objects" / "pack" / pack.name)
            snapshots.write_text(listed)


def receive_pack(manifest, snapshots, src, env, job_dir):
    commits, added = known_objects(snapshots, src, env)
    print(f"fleet-ready {manifest['nonce']} {' '.join(commits)};{' '.join(added)}", flush=True)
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


def tree_env(src, env):
    # Fleet's own index remembers file times, so a reset rewrites only the files that
    # differ, and commands that change the checkout's index cannot mislead it.
    return {**env, "GIT_INDEX_FILE": str(src / ".git" / "fleet-index")}


def verify(src, env, tree, problem):
    env = tree_env(src, env)
    git(src, env, "add", "-A")
    actual = git(src, env, "write-tree", capture=True).decode().strip()
    if actual != tree:
        names = git(src, env, "diff-tree", "-r", "--name-only", tree, actual, capture=True)
        raise WorkerError(f"{problem}: {', '.join(names.decode().splitlines()[:5])}")


def restore_refs(manifest, src, env):
    """Give the workspace the checkout's branch, remotes and main branches, and no others."""
    (src / ".git" / "shallow").write_text("".join(commit + "\n" for commit in manifest["shallow"]))
    git(src, env, "update-ref", "--no-deref", "HEAD", manifest["head"])
    for remote in git(src, env, "remote", capture=True).decode().split():
        git(src, env, "remote", "remove", remote)
    for ref in git(src, env, "for-each-ref", "--format=%(refname)", capture=True).decode().split():
        git(src, env, "update-ref", "--no-deref", "-d", ref)
    for remote, url in manifest["remotes"].items():
        git(src, env, "remote", "add", remote, url)
    for ref, commit in manifest["refs"].items():
        git(src, env, "update-ref", ref, commit)
    branch = manifest["branch"]
    if branch:
        git(src, env, "update-ref", f"refs/heads/{branch}", manifest["head"])
        git(src, env, "symbolic-ref", "HEAD", f"refs/heads/{branch}")
        if manifest["upstream"] in manifest["refs"]:
            git(src, env, "branch", "-q", "--set-upstream-to", manifest["upstream"])


def checkout(manifest, src, env):
    dot_git = src / ".git"
    for stale in dot_git.glob("*.lock"):  # A stopped job can leave these behind.
        stale.unlink()
    restore_refs(manifest, src, env)
    git(src, tree_env(src, env), "read-tree", "--reset", "-u", manifest["tree"])
    git(src, tree_env(src, env), "clean", "-ffdq")
    verify(src, env, manifest["tree"], "the workspace differs from your checkout")
    shutil.copyfile(dot_git / "fleet-index", dot_git / "index")
    git(src, env, "read-tree", "--reset", manifest["index"])


def setup_command(src, cwd):
    if (src / SETUP_FILE).is_file():
        return src, f"sh -e {SETUP_FILE}"
    for folder in upward(src, cwd):
        commands = [command for name, command in JS_SETUPS.items() if (folder / name).is_file()][:1]
        if (folder / "uv.lock").is_file():
            commands.append("uv sync --locked")
        if commands:
            return folder, " && ".join(commands)
    return src, None


def setup(manifest, stamp, src, cwd, env):
    """Install dependencies if their inputs changed since the last success here."""
    folder, command = setup_command(src, cwd)
    if manifest["setup"] == "skip" or not command:
        return False
    entries = git(src, env, "ls-tree", "-r", "-z", manifest["tree"], capture=True).split(b"\0")
    inputs = [entry for entry in entries if SETUP_INPUTS.search(entry.partition(b"\t")[2])]
    # PATH names the Node and pnpm versions.
    key = [str(folder).encode(), command.encode(), env["PATH"].encode(), *inputs]
    fingerprint = hashlib.sha256(b"\0".join(key)).hexdigest()
    if manifest["setup"] != "force" and stamp.is_file() and stamp.read_text() == fingerprint:
        return False
    stamp.unlink(missing_ok=True)
    print(f"fleet worker: setup: {command}", flush=True)
    code, _ = run(["sh", "-c", command], env, cwd=folder, nonce=manifest["nonce"])
    if code:
        raise WorkerError(f"setup failed with exit code {code}. If a manifest such as package.json changed, "
                          "install locally first so that its lockfile matches. --no-setup skips this step")
    verify(src, env, manifest["tree"], "setup changed files that Git does not ignore")
    stamp.write_text(fingerprint)
    return True


def execute():
    manifest, system, arch, host = load_manifest()
    os.umask(0o077)
    if os.path.exists(ADMIT):
        subprocess.run([ADMIT], check=False)
    with workspace(manifest["repo"], manifest["clean"]) as slot, temporary_folder(slot) as job_dir:
        src = slot / "src"
        home = slot / "home"
        snapshots = slot / "snapshots"
        home.mkdir(exist_ok=True)
        env = {
            "HOME": str(home), "PATH": BASE_PATH, "CI": "true",
            "TMPDIR": str(job_dir), "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": os.devnull, "GIT_TERMINAL_PROMPT": "0",
            "BAZELISK_HOME": str(home / "bazelisk"),
            "pnpm_config_store_dir": str(package_store()),  # pnpm 11 and later ignore npm_config_ names.
            "PYTHONUNBUFFERED": "1",
        }
        if host == NO_BROWSER:
            env.update(PLAYWRIGHT_BROWSERS_PATH="/var/empty", PUPPETEER_SKIP_DOWNLOAD="1",
                       PUPPETEER_EXECUTABLE_PATH="/usr/bin/false", CHROME_PATH="/usr/bin/false")
        reused = (src / ".git").is_dir()
        try:
            if not reused:
                checked(["git", "init", "-q", "--object-format=" + manifest["format"], str(src)], env)
                git(src, env, "config", "core.hooksPath", os.devnull)
                git(src, env, "config", "gc.auto", "0")
                share_packs(manifest["repo"], snapshots, src)
            receive_pack(manifest, snapshots, src, env, job_dir)
            checkout(manifest, src, env)
            with snapshots.open("a") as file:
                print(manifest["head"], manifest["index"], manifest["tree"], file=file)
            cwd = (src / manifest["cwd"]).resolve()
            if (cwd != src and src not in cwd.parents) or not cwd.is_dir():
                raise WorkerError("working directory is outside the snapshot or missing")
            toolchain(src, cwd, env, system, arch)
            installed = setup(manifest, slot / "setup", src, cwd, env)
        except WorkerError as error:
            raise WorkerError(f"{error}. --clean uses an empty workspace") if reused else error
        env["PATH"] += "".join(f":{folder}/node_modules/.bin" for folder in upward(src, cwd))
        # Like a terminal, a shell also starts scripts without a #! line, such as pnpm's.
        code, _ = run(["sh", "-c", 'exec "$@"', "fleet", *manifest["argv"]], env, cwd=cwd, nonce=manifest["nonce"])
        if code and reused and not installed:
            print("fleet worker: the command failed in a reused workspace and setup was skipped. "
                  "--clean uses an empty workspace", flush=True)
        return code if code >= 0 else 128 - code


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    try:
        if getpass.getuser() == JOB_ACCOUNT:
            stop_when_input_closes()
        elif os.path.exists(SWITCH_ACCOUNT):
            sys.exit(run_as_job_account())
        sys.exit(execute())
    except Stopped:
        sys.exit(130)
    except (WorkerError, OSError, ValueError, KeyError) as error:
        print(f"fleet worker: {error}", file=sys.stderr, flush=True)
        sys.exit(1)
