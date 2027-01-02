#!/usr/bin/env python3
"""The xyOps Shell Script for the fleetrun event."""

from __future__ import annotations

import base64
import contextlib
import ctypes
import errno
import fcntl
import getpass
import hashlib
import itertools
import json
import os
import platform
import pwd
import re
import shutil
import signal
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
import uuid
from collections import Counter
from pathlib import Path

ROOT = Path.home() / ".cache" / "xyops-fleet"
WORKSPACES = ROOT / "workspaces"
# What this machine keeps. A workspace takes about 7 GiB and a package store 12. The MacBook has 279 GiB.
SMALL = sys.platform == "darwin"
GIB = 2**30
WARM_WORKSPACES = 1 if SMALL else 4  # For each repository, including those in use.
MAX_AGE = 7 * 86400
BUDGET = (50 if SMALL else 200) * GIB  # For everything in ROOT and job_caches().
CACHE_CAP = 8 * GIB  # For each of job_caches() but the next.
# `bazel-disk`. A full one has 12 GiB. The MacBook has no remote cache, so each job after a clean-up would build everything.
BAZEL_CAP = 16 * GIB
MIN_FREE = (40 if SMALL else 20) * GIB  # No job starts below this.
TRIM_BELOW = (60 if SMALL else 80) * GIB  # Idle workspaces go below this, so that running jobs have room to grow.
MAX_PACK = 256 * 2**20
MAX_KNOWN = 15000  # The list of known objects must fit in a 1 MiB log tail.
KEPT_SNAPSHOTS = 20
TEMPORARY = re.compile(r"[a-z0-9_]{8}(\.[0-9a-f]{8})?")  # What temporary_folder() names its folders.
STORE = re.compile(r"\d{4}-\d{2}")  # What package_store() names them.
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


class GitError(WorkerError):
    """Git failed on the files of a workspace, so no later job may use them."""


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
    try:
        return checked(["git", "-C", str(src), *args], env, **kwargs)
    except WorkerError as error:
        raise GitError(f"{error} at `git {args[0]}`") from None


