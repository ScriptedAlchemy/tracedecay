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
import json
import os
import platform
import pwd
import re
import resource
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
from collections import Counter
from pathlib import Path


def fleet_root():
    """Return the home folder and the fleet's folder in it, without links. Nothing may be deleted in a wrong one."""
    home = os.environ.get("HOME", "")
    if not os.path.isabs(home):
        sys.exit(f"fleet worker: HOME is {home!r}, so the fleet's folder is unknown. Nothing was changed")
    home = Path(home).resolve()
    root = (home / ".cache" / "xyops-fleet").resolve()
    if root == home or root in home.parents:
        sys.exit(f"fleet worker: the fleet's folder leads to {root}, which holds the home folder. Nothing was changed")
    return home, root


HOME, ROOT = fleet_root()
WORKSPACES = ROOT / "checkouts"  # Not `workspaces`, where jobs of older scripts still look.
SHARED = ROOT / "shared"  # Package stores and downloads.
PROC = Path("/proc")
TEMPORARY = (Path("/tmp").resolve(), Path("/dev/shm").resolve())  # A job's own folder is in the first.
# The fleet deletes only a folder that holds this file with this line and the folder's own path. So a copy, or a folder
# that someone moved, is not the fleet's. Whatever makes the folder writes the file: this script, t3-linux.sh for the
# jobs on ubuntu-main, and mac-job.sh.
OWNER, MARK = ".xyops-fleet", "xyOps fleet folder, see .github/tools/xyops/README.md"
# Jobs use a folder only while it holds this file too. It comes last, once the folder is complete, and goes first.
READY = ".xyops-ready"
# The one exception: T3 Code's linux.sh makes these in `~/jobs` and writes no mark, and a cancelled job leaves its folder.
# Once one is three hours old and no process uses it, it goes. Its name holds the job's ID as xyOps makes it.
T3_CODE_JOB = re.compile(r"t3code-j[a-z0-9]{15}\.[A-Za-z0-9]{6}")
# What this machine keeps. A workspace takes about 7 GiB and a package store 12. The MacBook has 279 GiB.
SMALL = sys.platform == "darwin"
GIB = 2**30
WARM_WORKSPACES = 1 if SMALL else 4  # Idle ones, for each repository.
MAX_AGE = 7 * 86400
BUDGET = (50 if SMALL else 200) * GIB  # For workspaces, SHARED, tools and, on the MacBook, the caches of pull request jobs.
CACHE_CAP = 8 * GIB  # For each cache of pull request jobs but the next.
# `bazel-disk`. A full one has 12 GiB. The MacBook has no remote cache, so each job after a clean-up would build everything.
BAZEL_CAP = 16 * GIB
MIN_FREE = (40 if SMALL else 20) * GIB  # No job starts below this.
TRIM_BELOW = (60 if SMALL else 80) * GIB  # Idle workspaces go below this, so that running jobs have room to grow.
MAX_PACK = 256 * 2**20
MAX_KNOWN = 15000  # The list of known objects must fit in a 1 MiB log tail.
KEPT_SNAPSHOTS = 20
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


class Stopped(BaseException):
    """No error, so nothing that goes on after an error catches it."""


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


def say(text):
    """Print a line. The schedule writes its log to the disk that it cleans up, which can be full."""
    with contextlib.suppress(OSError):
        print(text, flush=True)


@contextlib.contextmanager
def best_effort(step):
    """Report an error after a job's own work. It does not change the job's result."""
    try:
        yield
    except Exception as error:
        say(f"fleet worker: {step} failed: {error!r}")


def read_json(path):
    """Return the object in a file that this script wrote, or an empty one."""
    try:
        return json.loads(read_text(path))
    except (OSError, ValueError):
        return {}


def write_json(path, value):
    with open(open_regular(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC), "w") as file:
        json.dump(value, file)


def real_folders(place):
    """Return the folders in a folder, and no links."""
    try:
        with os.scandir(place) as entries:
            return sorted(Path(entry.path) for entry in entries if entry.is_dir(follow_symlinks=False))
    except OSError:
        return []


def places():
    """Return each folder in which the fleet makes folders. Nothing can be deleted elsewhere."""
    return [ROOT, WORKSPACES, SHARED, *TEMPORARY, HOME / "jobs", HOME / "pr-checks", *pull_request_caches()]


