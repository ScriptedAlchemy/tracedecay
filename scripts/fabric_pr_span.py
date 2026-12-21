import base64
from collections import Counter
import functools
import json
from pathlib import Path
import re
import shlex
import shutil
import ssl
import subprocess
import tarfile
import tempfile
import threading
import time


WORKER = Path(__file__).with_name("bazel") / "fabric-span.sh"
GUEST_SCRIPTS = {"worker": WORKER.read_text(), "work-disk": WORKER.with_name("fabric-work-disk.sh").read_text()}
LIGHT = "benchmark-harness"
SHORT = {LIGHT, "dashboard", "gates"}
MIB_PER_CPU = 4096
SMALL_CHECKS_PER_MEMBER = 2


def provider_setup(directory=None):
    """Return the script that adds every provider CA on file to a guest's trust store.

    A check does not know which machine it will run on, so each guest trusts all of them.
    """
    directory = Path.home() / ".local/share/tracedecay/ci/provider-ca" if directory is None else Path(directory)
    roots = []
    for path in sorted(directory.glob("*.pem")):
        try:
            envelope = re.fullmatch(
                r"-----BEGIN CERTIFICATE-----\n((?:[A-Za-z0-9+/=]+\n)+)-----END CERTIFICATE-----\n?",
                path.read_text(encoding="ascii"),
            )
            if not envelope:
                raise ValueError("expected one PEM certificate")
            der = base64.b64decode(envelope[1].replace("\n", ""), validate=True)
            pem = ssl.DER_cert_to_PEM_cert(der)
            context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
            context.load_verify_locations(cadata=pem)
            if context.get_ca_certs(binary_form=True) != [der]:
                raise ValueError("expected one public CA certificate")
        except (ValueError, ssl.SSLError) as exc:
            raise ValueError(f"Invalid provider CA {path}: {exc}") from exc
        roots.append(pem)
    if not roots:
        return ""
    return (
        "set -e\n"
        'cat /etc/ssl/certs/ca-certificates.crt - > "$HOME/provider-ca.crt" <<\'FABRIC_PROVIDER_CA\'\n'
        f"{''.join(roots)}FABRIC_PROVIDER_CA\n"
        'mount --bind "$HOME/provider-ca.crt" /etc/ssl/certs/ca-certificates.crt\n'
    )


def room(machine):
    """Return the CPUs and MiB that one guest can still reserve on a machine."""
    return (min(machine["freeCores"], machine["cores"]),
            min(machine["freeMemoryMiB"], machine["freeGuestBudgetMiB"], machine["maxGuestMemoryMiB"]))


def offer(machine):
    """Return the largest request, rounding live free RAM below the budget down to whole GiB."""
    cpus, memory = room(machine)
    if machine["freeMemoryMiB"] < min(machine["freeGuestBudgetMiB"], machine["maxGuestMemoryMiB"]):
        memory -= memory % 1024
    return cpus, memory


def batch(pending, machines, recipes, cpus, memory):
    if not pending:
        return {}
    longest = max(recipes[n][c][0] for n, c in pending)
    available = {}
    for m in machines:
        if (m["state"] == "ready" and m.get("host") and m["maxSeconds"] >= longest * 60
                and not m.get("nativeAdmissionRefusal")
                and m["architecture"] == "arm64" and "native-vm" in m["backends"]
                and m.get("directNetworking") and m["freeSlots"] and room(m)[0] >= cpus and room(m)[1] >= memory):
            available.setdefault(m["host"], m)
    ordered = sorted(pending, key=lambda t: -recipes[t[0]][t[1]][0])
    tasks = {}
    members = sorted(available.values(), key=lambda m: m["maxSeconds"])
    for slot in range(1 + SMALL_CHECKS_PER_MEMBER):
        for m in members:
            task = next(((n, c) for n, c in ordered if (c == LIGHT) == (slot > 0)), None)
            if task:
                ordered.remove(task)
                tasks[task] = m
    return tasks if len({m["host"] for m in tasks.values()}) >= 2 else {}


def common_size(tasks):
    """Return the largest CPU and RAM request that every member can take."""
    offers = [offer(m) for m in tasks.values()]
    return min(c for c, _ in offers), min(m for _, m in offers)


_probe = threading.Lock()


@functools.cache
def _max_resources():
    usage = subprocess.run(["fabric", "span", "--help"], capture_output=True, text=True)
    return re.search(r"(?<![\w-])--max-resources(?![\w-])", usage.stdout + usage.stderr) is not None


def max_resources():
    """Return whether this Fabric CLI sizes each Span member to its own maximum."""
    with _probe:
        return _max_resources()


def sizing(tasks, size):
    """Return the recorded request and the `fabric span` flags for a fixed or autosized batch."""
    if size is None and max_resources():
        return "max-resources", ["--max-resources"]
    cpus, memory = size or common_size(tasks)
    return dict(cpus=cpus, memory_mib=memory), ["--cpus", str(cpus), "--memory-mib", str(memory)]


