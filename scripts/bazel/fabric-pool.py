#!/usr/bin/env python3
"""Run queued checks inside one Fabric guest, or across the members of one Span, until told to stop.

The submitter writes JSON lines on stdin. A line with "bytes" is followed by that many bytes.
  {"op": "bundle", "bytes": N}          a tar of the worker script and the history every check needs
  {"op": "run", "key": K, "minutes": M, "kinds": SLOTS, "sizing": NUMBERS, "args": [...], "bytes": N}
  {"op": "stop"}                        finish the running checks and exit
It answers on stdout in the same framing.
  {"event": "ready"}
  {"event": "placed", "key": K, "bytes": N}                        the guest the check landed in
  {"event": "note", "key": K, "bytes": N}                          the check's latest log line
  {"event": "done", "key": K, "worker": N, "guest": TEXT, "bytes": N}   the check's log
No request names a machine. In a Span every check is a declared heavy job, which Span places on the
member with the fewest of them for its CPUs. "guest" holds what the worker wrote about the guest it
landed in and its verdict.
"""
import base64
import itertools
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tarfile
import threading

ROOT = Path(os.environ.get("FABRIC_POOL_ROOT", "/tmp/pool"))
# A Span's /tmp is shared storage that can fail under the whole Span. Each native member has this
# directory on its own disk, so the logs collected here outlast that storage.
PRIVATE = Path("/span-local")
OUT = (PRIVATE if PRIVATE.is_dir() else ROOT) / "pool-out"
# Span keeps an exec local when its environment names a member's private scratch.
ENVIRONMENT = {name: value for name, value in os.environ.items()
               if name != "FABRIC_SPAN" and str(PRIVATE) not in value and "/dev/shm" not in value}
# Any hint of 15 seconds or more declares a heavy job, and Span accepts at most an hour.
ENVIRONMENT["FABRIC_SPAN_COST"] = "cpu:10m"

stdin = sys.stdin.buffer
stdout = sys.stdout.buffer
writing = threading.Lock()
workers = set()
leaving = threading.Event()
# Span places a process on another member only when its stdin is /dev/null opened for reading alone
# and its stdout and stderr are files, so each worker writes to two files here.
NULL = open(os.devnull, "rb")


def emit(event, payload=b""):
    if payload:
        event["bytes"] = len(payload)
    with writing:
        stdout.write(json.dumps(event).encode() + b"\n" + payload)
        stdout.flush()


class Exactly:
    """The next `left` bytes of stdin."""

    def __init__(self, left):
        self.left = left

    def read(self, size=-1):
        size = self.left if size < 0 else min(size, self.left)
        data = stdin.read(size)
        if len(data) != size:
            raise EOFError("stdin ended inside a payload")
        self.left -= size
        return data


def unpack(size):
    source = Exactly(size)
    ROOT.mkdir(parents=True, exist_ok=True)
    OUT.mkdir(parents=True, exist_ok=True)
    with tarfile.open(fileobj=source, mode="r|") as tar:
        tar.extractall(ROOT, filter="data")
    source.read()
    return (ROOT / "worker").read_text()


def end(worker):
    try:
        os.killpg(worker.pid, signal.SIGKILL)
    except OSError:
        pass


def run(op, worker_script, script):
    key = op["key"]
    log, guest = OUT / f"{key}.log", OUT / f"{key}.guest"
    command = ["bash", "-c", worker_script, "worker", key, str(op["minutes"]), op["kinds"], op["sizing"],
               base64.b64encode(script).decode(), *op["args"]]
    try:
        with log.open("wb") as out, guest.open("wb") as facts:
            worker = subprocess.Popen(command, env=ENVIRONMENT, cwd="/", stdin=NULL, stdout=out, stderr=facts,
                                      start_new_session=True)
    except OSError as error:
        emit(dict(event="done", key=key, worker=None, guest=""), f"Could not start the worker: {error}\n".encode())
        return
    workers.add(worker)
    if leaving.is_set():
        end(worker)
    shown = b""
    placed = False
    for tick in itertools.count(1):
        try:
            worker.wait(timeout=5)
            break
        except subprocess.TimeoutExpired:
            if not placed and b"\nwaited=" in guest.read_bytes():
                placed = True
                emit(dict(event="placed", key=key), guest.read_bytes())
            latest = tail_line(log) if tick % 6 == 0 else b""
            if latest and latest != shown:
                shown = latest
                emit(dict(event="note", key=key), latest)
    workers.discard(worker)
    emit(dict(event="done", key=key, worker=worker.returncode, guest=guest.read_text(errors="replace")),
         log.read_bytes())
    log.unlink()
    guest.unlink()


def tail_line(path):
    """The last line with text in a log that may still be growing."""
    with path.open("rb") as log:
        log.seek(max(0, path.stat().st_size - 4096))
        lines = [line.strip() for line in log.read().replace(b"\r", b"\n").split(b"\n")]
    return next((line[-400:] for line in reversed(lines) if line), b"")


def main():
    threads = []
    stopped = False
    worker_script = None
    for line in iter(stdin.readline, b""):
        op = json.loads(line)
        if op["op"] == "bundle":
            worker_script = unpack(op["bytes"])
            emit(dict(event="ready"))
        elif op["op"] == "stop":
            stopped = True
            break
        else:
            thread = threading.Thread(target=run, args=(op, worker_script, Exactly(op["bytes"]).read()))
            thread.start()
            threads.append(thread)
    if not stopped:
        # The submitter is gone, so nobody can receive these results.
        leaving.set()
        for worker in list(workers):
            end(worker)
    for thread in threads:
        thread.join()
    return 0 if stopped else 1


if __name__ == "__main__":
    sys.exit(main())
