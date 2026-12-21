"""One queue over persistent Fabric guests.

Each machine boots one guest that holds its offer and takes check after check. ARM64 machines with
the same job limit share a Span, since native Span members are ARM64. Every other machine gets its
own guest. Both speak the protocol in bazel/fabric-pool.py over the guest's stdin and stdout, so a
check runs on whichever architecture has a free slot.
"""
from __future__ import annotations

from collections import Counter, defaultdict
from dataclasses import dataclass, field
import json
from pathlib import Path
import queue
import shutil
import subprocess
import tarfile
import tempfile
import threading
import time

if __package__:
    from . import fabric_pr_span as span
else:
    import fabric_pr_span as span

SCRIPTS = Path(__file__).with_name("bazel")
DISPATCHER = SCRIPTS / "fabric-pool.py"
WORKER = SCRIPTS / "fabric-pool-worker.sh"
SIDE = "benchmark-harness"
HEAVY = {"linux-test", "clippy", "grammar-profiles", "shipped-cli"}
# Typical cold durations with headroom. A guest takes a check only with this much of its job limit left.
EXPECTED_MINUTES = {"linux-test": 100, "clippy": 30, "grammar-profiles": 75, "shipped-cli": 60,
                    "gates": 20, "dashboard": 12, "benchmark-harness": 8}
SIDE_SLOTS = 2
MID_SLOTS = 2
SLOT_DISK = 16 << 30
ATTEMPTS = 2
# A check can also lose its guest to a Span that fails as a whole. Those losses are not attempts.
LOSSES = 3
# Measured on 20 build checks: 12 to 14 GiB for one build slot and 23 GiB for two, including the
# shared Git history. A slot is what each build adds; the floor is what a guest needs to take one.
HEAVY_DISK = 28 << 30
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


def reported(text, *fields):
    """Read the `name=value` lines a guest wrote about itself, keeping the fields asked for."""
    found = dict(line.split("=", 1) for line in text.split() if line.count("=") == 1)
    return {f: int(found[f]) for f in fields if found.get(f, "").isdigit()}


def host_of(machine):
    return machine.get("host") or machine["id"]


def needs(check):
    """Return the (cpus, MiB) a guest must have to take a check."""
    return (8, 28 << 10) if check in HEAVY else (1, 1 << 10) if check == SIDE else (4, 14 << 10)