def pull_request_caches():
    """Return the folder of each repository in `~/cache`, which must be a real folder itself."""
    return real_folders(HOME / "cache") if HOME / "cache" in real_folders(HOME) else []


def ours(folder):
    """Whether this is a folder of this account, and no link. Folders in /tmp can go at any time."""
    try:
        found = folder.lstat()
        return stat.S_ISDIR(found.st_mode) and found.st_uid == os.geteuid()
    except OSError:
        return False


def mark_text(folder):
    return f"{MARK}\n{folder}\n"


def mark(folder):
    (folder / OWNER).unlink(missing_ok=True)  # Whatever is there.
    (folder / OWNER).write_text(mark_text(folder))


def proves(text, folder, names):
    """Whether the text of a mark makes a folder the fleet's. `names` are the files in it.

    A kill, or a full disk, can come between making the file and writing it. Nothing else is in the folder then.
    """
    return text == mark_text(folder) or not text and {*names} <= {OWNER, READY}


def marked(folder):
    try:
        return ours(folder) and proves(read_text(folder / OWNER), folder, os.listdir(folder))
    except (OSError, ValueError):
        return False


def is_ready(folder):
    try:
        return (folder / READY).is_file() and (folder / OWNER).stat().st_size > 0
    except OSError:
        return False


def fleet_folders(*where):
    """Return the folders that carry the fleet's mark, in all places or only in these, the least recently used first."""
    found = {}
    for folder in filter(marked, (folder for place in where or places() for folder in real_folders(place))):
        with contextlib.suppress(OSError):  # Its job has just removed it.
            found[folder] = folder.stat().st_mtime
    return sorted(found, key=found.get)


def create(place, name):
    """Make a folder of the fleet. The caller holds workspace.lock, or a clean-up could take it at once."""
    folder = Path(tempfile.mkdtemp(prefix=name + "-", dir=place))
    try:
        mark(folder)
    except OSError:  # Nobody would ever delete a folder without the mark.
        (folder / OWNER).unlink(missing_ok=True)
        folder.rmdir()
        raise
    return folder


def open_folder(name, parent=None):
    return os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)


@contextlib.contextmanager
def opened(folder):
    """Open a folder that the fleet may delete and its parent, from `/` down and through no link. Refuse any other folder."""
    if folder.parent not in places():
        raise PermissionError(f"{folder} is not in a folder of the fleet")
    files = [open_folder("/")]
    try:
        for name in folder.parts[1:]:
            files.append(open_folder(name, files[-1]))
        parent, inside = files[-2:]
        if not old_t3_code_job(folder, os.fstat(inside)):
            files.append(os.open(OWNER, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=inside))
            if not proves(os.read(files[-1], 8192).decode(errors="replace"), folder, os.listdir(inside)):
                raise PermissionError(f"{folder} does not carry the fleet's mark")
        yield parent, inside
    finally:
        for file in files:
            os.close(file)


def take_marker(inside):
    """Remove the marker that lets jobs use an open folder. Say whether it was there."""
    try:
        os.unlink(READY, dir_fd=inside)
    except FileNotFoundError:
        return False
    return True


def retire(folder):
    """Keep jobs from using a folder from now on. Say whether the folder can go."""
    with opened(folder) as (_, inside):
        if not take_marker(inside):
            return True
        # mac-job.sh takes no lock. It opens its folder in `jobs` before it looks for this marker, and this
        # looks for that process after the marker has gone. So at least one of them sees the other.
        if folder.parent in pull_request_caches() and not pull_requests_idle(processes()):
            os.close(os.open(READY, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=inside))
            return False
        return True


def delete(folder):
    """Delete a folder of the fleet. Nothing else in this script deletes a folder that it has not just made.

    A stopped deletion leaves a folder with the fleet's mark and without the ready marker. No job uses it, and
    the next clean-up goes on.
    """
    with opened(folder) as (parent, inside):
        take_marker(inside)
        empty(inside)
        with contextlib.suppress(FileNotFoundError):  # T3 Code's folders have none.
            os.unlink(OWNER, dir_fd=inside)
        os.rmdir(folder.name, dir_fd=parent)


