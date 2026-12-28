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
PATIENCE = 900  # Seconds. The wait counts toward the time limit of the job. An argument replaces it.


def pressure(folder):
    """Return the share of time in which work waited for the disk, or half of it for CPU.

    Work often waits a moment for a CPU when all of them are busy, which is what we want.
    """
    cpu, io = (float((folder / name).read_text().split("avg10=", 1)[1].split()[0]) for name in ("cpu", "io"))
    return max(cpu / 2, io)


def expire(*_):
    raise TimeoutError


def admit(lock_path, folder=Path("/proc/pressure"), *, patience=PATIENCE, settle=None):
    began = time.monotonic()
    previous = signal.signal(signal.SIGALRM, expire)
    signal.setitimer(signal.ITIMER_REAL, patience)
    try:
        with open(lock_path, "a") as turn:
            fcntl.flock(turn, fcntl.LOCK_EX)  # The kernel serves waiting jobs in order.
            while (load := pressure(folder)) >= LIMIT:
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
        waited = admit(f"/run/lock/ci-admit-turn-{os.getuid()}.lock",
                       patience=int(sys.argv[1]) if len(sys.argv) > 1 else PATIENCE)
        print(f"Waited {waited:.0f} s for ubuntu-main to have room", flush=True)
    except (OSError, ValueError, IndexError) as error:  # Never fail a job over this.
        print(f"ci-admit: {error}", file=sys.stderr, flush=True)
