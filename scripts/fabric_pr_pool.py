"""One queue over persistent Fabric guests.

Each machine boots one guest that holds its offer and takes check after check. ARM64 machines that
can run the same checks share a Span, since native Span members are ARM64. The queue sends a check
into the Span and names no machine: Span places it on a member, and the worker script claims a
slot on whichever guest it lands in. Every other machine gets its own guest. Both speak the
protocol in bazel/fabric-pool.py over the guest's stdin and stdout.
"""
from __future__ import annotations

import base64
from collections import Counter, defaultdict
from dataclasses import dataclass
import json
from pathlib import Path
import queue
import re
import shutil
import ssl
import subprocess
import tarfile
import tempfile
import threading
import time

SCRIPTS = Path(__file__).with_name("bazel")
DISPATCHER = SCRIPTS / "fabric-pool.py"
WORKER = SCRIPTS / "fabric-pool-worker.sh"
SIDE = "benchmark-harness"
HEAVY = {"linux-test", "clippy", "grammar-profiles", "shipped-cli"}
# Typical cold durations with headroom. A guest takes a check only with this much of its job limit left.
EXPECTED_MINUTES = {"linux-test": 100, "clippy": 30, "grammar-profiles": 75, "shipped-cli": 60,
                    "gates": 20, "dashboard": 12, "benchmark-harness": 8}
SLOT_DISK = 16 << 30
ATTEMPTS = 2
# A check can also lose its guest, or land where it cannot run. Those losses are not attempts.
LOSSES = 3
# Measured on 20 build checks: 12 to 14 GiB for one build slot and 23 GiB for two, including the
# shared Git history. A slot is what each build adds; the floor is what a guest needs to take one.
HEAVY_DISK = 28 << 30
BOOTED = re.compile(r"^\[([^\]\n]+)\] fabric-span: boot-id=(\S+)$", re.M)
# A 112-CPU request booted an AMD64 guest that saw 64 CPUs, so a larger machine boots several guests.
GUEST_CPUS = 64
MACHINE = {"amd64": "x86_64", "arm64": "aarch64"}
# The check starts in its slot's checkout, which the previous check on that slot left behind.
BOOT = """set -euo pipefail
export CI=true RUNNER_OS=Linux GITHUB_WORKSPACE="$PWD" RUNNER_TEMP=/tmp
export GITHUB_OUTPUT=/tmp/outputs GITHUB_STEP_SUMMARY=/tmp/summary
export EVENT_NAME=pull_request DEFAULT_BRANCH=master CARGO_BAZEL_TIMEOUT=3600
export BASE_SHA=$1 HEAD_SHA=$2 TRACEDECAY_FABRIC_REVISION=$3
test "$(uname -m)" = "$4"
git checkout --quiet --force --detach "$3"
git clean -qfdx
test "$(git rev-parse HEAD^1)" = "$1"
test "$(git rev-parse HEAD^2)" = "$2"
echo "Testing $(git rev-parse HEAD) on $(uname -m)"
echo "startup --output_user_root=$POOL_SLOT/bazel" > "$HOME/.bazelrc"
echo "common --repository_cache=$HOME/bazel-repo-cache" >> "$HOME/.bazelrc"
"""
LINUX_TEST = """sqlite3 --version
mount --rbind /dev /dev
mount -o remount,bind,ro /dev
echo 'test:ci --run_under="/usr/bin/setpriv --bounding-set=-dac_override,-dac_read_search"' >> "$HOME/.bazelrc"
"""


def setup(check):
    return BOOT + (LINUX_TEST if check == "linux-test" else "")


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


def reported(text):
    """Read the `name=value` lines a worker wrote about its guest and its verdict."""
    found = dict(re.findall(r"^([a-z_]+)=(\S*)$", text, re.M))
    return {name: int(value) if value.isdigit() else value for name, value in found.items()}


def host_of(machine):
    return machine.get("host") or machine["id"]


def needs(check):
    """Return the (cpus, MiB) a guest must have to take a check."""
    return (8, 28 << 10) if check in HEAVY else (1, 1 << 10) if check == SIDE else (4, 14 << 10)