def empty(top):
    """Delete all but the fleet's mark from an open folder, as far as possible. Then raise the first problem."""
    def enter(folder):
        found = os.fstat(folder)
        if found.st_dev != device:
            raise OSError(errno.EXDEV, "another volume is mounted there")
        if found.st_mode & 0o700 != 0o700:  # Bazel leaves read-only folders.
            os.fchmod(folder, 0o700)
        with os.scandir(folder) as entries:
            return iter(list(entries))

    problem, device = None, os.fstat(top).st_dev
    stack = [(top, None, enter(top))]  # No recursion, because a test can leave thousands of nested folders.
    while stack:
        folder, name, entries = stack[-1]
        entry = next(entries, None)
        try:
            if not entry:
                stack.pop()
                if stack:
                    os.close(folder)
                    os.rmdir(name, dir_fd=stack[-1][0])
            elif entry.is_dir(follow_symlinks=False):
                try:
                    inner = open_folder(entry.name, folder)
                except PermissionError:
                    os.chmod(entry.name, 0o700, dir_fd=folder, follow_symlinks=False)
                    inner = open_folder(entry.name, folder)
                try:
                    stack.append((inner, entry.name, enter(inner)))
                except OSError:
                    os.close(inner)
                    raise
            elif folder != top or entry.name != OWNER:
                os.unlink(entry.name, dir_fd=folder)
        except FileNotFoundError:  # Someone else deletes here too.
            pass
        except OSError as error:
            problem = problem or error
    if problem:
        raise problem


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
    store = path.parent == SHARED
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


# What uses a folder, in one sense for all of them: a process works in it, or has a file, a mapped file or a socket in
# it. Each job holds its folders open until it ends, so this covers a job between two commands. Each job also takes
# the `lock` in its workspace, which keeps other jobs out. Jobs choose their folders, and a clean-up chooses what goes,
# only while they hold workspace.lock. Looking at all processes takes seconds on a busy machine, so that comes before the
# lock. What a job took meanwhile shows in the lock that it has on each of its folders.


class Use:
    """The paths that processes of this account use, and the sockets whose folder nobody can tell."""

    def __init__(self):
        self.paths, self.sockets = set(), set()  # `sockets` is None where the kernel does not list any, as in WSL1.

    def add_socket(self, name):
        if name.startswith("/"):
            self.paths.add(name)
        elif self.sockets is not None and name[:1] not in ("", "@") and not name.startswith("->"):
            self.sockets.add(os.path.basename(name))  # Bound by a relative path.


def processes():
    """Return the Use of this account's processes, or None if the system cannot answer for one of them."""
    use = Use()
    if sys.platform == "darwin":
        try:
            done = subprocess.run(["/usr/sbin/lsof", "-nPw", "-u", str(os.getuid()), "-Ftn"], stdin=subprocess.DEVNULL,
                                  stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=30)
        except (OSError, subprocess.TimeoutExpired):
            return None
        kind = ""
        for line in done.stdout.decode(errors="replace").splitlines():
            if line.startswith("t"):
                kind = line[1:]
            elif line.startswith("n"):
                use.add_socket(line[1:]) if kind == "unix" else use.paths.add(line[1:])
        return use if use.paths and not done.returncode else None

    networks = {}

    def look(process):
        status = dict(line.split(":\t", 1) for line in (process / "status").read_text().splitlines() if ":\t" in line)
        # Those of other accounts stay closed to us, as our folders do to them. A zombie uses nothing.
        if int(status["Uid"].split()[0]) != os.getuid() or status["State"].startswith("Z"):
            return
        for link in (process / "cwd", process / "root", process / "exe", *(process / "fd").iterdir()):
            with contextlib.suppress(FileNotFoundError):
                use.paths.add(os.readlink(link))
        use.paths.update(line.split(None, 5)[-1] for line in (process / "maps").read_text(errors="replace").splitlines())
        with contextlib.suppress(FileNotFoundError):  # A socket has its path here and only a number in `fd`.
            networks[os.readlink(process / "ns" / "net")] = (process / "net" / "unix").read_text(errors="replace")

    for process in PROC.glob("[0-9]*"):
        for left in reversed(range(20)):
            try:
                look(process)
                break
            except (FileNotFoundError, ProcessLookupError):  # It has ended.
                break
            except OSError:  # Each process refuses for a moment while it starts a program. One that hides goes on, as ssh-agent does.
                if not left:
                    return None
                time.sleep(0.05)
    for text in networks.values():
        for line in text.splitlines()[1:]:
            use.add_socket("".join(line.split(None, 7)[7:]))
    if not networks:
        use.sockets = None
    return use if use.paths else None


