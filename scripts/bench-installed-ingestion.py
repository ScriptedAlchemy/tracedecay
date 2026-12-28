"""Compare one and four CPUs in a disposable Linux guest with installed packages."""

import argparse
import json
import math
import os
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


def trial(mode, cpus, *, check_only=False):
    env = dict(os.environ, TD_PARITY_BENCH="1", TD_INGESTION_MODE=mode)
    if mode == "hosted":
        env.pop("TD_INGESTION_CLI", None)
    if mode == "standalone":
        for key in ("T3_ROOT", "T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE", "TD_QUALIFY_SHA256"):
            env.pop(key, None)
    command = ["taskset", "-c", ",".join(map(str, cpus)), "bash",
               ".github/tools/remote-canary/node-test.sh", "plugin/t3/test/benchmarks/ingestion.bench.ts"]
    before = None if check_only else footprint()
    with tempfile.TemporaryFile(mode="w+") as log:
        start = time.monotonic()
        pid = os.posix_spawnp(command[0], command, env,
                              file_actions=[(os.POSIX_SPAWN_DUP2, log.fileno(), 1)])
        _, status, usage = os.wait4(pid, 0)
        wall = time.monotonic() - start
        log.seek(0)
        output = log.read()
    after = None if check_only else footprint()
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
    if not check_only and before["processes"] != after["processes"]:
        raise SystemExit("Guest processes changed during the sample")
    return record


def describe(values):
    """Omit p95 below 40 samples, where nearest rank is the maximum or close to it."""
    ordered = sorted(values)
    n = len(ordered)
    if not n:
        raise ValueError("No measurements to summarize")
    mid = n // 2
    median = ordered[mid] if n % 2 else (ordered[mid - 1] + ordered[mid]) / 2
    result = dict(n=n, median=median, minimum=ordered[0], maximum=ordered[-1])
    if n >= 40:
        result["p95"] = ordered[math.ceil(.95 * n) - 1]
    return result


def summarize(runs):
    metrics = defaultdict(list)
    for run in runs:
        cold, restart = run["phases"]
        for key in ("wallS", "userS", "systemS", "peakProcessKiB", "readBlocks", "writeBlocks"):
            metrics[f"scenario.{key}"].append(run[key])
        previous_rows = previous_bytes = 0
        for phase in (cold, restart):
            initial = "restart" if phase["phase"] else "cold"
            expected = ["startup", initial]
            if phase is cold:
                expected += ["idle"] + ["burst"] * phase["rounds"]
            elif run["mode"] != "hosted":
                expected.append("recovery")
            if [item["stage"] for item in phase["intervals"]] != expected:
                raise ValueError("Missing or reordered ingestion intervals")
            for interval in phase["intervals"]:
                stage = interval["stage"]
                prefix = initial + ".startup" if stage == "startup" else stage
                samples = interval["samples"]
                for key, values in samples.items():
                    metrics[f"{prefix}.{key}Ms"].extend(values)
                if stage == "idle":
                    elapsed, = samples["elapsed"]
                    # Several host children can share a role. Count one sample per role per trial.
                    ticks = defaultdict(int)
                    for row in phase["idleWork"]:
                        role = row["role"]
                        ticks[f"{role}.selfCpuMs"] += row["selfCpuTicks"]
                        ticks[f"{role}.waitedCpuMs"] += row["waitedCpuTicks"]
                    for name, value in ticks.items():
                        metrics[f"idle.{name}"].append(1000 * value / phase["ticksPerSecond"])
                    cpu_ms = 1000 * sum(ticks.values()) / phase["ticksPerSecond"]
                    metrics["idle.cpuMs"].append(cpu_ms)
                    metrics["idle.cpuPercentOfOneCore"].append(100 * cpu_ms / elapsed)
                if stage == "startup" and "hosted" in phase:
                    metrics[f"{prefix}.readyMs"].append(phase["readyMs"])
                    # The worker drains the backlog while the host starts, so this span covers both.
                    metrics[f"{initial}.startupAndBacklog.firstWaitMs"].append(phase["firstWaitMs"])
                if stage not in ("cold", "burst", "restart"):
                    continue
                rows, size = interval["rows"], interval["bytes"]
                if rows != (2 * phase["count"] if stage == "cold" else 2) or size <= 0:
                    raise ValueError("Invalid ingestion interval size")
                previous_rows += rows
                previous_bytes += size
                if run["mode"] != "hosted":
                    if len(interval["queueMs"]) != rows:
                        raise ValueError("Missing hook queue measurements")
                    metrics[f"{prefix}.queueMs"].extend(interval["queueMs"])
                    elapsed, = samples["hooks"]
                    metrics[f"{prefix}.cliSubmissionsPerSec"].append(1000 * rows / elapsed)
                    metrics[f"{prefix}.cliSubmissionBytesPerSec"].append(1000 * size / elapsed)
                if stage == "burst" and "hosted" in phase:
                    elapsed, = samples["hosted-commit"]
                    metrics["burst.hostedPerSec"].append(1000 * rows / elapsed)
            if (previous_rows, previous_bytes) != (phase["rowsPerStore"], phase["bytesPerStore"]):
                raise ValueError("Interval totals disagree with the verified store")
    return {key: describe(values) for key, values in metrics.items()}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--iterations", type=int, default=5, help="runs per mode and CPU count; 1 is the short check")
    parser.add_argument("--check-standalone", action="store_true",
                        help="check installed recovery and reporting once, without claiming a controlled comparison")
    args = parser.parse_args()
    iterations = args.iterations
    if iterations < 1:
        parser.error("--iterations must be positive")
    cpus = sorted(os.sched_getaffinity(0))[:4]
    if os.environ.get("TD_INGESTION_PROBE") == "1":
        raise SystemExit("Disable the diagnostic probe for timing measurements")
    if args.check_standalone:
        run = trial("standalone", cpus, check_only=True)
        print(json.dumps(dict(mode="standalone", checkOnly=True, summary=summarize([run]))))
        return
    if len(cpus) != 4:
        raise SystemExit("Provide four CPUs for the controlled comparison")
    runs = defaultdict(list)
    for iteration in range(iterations):
        for mode in ("standalone", "hosted", "both"):
            for mask in ((cpus, cpus[:1]) if iteration % 2 else (cpus[:1], cpus)):
                runs[mode, len(mask)].append(trial(mode, mask))
    for (mode, count), samples in runs.items():
        print(json.dumps(dict(mode=mode, cpus=count, summary=summarize(samples))))


if __name__ == "__main__":
    main()