def launch(tasks, prs, recipes):
    lines = ['set -euo pipefail', 'export FABRIC_SPAN=local', 'unset TMPDIR',
             'cd /tmp', 'tar --no-same-owner --blocking-factor=256 -xf -', 'pids=()']
    files = []
    origin = next(iter(tasks.values()))
    for (n, check), machine in tasks.items():
        pr = prs[n]
        files.extend([f"{n}-{check}.log", f"{n}-{check}.exit", f"{n}-{check}.guest"])
        target = "" if machine["id"] == origin["id"] else machine["name"]
        command = shlex.join(["/usr/bin/env", "--default-signal=INT,QUIT", "bash", "/tmp/worker",
                              f"{n}-{check}", str(recipes[n][check][0]), pr["base_sha"],
                              pr["head"], pr["commit"], "aarch64"])
        lines.extend([f"FABRIC_SPAN_TARGET={shlex.quote(target)} {command} </dev/null &", 'pids+=($!)'])
    lines += ['exec 5> >(tar -cf - -T -)', 'collector=$!', 'rc=0',
              'for pid in "${pids[@]}"; do wait "$pid" || rc=1; done',
              shlex.join(["printf", "%s\\n", *files]) + ' >&5',
              'exec 5>&-', 'wait "$collector"', 'exit "$rc"']
    return "\n".join(lines)


RECEIPT = "fabric: receipt "
GUEST = re.compile(r"boot=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\n"
                   r"cpus=([1-9][0-9]{0,5})\nmemtotal_kib=([1-9][0-9]{0,12})\n")


def receipts(report):
    return [json.loads(line[len(RECEIPT):]) for line in report.splitlines() if line.startswith(RECEIPT)]


def verified(records, report, processes, members, code):
    job = None
    try:
        events = [json.loads(line) for line in records.splitlines()]
        first = events[0] if events and events[0].get("type") == "registered" else {}
        job = first.get("id")
        if (not job or len(events) != 2 or events[1].get("type") != "settled"
                or events[1].get("id") != job or events[1].get("state") != "succeeded"
                or events[1].get("exitCode") != 0 or code != 0):
            return job, False
        found = receipts(report)
        if len(found) != 1 or found[0].get("kind") != "span" or found[0]["exit"].get("status") != 0:
            return job, False
        actual = found[0]["members"]
        ran = [json.loads(line) for line in processes.splitlines()]
        return job, (len(actual) == len(members) and {m["provider"]["id"] for m in actual} == set(members)
                     and all(m["backend"]["kind"] == "native-vm" and m["processes"] > 0 for m in actual)
                     and Counter(p["provider"]["id"] for p in ran) ==
                     {m["provider"]["id"]: m["processes"] for m in actual}
                     and all(p["exit"].get("status") == 0 for p in ran))
    except (ValueError, KeyError, TypeError, AttributeError):
        return job, False


def guest(path):
    """Return the boot ID, CPUs and MemTotal KiB that a worker read inside its guest, or None."""
    try:
        match = GUEST.fullmatch(path.read_text(encoding="ascii"))
    except (OSError, UnicodeDecodeError):
        return None
    return match and (match[1], int(match[2]), int(match[3]))


