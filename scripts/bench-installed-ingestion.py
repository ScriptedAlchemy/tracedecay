"""Compare one and four CPUs in a disposable Linux guest with installed packages."""

import argparse
import json
import math
import os
import statistics
import sys
import tempfile
import time
from collections import defaultdict
from pathlib import Path


def calibrate():
    """Time fixed CPU work. A busy host slows it even when the guest looks idle."""
    start = time.perf_counter()
    total = 0
    for value in range(2_000_000):
        total += value
    return 1000 * (time.perf_counter() - start)


def footprint():
    processes = {}
    for path in Path("/proc").glob("[0-9]*"):
        try:
            if int((path / "statm").read_text().split()[1]):
                processes[path.name] = (path / "comm").read_text().strip()
        except (ProcessLookupError, FileNotFoundError):
            continue
    steal = int(Path("/proc/stat").read_text().split("\n", 1)[0].split()[8])
    return dict(load=os.getloadavg(), stealTicks=steal, calibrationMs=calibrate(), uptime=Path("/proc/uptime").read_text().split()[0],
                processes=processes)


def trial(mode, cpus):
    env = dict(os.environ, TD_PARITY_BENCH="1", TD_INGESTION_MODE=mode)
    if mode == "hosted":
        env.pop("TD_INGESTION_CLI", None)
    if mode == "standalone":
        for key in ("T3_ROOT", "T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE", "TD_QUALIFY_SHA256"):
            env.pop(key, None)
    command = ["taskset", "-c", ",".join(map(str, cpus)), "bash",
               ".github/tools/remote-canary/node-test.sh", "plugin/t3/test/ingestion.mjs"]
    before = footprint()
    with tempfile.TemporaryFile(mode="w+") as log:
        start = time.monotonic()
        pid = os.posix_spawnp(command[0], command, env,
                              file_actions=[(os.POSIX_SPAWN_DUP2, log.fileno(), 1)])
        _, status, usage = os.wait4(pid, 0)
        wall = time.monotonic() - start
        log.seek(0)
        output = log.read()
    after = footprint()
    code = os.waitstatus_to_exitcode(status)
    phases = [json.loads(line.split("timings ", 1)[1]) for line in output.splitlines()
              if "timings {" in line and not code]
    record = dict(mode=mode, cpus=cpus, before=before, after=after, status=code, phases=phases,
                  wallS=wall, userS=usage.ru_utime, systemS=usage.ru_stime,
                  peakProcessKiB=usage.ru_maxrss, readBlocks=usage.ru_inblock, writeBlocks=usage.ru_oublock)
    print(json.dumps(record), flush=True)
    if code or [(p["mode"], p["cpus"], p["phase"]) for p in phases] != [(mode, len(cpus), i) for i in range(2)]:
        print(output, file=sys.stderr)
        raise SystemExit("Installed workload failed or returned incomplete measurements")
    if before["processes"] != after["processes"]:
        raise SystemExit("Guest processes changed during the sample")
    return record


def summarize(runs):
    metrics = defaultdict(list)
    for run in runs:
        cold, restart = run["phases"]
        for key in ("wallS", "userS", "systemS", "peakProcessKiB", "readBlocks", "writeBlocks"):
            metrics[key].append(run[key])
        ticks = sum(row["cpuTicks"] for row in cold["idleWork"])
        metrics["idleCpuMs"].append(1000 * ticks / cold["ticksPerSecond"])
        for phase in run["phases"]:
            for key, values in phase["samples"].items():
                metrics[key].extend(values)
            if phase["queueMs"]:
                metrics["queueMs"].extend(phase["queueMs"])
        if "hooks" in cold["samples"]:
            elapsed = sum(sum(p["samples"]["hooks"]) for p in run["phases"])
            metrics["ackPerSec"].append(1000 * restart["rowsPerStore"] / elapsed)
        if "hosted" in cold:
            elapsed = sum(cold["samples"]["hosted-commit"])
            metrics["hostedBurstPerSec"].append(2000 * cold["rounds"] / elapsed)
    return {key: dict(n=len(values), median=statistics.median(values), minimum=min(values),
                      maximum=max(values), p95=sorted(values)[math.ceil(.95 * len(values)) - 1])
            for key, values in metrics.items()}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--iterations", type=int, default=5, help="runs per mode and CPU count; 1 is the short check")
    iterations = parser.parse_args().iterations
    if iterations < 1:
        parser.error("--iterations must be positive")
    cpus = sorted(os.sched_getaffinity(0))[:4]
    if len(cpus) != 4 or os.environ.get("TD_INGESTION_PROBE") == "1":
        raise SystemExit("Provide four CPUs and disable the diagnostic probe")
    runs = defaultdict(list)
    for iteration in range(iterations):
        for mode in ("standalone", "hosted", "both"):
            for mask in ((cpus, cpus[:1]) if iteration % 2 else (cpus[:1], cpus)):
                runs[mode, len(mask)].append(trial(mode, mask))
    for (mode, count), samples in runs.items():
        print(json.dumps(dict(mode=mode, cpus=count, summary=summarize(samples))))


if __name__ == "__main__":
    main()