def kinds(check):
    """Name the slots a check may claim, best first. A build needs main, and gates or the dashboard use mid."""
    return ("main",) if check in HEAVY else ("side",) if check == SIDE else ("mid", "main")


# What the worker needs to name its guest's slots: a build's and a light check's CPUs and MiB, then
# the disk bytes one build slot fills and the smallest disk that takes a build at all.
SIZING = " ".join(map(str, (*needs("linux-test"), *needs("gates"), SLOT_DISK, HEAVY_DISK)))


def suits(check, machine):
    """Whether a machine's architecture can run a check. Shipping builds the AMD64 release."""
    return check != "shipped-cli" or machine["architecture"] == "amd64"


def holds(check, machine, cpus, memory, disk=HEAVY_DISK):
    """Whether a guest with these CPUs, MiB and work disk bytes on this machine can take a check."""
    least = needs(check)
    return (suits(check, machine) and cpus >= least[0] and memory >= least[1]
            and (check not in HEAVY or disk >= HEAVY_DISK))


@dataclass
class Member:
    machine: dict
    expected: tuple
    seen: dict | None = None
    checks: int = 0

    @property
    def host(self):
        return host_of(self.machine)

    def can(self, check, disks):
        if self.seen:
            return suits(check, self.machine) and any(name.rstrip("0123456789") in kinds(check) for name in self.seen["slots"])
        # Before its first check lands, a guest is judged by the offer it booted from.
        return holds(check, self.machine, *self.expected, disks.get(self.host, HEAVY_DISK))


class Group:
    """One `fabric span` or `fabric run` process and the guests behind it."""

    def __init__(self, kind, machines, request, command, folder, directory, events):
        self.kind, self.request, self.folder, self.directory, self.events = kind, request, folder, directory, events
        self.members = [Member(m, offer(m) if request == "max-resources" else (request["cpus"], request["memory_mib"]))
                        for m in machines]
        self.ready = self.stopping = False
        self.keys = set()
        self.problem = None
        self.outbox = queue.Queue()
        self.opened = time.monotonic()
        self.expires = self.opened + min(m["maxSeconds"] for m in machines) - 120
        self.files = [(folder / name).open("w") for name in ("report", "records")]
        with (folder / "log").open("wb") as log:
            self.proc = subprocess.Popen(
                [*command, "--report-fd", str(self.files[0].fileno()), "--record-fd", str(self.files[1].fileno()),
                 "--", "python3", "-u", "-c", DISPATCHER.read_text()],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=log, pass_fds=[f.fileno() for f in self.files])
        for work in (self._write, self._read):
            threading.Thread(target=work, daemon=True).start()

    @property
    def name(self):
        return f"{self.kind} " + "+".join(m.machine["name"] for m in self.members)

    def send(self, op, payload=None):
        self.outbox.put((op, payload))

    def stop(self):
        self.stopping = True
        self.send(dict(op="stop"))

    def job(self):
        try:
            return json.loads((self.folder / "records").read_text().splitlines()[0]).get("id")
        except (OSError, ValueError, IndexError, AttributeError):
            return None

    def member(self, boot):
        """Return the member whose guest has this boot ID. Each Span member names its own on the Span's stderr."""
        if self.kind == "run":
            return self.members[0]
        names = {found: name for name, found in BOOTED.findall((self.folder / "log").read_text(errors="replace"))}
        return next((m for m in self.members if m.machine["name"] == names.get(boot)), None)

    def holds(self, checks):
        """Whether these checks all get a slot at once. A guest that has not reported takes one check."""
        free = Counter(name.rstrip("0123456789") for m in self.members for name in (m.seen or {}).get("slots", ()))
        spare = sum(not m.seen for m in self.members)
        # A check with one kind of slot takes its slot before a check that can use two.
        for check in sorted(checks, key=lambda c: len(kinds(c))):
            kind = next((k for k in kinds(check) if free[k] > 0), None)
            if kind:
                free[kind] -= 1
            else:
                spare -= 1
        return spare >= 0

    def _write(self):
        pipe = self.proc.stdin
        try:
            while (item := self.outbox.get()) is not None:
                op, payload = item
                if isinstance(payload, Path):
                    pipe.write(json.dumps(dict(op, bytes=payload.stat().st_size)).encode() + b"\n")
                    with payload.open("rb") as source:
                        shutil.copyfileobj(source, pipe, 1 << 20)
                elif payload is not None:
                    pipe.write(json.dumps(dict(op, bytes=len(payload))).encode() + b"\n" + payload)
                else:
                    pipe.write(json.dumps(op).encode() + b"\n")
                pipe.flush()
        except OSError:
            pass

    def _read(self):
        pipe = self.proc.stdout
        try:
            for line in iter(pipe.readline, b""):
                event = json.loads(line)
                payload = pipe.read(event.get("bytes", 0))
                if event["event"] != "ready" and event["key"] not in self.keys:
                    raise ValueError(f"result for a check this guest was not given: {event['key']}")
                if event["event"] == "done":
                    (self.directory / event["key"] / "log").write_bytes(payload)
                else:
                    event["text"] = payload.decode(errors="replace")
                self.events.put((self, event))
        except (ValueError, KeyError, TypeError, OSError) as error:
            self.problem = f"Unreadable guest output: {error}"
            self.proc.kill()
        code = self.proc.wait()
        self.outbox.put(None)
        for file in (*self.files, pipe):
            file.close()
        try:
            self.proc.stdin.close()
        except OSError:
            pass
        self.events.put((self, dict(event="closed", code=code)))