def observe(report, directory, keys):
    """Map each task to its provider's onlineCpus from the verified receipt and its guest's Linux MemTotal.

    A guest reading counts only when every task planned for that provider saw one boot, no other
    provider saw it, and its CPU count matches the receipt. Missing evidence stays None.
    """
    cpus = {}
    for m in receipts(report)[0]["members"]:
        count = m.get("onlineCpus")
        cpus[m["provider"]["id"]] = count if type(count) is int and count > 0 else None
    readings = {key: guest(directory / key / "guest") for key in keys}
    boots = {m["id"]: set() for m in keys.values()}
    for key, m in keys.items():
        if readings[key]:
            boots[m["id"]].add(readings[key][0])
    observed = {}
    for key, m in keys.items():
        reading, online = readings[key], cpus[m["id"]]
        problem = None
        if reading is None:
            problem = "the guest reported no reading"
        elif len(boots[m["id"]]) != 1 or any(reading[0] in b for p, b in boots.items() if p != m["id"]):
            problem = "guest boot IDs do not match the planned members"
        elif online is not None and reading[1] != online:
            problem = f"the guest saw {reading[1]} CPUs, the receipt {online}"
        observed[key] = dict(provider_id=m["id"], online_cpus=online,
                             linux_mem_total_mib=None if problem else reading[2] // 1024)
        if problem:
            observed[key]["unattributed"] = problem
    return observed


def described_observation(seen):
    if not seen:
        return "no verified Span receipt, nothing observed"
    cpus, memory = (seen[f] if seen[f] is not None else "unknown" for f in ("online_cpus", "linux_mem_total_mib"))
    note = f" ({seen['unattributed']})" if "unattributed" in seen else ""
    return f"observed {cpus} online CPUs, {memory} MiB MemTotal{note}"


def read_span_reports(output, directory, keys):
    exits = {}
    seen = set()
    with tarfile.open(fileobj=output, mode="r|") as tar:
        for entry in tar:
            name = entry.name.removeprefix("./")
            key, _, kind = name.rpartition(".")
            if not entry.isfile() or key not in keys or kind not in ("exit", "log", "guest"):
                continue
            if name in seen:
                raise ValueError(f"Duplicate Span output {name}")
            seen.add(name)
            with tar.extractfile(entry) as source:
                if kind == "log" or (kind == "guest" and entry.size <= 4096):
                    with (directory / key / kind).open("wb") as copy:
                        shutil.copyfileobj(source, copy)
                elif kind == "exit" and entry.size <= 4 and re.fullmatch(rb"[0-9]+\n?", data := source.read()):
                    exits[key] = int(data)
    return exits


def execute(stage, directory, tasks, prs, recipes, root, size=None):
    """Run one Span batch. Without a fixed (cpus, memory) size, autosize each member."""
    members = {m["id"]: m for m in tasks.values()}
    keys = {f"{n}-{c}": m for (n, c), m in tasks.items()}
    if len({m["host"] for m in members.values()}) < 2 or any(prs[n]["fork"] for n, _ in tasks):
        raise ValueError("Span requires distinct machines and same-repository PRs")
    request, flags = sizing(tasks, size)
    described = ("each member's own maximum CPUs and RAM" if request == "max-resources"
                 else f"{request['cpus']} CPUs and {request['memory_mib']} MiB each")
    folder = Path(tempfile.mkdtemp(prefix="span-", dir=directory))
    print(f"{folder.name} • {described} • " +
          ", ".join(f"{k} on {m['name']}" for k, m in keys.items()), flush=True)
    command = ["fabric", "span", "--backend", "native-vm", "--root", str(root), "--network", "direct",
               "--origin", next(iter(members)), *flags,
               "--stdin", "--record", str(folder / "processes")]
    for identity in members:
        command.extend(["--provider", identity])
    start = time.monotonic()
    with tempfile.TemporaryDirectory(dir=stage.parent) as scratch:
        bundle = Path(scratch) / "input.tar"
        with tarfile.open(bundle, "w") as tar:
            tar.add(stage.parent / "history.tar", arcname="history.tar")
            for name, contents in GUEST_SCRIPTS.items():
                script = Path(scratch) / name
                script.write_text(contents)
                tar.add(script, arcname=name)
            for n, check in tasks:
                key = f"{n}-{check}"
                dest = directory / key
                dest.mkdir()
                recipe = recipes[n][check][1]
                (dest / "check.sh").write_text(recipe)
                script = Path(scratch) / key
                script.write_text(provider_setup(keys[key]["id"]) + recipe)
                tar.add(script, arcname=f"checks/{key}")
                for name in ("records", "report"):
                    (dest / name).symlink_to(folder / name)
        with bundle.open("rb") as source, (folder / "records").open("w") as records, \
                (folder / "report").open("w") as report, (folder / "log").open("wb") as log, \
                tempfile.TemporaryFile(dir=scratch) as output:
            command += ["--report-fd", str(report.fileno()), "--record-fd", str(records.fileno()),
                        "--", "bash", "-c", launch(tasks, prs, recipes)]
            proc = subprocess.run(command, stdin=source, stdout=output, stderr=log,
                                  pass_fds=(report.fileno(), records.fileno()))
            processes = folder / "processes"
            job, valid = verified((folder / "records").read_text(), (folder / "report").read_text(),
                                  processes.read_text() if processes.exists() else "", members, proc.returncode)
            exits = {}
            if output.tell():
                output.seek(0)
                exits = read_span_reports(output, directory, keys)
            observed = observe((folder / "report").read_text(), directory, keys) if valid else {}
    results = {}
    for key, m in keys.items():
        result = dict(state="unknown", job=job, span=folder.name, provider=m["name"], arch="arm64",
                      request=request, seconds=round(time.monotonic() - start, 1))
        if key in observed:
            result["observed"] = observed[key]
        if valid and key in exits and 0 <= exits[key] <= 255 and (directory / key / "log").is_file():
            result.update(state="succeeded" if exits[key] == 0 else "failed", exit=exits[key])
        (directory / key / "result.json").write_text(json.dumps(result, indent=2) + "\n")
        results[key] = result
        print(f"{key} on {m['name']}: {described_observation(result.get('observed'))}", flush=True)
    return results
