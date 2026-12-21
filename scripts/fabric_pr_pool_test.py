import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tarfile
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from scripts import fabric_pr_pool as pool

# Stands in for `fabric span` and `fabric run`: one local process plays every guest of the group.
# Like Fabric, a Span names each member's boot ID on stderr.
FABRIC = r'''#!/usr/bin/env python3
import json, os, subprocess, sys, tempfile, time, uuid
argv = sys.argv[1:]
cut = argv.index("--")
flags, command = argv[:cut], argv[cut + 1:]
home = os.environ["FAKE_HOME"]
with open(os.path.join(home, "calls"), "a") as calls:
    calls.write(json.dumps(flags) + "\n")
record = int(flags[flags.index("--record-fd") + 1])
job = str(uuid.uuid4())
os.write(record, (json.dumps(dict(type="registered", id=job)) + "\n").encode())
root = tempfile.mkdtemp(dir=home)
names = json.load(open(os.path.join(home, "names")))
members = [names[flags[i + 1]] for i, flag in enumerate(flags) if flag in ("--provider", "--on")]
env = dict(os.environ, FABRIC_POOL_ROOT=root, FAKE_MEMBERS=" ".join(members))
if "--cpus" in flags:
    env.update(FAKE_CPUS=flags[flags.index("--cpus") + 1],
               FAKE_MEMORY=str(int(flags[flags.index("--memory-mib") + 1]) << 10))
if argv[0] == "span":
    for name in members:
        print(f"[{name}] fabric-span: boot-id={name}.{os.path.basename(root)}", file=sys.stderr, flush=True)
# A test can hold a machine's guest back until another machine has run a check, which fixes the order in
# which guests become ready. The wait is bounded only so a broken test cannot hang the suite.
for name in members:
    gate = os.path.join(home, "boot." + name)
    for _ in range(600 if os.path.exists(gate) else 0):
        ran = os.path.join(home, "ran")
        lines = open(ran).read().splitlines() if os.path.exists(ran) else []
        if any(line.split()[2:3] == [open(gate).read()] for line in lines):
            break
        time.sleep(0.1)
code = subprocess.run([sys.executable, *command[1:]], env=env).returncode
os.write(record, (json.dumps(dict(type="settled", id=job, state="succeeded" if code == 0 else "failed",
                                  exitCode=code)) + "\n").encode())
sys.exit(code)
'''
# Stands in for the Linux worker. Like a Span, it lands each check on the next member in turn, and
# like the worker it claims one of that guest's slots. The check's exit picks the phase the real
# worker would report.
WORKER = r'''
key=$1 minutes=$2 kinds=$3 sizing=$4 script=$5
shift 5
# A test can hold a worker back until a file exists, as a guest does that boots or schedules it late.
# The wait is bounded only so a broken test cannot hang the suite.
if [[ -e $FAKE_HOME/after.$key ]]; then
    for _ in $(seq 600); do [[ ! -e $(cat "$FAKE_HOME/after.$key") ]] || break; sleep 0.1; done
fi
# Claim a name by creating its file with O_EXCL, so exactly one concurrent worker wins it. Ubuntu 26.04
# runners use uutils coreutils, whose `mkdir` before 0.12.0 also exits 0 for a caller that loses the race.
claim() { (set -o noclobber; : > "$1") 2> /dev/null; }
members=($FAKE_MEMBERS)
turn=0
while ! claim "$FABRIC_POOL_ROOT/turn.$turn"; do turn=$((turn + 1)); done
member=${members[$((turn % ${#members[@]}))]}
cpus=$(cat "$FAKE_HOME/cpus.$member" 2> /dev/null || echo "${FAKE_CPUS:-20}")
disk=$(cat "$FAKE_HOME/disk.$member" 2> /dev/null || echo "${FAKE_DISK:-68719476736}")
memory=${FAKE_MEMORY:-83886080}
names=($(bash "$REAL_WORKER" --slots "$cpus" "$memory" "$disk" $sizing))
printf 'boot=%s\ncpus=%s\nmemtotal_kib=%s\ndisk_bytes=%s\nslots=%s\n' "$member.$(basename "$FABRIC_POOL_ROOT")" \
    "$cpus" "$memory" "$disk" "$(IFS=,; echo "${names[*]}")" >&2
mine=()
for kind in $kinds; do for name in "${names[@]}"; do [[ $name != "$kind"[0-9]* ]] || mine+=("$name"); done; done
if [[ ${#mine[@]} == 0 ]]; then
    printf 'exit=1\nphase=unfit\n' >&2
    exit 1
fi
slot=
waited=0
while [[ -z $slot ]]; do
    for name in "${mine[@]}"; do
        if claim "$FABRIC_POOL_ROOT/$member.$name"; then slot=$name; break; fi
    done
    [[ -n $slot ]] || { waited=$((waited + 1)); sleep 0.1; }
done
warm=0
[[ ! -e $FABRIC_POOL_ROOT/$member.$slot.ran ]] || warm=1
touch "$FABRIC_POOL_ROOT/$member.$slot.ran"
printf 'slot=%s\nwarm=%s\nwaited=%s\n' "$slot" "$warm" "$waited" >&2
echo "$key $slot $member ${FABRIC_SPAN_TARGET-unset} ${FABRIC_SPAN-unset} ${FABRIC_SPAN_COST-unset} $*" >> "$FAKE_HOME/ran"
rc=0
base64 -d <<< "$script" > "$FABRIC_POOL_ROOT/$key.sh"
bash "$FABRIC_POOL_ROOT/$key.sh" "$@" 2>&1 || rc=$?
phase=check
if [[ $rc == 77 ]]; then phase=setup; fi
if [[ $rc == 78 ]]; then phase=disk; fi
if [[ $rc == 79 ]]; then phase=storage; fi
rm "${FABRIC_POOL_ROOT:?}/${member:?}.${slot:?}"
printf 'exit=%s\nphase=%s\n' "$rc" "$phase" >&2
'''
GIB = 1 << 20


