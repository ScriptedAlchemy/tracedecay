#!/usr/bin/env python3
"""Let one job at a time start on ubuntu-main, and only while the machine has room.

xyOps reads the load once a minute, so one good reading admits every waiting job. Each job
calls this first. It holds the turn until the machine keeps up, and passes the turn on after
the new job's own load has had time to show.
"""

import fcntl
import os
import signal
import subprocess
import sys
import time
from pathlib import Path

LIMIT = 20  # Percent of the last ten seconds, as in ci-pressure.sh.
# ubuntu-main sees 128 CPUs, but they are two threads on each of 64 cores. Beyond this share, jobs
# share cores and each takes up to 2.3 times as long. Pressure does not show that.
BUSY_LIMIT = 60
PATIENCE = 900  # Seconds. The wait counts toward the time limit of the job. An argument replaces it.


def pressure(folder):
    """Return the larger share of time in which work waited for CPU or disk."""
    readings = [(folder / name).read_text().split("avg10=", 1)[1].split()[0] for name in ("cpu", "io")]
    return max(map(float, readings))


def busy(seconds=1):
    """Return the percentage of CPU time in use."""
    def times():
        ticks = [int(value) for value in Path("/proc/stat").read_text().split("\n", 1)[0].split()[1:9]]
        return ticks[3] + ticks[4], sum(ticks)  # Idle and waiting for the disk, then all.

    idle, total = times()
    time.sleep(seconds)
    later_idle, later_total = times()
    return 100 * (1 - (later_idle - idle) / (later_total - total))


def expire(*_):
    raise TimeoutError


def report_progress(expected, job):
    """Print the share of the job's usual duration that has passed, as xyOps expects it, until the job ends."""
    if os.fork():
        return
    try:
        began, shown = time.monotonic(), 0
        while True:
            os.kill(job, 0)  # Raises once the job is gone. Its output must not stay open after that.
            percent = min(95, int(100 * (time.monotonic() - began) / expected))
            if percent > shown:
                print(f"{percent}%", flush=True)
                shown = percent
            time.sleep(1)
    finally:
        os._exit(0)


def admit(lock_path, folder=Path("/proc/pressure"), *, patience=PATIENCE, settle=None):
    began = time.monotonic()
    previous = signal.signal(signal.SIGALRM, expire)
    signal.setitimer(signal.ITIMER_REAL, patience)
    try:
        with open(lock_path, "a") as turn:
            fcntl.flock(turn, fcntl.LOCK_EX)  # The kernel serves waiting jobs in order.
            while (load := pressure(folder)) >= LIMIT or busy() >= BUSY_LIMIT:
                time.sleep(1)
            if settle is None:  # Seconds until the next start, longer as the machine fills up.
                settle = 1 + load / 4
            # The child keeps the lock while this job starts.
            subprocess.Popen(["sleep", str(settle)], pass_fds=[turn.fileno()], start_new_session=True,
                             stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except TimeoutError:
        pass
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, previous)
    return time.monotonic() - began


if __name__ == "__main__":
    try:
        if (expected := int(os.environ.get("data_expected") or 0)) > 0:  # From bridge.py.
            report_progress(expected, os.getppid())
        waited = admit(f"/run/lock/ci-admit-turn-{os.getuid()}.lock",
                       patience=int(sys.argv[1]) if len(sys.argv) > 1 else PATIENCE)
        print(f"Waited {waited:.0f} s for ubuntu-main to have room", flush=True)
    except (OSError, ValueError, IndexError) as error:  # Never fail a job over this.
        print(f"ci-admit: {error}", file=sys.stderr, flush=True)
