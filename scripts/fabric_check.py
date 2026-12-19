"""Run Bazel-declared, standard-library Python suites on Fabric workers."""

import argparse
import concurrent.futures
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time

IMAGE = "python@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016"
GUEST_MIB = 16 * 1024
SUITES = (
    "remote-brain-retirement-check",
    "check-sqlite-plan-stability",
    "measure-unused-tool-context",
    "check-rusqlite-storage-boundary",
)
GUEST = """
import hashlib, importlib.util, json, pathlib, sys, tempfile, unittest
payload = sys.stdin.buffer.read()
results = {}
with tempfile.TemporaryDirectory() as directory:
    for name, source in json.loads(payload).items():
        if pathlib.Path(name).name != name or not name.endswith('.py'):
            raise ValueError(name)
        path = pathlib.Path(directory, name)
        path.write_text(source)
        if not name.startswith('test-'):
            continue
        spec = importlib.util.spec_from_file_location(path.stem, path)
        module = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = module
        spec.loader.exec_module(module)
        tests = unittest.defaultTestLoader.loadTestsFromModule(module)
        result = unittest.TextTestRunner(verbosity=1).run(tests)
        if not result.testsRun or result.skipped or not result.wasSuccessful():
            sys.exit(1)
        results[name] = result.testsRun
print(json.dumps([hashlib.sha256(payload).hexdigest(), results]))
"""


def providers(names, network="direct"):
    status = json.loads(subprocess.check_output(["fabric", "status", "--json"]))
    ready = {}
    for host in status["machines"]:
        if (host["state"] == "ready" and "native-vm" in host["backends"]
                and host["platform"] == "linux" and host["architecture"] == "arm64"
                and (network == "isolated" or host.get("directNetworking"))
                and not host.get("nativeAdmissionRefusal") and host["freeSlots"] and host["freeCores"]
                and min(host["freeMemoryMiB"], host["freeGuestBudgetMiB"], host["maxGuestMemoryMiB"]) >= GUEST_MIB):
            if host["name"] in ready:
                raise ValueError(f"Ambiguous provider {host['name']}")
            ready[host["name"]] = host["id"]
    selected = names or sorted(ready)[:len(SUITES)]
    if not selected or len(selected) > len(SUITES) or set(selected) - ready.keys():
        raise ValueError(f"Choose 1 to {len(SUITES)} ready Linux ARM64 providers with 16 GiB free from {sorted(ready)}")
    if len({ready[name] for name in selected}) != len(selected):
        raise ValueError("Each worker needs a distinct provider")
    return [(name, ready[name]) for name in selected]


def run(provider, suites, root=None, network="direct"):
    name, identity = provider
    files = {}
    for suite in suites:
        for filename in (suite + ".py", "test-" + suite + ".py"):
            files[filename] = Path(__file__).with_name(filename).read_text()
    payload = json.dumps(files).encode()
    start = time.monotonic()
    command = [
        "fabric", "run", "--no-project", "--stdin", "--on", name,
        *(["--root", root, "--deadline", "15m"] if root else ["--image", IMAGE]),
        "--platform", "linux/arm64", "--network", network,
        "--cpus", "1", "--memory-mib", str(GUEST_MIB), "--timeout", "3m",
        "--", "python3", "-I", "-c", GUEST,
    ]
    with tempfile.TemporaryFile(mode="w+") as report:
        fd = report.fileno()
        command[2:2] = ["--report-fd", str(fd)]
        job = subprocess.run(command, input=payload, capture_output=True, pass_fds=(fd,))
        report.seek(0)
        lines = report.read().splitlines()
    if job.returncode:
        raise RuntimeError(f"{name} failed ({job.returncode})\n" + "\n".join(lines)
                           + "\n" + job.stderr.decode(errors="replace"))
    prefix = "fabric: receipt "
    receipts = [json.loads(line[len(prefix):]) for line in lines if line.startswith(prefix)]
    if len(receipts) != 1:
        raise ValueError(f"Expected one Fabric receipt from {name}, got {len(receipts)}")
    local_jobs = [line.split()[2] for line in lines if line.startswith("fabric: job ") and len(line.split()) >= 3]
    if len(local_jobs) != 1:
        raise ValueError(f"Expected one local job ID for {name}")
    receipt = receipts[0]
    digest, counts = json.loads(job.stdout)
    expected = {"test-" + suite + ".py" for suite in suites}
    if (receipt["provider"]["id"] != identity or receipt["backend"]["kind"] != "native-vm"
            or digest != hashlib.sha256(payload).hexdigest() or set(counts) != expected
            or not all(type(count) is int and count > 0 for count in counts.values())):
        raise ValueError(f"Incomplete or mismatched results from {name}")
    return dict(provider=name, job=local_jobs[0], provider_job=receipt["job"], tests=counts, sha256=digest,
                root=receipt["root"]["cache"], elapsed_ms=round(1000 * (time.monotonic() - start)))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--on", action="append", help="pin one provider, repeat to split suites")
    parser.add_argument("--network", choices=("direct", "isolated"), default="direct")
    parser.add_argument("--root", default=os.environ.get("TRACEDECAY_FABRIC_ROOT"),
                        help="prepared Linux ARM64 root with Python 3 instead of Docker")
    args = parser.parse_args()
    default_root = Path.home() / ".local/share/tracedecay/dev.tar"
    if not args.root and default_root.is_file():
        args.root = str(default_root.resolve())
    workers = providers(args.on, args.network)
    with concurrent.futures.ThreadPoolExecutor(max_workers=len(workers)) as pool:
        jobs = [pool.submit(run, host, SUITES[i::len(workers)], args.root, args.network) for i, host in enumerate(workers)]
        results = [job.result() for job in jobs]
    print(json.dumps({"members": results, "passed": sum(sum(r["tests"].values()) for r in results)}))


if __name__ == "__main__":
    try:
        main()
    except (ValueError, RuntimeError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