def workplaces():
    """Return the folders in which processes of this account work. A job start asks only this, which takes 0.02 s.

    Everything that processes() looks at takes a second on ubuntu-main, most of it for the lists of sockets and mapped
    files. A clean-up needs that, because it deletes. A job only avoids a workspace in which an older job's server still runs.
    """
    use = Use()
    if sys.platform == "darwin":
        with contextlib.suppress(OSError, subprocess.TimeoutExpired):
            done = subprocess.run(["/usr/sbin/lsof", "-nPw", "-a", "-d", "cwd", "-u", str(os.getuid()), "-Fn"],
                                  stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=30)
            use.paths.update(line[1:] for line in done.stdout.decode(errors="replace").splitlines() if line.startswith("n"))
    else:
        for process in PROC.glob("[0-9]*"):
            with contextlib.suppress(OSError):  # It has ended, or belongs to another account.
                use.paths.add(os.readlink(process / "cwd"))
    return use


def in_use(folder, use):
    path, inside = str(folder), f"{folder}/"
    return use is None or any(used == path or used.startswith(inside) for used in use.paths)


def has_socket(folder, use):
    """Whether a process can have one of the sockets in a folder. This reads the whole folder, so hold no lock."""
    if use.sockets == set():
        return False
    folders = [folder]  # No recursion, as in empty(). `os.walk` has one in Python 3.10.
    while folders:
        path = folders.pop()
        try:
            with os.scandir(path) as entries:
                found = list(entries)
        except OSError:
            continue
        for entry in found:
            if entry.is_dir(follow_symlinks=False):
                folders.append(entry.path)
            elif use.sockets is None or entry.name in use.sockets:
                with contextlib.suppress(FileNotFoundError):
                    if stat.S_ISSOCK(entry.stat(follow_symlinks=False).st_mode) and (use.sockets or answers(path, entry.name)):
                        return True
    return False


def answers(path, name):
    """Whether a process still has this socket. A child works in the folder, because socket paths have a limit."""
    code = "import socket, sys\ntry: socket.socket(socket.AF_UNIX).connect(sys.argv[1])\nexcept ConnectionRefusedError: sys.exit(3)"
    return subprocess.run([sys.executable, "-I", "-c", code, name], cwd=path, stdin=subprocess.DEVNULL,
                          stderr=subprocess.DEVNULL, timeout=30).returncode != 3


def hold(folder):
    """Open and lock a folder for a job. The caller has workspace.lock."""
    file = os.open(folder, os.O_RDONLY)
    fcntl.flock(file, fcntl.LOCK_SH)
    return file


def taken(folder, since):
    """Whether a job holds a folder, or one has changed it since then. The caller has workspace.lock."""
    try:
        file = open_folder(folder)
    except OSError:
        return True
    try:
        fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return os.fstat(file).st_ctime > since
    except BlockingIOError:
        return True
    finally:
        os.close(file)


def pull_requests_idle(use):
    """Whether no pull request job runs on a Mac. Each holds its folder in `jobs` open. What a killed one left is no job."""
    return not in_use(HOME / "jobs", use)


def old_t3_code_job(folder, found):
    """Whether this is the one exception to the mark. `found` is what the system says about the folder."""
    return (folder.parent == HOME / "jobs" and T3_CODE_JOB.fullmatch(folder.name) and found.st_uid == os.geteuid()
            and time.time() - found.st_mtime > 3 * 3600)


def may_go():
    """Return all folders that a clean-up may delete: those with the fleet's mark, and the one exception."""
    found = fleet_folders()
    for folder in real_folders(HOME / "jobs"):
        with contextlib.suppress(OSError):  # Its job has just removed it.
            if folder not in found and old_t3_code_job(folder, folder.lstat()):
                found.append(folder)
    return found


def pull_closed(slot, closed):
    """Whether only one branch ever used this workspace, and its pull request has closed since the last job began."""
    branches = slot / "branches"
    try:
        names, began = read_text(branches).splitlines(), branches.stat().st_mtime
    except (OSError, ValueError):
        return False
    return len(names) == 1 and began < closed.get(slot.name[:-9], {}).get(names[0], 0)