def open_regular(path, flags):
    """Open a regular file. Jobs can put a pipe, a link or a folder in its place. That raises OSError and never blocks."""
    file = os.open(path, flags | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    if not stat.S_ISREG(os.fstat(file).st_mode):
        os.close(file)
        raise OSError(errno.EINVAL, "not a regular file", str(path))
    return file


def read_text(path):
    with open(open_regular(path, os.O_RDONLY)) as file:
        return file.read()


def lock(path, wait=True, create=True):
    """Return the locked file, which releases the lock when closed, or None if it is taken."""
    file = open(open_regular(path, os.O_RDWR | (os.O_CREAT if create else 0)), "r+")
    try:
        fcntl.flock(file, fcntl.LOCK_EX | (0 if wait else fcntl.LOCK_NB))
    except BlockingIOError:
        file.close()
        return None
    return file


def real_folder(path):
    """Whether this is a folder and not a link to one."""
    try:
        return stat.S_ISDIR(path.lstat().st_mode)
    except FileNotFoundError:
        return False


def pull_request_folder(name):
    """Return `cache` or `jobs` of a Mac's pull request jobs, which run in the same account. See mac-job.sh."""
    return ROOT.parent.parent / name


def owned(path):
    """Return the real place of something to delete. Refuse what is not inside a folder of the fleet."""
    place = path.parent.resolve() / path.name
    roots = [ROOT.resolve()]
    if SMALL and real_folder(pull_request_folder("cache")):
        roots.append(pull_request_folder("cache").resolve())
    if path.name == ".." or not any(root in place.parents for root in roots):
        raise PermissionError(f"{path} is not in a folder of the fleet")
    return place


def delete(path):
    """Delete a file, a folder or a link, and never what a link leads to."""
    place = owned(path)
    if not real_folder(place):
        return place.unlink()
    remove = ["rm", "-rf", str(place)]
    if subprocess.run(remove, stderr=subprocess.DEVNULL).returncode:
        # Bazel leaves read-only folders. Other workspaces can link the files, so their modes stay.
        place.chmod(0o700)
        for folder, names, _ in os.walk(place):
            for inner in filter(real_folder, (Path(folder, name) for name in names)):
                inner.chmod(0o700)
        subprocess.run(remove, stderr=subprocess.DEVNULL)
    if place.exists():
        raise OSError(f"could not delete {place}")


def replace_file(path, text):
    temporary = path.with_suffix(".new")
    with contextlib.suppress(FileNotFoundError):
        temporary.unlink()  # Whatever is there, such as half a file.
    try:
        temporary.write_text(text)
        temporary.replace(path)
    except OSError:
        with contextlib.suppress(FileNotFoundError):
            temporary.unlink()
        raise


def say(text):
    """Print a line. The schedule writes its log to the disk that it cleans up, which can be full."""
    with contextlib.suppress(OSError):
        print(text, flush=True)


def read_json(path):
    """Return the object in a file that this script wrote, or an empty one."""
    try:
        return json.loads(read_text(path))
    except (OSError, ValueError):
        return {}


def free_space():
    return shutil.disk_usage(ROOT).free


if sys.platform == "darwin":
    getattrlist = ctypes.CDLL(None).getattrlist
    getattrlist.argtypes = ctypes.c_char_p, ctypes.c_char_p, ctypes.c_char_p, ctypes.c_size_t, ctypes.c_uint
CLONES = struct.pack("=HH5I", 5, 0, 0, 0, 0, 0, 0x100 | 0x1000)  # ATTR_CMNEXT_CLONEID and ATTR_CMNEXT_CLONE_REFCNT


def file_data(path, found):
    """Return a number for the data of a file, and how many names or clones have that data."""
    if sys.platform == "darwin":
        answer = ctypes.create_string_buffer(16)
        if getattrlist(os.fsencode(path), CLONES, answer, 16, 0x1 | 0x20) == 0:  # FSOPT_NOFOLLOW, FSOPT_ATTR_CMN_EXTENDED
            _, data, clones = struct.unpack("=IQI", answer.raw)
            return data, max(clones, found.st_nlink)
    return found.st_ino, found.st_nlink


def folder_size(path):
    """Return the bytes that only this folder holds, and two lists: the data that others can hold too, and its sizes.

    Workspaces link packages from the store and Git packs from each other, and on APFS pnpm clones packages.
    Deleting one of them frees only the first part. A clone that has changed since counts in full, because
    APFS does not say how much of it is still shared.
    """
    alone, others = 0, {}
    store = path.parent.name == "pnpm-stores"
    device = path.lstat().st_dev
    folders = [path]
    while folders:
        with contextlib.suppress(OSError), os.scandir(folders.pop()) as entries:  # A running job can remove files meanwhile.
            for entry in entries:
                with contextlib.suppress(OSError):
                    found = entry.stat(follow_symlinks=False)
                    size = found.st_blocks * 512
                    if stat.S_ISDIR(found.st_mode) and found.st_dev == device:
                        folders.append(entry.path)
                    if stat.S_ISREG(found.st_mode):
                        data, holders = file_data(entry.path, found)
                        # Others can link these after this folder was counted.
                        if holders > 1 or store or entry.name.startswith("pack-"):
                            others[data] = size
                            continue
                    alone += size
    return alone, list(others), list(others.values())


def package_stores():
    return sorted(path for path in (ROOT / "pnpm-stores").iterdir() if STORE.fullmatch(path.name) and real_folder(path))


def by_age():
    return sorted(filter(real_folder, WORKSPACES.iterdir()), key=lambda p: p.stat().st_mtime)


# A job holds the `lock` in its workspace until it ends, and takes it only while it holds
# workspace.lock. A clean-up that holds workspace.lock can therefore trust what it sees. The package
# store and the downloads belong to all jobs, so they go only while no workspace is in use.
# No job starts while workspace.lock is held, so nothing done under it may wait without a time limit.


def busy(slot):
    """Whether a job uses a workspace. It creates nothing, because the disk can be full."""
    try:
        lease = lock(slot / "lock", wait=False, create=False)
    except OSError:  # Its job removed or replaced the lock, or a kill came before there was one.
        return held(slot, open_files())
    if lease:
        lease.close()
    return lease is None


def open_files():
    """Return each path that a process of this account has open or works in, or None if nobody can tell."""
    if sys.platform == "darwin":
        try:
            done = subprocess.run(["/usr/sbin/lsof", "-nPw", "-u", str(os.getuid()), "-Fn"], stdin=subprocess.DEVNULL,
                                  stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=30)
        except (OSError, subprocess.TimeoutExpired):
            return None
        return {line[1:] for line in done.stdout.decode(errors="replace").splitlines() if line.startswith("n")} or None
    found = set()
    for process in Path("/proc").glob("[0-9]*"):  # Those of other accounts stay closed to us, as our folders do to them.
        with contextlib.suppress(OSError):
            for link in (process / "cwd", process / "root", process / "exe", *(process / "fd").iterdir()):
                with contextlib.suppress(OSError):
                    found.add(os.readlink(link))
            found.update(line.split(None, 5)[-1] for line in (process / "maps").read_text(errors="replace").splitlines())
    with contextlib.suppress(OSError):  # A socket has its path here and only a number in `fd`.
        found.update(line.split()[-1] for line in Path("/proc/net/unix").read_text(errors="replace").splitlines())
    return found or None


def held(folder, files):
    """Whether one of open_files() is this folder or in it. If nobody can tell, it is."""
    path = str(folder.parent.resolve() / folder.name)
    return files is None or any(file == path or file.startswith(path + "/") for file in files)


def spare_files(folder):
    """Delete the files of a folder one by one, for a disk so full that APFS cannot even rename a folder."""
    if real_folder(folder):
        until = time.monotonic() + 30
        files = (os.path.join(path, name) for path, _, names in os.walk(folder) for name in names)
        for file in itertools.chain([folder / "snapshots"], files):  # Without that one no job builds on the rest.
            if time.monotonic() > until:
                return
            with contextlib.suppress(OSError):
                os.unlink(file)
            yield file


def retire(folder):
    """Move a folder out of every job's reach, unless one uses it. The caller holds workspace.lock."""
    try:
        if folder.parent == WORKSPACES and busy(folder):
            return False
        owned(folder)
        spare = spare_files(folder)
        while True:
            try:
                # WSL1 cannot rename a directory with an open lease file, or one in which a stopped
                # job's process has a file open. Leave that folder for a later run.
                folder.rename(ROOT / "retired" / f"{folder.name}.{uuid.uuid4().hex[:8]}")
                return True
            except OSError as error:
                if error.errno != errno.ENOSPC or not next(spare, None):
                    return False
    except OSError:
        return False


def job_caches():
    """Return the caches of a Mac's pull request jobs, each in a folder of its repository."""
    root = pull_request_folder("cache")
    if not SMALL or not real_folder(root):
        return []
    found = [path for repository in filter(real_folder, root.iterdir())
             for path in filter(real_folder, repository.iterdir())]
    evidence = [path for path in found if path.name == "ios-evidence"]
    return [*(path for path in found if path not in evidence),
            *(path for folder in evidence for path in filter(real_folder, folder.iterdir()))]


def job_caches_idle():
    """Each job makes its folder in `jobs` before it uses a cache, and removes it at the end."""
    jobs = pull_request_folder("jobs")
    return not jobs.is_dir() or not any(jobs.iterdir())


def pull_closed(slot, closed):
    """Whether only one branch ever used this workspace, and its pull request has closed since the last job began."""
    branches = slot / "branches"
    try:
        names, began = read_text(branches).splitlines(), branches.stat().st_mtime
    except OSError:
        return False
    return len(names) == 1 and began < closed.get(slot.name[:-9], {}).get(names[0], 0)


def unwanted(sizes, closed=None):
    """Yield what should go, the least useful first. The caller holds workspace.lock and stops after one."""
    used = sum(sizes.values())
    slots = by_age()
    running = {slot.name[-8:] for slot in slots if busy(slot)}
    # By killed jobs. A process that outlived its job can still use the folder.
    left = [path for path in (ROOT / "tmp").iterdir() if TEMPORARY.fullmatch(path.name) and path.name not in running]
    files = open_files() if left else None
    yield from (path for path in left if not held(path, files))
    closed = read_json(ROOT / "closed.json") if closed is None else closed
    warm = Counter(slot.name[:-9] for slot in slots)
    for slot in slots:
        if (pull_closed(slot, closed) or time.time() - slot.stat().st_mtime > MAX_AGE
                or warm[slot.name[:-9]] > WARM_WORKSPACES):
            yield slot
    if used > BUDGET or free_space() < TRIM_BELOW:
        yield from slots
    stores = package_stores()
    yield from stores[:-2]
    caches = job_caches() if job_caches_idle() else []
    yield from (cache for cache in caches if sizes.get(cache, 0) > (BAZEL_CAP if cache.name == "bazel-disk" else CACHE_CAP))
    if used > BUDGET or free_space() < MIN_FREE:
        downloads = filter(real_folder, [ROOT / "downloads"])
        yield from sorted([*([] if running else [*stores, *downloads]), *caches], key=lambda p: p.stat().st_mtime)


def measure(counted=None):
    """Return the size of each folder, without what an earlier one already counted. The sum is what all take.

    Counting takes long, so a workspace is counted again only after a job used it, and everything else
    once an hour. `counted` keeps the results for that.
    """
    counted = {} if counted is None else counted
    quarter = int(time.time()) // 900
    with lock(ROOT / "workspace.lock"):  # Or a job would see a workspace that busy() tests as taken.
        stamps = {slot: quarter if busy(slot) else slot.stat().st_mtime_ns for slot in by_age()}
    shared = [*package_stores(), *(ROOT / name for name in ("downloads", "tools", "tmp")), *job_caches()]
    stamps.update({folder: quarter // 4 for folder in shared if real_folder(folder)})
    known = dict(counted)
    counted.clear()
    for folder, stamp in stamps.items():
        name = str(folder)
        with contextlib.suppress(FileNotFoundError):  # A job can end and delete its files.
            stamp = [folder.stat().st_ino, stamp]
            recorded = known.get(name)
            counted[name] = recorded if recorded and recorded[0] == stamp else [stamp, *folder_size(folder)]
    sizes, seen = {}, set()
    for name, (_, alone, others, other_sizes) in counted.items():
        sizes[Path(name)] = alone + sum(size for data, size in zip(others, other_sizes) if data not in seen)
        seen.update(others)
    return sizes


def clean(closed=None):
    """Bring this machine back within its limits and return the size of what is left.

    Each step starts from what is on the disk, so the next run finishes one that was killed. It writes
    nothing until it is done, because it must work on a disk that has no space for a file.
    """
    make_folders()
    # Wait for a running clean-up. It may already have passed what the caller leaves
    # behind, and no later job comes to a machine whose disk is full.
    with lock(ROOT / "cleanup.lock"):
        counted = read_json(ROOT / "sizes.json")
        while True:
            for folder in (ROOT / "retired").iterdir():
                with contextlib.suppress(OSError):  # The next clean-up tries again.
                    delete(folder)
            sizes = measure(counted)
            with lock(ROOT / "workspace.lock"):
                if not any(map(retire, unwanted(sizes, closed))):
                    if closed is not None:  # For the workspaces that jobs still use.
                        replace_file(ROOT / "closed.json", json.dumps(closed))
                    break
        with contextlib.suppress(OSError):  # It only saves time.
            replace_file(ROOT / "sizes.json", json.dumps(counted))
        return sum(sizes.values())


def clean_in_background():
    """Deleting a large checkout takes minutes, and no job should wait for it."""
    if os.fork():
        return
    try:
        os.setsid()
        for file in map(int, os.listdir("/dev/fd")):  # An inherited lease would outlast its job.
            if file > 2:
                with contextlib.suppress(OSError):
                    os.close(file)
        null = os.open(os.devnull, os.O_RDWR)
        for stream in range(3):  # xyOps waits until the job's output closes.
            os.dup2(null, stream)
        signal.signal(signal.SIGTERM, signal.SIG_DFL)
        os.nice(10)
        clean()
    finally:
        os._exit(0)


def clean_on_request(closed):
    """Clean up for the schedule, or for bridge.py, which sends when each branch's pull request closed."""
    make_folders()
    closed = {repo: {branch: float(at) for branch, at in branches.items()}
              for repo, branches in json.loads(closed).items()} if closed else None

    def report(when, used=""):
        workspaces, retired = (len(os.listdir(ROOT / name)) for name in ("workspaces", "retired"))
        say(f"{time.strftime('%F %T')} {when}: {workspaces} workspaces, {retired} retired, "
            f"{free_space() / GIB:.1f} GiB free{used}")

    report("before")
    used = clean(closed)
    report("after", f", {used / GIB:.1f} GiB of fleet data")
    if free_space() < MIN_FREE:
        say(shortage(used))


def make_folders():
    """Any job has made these, so on a full disk there is nothing left to make."""
    for name in ("workspaces", "retired", "tmp", "pnpm-stores"):
        (ROOT / name).mkdir(parents=True, exist_ok=True)


def shortage(used):
    """Say what keeps jobs from starting, after a clean-up."""
    swap = ""
    if sys.platform == "darwin":  # Swap files share the disk, and no listing of folders shows them.
        total = subprocess.check_output(["/usr/sbin/sysctl", "-n", "vm.swapusage"], text=True).split()[2]
        swap = f" Swap files take {float(total.rstrip('M')) / 1024:.1f} GiB."
    return (f"this machine has {free_space() / GIB:.1f} GiB free and a job needs {MIN_FREE // GIB}. After cleaning "
            f"up, fleet data takes {used / GIB:.1f} GiB, so running jobs or other files fill the disk.{swap}")


def require_space():
    """Make room for a job, or refuse it with the numbers."""
    if free_space() >= MIN_FREE:
        return
    print(f"fleet worker: {free_space() / GIB:.1f} GiB free, and a job needs {MIN_FREE // GIB}. "
          "Removing what no job uses", flush=True)
    used = clean()
    if free_space() < MIN_FREE:
        raise WorkerError(shortage(used))


def warm(slot):
    """Whether a job can build on a workspace. `snapshots` exists only while its Git files are known to be whole."""
    return (slot / "snapshots").is_file() and real_folder(slot / "src") and real_folder(slot / "src" / ".git")


@contextlib.contextmanager
def workspace(repo, clean_first):
    make_folders()
    require_space()
    with lock(ROOT / "workspace.lock"):
        lease = None
        for slot in reversed(by_age()):
            if slot.name.startswith(repo + "-"):
                with contextlib.suppress(OSError):  # Without its lock file nobody can use it. The clean-up removes it.
                    lease = lock(slot / "lock", wait=False, create=False)
                if lease:
                    break
        # Never reject a job because every warm workspace is in use. The clean-up trims the burst.
        if not lease:
            slot = Path(tempfile.mkdtemp(prefix=repo + "-", dir=WORKSPACES))
            lease = lock(slot / "lock")
    try:
        with lease:
            os.utime(slot)
            if clean_first or not warm(slot):
                (slot / "snapshots").unlink(missing_ok=True)  # First, because a kill can come before the rest has gone.
                for path in slot.iterdir():
                    if path.name != "lock":
                        delete(path)
            try:
                yield slot
            finally:
                os.utime(slot)
                # Bazel and other servers outlive their command. Their paths name the workspace.
                subprocess.run(["pkill", "-f", slot.name], check=False)
    finally:
        clean_in_background()


def package_store():
    """Return the pnpm store that all workspaces share, so an install links files instead of writing them.

    A new store each week bounds its size. The last one stays for jobs that began before the change.
    The caller holds a workspace, which keeps the store and the downloads from being cleaned up.
    """
    store = ROOT / "pnpm-stores" / time.strftime("%G-%V")
    for folder in (store, ROOT / "downloads"):
        folder.mkdir(exist_ok=True)
        os.utime(folder)  # The least recently used goes first.
    return store


def record_branch(slot, branch):
    """Remember which branches used a workspace, and with the file's time when the last job began."""
    branches = slot / "branches"
    known = set(branches.read_text().splitlines()) if branches.is_file() else set()
    branches.write_text("".join(name + "\n" for name in sorted({*known, branch})))


@contextlib.contextmanager
def temporary_folder(slot):
    path = ROOT / "tmp" / slot.name[-8:]  # Short, because socket paths have a limit.
    if os.path.lexists(path):  # A killed job left it. The clean-up deletes it once no process uses it.
        path.rename(path.with_name(f"{path.name}.{uuid.uuid4().hex[:8]}"))
    path.mkdir(parents=True)
    try:
        yield path
    finally:
        with contextlib.suppress(OSError):
            delete(path)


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
           "env": {name: os.environ[name] for name in ("data_fleet", "JOB_BASE_URL", "data_clean") if name in os.environ}}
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
        # Bonjour can rename the MacBook, so match its local IPv4 address.
        interfaces = subprocess.check_output(["/sbin/ifconfig"], text=True, timeout=5)
        if MACBOOK_IP in re.findall(r"^\s*inet\s+(\S+)", interfaces, re.MULTILINE):
            if pwd.getpwuid(os.geteuid()).pw_name != JOB_ACCOUNT or not os.path.isfile(SWITCH_ACCOUNT):
                raise WorkerError("the MacBook requires the isolated fleet launcher")
            return MACBOOK_IP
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


def packed_commits(src, env):
    objects = git(src, env, "cat-file", "--batch-all-objects", "--batch-check=%(objecttype) %(objectname)",
                  capture=True).decode().splitlines()
    return [line[7:] for line in objects if line.startswith("commit ")][:MAX_KNOWN // 2]


def recent_snapshots(listed):
    """Return the commit, the staged tree and the file tree of each recent job."""
    return [line.split() for line in listed.splitlines()[-KEPT_SNAPSHOTS:]]


def known_objects(snapshots, src, env):
    """List the commits here, and what recent uncommitted trees add to them."""
    added = []
    if snapshots.is_file():
        recent = recent_snapshots(snapshots.read_text())
        trees = {tree for _, *dirty in recent for tree in dirty}
        added = git(src, env, "rev-list", "--objects", "--no-object-names", *trees, "--not",
                    *{head + "^{tree}" for head, _, _ in recent}, capture=True).decode().split()
    return packed_commits(src, env), added[:MAX_KNOWN // 2]


def whole(listed, src, env):
    """Whether Git has every file of every commit and tree that this workspace will tell the client it has.

    `git fsck` would also read each object, and it fails where the history is cut off. This only looks each one up.
    """
    try:
        names = {*packed_commits(src, env), *(name for names in recent_snapshots(listed) for name in names)}
        git(src, env, "rev-list", "--quiet", "--objects", "--no-walk", *names)
    except GitError:
        return False
    return True


def share_packs(repo, snapshots, src, env):
    """Link the Git packs of this repository's newest workspace, so they are not sent again.

    Return False if this workspace must start over, because only some of them came.
    """
    try:
        with lock(ROOT / "workspace.lock"):  # No clean-up moves the other workspace meanwhile.
            siblings = [slot for slot in by_age() if slot.name.startswith(repo + "-") and (slot / "snapshots").is_file()]
            if not siblings:
                return True
            listed = read_text(siblings[-1] / "snapshots")
            for pack in (siblings[-1] / "src" / ".git" / "objects" / "pack").glob("pack-*"):
                os.link(pack, src / ".git" / "objects" / "pack" / pack.name)
    except FileNotFoundError:  # A job with --clean empties its own workspace without that lock.
        return False
    if not whole(listed, src, env):
        return False
    snapshots.write_text(listed)
    return True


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


def verify(src, env, tree, problem, failure=WorkerError):
    env = tree_env(src, env)
    git(src, env, "add", "-A")
    actual = git(src, env, "write-tree", capture=True).decode().strip()
    if actual != tree:
        names = git(src, env, "diff-tree", "-r", "--name-only", tree, actual, capture=True)
        raise failure(f"{problem}: {', '.join(names.decode().splitlines()[:5])}")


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


def new_repository(manifest, src, env):
    checked(["git", "init", "-q", "--object-format=" + manifest["format"], str(src)], env)
    git(src, env, "config", "core.hooksPath", os.devnull)
    git(src, env, "config", "gc.auto", "0")


def checkout(manifest, src, env):
    dot_git = src / ".git"
    for stale in dot_git.glob("*.lock"):  # A stopped job can leave these behind.
        stale.unlink()
    restore_refs(manifest, src, env)
    git(src, tree_env(src, env), "read-tree", "--reset", "-u", manifest["tree"])
    git(src, tree_env(src, env), "clean", "-ffdq")
    verify(src, env, manifest["tree"], "the workspace differs from your checkout", GitError)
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
        record_branch(slot, manifest["branch"])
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
        reused = warm(slot)
        try:
            if not reused:
                new_repository(manifest, src, env)
                if not share_packs(manifest["repo"], snapshots, src, env):
                    delete(src)
                    new_repository(manifest, src, env)
            receive_pack(manifest, snapshots, src, env, job_dir)
            checkout(manifest, src, env)
            with snapshots.open("a") as file:
                print(manifest["head"], manifest["index"], manifest["tree"], file=file)
            cwd = (src / manifest["cwd"]).resolve()
            if (cwd != src and src not in cwd.parents) or not cwd.is_dir():
                raise WorkerError("working directory is outside the snapshot or missing")
            toolchain(src, cwd, env, system, arch)
            installed = setup(manifest, slot / "setup", src, cwd, env)
        except GitError as error:
            snapshots.unlink(missing_ok=True)
            raise WorkerError(f"{error}. The next job does not use this workspace's files") from None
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
        elif sys.platform == "darwin":  # Whoever this is, their files are not the fleet's.
            raise WorkerError(f"this Mac has no {JOB_ACCOUNT} account for fleet jobs")
        if "data_clean" in os.environ:
            sys.exit(clean_on_request(os.environ["data_clean"]))
        sys.exit(execute())
    except Stopped:
        sys.exit(130)
    except (WorkerError, OSError, ValueError, KeyError) as error:
        print(f"fleet worker: {error}", file=sys.stderr, flush=True)
        sys.exit(1)