def slots_for(cpus, memtotal_kib, disk_bytes):
    """Name the checks a guest of this size runs at once: any check on main*, gates or the dashboard on mid*."""
    build, light = needs("linux-test"), needs("gates")
    memory = memtotal_kib >> 10
    mains = max(1, min(cpus // build[0], memory // build[1], disk_bytes // SLOT_DISK))
    mids = min((cpus - mains * build[0]) // light[0], (memory - mains * build[1]) // light[1], MID_SLOTS)
    return (["main"] + [f"main{i}" for i in range(2, mains + 1)] + [f"mid{i}" for i in range(1, mids + 1)]
            + [f"side{i}" for i in range(1, SIDE_SLOTS + 1)])


def builds(cpus, memory):
    least = needs("linux-test")
    return cpus >= least[0] and memory >= least[1]


@dataclass
class Member:
    machine: dict
    target: str
    slots: dict = field(default_factory=lambda: dict.fromkeys(slots_for(0, 0, 0)))
    seen: dict | None = None
    last: dict = field(default_factory=dict)
    ran: Counter = field(default_factory=Counter)

    @property
    def host(self):
        return host_of(self.machine)

    def can(self, check):
        cpus, memory = needs(check)
        seen = self.seen or {}
        # A guest's MemTotal is a few percent under the RAM it was given, which its kernel keeps.
        return (seen.get("cpus", 0) >= cpus and seen.get("memtotal_kib", 0) * 10 >= (memory << 10) * 9
                and (check not in HEAVY or seen.get("disk_bytes", 0) >= HEAVY_DISK)
                and (check != "shipped-cli" or self.machine["architecture"] == "amd64"))


class Group:
    """One `fabric span` or `fabric run` process and the guests behind it."""

    def __init__(self, kind, machines, request, command, folder, directory, events):
        self.kind, self.request, self.folder, self.directory, self.events = kind, request, folder, directory, events
        self.members = [Member(m, m["name"] if kind == "span" and i else "") for i, m in enumerate(machines)]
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
                if event["event"] in ("done", "note") and event["key"] not in self.keys:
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
    cpus, memory = span.offer(machine)
    count = -(-cpus // GUEST_CPUS)
    while count > 1 and not builds(cpus // count, memory // count):
        count -= 1
    if count == 1:
        return [(min(cpus, GUEST_CPUS), memory)]
    return [(cpus // count, memory // count // 1024 * 1024)] * count


def group_command(kind, machines, root, size):
    """Return the recorded request and the Fabric command that boots these machines' guests."""
    if kind == "span":
        request, flags = span.sizing(dict(enumerate(machines)), size)
        command = ["fabric", "span", "--backend", "native-vm", "--root", str(root), "--network", "direct",
                   "--origin", machines[0]["id"], *flags, "--stdin"]
        for m in machines:
            command += ["--provider", m["id"]]
        return request, command
    m, = machines
    cpus, memory = size or span.offer(m)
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

    def fits(self, task, member, slot, remaining, cooling=True):
        check = task[1]
        kind = slot.rstrip("0123456789")
        if (kind == "side" and check != SIDE) or (kind == "mid" and check in HEAVY) or not member.can(check):
            return False
        host, until = self.cooldown.get(task, (None, 0))
        if cooling and host == member.host and time.monotonic() < until:
            return False
        return remaining >= EXPECTED_MINUTES[check] * 60

    def could_run(self, task, machine):
        """Whether a guest booted from this offer could take the check. The work disk is known after one boot."""
        check = task[1]
        cpus, memory = span.room(machine) if self.size is None else self.size
        least = needs(check)
        return (cpus >= least[0] and memory >= least[1]
                and machine["maxSeconds"] - 300 >= EXPECTED_MINUTES[check] * 60
                and (check != "shipped-cli" or machine["architecture"] == "amd64")
                and (check not in HEAVY or self.disks.get(host_of(machine), HEAVY_DISK) >= HEAVY_DISK))

    def choose(self, member, slot, remaining):
        options = [task for task in self.pending if self.fits(task, member, slot, remaining)]
        if not options or not slot.startswith("main"):
            # A mid slot leaves the harness to the side slots while gates or a dashboard wait.
            return min(options, key=lambda task: task[1] == SIDE) if options else None
        mains = [check for group in self.groups for m in group.members for name, check in m.last.items()
                 if (m, name) != (member, slot)]

        def rank(task):
            check = task[1]
            waiting = sum(EXPECTED_MINUTES[c] for _, c in self.pending if c == check)
            # Builds first. Stay on the check this slot's Bazel outputs are warm for, else take the
            # kind with the most work waiting per machine already on it.
            return check == SIDE, check not in HEAVY, check != member.last.get(slot), -waiting / (1 + mains.count(check))
        return min(options, key=rank)

    def assign(self):
        now = time.monotonic()
        for group in self.groups:
            if not group.ready or group.stopping or self.outgrown(group):
                continue
            for member in group.members:
                for slot, busy in member.slots.items():
                    task = None if busy else self.choose(member, slot, group.expires - now)
                    if task:
                        self.dispatch(group, member, slot, task, now)

    def dispatch(self, group, member, slot, task, now):
        n, check = task
        key = f"{n}-{check}"
        pr = self.prs[n]
        minutes, script = self.recipes[n][check]
        budget = min(minutes, int((group.expires - now - 60) // 60))
        self.pending.remove(task)
        folder = self.directory / key
        folder.mkdir(exist_ok=True)
        (folder / "check.sh").write_text(script)
        member.slots[slot] = key
        if slot.startswith("main"):
            member.last[slot] = check
        self.running[key] = (group, member, slot, now, budget)
        group.keys.add(key)
        warm = member.ran[slot]
        member.ran[slot] += 1
        print(f"start {key} on {member.machine['name']} ({member.machine['architecture']}, {group.kind}, "
              f"{'warm' if warm else 'cold'} {slot})", flush=True)
        group.send(dict(op="run", key=key, target=member.target, slot=slot, minutes=budget,
                        args=[pr["base_sha"], pr["head"], pr["commit"], MACHINE[member.machine["architecture"]]]),
                   (span.provider_setup(member.machine["id"]) + script).encode())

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
            cpus, memory = span.room(m) if m["state"] == "ready" else (0, 0)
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
            elif self.size is None and cpus < m["cores"] // 2 and not builds(cpus, memory):
                reason = f"{cpus} of {m['cores']} CPUs free"
            elif not any(self.could_run(task, m) for task in self.pending):
                reason = "no waiting check fits"
            if reason:
                waiting.setdefault(m["name"], reason)
            elif host not in fresh or span.room(m) > span.room(fresh[host]):
                fresh[host] = m
        for m in fresh.values():
            waiting.pop(m["name"], None)
        spans = defaultdict(list)
        if self.args.pool_span:
            for host, m in fresh.items():
                if m["architecture"] == "arm64" and host not in self.solo:
                    spans[m["maxSeconds"]].append(m)
        plans = [("span", sorted(ms, key=lambda m: m["name"])) for ms in spans.values()
                 if len(ms) >= 2 and len({m["name"] for m in ms}) == len(ms)]
        joined = {m["id"] for _, ms in plans for m in ms}
        for kind, machines in plans:
            self.open(kind, machines, self.size)
        for m in fresh.values():
            if m["id"] not in joined:
                for size in [self.size] if self.size else guest_sizes(m):
                    self.open("run", [m], size)
        self.offers = {host_of(m): span.room(m) for m in self.machines_seen if m["state"] == "ready"}
        self.offers_at = time.monotonic()
        described = tuple(sorted(waiting.items()))
        if described != self.waiting:
            self.waiting = described
            if described:
                print("Not in the pool: " + ", ".join(f"{name} ({reason})" for name, reason in described), flush=True)

    def open(self, kind, machines, size):
        folder = Path(tempfile.mkdtemp(prefix=f"pool-{kind}-", dir=self.directory))
        request, command = group_command(kind, machines, self.roots[machines[0]["architecture"]], size)
        group = Group(kind, machines, request, command, folder, self.directory, self.events)
        self.groups.append(group)
        size = "each machine's maximum" if request == "max-resources" else f"{request['cpus']} CPUs, {request['memory_mib']} MiB each"
        print(f"Booting {group.name} ({size}) • {folder.name}", flush=True)
        group.send(dict(op="bundle"), self.bundle)

    def outgrown(self, group):
        """Whether a guest booted on part of a busy machine could now reboot at twice its size."""
        if group.kind != "run" or self.size:
            return False
        member, = group.members
        if self.offers_at < group.ready_at + 60:
            return False  # That offer predates this guest or may not count it yet.
        free = self.offers.get(member.host, (0, 0))[0]
        return member.seen["cpus"] < min(GUEST_CPUS, member.machine["cores"] // 2) and free >= member.seen["cpus"]

    def retire(self):
        now = time.monotonic()
        for group in self.groups:
            if not group.ready or group.stopping or any(key for m in group.members for key in m.slots.values()):
                continue
            if self.outgrown(group):
                print(f"Releasing {group.name}: its machine now offers a larger guest", flush=True)
                group.stop()
                continue
            # A running check can come back to the queue, so it counts as waiting here.
            waiting = self.pending + [tuple([int(key.split("-", 1)[0]), key.split("-", 1)[1]]) for key in self.running]
            if not any(self.fits(task, m, slot, group.expires - now, cooling=False)
                       for task in waiting for m in group.members for slot in m.slots):
                print(f"Releasing {group.name}: no remaining check fits it", flush=True)
                group.stop()

    def handle(self, group, event):
        kind = event["event"]
        if kind == "ready":
            for member in group.members:
                group.send(dict(op="probe", member=member.machine["name"], target=member.target))
        elif kind == "member":
            member = next(m for m in group.members if m.machine["name"] == event["member"])
            member.seen = event
            if "error" in event:
                group.problem = f"{event['member']} did not answer its probe: {event['error']}"
            elif all(m.seen for m in group.members):
                boots = {m.seen.get("boot") for m in group.members}
                if len(boots) != len(group.members):
                    group.problem = "its members did not boot separate guests"
            if group.problem:
                print(f"Closing {group.name}: {group.problem}", flush=True)
                group.stop()
            elif all(m.seen for m in group.members):
                group.ready = True
                group.ready_at = time.monotonic()
                for m in group.members:
                    self.disks[m.host] = m.seen["disk_bytes"]
                    m.slots = dict.fromkeys(slots_for(m.seen["cpus"], m.seen["memtotal_kib"], m.seen["disk_bytes"]))
                    print(f"{m.machine['name']} joined with {m.seen['cpus']} CPUs, {m.seen['memtotal_kib'] >> 20} GiB "
                          f"RAM and a {m.seen['disk_bytes'] >> 30} GiB work disk", flush=True)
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
        group, member, slot, started, budget = self.running.pop(key)
        member.slots[slot] = None
        n, check = key.split("-", 1)
        task = int(n), check
        code, phase = event["exit"], event["phase"]
        minutes = self.recipes[task[0]][check][0]
        result = dict(state="failed", pool=group.folder.name, kind=group.kind, job=group.job(), slot=slot,
                      provider=member.machine["name"], arch=member.machine["architecture"], request=group.request,
                      warm=member.ran[slot] > 1, seconds=round(time.monotonic() - started, 1),
                      observed={f: member.seen.get(f) for f in ("boot", "cpus", "memtotal_kib", "disk_bytes")}
                      | reported(event.get("guest", ""), "least_available_kib"))
        if phase == "check" and type(code) is int:
            result["exit"] = code
            if code == 0:
                result["state"] = "succeeded"
            elif code in (124, 137) and budget < minutes:
                return self.requeue(task, member.host, f"the guest's job limit left {budget} of {minutes} minutes", result)
            elif task not in self.rechecked:
                # A check sharing a guest with a build can lose enough CPU to fail on time alone. Run it
                # once more, preferring another machine, so contention is not reported as a broken PR.
                self.rechecked[task] = f"exit {code} on {member.machine['name']}"
                return self.requeue(task, member.host, f"exit {code}, checking on another machine",
                                    result, counter=None)
            else:
                result["failures"] = [self.rechecked[task], f"exit {code} on {member.machine['name']}"]
            if code == 0 and task in self.rechecked:
                result["recovered"] = self.rechecked[task]
        else:
            reason = "the guest's work disk filled up" if phase == "disk" else "the check could not be set up"
            if group.kind == "span" and code is None and not group.stopping:
                # The worker's verdict travels through the Span's shared /tmp. Without one, that storage is
                # gone for every member, so the Span ends here and its machines continue as separate guests.
                group.problem = group.problem or f"{member.machine['name']} lost the Span's shared storage"
                group.proc.kill()
                return self.requeue(task, member.host, reason, result, counted=False)
            return self.requeue(task, member.host, reason, result)
        self.finish(key, result)

    def requeue(self, task, host, reason, result, counted=True, counter=True):
        key = f"{task[0]}-{task[1]}"
        if counter is not None:
            (self.attempts if counted else self.lost)[task] += 1
        if self.attempts[task] >= ATTEMPTS or self.lost[task] > LOSSES:
            return self.finish(key, dict(result, state="unknown", error=reason))
        print(f"requeue {key}: {reason}", flush=True)
        log = self.directory / key / "log"
        if log.is_file():
            log.replace(log.with_name(f"log.attempt{self.attempts[task] + self.lost[task]}"))
        self.cooldown[task] = (host, time.monotonic() + self.cooldown_seconds)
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
        for key, (owner, member, slot, started, _) in list(self.running.items()):
            if owner is group:
                del self.running[key]
                n, check = key.split("-", 1)
                self.requeue((int(n), check), member.host, f"{group.name} ended before it reported", dict(
                    pool=group.folder.name, kind=group.kind, job=group.job(), slot=slot, request=group.request,
                    provider=member.machine["name"], arch=member.machine["architecture"],
                    seconds=round(time.monotonic() - started, 1)), counted=group.kind != "span")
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
            members=[dict(name=m.machine["name"], id=m.machine["id"], observed=m.seen, checks=sum(m.ran.values()))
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