def unwanted(idle, sizes, closed):
    """Yield the ready folders that should go, the least useful first. `idle` has the least recently used first."""
    used = sum(sizes.values())
    slots, shared = ([folder for folder in idle if folder.parent == place] for place in (WORKSPACES, SHARED))
    warm = Counter(slot.name[:-9] for slot in slots)
    yield from (slot for slot in slots if pull_closed(slot, closed) or warm[slot.name[:-9]] > WARM_WORKSPACES)
    yield from (folder for folder in [*slots, *shared] if time.time() - folder.stat().st_mtime > MAX_AGE)
    if used > BUDGET or free_space() < TRIM_BELOW:
        yield from slots
    caches = [folder for folder in idle if folder in sizes and folder.parent.parent == HOME / "cache"]
    yield from (cache for cache in caches if sizes[cache] > (BAZEL_CAP if cache.name == "bazel-disk" else CACHE_CAP))
    if used > BUDGET or free_space() < MIN_FREE:
        yield from (folder for folder in idle if folder in [*shared, *caches])


def count(known):
    """Return the size of each folder that the budget covers, as folder_size() says it.

    Counting takes long, so a workspace is counted again only after a job used it, or every quarter of an hour
    while its job can still run. Everything else is counted once an hour. `known` has the results of the last time.
    """
    now, counted = time.time(), {}
    for folder in [*fleet_folders(), ROOT / "tools"]:
        if folder.parent in (ROOT, SHARED, WORKSPACES) or SMALL and folder.parent in pull_request_caches():
            with contextlib.suppress(FileNotFoundError):
                found = folder.stat()
                stamp = [found.st_dev, found.st_ino, now // 3600]
                if folder.parent == WORKSPACES:
                    stamp[2:] = found.st_mtime_ns, now // 900 if now - found.st_mtime < 7200 else 0
                recorded = known.get(str(folder))
                counted[str(folder)] = recorded if recorded and recorded[0] == stamp else [stamp, *folder_size(folder)]
    return counted


def take_sizes(counted):
    """Return the size of each folder without what an earlier one already has. The sum is what all take."""
    sizes, seen = {}, set()
    for name, ((device, *_), alone, others, other_sizes) in counted.items():
        shared = {(device, data): size for data, size in zip(others, other_sizes)}  # Volumes number their files alike.
        sizes[Path(name)] = alone + sum(size for data, size in shared.items() if data not in seen)
        seen.update(shared)
    return sizes


def choose(sizes, closed, problems):
    """Return folders that no job can use any more, and who uses what. There are none if all that is left should stay."""
    time.sleep(0.02)  # A change gets a time that can be one tick of the kernel too early. WSL1 has the longest, 16 ms.
    since = time.time() - 0.016
    # First, because job scripts open a folder and then mark it.
    folders = [folder for folder in may_go() if folder not in problems]
    use = processes()
    if SMALL and not pull_requests_idle(use):  # Such a job can have begun before a stopped clean-up took a cache's marker.
        folders = [folder for folder in folders if folder.parent not in pull_request_caches()]
    idle = [folder for folder in folders if not in_use(folder, use)]
    with lock(ROOT / "workspace.lock"):
        garbage = [folder for folder in idle if not is_ready(folder) and not taken(folder, since)]
        for folder in () if garbage else unwanted(idle, sizes, closed):
            try:
                if not taken(folder, since) and retire(folder):
                    return [folder], use
            except OSError as error:  # The next clean-up tries again.
                problems[folder] = error
    return garbage, use


def clean(closed=None, turn=None):
    """Bring this machine back within its limits and return the size of what is left.

    Each step starts from what is on the disk, so the next run finishes one that was killed. It writes
    nothing until it is done, because it must work on a disk that has no space for a file. `turn` is the lock
    of the one that waits.
    """
    make_folders()
    # Deleting takes one open file for each nested folder. On the MacBook launchd starts the schedule with a limit of 256.
    soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
    resource.setrlimit(resource.RLIMIT_NOFILE, (max(soft, min(hard, 10240)), hard))
    # Wait for a running clean-up. It may already have passed what the caller leaves
    # behind, and no later job comes to a machine whose disk is full.
    with lock(ROOT / "cleanup.lock"):
        if turn:
            turn.close()
        counted = count(read_json(ROOT / "sizes.json"))
        known = read_json(ROOT / "closed.json") if closed is None else closed
        problems = {}
        while True:
            going, use = choose(take_sizes(counted), known, problems)
            for folder in going:
                try:
                    if has_socket(folder, use):
                        raise OSError("a process has a socket in it")
                    delete(folder)
                    say(f"deleted {folder}")
                    counted.pop(str(folder), None)
                except Exception as error:  # Whatever is wrong with one folder, the others go.
                    if ours(folder):  # Otherwise its job has removed it.
                        problems[folder] = error
            if not going:
                break
        for folder, error in problems.items():
            say(f"fleet worker: {folder} stays for now: {type(error).__name__}: {error}")
        if use is None:
            say("fleet worker: a process hides what it uses, so everything stays for now")
        if closed is not None:  # For the workspaces that jobs still use.
            write_json(ROOT / "closed.json", closed)
        with contextlib.suppress(OSError):  # It only saves time.
            write_json(ROOT / "sizes.json", counted)
        return sum(take_sizes(counted).values())


def clean_in_background():
    """Deleting a large checkout takes minutes, and no job should wait for it."""
    if os.fork():
        return
    try:
        os.setsid()
        for file in map(int, os.listdir("/dev/fd")):  # An inherited lock would stay taken after its job.
            if file > 2:
                with contextlib.suppress(OSError):
                    os.close(file)
        # xyOps waits until the job's output closes. The next summary shows this file.
        try:
            log = open_regular(ROOT / "cleanup.log", os.O_WRONLY | os.O_CREAT | os.O_APPEND)
            if os.fstat(log).st_size > 2**20:  # mini-linux has no schedule that empties it.
                os.ftruncate(log, 0)
        except OSError:
            log = os.open(os.devnull, os.O_WRONLY)
        for stream, file in enumerate((os.open(os.devnull, os.O_RDONLY), log, log)):
            os.dup2(file, stream)
        signal.signal(signal.SIGTERM, signal.SIG_DFL)
        os.nice(10)
        with best_effort("the clean-up"):
            # One that waits for the running one is enough, because it then sees what all others would.
            turn = lock(ROOT / "waiting.lock", wait=False)
            if turn:
                clean(turn=turn)
    finally:
        os._exit(0)


def clean_on_request(closed):
    """Clean up for the schedule, or for bridge.py, which sends when each branch's pull request closed."""
    make_folders()
    closed = {repo: {branch: float(at) for branch, at in branches.items()}
              for repo, branches in json.loads(closed).items()} if closed else None

    def report(when, used=""):
        slots, use = fleet_folders(WORKSPACES), processes()
        strangers = Counter(str(folder.parent) for folder in unmarked() if not in_use(folder, use))
        going = [folder for folder in may_go() if not is_ready(folder) and not in_use(folder, use)]
        say(f"{time.strftime('%F %T')} {when}: {len(slots)} workspaces, in use: "
            f"{' '.join(slot.name[-8:] for slot in slots if in_use(slot, use)) or 'none'}; {len(going)} folders to delete; "
            f"without the fleet's mark: {', '.join(f'{n} in {place}' for place, n in strangers.items()) or 'none'}; "
            f"{free_space() / GIB:.1f} GiB free{used}")

    with contextlib.suppress(OSError):
        problems = read_text(ROOT / "cleanup.log")[-5000:]
        if closed is None:  # bridge.py brings a list, and nobody reads its job's log. So the schedule says it again.
            os.truncate(ROOT / "cleanup.log", 0)
        if problems:
            say(f"The clean-ups after jobs since the last summary said:\n{problems.rstrip()}")
    report("before")
    used = clean(closed)
    report("after", f", {used / GIB:.1f} GiB of fleet data")
    if free_space() < MIN_FREE:
        say(shortage(used))


def unmarked():
    """Return the folders without the fleet's mark where the fleet makes its own. Older versions wrote no mark."""
    return [folder for place in places() for folder in real_folders(place)
            if folder not in (WORKSPACES, SHARED, ROOT / "tools") and ours(folder) and not marked(folder)]


def mark_old_folders(request):
    """Mark what older versions of the fleet made, once and by hand. See fleet-clean-up-runbook.md.

    Without a request this only lists the folders. A request is such a list, with `delete` or `keep` for each `?`.
    `unmark` takes a cache of pull request jobs out of the fleet's hands again, for a launcher that knows no marks.
    """
    make_folders()
    found = unmarked()
    if not request.strip():
        for folder in found:
            with contextlib.suppress(FileNotFoundError):
                alone, _, others = folder_size(folder)
                used = time.strftime("%F", time.localtime(folder.stat().st_mtime))
                say(f"? {folder}  # {(alone + sum(others)) / GIB:.1f} GiB, last used {used}")
        return
    wanted = [line.split("  # ")[0].split(" ", 1) for line in request.splitlines() if line.startswith(("delete ", "keep ", "unmark "))]
    use = processes()
    if in_use(ROOT / "workspaces", use):
        raise WorkerError("a job of the old script still runs, and it does not name everything that it uses. Nothing was marked")
    for answer, folder in wanted:
        folder = Path(folder)
        cache = SMALL and folder.parent in pull_request_caches()
        if not (cache and is_ready(folder) and marked(folder) if answer == "unmark" else folder in found):
            say(f"skipped {folder}: not in the list")
        elif in_use(folder, use):
            say(f"skipped {folder}: a process uses it")
        elif cache and not pull_requests_idle(use):
            say(f"skipped {folder}: a pull request job runs")
        elif answer == "unmark":
            with lock(ROOT / "cleanup.lock"):  # Or a clean-up could have begun to delete it.
                if is_ready(folder):
                    (folder / OWNER).unlink()
                    (folder / READY).unlink()
                    say(f"unmark {folder}")
        else:
            if answer == "keep":
                (folder / READY).touch()
            mark(folder)
            say(f"{answer} {folder}")
    clean_on_request("")


def remove(folders):
    """Delete the folders of a job script that ends. What is left keeps its mark, and the next clean-up goes on."""
    for folder in map(Path, folders):
        try:
            delete(folder.resolve())
        except FileNotFoundError:
            pass
        except OSError as error:
            say(f"The next clean-up of the fleet removes the rest of {folder}: {error}")


def make_folders():
    """Any job has made these, so on a full disk there is nothing left to make."""
    for folder in (WORKSPACES, SHARED):
        folder.mkdir(parents=True, exist_ok=True)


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
    used = float("nan")
    with best_effort("the clean-up"):
        used = clean()
    if free_space() < MIN_FREE:
        raise WorkerError(shortage(used))


@contextlib.contextmanager
def workspace(repo, clean_first, others=lambda slot: ()):
    """Hold a workspace for a job, and with it the folders that `others` chooses. All of it takes the lock once."""
    make_folders()
    require_space()
    use = workplaces()  # Before the lock, for which other jobs wait.
    with lock(ROOT / "workspace.lock"):
        lease = None
        for slot in reversed(fleet_folders(WORKSPACES)):
            # A process that outlived its job can still write there. If nobody can tell, the lock decides.
            if slot.name.startswith(repo + "-") and is_ready(slot) and not in_use(slot, use):
                with contextlib.suppress(OSError):  # Without its lock file nobody can use it. The clean-up removes it.
                    lease = lock(slot / "lock", wait=False, create=False)
                if lease:
                    break
        if lease and clean_first:  # The clean-up deletes that one.
            lease.close()
            lease = None
            with best_effort("giving up the warm workspace"):
                retire(slot)
        # Never reject a job because every warm workspace is in use. The clean-up trims the burst.
        if not lease:
            slot = create(WORKSPACES, repo)
            lease = lock(slot / "lock")
        folders = slot, *others(slot)
        files = [hold(folder) for folder in folders]
    try:
        with lease:
            os.utime(slot)
            try:
                yield folders if len(folders) > 1 else slot
            finally:
                for file in files:
                    os.close(file)
                with best_effort("leaving the workspace"):
                    os.utime(slot)
                    # Bazel and other servers outlive their command. Their paths name the workspace.
                    subprocess.run(["pkill", "-f", slot.name], check=False)
    finally:
        with best_effort("starting the clean-up"):
            clean_in_background()


def shared(name):
    """Return the folder of this name that all workspaces share, so that a job does not fetch everything again."""
    found = [folder for folder in fleet_folders(SHARED) if folder.name[:-9] == name and is_ready(folder)]
    folder = found[-1] if found else create(SHARED, name)
    if not found:  # An empty one is complete.
        (folder / READY).touch()
    os.utime(folder)  # The least recently used goes first.
    return folder


def record_branch(slot, branch):
    """Remember which branches used a workspace, and with the file's time when the last job began."""
    branches = slot / "branches"
    known = set(branches.read_text().splitlines()) if branches.is_file() else set()
    branches.write_text("".join(name + "\n" for name in sorted({*known, branch})))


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
           "env": {name: os.environ[name] for name in ("data_fleet", "JOB_BASE_URL", "data_clean", "data_mark") if name in os.environ}}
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
    """Link the Git packs of this repository's newest workspace, so they are not sent again, if they are whole."""
    linked = []
    with lock(ROOT / "workspace.lock"):  # No clean-up chooses the other workspace meanwhile.
        siblings = [slot for slot in fleet_folders(WORKSPACES) if slot.name.startswith(repo + "-") and is_ready(slot)]
        if not siblings:
            return
        listed = read_text(siblings[-1] / "snapshots")
        for pack in (siblings[-1] / "src" / ".git" / "objects" / "pack").glob("pack-*"):
            linked.append(src / ".git" / "objects" / "pack" / pack.name)
            os.link(pack, linked[-1])
    if whole(listed, src, env):
        snapshots.write_text(listed)
    else:  # A job can damage its own workspace. All files come from the client then.
        for pack in linked:
            pack.unlink()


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
                pack.unlink()  # The command finds its temporary folder empty.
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
    # A new store each week bounds its size. Packages are linked from it, so an install writes no file again.
    def others(slot):
        return (shared("store-" + time.strftime("%G-%V")), shared("downloads"),
                create(TEMPORARY[0], "xyops-" + slot.name[-8:]))  # Short, because socket paths have a limit.

    with workspace(manifest["repo"], manifest["clean"], others) as (slot, store, downloads, job_dir):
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
            "pnpm_config_store_dir": str(store),  # pnpm 11 and later ignore npm_config_ names.
            "FLEET_DOWNLOADS": str(downloads),
            "PYTHONUNBUFFERED": "1",
        }
        reused = is_ready(slot)
        try:
            if not reused:
                new_repository(manifest, src, env)
                share_packs(manifest["repo"], snapshots, src, env)
            receive_pack(manifest, snapshots, src, env, job_dir)
            checkout(manifest, src, env)
            with snapshots.open("a") as file:
                print(manifest["head"], manifest["index"], manifest["tree"], file=file)
            (slot / READY).touch()  # Git has compared the checkout with the client's.
            cwd = (src / manifest["cwd"]).resolve()
            if (cwd != src and src not in cwd.parents) or not cwd.is_dir():
                raise WorkerError("working directory is outside the snapshot or missing")
            toolchain(src, cwd, env, system, arch)
            installed = setup(manifest, slot / "setup", src, cwd, env)
        except GitError as error:
            with best_effort("giving up the workspace"):
                retire(slot)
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
        script = sys.argv[1:2]  # A job script asks for its own folders or for a clean-up, and has no input to send.
        if getpass.getuser() == JOB_ACCOUNT:
            if not script:
                stop_when_input_closes()
        elif os.path.exists(SWITCH_ACCOUNT):
            sys.exit(run_as_job_account())
        elif sys.platform == "darwin":  # Whoever this is, their files are not the fleet's.
            raise WorkerError(f"this Mac has no {JOB_ACCOUNT} account for fleet jobs")
        if script == ["remove"]:
            sys.exit(remove(sys.argv[2:]))
        if script == ["clean"]:
            make_folders()
            running = lock(ROOT / "cleanup.lock", wait=False)
            if running:  # Nobody else has it. At the start of a job, one clean-up at a time is enough.
                running.close()
                clean_in_background()
            sys.exit()
        if "data_mark" in os.environ:
            sys.exit(mark_old_folders(os.environ["data_mark"]))
        if "data_clean" in os.environ:
            sys.exit(clean_on_request(os.environ["data_clean"]))
        sys.exit(execute())
    except Stopped:
        sys.exit(130)
    except (WorkerError, OSError, ValueError, KeyError) as error:
        print(f"fleet worker: {error}", file=sys.stderr, flush=True)
        sys.exit(1)