def machine(name, arch="arm64", seconds=28800, cores=20, free=20, memory=81920, **extra):
    return dict(id="SHA256:" + f"{abs(hash(name)):064x}"[:64], name=name, host=f"host-{name}", state="ready",
                architecture=arch, backends=["wasm", "native-vm"], directNetworking=True, cores=cores,
                freeCores=free, freeSlots=cores, freeMemoryMiB=memory, freeGuestBudgetMiB=memory,
                maxGuestMemoryMiB=memory, maxSeconds=seconds, **extra)


class PoolTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.home = Path(self.temp.name)
        bin_dir = self.home / "bin"
        bin_dir.mkdir()
        fabric = bin_dir / "fabric"
        fabric.write_text(FABRIC.replace("#!/usr/bin/env python3", "#!" + sys.executable))
        fabric.chmod(fabric.stat().st_mode | stat.S_IXUSR)
        self.worker = self.home / "worker"
        self.worker.write_text(WORKER)
        self.stage = self.home / "stage" / "input"
        self.stage.mkdir(parents=True)
        with tarfile.open(self.stage.parent / "history.tar", "w"):
            pass
        self.directory = self.home / "results"
        self.directory.mkdir()
        self.fake = self.home / "guests"
        self.fake.mkdir()
        environment = patch.dict(os.environ, {"PATH": f"{bin_dir}{os.pathsep}{os.environ['PATH']}",
                                              "FAKE_HOME": str(self.fake), "REAL_WORKER": str(pool.WORKER)})
        environment.start()
        self.addCleanup(environment.stop)
        # The submitter's own provider CAs stay out of these checks.
        home = patch.object(Path, "home", return_value=self.home)
        home.start()
        self.addCleanup(home.stop)
        self.addCleanup(self.temp.cleanup)

    def run_pool(self, machines, checks, scripts=None, cooldown=0.2, **options):
        """Run PRs 1..n, each with the given checks. `scripts` maps a key to its check script.
        `cooldown` is how long a check that came back avoids the guest group that returned it."""
        prs, recipes = {}, {}
        for n, names in enumerate(checks, 1):
            prs[n] = dict(fork=False, draft=False, checks=list(names), base_sha="b" * 40, head="h" * 40, commit="c" * 40)
            recipes[n] = {name: (240, (scripts or {}).get(f"{n}-{name}", "echo passed\n")) for name in names}
        args = SimpleNamespace(autosize=True, cpus=8, memory_mib=32768, pool_span=True, wait_minutes=0)
        vars(args).update(options)
        offers = machines if callable(machines) else lambda: machines
        (self.fake / "names").write_text(json.dumps({m["id"]: m["name"] for m in offers()}))
        queue = pool.Pool(self.stage, self.directory, prs, recipes, dict(arm64=Path("arm64.tar"), amd64=Path("amd64.tar")),
                          args, offers, worker=self.worker)
        queue.scan_seconds = queue.poll_seconds = queue.settle_seconds = 0.2
        queue.cooldown_seconds = cooldown
        return queue.run()

    def calls(self):
        return [json.loads(line) for line in (self.fake / "calls").read_text().splitlines()]

    def ran(self):
        return [line.split() for line in (self.fake / "ran").read_text().splitlines()]

    def slots(self, cpus, memory_gib, disk_gib):
        return subprocess.run(["bash", pool.WORKER, "--slots", str(cpus), str(memory_gib * GIB), str(disk_gib << 30),
                               *pool.SIZING.split()], check=True, capture_output=True, text=True).stdout.split()

    def test_span_places_each_check_and_either_architecture_takes_its_own(self):
        machines = [machine("acer"), machine("gx10"), machine("ubuntu", "amd64", cores=48, free=48, memory=131072)]
        # The queue sends a check to whichever guest is ready, so a guest that boots first can take them all.
        # Ubuntu's guest comes up once gx10 has run a check, which keeps the Span in play whatever the boot order.
        (self.fake / "boot.ubuntu").write_text("gx10")
        results = self.run_pool(machines, [("linux-test", "clippy", "gates", "benchmark-harness", "shipped-cli"),
                                           ("linux-test", "clippy", "gates", "benchmark-harness")])

        self.assertEqual({r["state"] for r in results.values()}, {"succeeded"})
        self.assertEqual(len(results), 9)
        calls = self.calls()
        self.assertEqual(sorted(call[0] for call in calls), ["run", "span"])
        joined = next(call for call in calls if call[0] == "span")
        self.assertEqual([joined[i + 1] for i, flag in enumerate(joined) if flag == "--provider"],
                         [machines[0]["id"], machines[1]["id"]])
        self.assertIn("--max-resources", joined)
        self.assertEqual(results["1-shipped-cli"]["arch"], "amd64")
        self.assertEqual({r["arch"] for r in results.values()}, {"arm64", "amd64"})
        ran = self.ran()
        # The queue names no member and leaves the choice to Span, which every check reaches as a declared job.
        self.assertEqual({tuple(line[3:6]) for line in ran}, {("unset", "unset", "cpu:10m")})
        self.assertEqual({line[2] for line in ran}, {"acer", "gx10", "ubuntu"})
        for line in ran:
            self.assertEqual(results[line[0]]["provider"], line[2])
            self.assertEqual(results[line[0]]["slot"], line[1])
            self.assertEqual(results[line[0]]["observed"]["boot"].split(".")[0], line[2])
        self.assertEqual({line[1].rstrip("0123456789") for line in ran if line[0].endswith(("linux-test", "clippy", "shipped-cli"))}, {"main"})
        self.assertEqual((self.directory / "1-clippy" / "log").read_text(), "passed\n")
        self.assertEqual(results["1-clippy"]["observed"]["cpus"], 20)
        for call in calls:
            folder = next(self.directory.glob(f"pool-{call[0]}-*"))
            self.assertEqual(json.loads((folder / "group.json").read_text())["exit"], 0)

    def test_harness_only_guest_leaves_gates_and_dashboard_in_a_capable_span(self):
        first, second = machine("acer", memory=16384), machine("gx10", memory=16384)
        small = machine("mac", memory=8192)
        results = self.run_pool([first, second, small], [("gates", "dashboard", "benchmark-harness")])

        calls = self.calls()
        self.assertEqual(sorted(call[0] for call in calls), ["run", "span"])
        span = next(call for call in calls if call[0] == "span")
        self.assertEqual([span[i + 1] for i, flag in enumerate(span) if flag == "--provider"],
                         [first["id"], second["id"]])
        self.assertIn("--max-resources", span)
        solo = next(call for call in calls if call[0] == "run")
        self.assertEqual(solo[solo.index("--on") + 1], small["id"])
        self.assertEqual({r["state"] for r in results.values()}, {"succeeded"})
        for key in ("1-gates", "1-dashboard"):
            self.assertEqual(results[key]["kind"], "span")

    def test_an_arm64_guest_with_build_slots_still_leaves_shipping_to_amd64(self):
        # The first build lands on the ARM64 guest and reports its build slots before shipping is offered.
        hold = self.fake / "amd64-up"
        results = self.run_pool([machine("acer"), machine("ubuntu", "amd64")], [("linux-test", "shipped-cli")],
                                {"1-shipped-cli": f"touch {hold}\n",
                                 "1-linux-test": f"while [[ ! -e {hold} ]]; do sleep 0.1; done\n"}, pool_span=False)

        self.assertEqual({r["state"] for r in results.values()}, {"succeeded"})
        self.assertEqual(results["1-shipped-cli"]["provider"], "ubuntu")
        warmed = pool.Member(machine("acer"), (20, 81920), seen=dict(slots=["main1", "main2", "side1"]))
        self.assertTrue(warmed.can("linux-test", {}))
        self.assertFalse(warmed.can("shipped-cli", {}))
        self.assertTrue(pool.Member(machine("ubuntu", "amd64"), (20, 81920), seen=warmed.seen).can("shipped-cli", {}))

    def test_a_guest_names_the_slots_its_cpus_ram_and_disk_hold(self):
        self.assertEqual(self.slots(20, 78, 64), ["main1", "main2", "mid1", "side1", "side2"])
        self.assertEqual(self.slots(56, 51, 64), ["main1", "mid1", "side1", "side2"])
        self.assertEqual(self.slots(20, 22, 8), ["mid1", "side1", "side2"])
        # Two builds were measured sharing 23 GiB, so a 32 GiB disk still holds two.
        self.assertEqual(self.slots(20, 78, 32), ["main1", "main2", "mid1", "side1", "side2"])
        self.assertEqual(self.slots(64, 120, 64), ["main1", "main2", "main3", "main4", "side1", "side2"])
        # A guest given exactly a build's RAM reports a little less and still takes the build.
        self.assertEqual(self.slots(8, 27, 64), ["main1", "side1", "side2"])
        self.assertEqual(self.slots(2, 2, 8), ["side1", "side2"])

    def test_a_guest_runs_as_many_checks_at_once_as_it_holds_and_no_more(self):
        hold = self.fake / "hold"
        # Each of the first two builds waits for the other and fails if it never arrives, so both pass only
        # while they hold the two build slots together. Each wait ends on the other's marker. Its count
        # bounds a broken run and is no assumption about timing. The second build's worker is held back
        # until the first build is running, as a guest that schedules it late would.
        (self.fake / "after.2-clippy").write_text(f"{hold}.a")
        together = ("touch {mine}; for i in $(seq 600); do [[ -e {other} ]] && break; sleep 0.1; done\n"
                    "[[ -e {other} ]] || exit 1\ntouch {mine}.done\n")
        # The third build starts only once a build has finished and so freed a build slot.
        queued = f"[[ -e {hold}.a.done || -e {hold}.b.done ]]\n"
        with patch.dict(os.environ, {"FAKE_DISK": str(48 << 30)}):
            results = self.run_pool([machine("acer")], [("linux-test",), ("clippy",), ("gates",), ("linux-test",)],
                                    {"1-linux-test": together.format(mine=f"{hold}.a", other=f"{hold}.b"),
                                     "2-clippy": together.format(mine=f"{hold}.b", other=f"{hold}.a"),
                                     "4-linux-test": queued})

        self.assertEqual({key: r["state"] for key, r in results.items()}, dict.fromkeys(results, "succeeded"))
        # No check was retried, which would let a failed rendezvous pass on a second try.
        self.assertEqual(sorted(line[0] for line in self.ran()), sorted(results))
        self.assertEqual([key for key, r in results.items() if "recovered" in r], [])
        slots = {line[0]: line[1] for line in self.ran()}
        self.assertEqual({slots["1-linux-test"], slots["2-clippy"]}, {"main1", "main2"})
        self.assertEqual(slots["3-gates"], "mid1")
        self.assertFalse(results["3-gates"]["warm"])
        # The third build finds both build slots taken, so the queue holds it until one is free.
        self.assertIn(slots["4-linux-test"], {"main1", "main2"})
        self.assertTrue(results["4-linux-test"]["warm"])
        self.assertEqual({r["waited"] for r in results.values()}, {0})
        self.assertEqual(len(self.calls()), 1)

    def test_a_check_that_fails_once_is_retried_before_the_pr_is_called_broken(self):
        marker = self.fake / "once"
        flaky = f"if [[ ! -e {marker} ]]; then touch {marker}; echo starved; exit 1; fi\necho recovered\n"
        # A check that comes back avoids the guest group that returned it for the cooldown, and takes any
        # group once that ends. It is a preference, not a ban: a lone group takes it back. This test needs
        # the other machine, so its guest comes up only after acer's has run a check, and the cooldown
        # outlasts that. Both checks first run on acer and their second runs wait for gx10.
        (self.fake / "boot.gx10").write_text("acer")
        results = self.run_pool([machine("acer"), machine("gx10")], [("gates", "dashboard")],
                                {"1-gates": flaky, "1-dashboard": "echo broken\nexit 3\n"}, pool_span=False,
                                cooldown=120)

        self.assertEqual(results["1-gates"]["state"], "succeeded")
        self.assertRegex(results["1-gates"]["recovered"], r"^exit 1 on (acer|gx10)$")
        self.assertEqual(sum(line[0] == "1-gates" for line in self.ran()), 2)
        # A check that keeps failing is a real failure, named on both machines that saw it.
        self.assertEqual((results["1-dashboard"]["state"], results["1-dashboard"]["exit"]), ("failed", 3))
        self.assertEqual(len(set(results["1-dashboard"]["failures"])), 2)
        self.assertEqual(sum(line[0] == "1-dashboard" for line in self.ran()), 2)

    def test_a_failing_check_is_reported_failed_and_setup_trouble_is_tried_again(self):
        marker = self.fake / "first"
        flaky = f"if [[ ! -e {marker} ]]; then touch {marker}; exit 77; fi\necho recovered\n"
        results = self.run_pool([machine("acer"), machine("ubuntu", "amd64")], [("clippy", "gates", "linux-test")],
                                {"1-clippy": "echo broken\nexit 3\n", "1-gates": flaky, "1-linux-test": "exit 78\n"},
                                pool_span=False)

        self.assertEqual((results["1-clippy"]["state"], results["1-clippy"]["exit"]), ("failed", 3))
        self.assertEqual(sum(line[0] == "1-clippy" for line in self.ran()), 2)
        self.assertEqual(results["1-gates"]["state"], "succeeded")
        self.assertEqual(sum(line[0] == "1-gates" for line in self.ran()), 2)
        self.assertEqual(results["1-linux-test"]["state"], "unknown")
        self.assertIn("work disk filled", results["1-linux-test"]["error"])
        self.assertEqual(sum(line[0] == "1-linux-test" for line in self.ran()), pool.ATTEMPTS)
        self.assertEqual([call[0] for call in self.calls()], ["run", "run"])

    def test_a_guest_that_dies_loses_only_its_running_check(self):
        marker = self.fake / "killed"
        deadly = f"if [[ ! -e {marker} ]]; then touch {marker}; kill -KILL $(ps -o ppid= -p $PPID); fi\necho survived\n"
        results = self.run_pool([machine("acer")], [("gates",), ("gates",)], {"1-gates": deadly})

        self.assertEqual({r["state"] for r in results.values()}, {"succeeded"})
        self.assertEqual(len(self.calls()), 2)

    def test_a_span_that_ends_early_hands_its_machines_to_separate_guests(self):
        marker = self.fake / "killed"
        deadly = f"if [[ ! -e {marker} ]]; then touch {marker}; kill -KILL $(ps -o ppid= -p $PPID); fi\necho survived\n"
        results = self.run_pool([machine("acer"), machine("gx10")], [("gates", "dashboard"), ("gates", "dashboard")],
                                {"1-gates": deadly})

        self.assertEqual({r["state"] for r in results.values()}, {"succeeded"})
        self.assertEqual(sorted(call[0] for call in self.calls()), ["run", "run", "span"])
        self.assertEqual(results["1-gates"]["kind"], "run")

    def test_a_span_that_loses_its_shared_storage_finishes_what_runs_and_takes_nothing_more(self):
        marker = self.fake / "lost"
        # The first gates check cannot read the history. The dashboard beside it is already running.
        unread = f"if [[ ! -e {marker} ]]; then touch {marker}; exit 79; fi\necho read\n"
        results = self.run_pool([machine("acer"), machine("gx10")], [("gates", "dashboard"), ("gates",)],
                                {"1-gates": unread, "1-dashboard": f"while [[ ! -e {marker} ]]; do sleep 0.1; done; sleep 1\n"})

        self.assertEqual({r["state"] for r in results.values()}, {"succeeded"})
        self.assertEqual(results["1-dashboard"]["kind"], "span")
        self.assertEqual(results["1-gates"]["kind"], "run")
        group = json.loads(next(self.directory.glob("pool-span-*/group.json")).read_text())
        self.assertIn("shared storage", group["problem"])

    def test_a_check_that_lands_on_a_guest_too_small_for_it_goes_back_to_the_queue(self):
        # Both machines offer enough for a build, and one turns out to have a small work disk.
        (self.fake / "disk.mac").write_text(str(8 << 30))
        results = self.run_pool([machine("acer"), machine("mac")], [("linux-test",), ("linux-test",), ("gates",)])

        self.assertEqual({r["state"] for r in results.values()}, {"succeeded"})
        self.assertEqual({line[2] for line in self.ran() if line[0].endswith("linux-test")}, {"acer"})
        # Once the small disk is known, the two machines no longer share a Span that would send it builds.
        kinds = [call[0] for call in self.calls()]
        self.assertEqual(kinds[0], "span")
        self.assertIn("run", kinds)

    def test_a_fixed_guest_size_waits_for_a_machine_with_that_much_free(self):
        results = self.run_pool([machine("busy", free=2, memory=4096), machine("acer")], [("gates",)],
                                autosize=False, pool_span=False)

        self.assertEqual(results["1-gates"]["provider"], "acer")
        self.assertEqual(len(self.calls()), 1)

    def test_machines_that_cannot_take_a_check_stay_out(self):
        busy = machine("busy", free=2)
        brief = machine("mac", seconds=3600)
        small = machine("small")
        with patch.dict(os.environ, {"FAKE_DISK": str(8 << 30)}):
            results = self.run_pool([busy, brief, small], [("linux-test", "gates")], pool_span=False)

        self.assertNotEqual(results["1-linux-test"]["state"], "succeeded")
        self.assertEqual(sum(line[0] == "1-linux-test" for line in self.ran()), 0)
        self.assertEqual(results["1-gates"]["state"], "succeeded")
        self.assertNotIn(busy["id"], [flag for call in self.calls() for flag in call])

    def test_a_machine_past_the_guest_cpu_limit_boots_several_guests(self):
        results = self.run_pool([machine("ubuntu", "amd64", cores=112, free=108, memory=104745)],
                                [("linux-test",), ("linux-test",)])

        self.assertEqual({r["state"] for r in results.values()}, {"succeeded"})
        sizes = [(call[call.index("--cpus") + 1], call[call.index("--memory-mib") + 1]) for call in self.calls()]
        self.assertEqual(sizes, [("54", "52224")] * 2)
        self.assertEqual(pool.guest_sizes(machine("gx10")), [(20, 81920)])
        self.assertEqual(pool.guest_sizes(machine("wide", cores=96, free=70, memory=40000)), [(64, 40000)])

    def test_a_guest_booted_small_is_replaced_once_its_machine_offers_room_for_another_build(self):
        def offers():
            # The guest booted while half the machine was taken. That half is free again as soon as it is up.
            closed = list(self.directory.glob("pool-run-*/group.json"))
            return [dict(machine("acer", free=20 if closed else 10, memory=81920 if closed else 40960),
                         maxGuestMemoryMiB=81920)]

        results = self.run_pool(offers, [("linux-test",), ("linux-test",), ("linux-test",)],
                                dict.fromkeys(("1-linux-test", "2-linux-test", "3-linux-test"), "sleep 1\n"))

        self.assertEqual({r["state"] for r in results.values()}, {"succeeded"})
        self.assertEqual([call[call.index("--cpus") + 1] for call in self.calls()], ["10", "20"])
        self.assertEqual(sorted(r["observed"]["cpus"] for r in results.values()), [10, 20, 20])

    def test_a_machine_split_into_guests_is_replaced_whole_and_only_once(self):
        def offers():
            # Live free RAM was low when the two guests booted. The rest of the guest RAM budget shows up afterwards.
            closed = len(list(self.directory.glob("pool-run-*/group.json")))
            booted = (self.fake / "calls").exists()
            free, memory = (112, 122880) if closed >= 2 else (0, 18432) if booted else (108, 104745)
            return [dict(machine("ubuntu", "amd64", cores=112, free=free, memory=memory), maxGuestMemoryMiB=131072)]

        checks = [("linux-test",)] * 6
        results = self.run_pool(offers, checks, {f"{n}-linux-test": "sleep 1\n" for n in range(1, 7)})

        self.assertEqual({r["state"] for r in results.values()}, {"succeeded"})
        self.assertEqual([call[call.index("--memory-mib") + 1] for call in self.calls()], ["52224"] * 2 + ["61440"] * 2)

    def test_a_guest_is_kept_when_what_its_machine_offers_adds_no_build(self):
        def offers():
            # Once the guest is up, the machine has a few CPUs and little RAM to spare.
            booted = (self.fake / "calls").exists()
            return [dict(machine("acer", free=4 if booted else 10, memory=4096 if booted else 40960),
                         maxGuestMemoryMiB=81920)]

        results = self.run_pool(offers, [("linux-test",), ("linux-test",), ("linux-test",)],
                                dict.fromkeys(("1-linux-test", "2-linux-test", "3-linux-test"), "sleep 1\n"))

        self.assertEqual({r["state"] for r in results.values()}, {"succeeded"})
        self.assertEqual(len(self.calls()), 1)

    def test_a_machine_that_stops_answering_stays_out_without_ending_the_sweep(self):
        away = dict(id="SHA256:" + "a" * 64, name="away", state="unreachable")
        results = self.run_pool([away, machine("acer")], [("gates",)], pool_span=False)

        self.assertEqual(results["1-gates"]["state"], "succeeded")
        self.assertEqual(results["1-gates"]["provider"], "acer")

    def run_dispatcher(self, worker, stop):
        """Give the real dispatcher one check and return its exit and the events it wrote."""
        root = self.home / "root"
        bundle = self.home / "bundle.tar"
        worker_file = self.home / "dispatcher-worker"
        worker_file.write_text(worker)
        with tarfile.open(bundle, "w") as tar:
            tar.add(worker_file, arcname="worker")
        script = b"sleep 30\n"
        request = (json.dumps(dict(op="bundle", bytes=bundle.stat().st_size)).encode() + b"\n" + bundle.read_bytes()
                   + json.dumps(dict(op="run", key="1-gates", minutes=1, kinds="mid main", sizing=pool.SIZING, args=[],
                                     bytes=len(script))).encode() + b"\n" + script
                   + (json.dumps(dict(op="stop")).encode() + b"\n" if stop else b""))
        done = subprocess.run([sys.executable, str(pool.DISPATCHER)], input=request, capture_output=True,
                              env=dict(os.environ, FABRIC_POOL_ROOT=str(root), FAKE_MEMBERS="acer", FABRIC_SPAN="local"),
                              timeout=20)
        events, rest = [], done.stdout
        while rest:
            line, _, rest = rest.partition(b"\n")
            event = json.loads(line)
            size = event.get("bytes", 0)
            event["payload"], rest = rest[:size], rest[size:]
            events.append(event)
        return done.returncode, events

    def test_dispatcher_refuses_to_report_success_after_its_submitter_leaves(self):
        code, events = self.run_dispatcher(WORKER, stop=False)

        self.assertEqual(code, 1)
        self.assertEqual(events[0]["event"], "ready")
        self.assertNotIn("exit=0", "".join(event.get("guest", "") for event in events))

    def test_dispatcher_starts_a_worker_the_way_span_needs_to_place_it(self):
        # Span places an exec only with a read-only /dev/null on stdin and files, not pipes, on stdout and
        # stderr. It keeps an exec that carries FABRIC_SPAN=local, and balances one that declares its cost.
        probe = (f'{sys.executable} -c "import fcntl, os, stat; print(*(stat.S_ISREG(os.fstat(fd).st_mode) for fd in (1, 2)), '
                 'os.fstat(0).st_rdev == os.stat(os.devnull).st_rdev, fcntl.fcntl(0, fcntl.F_GETFL) & os.O_ACCMODE == os.O_RDONLY, '
                 'os.environ.get(\'FABRIC_SPAN\'), os.environ[\'FABRIC_SPAN_COST\'])"\n'
                 'printf "exit=0\\nphase=check\\n" >&2\n')
        code, events = self.run_dispatcher(probe, stop=True)

        self.assertEqual(code, 0)
        self.assertEqual(events[-1]["payload"].decode().split(), ["True", "True", "True", "True", "None", "cpu:10m"])
        self.assertEqual(pool.reported(events[-1]["guest"]), dict(exit=0, phase="check"))


if __name__ == "__main__":
    unittest.main()