def guest_sizes(machine):
    """Return one (cpus, MiB) request per guest for a machine's offer, splitting past the guest CPU limit."""
    cpus, memory = offer(machine)
    count = -(-cpus // GUEST_CPUS)
    while count > 1 and not holds("linux-test", machine, cpus // count, memory // count):
        count -= 1
    if count == 1:
        return [(min(cpus, GUEST_CPUS), memory)]
    return [(cpus // count, memory // count // 1024 * 1024)] * count


def group_command(kind, machines, root, size, folder):
    """Return the recorded request and the Fabric command that boots these machines' guests."""
    if kind == "span":
        request, flags = "max-resources", ["--max-resources"]
        if size:
            request, flags = dict(cpus=size[0], memory_mib=size[1]), ["--cpus", str(size[0]), "--memory-mib", str(size[1])]
        command = ["fabric", "span", "--backend", "native-vm", "--root", str(root), "--network", "direct",
                   "--origin", machines[0]["id"], *flags, "--stdin", "--record", str(folder / "processes")]
        for m in machines:
            command += ["--provider", m["id"]]
        return request, command
    m, = machines
    cpus, memory = size or offer(m)
    return dict(cpus=cpus, memory_mib=memory), [
        "fabric", "run", "--no-project", "--stdin", "--on", m["id"], "--network", "direct", "--root", str(root),
        "--platform", "linux/" + m["architecture"], "--cpus", str(cpus), "--memory-mib", str(memory),
        "--timeout", f"{m['maxSeconds']}s"]


class Pool:
    scan_seconds = 60
    settle_seconds = 20  # A closed guest's CPUs and RAM take a moment to return to its machine's offer.
    cooldown_seconds = 180
    poll_seconds = 15

    def __init__(self, stage, directory, prs, recipes, roots, args, machines, worker=WORKER):
        self.stage, self.directory, self.prs, self.recipes, self.roots = stage, directory, prs, recipes, roots
        self.args, self.machines, self.worker = args, machines, worker
        self.size = None if args.autosize else (args.cpus, args.memory_mib)
        self.pending = [(n, c) for n, pr in prs.items() if not pr["fork"] for c in pr.get("checks", [])
                        if not (directory / f"{n}-{c}").exists()]
        self.pending.sort(key=lambda task: (task[1] != "shipped-cli", not prs[task[0]]["draft"]))
        self.events = queue.Queue()
        self.groups = []
        self.running = {}
        self.results = {}
        self.attempts = Counter()
        self.lost = Counter()
        self.rechecked = {}
        self.cooldown = {}
        self.failures = Counter()
        self.disks = {}
        self.solo = set()
        self.waiting = None
        self.told = {}
        self.rescan_at = 0
        self.offers = {}
        self.offers_at = 0
        self.machines_seen = []

    # Placement

    def fits(self, task, group, remaining, cooling=True):
        check = task[1]
        if not all(member.can(check, self.disks) for member in group.members):
            return False
        avoid, until = self.cooldown.get(task, (None, 0))
        if cooling and avoid is group and time.monotonic() < until:
            return False
        return remaining >= EXPECTED_MINUTES[check] * 60

    def could_run(self, task, machine):
        """Whether a guest booted from this offer could take the check. The work disk is known after one boot."""
        free = room(machine)
        size = self.size or free
        return (free[0] >= size[0] and free[1] >= size[1]
                and holds(task[1], machine, *size, self.disks.get(host_of(machine), HEAVY_DISK))
                and machine["maxSeconds"] - 300 >= EXPECTED_MINUTES[task[1]] * 60)

    def assign(self):
        """Send waiting checks into every guest group with room. Nothing here picks a machine."""
        now = time.monotonic()
        for group in self.groups:
            if not group.ready or group.stopping or self.outgrown(group):
                continue
            here = [key.split("-", 1)[1] for key, run in self.running.items() if run["group"] is group]
            # Builds first, then gates and dashboards, so a main slot goes to a build while one waits.
            for task in sorted(self.pending, key=lambda task: (task[1] == SIDE, task[1] not in HEAVY)):
                if self.fits(task, group, group.expires - now) and group.holds(here + [task[1]]):
                    here.append(task[1])
                    self.dispatch(group, task, now)

    def dispatch(self, group, task, now):
        n, check = task
        key = f"{n}-{check}"
        pr = self.prs[n]
        minutes, script = self.recipes[n][check]
        budget = min(minutes, int((group.expires - now - 60) // 60))
        self.pending.remove(task)
        folder = self.directory / key
        folder.mkdir(exist_ok=True)
        (folder / "check.sh").write_text(script)
        self.running[key] = dict(group=group, started=now, budget=budget, member=None)
        group.keys.add(key)
        print(f"send {key} to {group.name}", flush=True)
        group.send(dict(op="run", key=key, minutes=budget, kinds=" ".join(kinds(check)), sizing=SIZING,
                        args=[pr["base_sha"], pr["head"], pr["commit"], MACHINE[group.members[0].machine["architecture"]]]),
                   (provider_setup() + script).encode())

    def landed(self, key, facts):
        """Record the guest a check landed in, which says how many checks that guest holds."""
        run = self.running[key]
        group = run["group"]
        member = group.member(facts.get("boot"))
        if run["member"] or not member or "slots" not in facts:
            return member
        run["member"] = member
        member.checks += 1
        member.seen = {f: facts[f] for f in ("boot", "cpus", "memtotal_kib", "disk_bytes")} | dict(slots=facts["slots"].split(","))
        self.disks[member.host] = facts["disk_bytes"]
        if "slot" in facts:
            print(f"start {key} on {member.machine['name']} ({member.machine['architecture']}, {group.kind}, "
                  f"{'warm' if facts['warm'] else 'cold'} {facts['slot']})", flush=True)
        return member

    # Guests

    def scan(self):
        taken = {m.host for group in self.groups for m in group.members}
        fresh, waiting = {}, {}
        try:
            self.machines_seen = self.machines()
        except (OSError, subprocess.CalledProcessError, json.JSONDecodeError) as error:
            # The guests already running do not depend on this read, so the next scan tries again.
            print(f"Could not read the fleet's status: {error}", flush=True)
            return
        for m in self.machines_seen:
            host = host_of(m)
            # A machine that is not ready reports no offer.
            cpus, memory = room(m) if m["state"] == "ready" else (0, 0)
            reason = None
            if host in taken:
                continue
            if self.failures[host] >= 2:
                reason = "its guest ended early twice"
            elif m["state"] != "ready":
                reason = m["state"]
            elif m.get("nativeAdmissionRefusal"):
                reason = "work disk refused"
            elif "native-vm" not in m["backends"] or not m.get("directNetworking"):
                reason = "no native VM with direct networking"
            elif m["architecture"] not in self.roots:
                reason = f"missing {m['architecture']} root"
            elif not m["freeSlots"]:
                reason = "no free slots"
            elif self.size is None and cpus < m["cores"] // 2 and not holds("linux-test", m, cpus, memory):
                reason = f"{cpus} of {m['cores']} CPUs free"
            elif not any(self.could_run(task, m) for task in self.pending):
                reason = "no waiting check fits"
            if reason:
                waiting.setdefault(m["name"], reason)
            elif host not in fresh or room(m) > room(fresh[host]):
                fresh[host] = m
        for m in fresh.values():
            waiting.pop(m["name"], None)
        spans = defaultdict(list)
        if self.args.pool_span:
            for host, m in fresh.items():
                if m["architecture"] == "arm64" and host not in self.solo:
                    # Span places a check on any member, so the members of one Span take the same checks.
                    heavy = any(self.could_run(task, m) for task in self.pending if task[1] in HEAVY)
                    spans[m["maxSeconds"], heavy].append(m)
        plans = [("span", sorted(ms, key=lambda m: m["name"])) for ms in spans.values()
                 if len(ms) >= 2 and len({m["name"] for m in ms}) == len(ms)]
        joined = {m["id"] for _, ms in plans for m in ms}
        for kind, machines in plans:
            self.open(kind, machines, self.size)
        for m in fresh.values():
            if m["id"] not in joined:
                for size in [self.size] if self.size else guest_sizes(m):
                    self.open("run", [m], size)
        self.offers = {host_of(m): room(m) for m in self.machines_seen if m["state"] == "ready"}
        self.offers_at = time.monotonic()
        described = tuple(sorted(waiting.items()))
        if described != self.waiting:
            self.waiting = described
            if described:
                print("Not in the pool: " + ", ".join(f"{name} ({reason})" for name, reason in described), flush=True)

    def open(self, kind, machines, size):
        folder = Path(tempfile.mkdtemp(prefix=f"pool-{kind}-", dir=self.directory))
        request, command = group_command(kind, machines, self.roots[machines[0]["architecture"]], size, folder)
        group = Group(kind, machines, request, command, folder, self.directory, self.events)
        self.groups.append(group)
        size = "each machine's maximum" if request == "max-resources" else f"{request['cpus']} CPUs, {request['memory_mib']} MiB each"
        print(f"Booting {group.name} ({size}) • {folder.name}", flush=True)
        group.send(dict(op="bundle"), self.bundle)

    def outgrown(self, group):
        """Whether a machine whose guests booted while it was busy could now boot guests with room for another build."""
        if self.size or self.offers_at < group.ready_at + self.scan_seconds:
            return False  # That offer predates this guest or may not count it yet.
        if not any(check in HEAVY for _, check in self.pending):
            return False  # Larger guests cost these their warm slots, which only a waiting build repays.
        for member in group.members:
            guests = [m for g in self.groups for m in g.members if m.host == member.host]
            if not all(m.seen for m in guests):
                continue
            # A machine reboots once all its guests close, so the next ones share what they hold and what is free.
            free = self.offers.get(member.host, (0, 0))
            cpus = min(member.machine["cores"], free[0] + sum(m.seen["cpus"] for m in guests))
            memory = free[1] + sum(m.seen["memtotal_kib"] >> 10 for m in guests)
            least, disk = needs("linux-test"), member.seen["disk_bytes"]
            sizes = guest_sizes(dict(member.machine, freeCores=cpus, freeMemoryMiB=memory, freeGuestBudgetMiB=memory))
            held = sum(name.startswith("main") for m in guests for name in m.seen["slots"])
            if disk >= HEAVY_DISK and sum(min(c // least[0], m // least[1], disk // SLOT_DISK) for c, m in sizes) > held:
                return True
        return False

    def retire(self):
        now = time.monotonic()
        for group in self.groups:
            if not group.ready or group.stopping or any(run["group"] is group for run in self.running.values()):
                continue
            if self.outgrown(group):
                print(f"Releasing {group.name}: its machine now has room for another build", flush=True)
                group.stop()
                continue
            # A running check can come back to the queue, so it counts as waiting here.
            waiting = self.pending + [tuple([int(key.split("-", 1)[0]), key.split("-", 1)[1]]) for key in self.running]
            if not any(self.fits(task, group, group.expires - now, cooling=False) for task in waiting):
                print(f"Releasing {group.name}: no remaining check fits it", flush=True)
                group.stop()

    def handle(self, group, event):
        kind = event["event"]
        if kind == "ready":
            group.ready = True
            group.ready_at = time.monotonic()
        elif kind == "placed":
            self.landed(event["key"], reported(event["text"]))
        elif kind == "note":
            (self.directory / event["key"] / "progress").write_text(event["text"] + "\n")
            if time.monotonic() - self.told.get(event["key"], 0) >= 300:
                self.told[event["key"]] = time.monotonic()
                print(f"  {event['key']}: {event['text'][-160:]}", flush=True)
        elif kind == "done":
            self.settle(event)
        elif kind == "closed":
            self.closed(group, event["code"])

    def settle(self, event):
        key = event["key"]
        facts = reported(event["guest"])
        member = self.landed(key, facts)
        run = self.running.pop(key)
        group, budget = run["group"], run["budget"]
        n, check = key.split("-", 1)
        task = int(n), check
        code, phase = facts.get("exit"), facts.get("phase", "setup")
        minutes = self.recipes[task[0]][check][0]
        machine = (member or group.members[0]).machine
        where = machine["name"] if member else "an unnamed guest"
        result = dict(state="failed", pool=group.folder.name, kind=group.kind, job=group.job(), slot=facts.get("slot"),
                      provider=machine["name"] if member else None, arch=machine["architecture"], request=group.request,
                      warm=bool(facts.get("warm")), seconds=round(time.monotonic() - run["started"], 1),
                      waited=facts.get("waited"),
                      observed={f: facts.get(f) for f in ("boot", "cpus", "memtotal_kib", "disk_bytes", "least_available_kib")})
        if phase == "check" and type(code) is int:
            result["exit"] = code
            if code == 0:
                result["state"] = "succeeded"
            elif code in (124, 137) and budget < minutes:
                return self.requeue(task, group, f"the guest's job limit left {budget} of {minutes} minutes", result)
            elif task not in self.rechecked:
                # A check sharing a guest with a build can lose enough CPU to fail on time alone. Run it
                # once more, in another group of guests when there is one, before calling the PR broken.
                self.rechecked[task] = f"exit {code} on {where}"
                return self.requeue(task, group, f"exit {code}, checking once more", result, counted=None)
            else:
                result["failures"] = [self.rechecked[task], f"exit {code} on {where}"]
            if code == 0 and task in self.rechecked:
                result["recovered"] = self.rechecked[task]
            return self.finish(key, result)
        with (self.directory / key / "log").open("a") as log:
            log.write(f"\nThe worker exited {event['worker']} in its {phase} phase and reported:\n{event['guest']}")
        if phase == "busy":
            # Span balances checks by count and cannot see a guest's slots. The next attempt may land elsewhere.
            print(f"requeue {key}: {where} had no free slot", flush=True)
            return self.pending.insert(0, task)
        if phase == "unfit":
            # Span chose a guest too small for this check. The machines regroup by what each can hold.
            if not group.stopping:
                print(f"Releasing {group.name}: {where} is too small for {check}", flush=True)
                group.stop()
            return self.requeue(task, group, f"{where} cannot hold it", result, counted=False)
        if phase == "storage":
            # A member reads the history through the Span's shared /tmp once. Without that storage no
            # other member can start, so the Span finishes what runs and its machines continue alone.
            if not group.stopping:
                group.problem = f"{where} could not read the Span's shared storage"
                print(f"Closing {group.name}: {group.problem}", flush=True)
                group.stop()
            return self.requeue(task, group, "the Span's shared storage failed", result, counted=False)
        self.requeue(task, group, "the guest's work disk filled up" if phase == "disk" else "the check could not be set up", result)

    def requeue(self, task, group, reason, result, counted=True):
        """Return a check to the queue. `counted` charges an attempt, False a loss, and None neither."""
        key = f"{task[0]}-{task[1]}"
        if counted is not None:
            (self.attempts if counted else self.lost)[task] += 1
        if self.attempts[task] >= ATTEMPTS or self.lost[task] > LOSSES:
            return self.finish(key, dict(result, state="unknown", error=reason))
        print(f"requeue {key}: {reason}", flush=True)
        log = self.directory / key / "log"
        if log.is_file():
            log.replace(log.with_name(f"log.attempt{self.attempts[task] + self.lost[task]}"))
        self.cooldown[task] = (group, time.monotonic() + self.cooldown_seconds)
        self.pending.insert(0, task)

    def finish(self, key, result):
        folder = self.directory / key
        temporary = folder / "result.tmp"
        temporary.write_text(json.dumps(result, indent=2) + "\n")
        temporary.replace(folder / "result.json")
        self.results[key] = result
        print(f"{result['state']} {key} on {result['provider']} {result['seconds']}s"
              + (" warm" if result.get("warm") else "") + (f" ({result['error']})" if "error" in result else ""), flush=True)

    def closed(self, group, code):
        self.groups.remove(group)
        self.rescan_at = time.monotonic() + self.settle_seconds
        early = code != 0 or not group.stopping or group.problem
        for key, run in list(self.running.items()):
            if run["group"] is group:
                del self.running[key]
                n, check = key.split("-", 1)
                machine = (run["member"] or group.members[0]).machine
                self.requeue((int(n), check), group, f"{group.name} ended before it reported", dict(
                    pool=group.folder.name, kind=group.kind, job=group.job(), request=group.request,
                    provider=machine["name"] if run["member"] else None, arch=machine["architecture"],
                    seconds=round(time.monotonic() - run["started"], 1)), counted=group.kind != "span")
        if early:
            for member in group.members:
                if group.kind == "span":
                    # One member cannot answer for a Span's shared storage, so each machine goes on alone.
                    self.solo.add(member.host)
                else:
                    self.failures[member.host] += 1
        (group.folder / "group.json").write_text(json.dumps(dict(
            kind=group.kind, job=group.job(), exit=code, problem=group.problem, request=group.request,
            seconds=round(time.monotonic() - group.opened, 1),
            members=[dict(name=m.machine["name"], id=m.machine["id"], observed=m.seen, checks=m.checks)
                     for m in group.members]), indent=2) + "\n")
        print(f"{group.name} closed" + (f" early, exit {code}: {group.problem or 'see ' + str(group.folder / 'log')}"
                                        if early else ""), flush=True)

    def run(self):
        self.bundle = self.stage.parent / "pool.tar"
        with tarfile.open(self.bundle, "w") as tar:
            tar.add(self.stage.parent / "history.tar", arcname="history.tar")
            tar.add(self.worker, arcname="worker")
        idle_since = None
        scanned = float("-inf")
        try:
            while self.pending or self.running or self.groups:
                now = time.monotonic()
                if self.pending and now >= self.rescan_at and now - scanned >= self.scan_seconds:
                    scanned = now
                    self.scan()
                self.assign()
                self.retire()
                if not self.groups:
                    if not self.pending:
                        break
                    if scanned < self.rescan_at:
                        time.sleep(min(1, self.settle_seconds))
                        continue
                    idle_since = idle_since or now
                    left = self.args.wait_minutes * 60 - (now - idle_since)
                    if left <= 0:
                        break
                    time.sleep(min(30, self.scan_seconds, left))
                    continue
                idle_since = None
                try:
                    self.handle(*self.events.get(timeout=self.poll_seconds))
                    while True:
                        self.handle(*self.events.get_nowait())
                except queue.Empty:
                    pass
        finally:
            for group in self.groups:
                group.proc.kill()
        for n, check in self.pending:
            self.results[f"{n}-{check}"] = {"state": "unavailable"}
        return self.results


def run(stage, directory, prs, recipes, roots, args, machines):
    """Run every same-repository check that has no result yet. `machines` returns the allowed Fabric offers."""
    return Pool(stage, directory, prs, recipes, roots, args, machines).run()
