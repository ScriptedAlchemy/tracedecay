#!/usr/bin/env python3
"""Run queued checks inside one Fabric guest, or across the members of one Span, until told to stop.

The submitter writes JSON lines on stdin. A line with "bytes" is followed by that many bytes.
  {"op": "bundle", "bytes": N}          a tar of the files every check needs
  {"op": "probe", "member": NAME, "target": NAME or ""}
  {"op": "run", "key": K, "target": NAME or "", "slot": S, "minutes": M, "args": [...], "bytes": N}
  {"op": "stop"}                        finish the running checks and exit
It answers on stdout in the same framing.
  {"event": "ready"}
  {"event": "member", "member": NAME, "boot": ID, "cpus": N, "memtotal_kib": N, "disk_bytes": N}
  {"event": "note", "key": K, "bytes": N}                               the check's latest log line
  {"event": "done", "key": K, "exit": N or null, "phase": P, "bytes": N}    the check's log
"target" names the Span member that runs the process. An empty target stays in this guest.
"""
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tarfile
import threading

ROOT = Path(os.environ.get("FABRIC_POOL_ROOT", "/tmp/pool"))
ENV = ["/usr/bin/env", "--default-signal=INT,QUIT"] if sys.platform == "linux" else ["/usr/bin/env"]

stdin = sys.stdin.buffer
stdout = sys.stdout.buffer
writing = threading.Lock()
workers = set()
leaving = threading.Event()
# Span places a process on another member only when its stdin is /dev/null opened for reading alone.
NULL = open(os.devnull, "rb")


def emit(event, payload=b""):
    if payload:
        event["bytes"] = len(payload)
    with writing:
        stdout.write(json.dumps(event).encode() + b"\n" + payload)
        stdout.flush()


# A shell in this guest sets the target and execs the command, so a Span that refuses the placement
# says why on the command's stderr instead of failing the exec with a bare error.
PLACE = 'export FABRIC_SPAN_TARGET=$1; shift; exec "$@"'


def placed(target, command):
    return ["bash", "-c", PLACE, "place", target, *ENV, *command]


def local_env():
    """Span keeps an exec local when its environment names private scratch, so those values stay behind."""
    env = {name: value for name, value in os.environ.items()
           if name not in ("TMPDIR", "FABRIC_SPAN_TARGET") and "/span-local" not in value and "/dev/shm" not in value}
    env["FABRIC_SPAN"] = "local"
    return env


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
    with tarfile.open(fileobj=source, mode="r|") as tar:
        tar.extractall(ROOT, filter="data")
    source.read()
    for name in ("checks", "out"):
        (ROOT / name).mkdir(exist_ok=True)


def probe(op):
    event = dict(event="member", member=op["member"])
    try:
        found = subprocess.run(placed(op["target"], ["bash", str(ROOT / "worker"), "--probe"]), env=local_env(),
                               cwd=ROOT, stdin=NULL, capture_output=True, text=True, timeout=300)
    except (OSError, subprocess.TimeoutExpired) as error:
        emit(dict(event, error=str(error)[:2000]))
        return
    try:
        boot, cpus, memory, disk = found.stdout.split()
        event.update(boot=boot, cpus=int(cpus), memtotal_kib=int(memory), disk_bytes=int(disk))
    except ValueError:
        event["error"] = (found.stderr or found.stdout or f"exit {found.returncode}")[-2000:]
    emit(event)


def end(worker):
    try:
        os.killpg(worker.pid, signal.SIGKILL)
    except OSError:
        pass


def take(path):
    try:
        data = path.read_bytes()
        path.unlink()
        return data
    except OSError:
        return b""


def run(op):
    key, out = op["key"], ROOT / "out"
    command = placed(op["target"], ["bash", str(ROOT / "worker"), key, op["slot"], str(op["minutes"]), *op["args"]])
    try:
        worker = subprocess.Popen(command, env=local_env(), cwd=ROOT, stdin=NULL,
                                  stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, start_new_session=True)
    except OSError as error:
        emit(dict(event="done", key=key, exit=None, phase="setup"), f"Could not start the worker: {error}\n".encode())
        return
    workers.add(worker)
    if leaving.is_set():
        end(worker)
    shown = b""
    while True:
        try:
            _, errors = worker.communicate(timeout=30)
            break
        except subprocess.TimeoutExpired:
            try:
                latest = (out / f"{key}.now").read_bytes().strip()[-400:]
            except OSError:
                latest = b""
            if latest and latest != shown:
                shown = latest
                emit(dict(event="note", key=key), latest)
    workers.discard(worker)
    status = take(out / f"{key}.exit").split()
    log = take(out / f"{key}.log")
    event = dict(event="done", key=key, exit=None, phase="setup", worker=worker.returncode,
                 guest=take(out / f"{key}.guest").decode(errors="replace"))
    if len(status) == 2 and status[0].isdigit():
        event.update(exit=int(status[0]), phase=status[1].decode())
    else:
        log += b"\nThe worker exited " + str(worker.returncode).encode() + b" without a result.\n"
    if errors:
        log += b"\nWorker stderr:\n" + errors[-20000:]
    take(out / f"{key}.now")
    emit(event, log)


def main():
    threads = []
    stopped = False
    for line in iter(stdin.readline, b""):
        op = json.loads(line)
        if op["op"] == "bundle":
            unpack(op["bytes"])
            emit(dict(event="ready"))
            continue
        if op["op"] == "stop":
            stopped = True
            break
        if op["op"] == "run":
            (ROOT / "checks" / op["key"]).write_bytes(Exactly(op["bytes"]).read())
        thread = threading.Thread(target=run if op["op"] == "run" else probe, args=(op,))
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
