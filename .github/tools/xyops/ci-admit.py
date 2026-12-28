#!/usr/bin/env python3
"""Let one job at a time start on ubuntu-main, and only while the machine has room.

xyOps reads the load once a minute, so one good reading admits every waiting job. Each job
calls this first. It holds the turn until the machine keeps up, and passes the turn on after
the new job's own load has had time to show.
"""

import fcntl
import os
import subprocess
import sys
import time
from pathlib import Path

LIMIT = 20  # Percent of the last ten seconds, as in ci_pressure.
SETTLE = 10  # Seconds between two starts.
PATIENCE = 900  # Seconds. The wait counts toward the time limit of the job. An argument replaces it.


def pressure(folder):
    """Return the larger share of time in which work waited for CPU or disk."""
    readings = [(folder / name).read_text().split("avg10=", 1)[1].split()[0] for name in ("cpu", "io")]
    return max(map(float, readings))


def admit(lock_path, folder=Path("/proc/pressure"), *, patience=PATIENCE, settle=SETTLE):
    began = time.monotonic()
    with open(lock_path, "a") as turn:
        while time.monotonic() - began < patience:
            try:
                fcntl.flock(turn, fcntl.LOCK_EX | fcntl.LOCK_NB)
                if pressure(folder) < LIMIT:
                    # The child keeps the lock while this job starts.
                    subprocess.Popen(["sleep", str(settle)], pass_fds=[turn.fileno()], start_new_session=True,
                                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                    break
            except BlockingIOError:
                pass  # Another job has the turn.
            time.sleep(min(1, patience))
    return time.monotonic() - began


if __name__ == "__main__":
    try:
        waited = admit(f"/run/lock/ci-admit-{os.getuid()}.lock",
                       patience=int(sys.argv[1]) if len(sys.argv) > 1 else PATIENCE)
        print(f"Waited {waited:.0f} s for ubuntu-main to have room", flush=True)
    except (OSError, ValueError, IndexError) as error:  # Never fail a job over this.
        print(f"ci-admit: {error}", file=sys.stderr, flush=True)
