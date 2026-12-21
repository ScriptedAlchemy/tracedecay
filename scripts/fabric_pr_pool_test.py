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
FABRIC = r'''#!/usr/bin/env python3
import json, os, subprocess, sys, tempfile, uuid
argv = sys.argv[1:]
if argv[:2] == ["span", "--help"]:
    print("--max-resources" if os.environ.get("FAKE_MAX") else "usage")
    sys.exit(0)
cut = argv.index("--")
flags, command = argv[:cut], argv[cut + 1:]
home = os.environ["FAKE_HOME"]
with open(os.path.join(home, "calls"), "a") as calls:
    calls.write(json.dumps(flags) + "\n")
record = int(flags[flags.index("--record-fd") + 1])
job = str(uuid.uuid4())
os.write(record, (json.dumps(dict(type="registered", id=job)) + "\n").encode())
root = tempfile.mkdtemp(dir=home)
code = subprocess.run([sys.executable, *command[1:]], env=dict(os.environ, FABRIC_POOL_ROOT=root)).returncode
os.write(record, (json.dumps(dict(type="settled", id=job, state="succeeded" if code == 0 else "failed",
                                  exitCode=code)) + "\n").encode())
sys.exit(code)
'''
# Stands in for the Linux worker. The check's exit picks the phase the real worker would report.
WORKER = r'''#!/usr/bin/env bash
if [[ $1 == --probe ]]; then
    echo "boot-${FABRIC_SPAN_TARGET:-origin}-$$ ${FAKE_CPUS:-20} 83886080 ${FAKE_DISK:-68719476736}"
    exit
fi
key=$1 slot=$2 minutes=$3
shift 3
echo "$key $slot ${FABRIC_SPAN_TARGET:-origin} $*" >> "$FAKE_HOME/ran"
rc=0
bash "$PWD/checks/$key" "$@" > "out/$key.log" 2>&1 || rc=$?
phase=check
if [[ $rc == 77 ]]; then phase=setup; fi
if [[ $rc == 78 ]]; then phase=disk; fi
echo "$rc $phase" > "out/$key.exit"
'''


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
        (self.stage.parent / "history.tar").write_bytes(b"")
        with tarfile.open(self.stage.parent / "history.tar", "w"):
            pass
        self.directory = self.home / "results"
        self.directory.mkdir()
        fake = self.home / "guests"
        fake.mkdir()
        environment = patch.dict(os.environ, {"PATH": f"{bin_dir}{os.pathsep}{os.environ['PATH']}",
                                              "FAKE_HOME": str(fake)})
        environment.start()
        self.addCleanup(environment.stop)
        self.addCleanup(self.temp.cleanup)
        self.addCleanup(pool.span._max_resources.cache_clear)
        pool.span._max_resources.cache_clear()
        self.fake = fake

    def run_pool(self, machines, checks, scripts=None, **options):
        """Run PRs 1..n, each with the given checks. `scripts` maps a key to its check script."""
        prs, recipes = {}, {}
        for n, names in enumerate(checks, 1):
            prs[n] = dict(fork=False, draft=False, checks=list(names), base_sha="b" * 40, head="h" * 40, commit="c" * 40)
            recipes[n] = {name: (240, (scripts or {}).get(f"{n}-{name}", "echo passed\n")) for name in names}
        args = SimpleNamespace(autosize=True, cpus=8, memory_mib=32768, pool_span=True, wait_minutes=0)
        vars(args).update(options)
        queue = pool.Pool(self.stage, self.directory, prs, recipes, dict(arm64=Path("arm64.tar"), amd64=Path("amd64.tar")),
                          args, lambda: machines, worker=self.worker)
        queue.scan_seconds = queue.cooldown_seconds = queue.poll_seconds = queue.settle_seconds = 0.2
        return queue.run()

    def calls(self):
        return [json.loads(line) for line in (self.fake / "calls").read_text().splitlines()]

    def ran(self):
        return [line.split() for line in (self.fake / "ran").read_text().splitlines()]

    def test_one_guest_per_machine_takes_every_check_on_either_architecture(self):
        machines = [machine("acer"), machine("gx10"), machine("ubuntu", "amd64", cores=48, free=48, memory=131072)]
        with patch.dict(os.environ, {"FAKE_CPUS": "8"}):
            results = self.run_pool(machines, [("linux-test", "clippy", "gates", "benchmark-harness", "shipped-cli"),
                                               ("linux-test", "clippy", "gates", "benchmark-harness")])

        self.assertEqual({r["state"] for r in results.values()}, {"succeeded"})
        self.assertEqual(len(results), 9)
        calls = self.calls()
        self.assertEqual(sorted(call[0] for call in calls), ["run", "span"])
        joined = next(call for call in calls if call[0] == "span")
        self.assertEqual([joined[i + 1] for i, flag in enumerate(joined) if flag == "--provider"],
                         [machines[0]["id"], machines[1]["id"]])
        self.assertEqual(results["1-shipped-cli"]["arch"], "amd64")
        self.assertEqual({r["arch"] for r in results.values()}, {"arm64", "amd64"})
        ran = self.ran()
        self.assertEqual({line[2] for line in ran}, {"origin", "gx10"})
        self.assertEqual({line[1] for line in ran if line[0].endswith(("linux-test", "clippy", "shipped-cli"))}, {"main"})
        self.assertTrue(any(r["warm"] for r in results.values()))
        self.assertEqual((self.directory / "1-clippy" / "log").read_text(), "passed\n")
        self.assertEqual(results["1-clippy"]["observed"]["cpus"], 8)
        for call in calls:
            folder = next(self.directory.glob(f"pool-{call[0]}-*"))
            self.assertEqual(json.loads((folder / "group.json").read_text())["exit"], 0)

    def test_a_guest_runs_as_many_checks_at_once_as_its_cpus_ram_and_disk_hold(self):
        gib = 1 << 20
        self.assertEqual(pool.slots_for(20, 78 * gib, 64 << 30), ["main", "main2", "mid1", "side1", "side2"])
        self.assertEqual(pool.slots_for(56, 51 * gib, 64 << 30), ["main", "mid1", "side1", "side2"])
        self.assertEqual(pool.slots_for(20, 22 * gib, 8 << 30), ["main", "side1", "side2"])
        # Two builds were measured sharing 23 GiB, so a 32 GiB disk still holds two.
        self.assertEqual(pool.slots_for(20, 78 * gib, 32 << 30), ["main", "main2", "mid1", "side1", "side2"])
        self.assertEqual(pool.slots_for(64, 120 * gib, 64 << 30),
                         ["main", "main2", "main3", "main4", "side1", "side2"])
        hold = self.fake / "hold"
        # Each build passes only while the other one is running.
        together = "touch {mine}; for i in $(seq 100); do [[ -e {other} ]] && exit 0; sleep 0.1; done; exit 9\n"
        results = self.run_pool([machine("acer")], [("linux-test",), ("clippy",), ("gates",)],
                                {"1-linux-test": together.format(mine=f"{hold}.a", other=f"{hold}.b"),
                                 "2-clippy": together.format(mine=f"{hold}.b", other=f"{hold}.a")})

        self.assertEqual({r["state"] for r in results.values()}, {"succeeded"})
        self.assertEqual({line[0]: line[1] for line in self.ran()},
                         {"1-linux-test": "main", "2-clippy": "main2", "3-gates": "mid1"})
        self.assertEqual(len(self.calls()), 1)

    def test_a_check_that_fails_once_is_retried_before_the_pr_is_called_broken(self):
        marker = self.fake / "once"
        flaky = f"if [[ ! -e {marker} ]]; then touch {marker}; echo starved; exit 1; fi\necho recovered\n"
        results = self.run_pool([machine("acer"), machine("gx10")], [("gates", "dashboard")],
                                {"1-gates": flaky, "1-dashboard": "echo broken\nexit 3\n"}, pool_span=False)

        self.assertEqual(results["1-gates"]["state"], "succeeded")
        self.assertRegex(results["1-gates"]["recovered"], r"^exit 1 on (acer|gx10)$")
        self.assertEqual(sum(line[0] == "1-gates" for line in self.ran()), 2)
        # A check that keeps failing is a real failure, named on both machines that saw it.
        self.assertEqual((results["1-dashboard"]["state"], results["1-dashboard"]["exit"]), ("failed", 3))
        self.assertEqual(len(set(results["1-dashboard"]["failures"])), 2)
        self.assertEqual(sum(line[0] == "1-dashboard" for line in self.ran()), 2)

    def test_a_failed_check_is_reported_once_and_setup_trouble_moves_elsewhere(self):
        marker = self.fake / "first"
        flaky = f"if [[ ! -e {marker} ]]; then touch {marker}; exit 77; fi\necho recovered\n"
        results = self.run_pool([machine("acer"), machine("ubuntu", "amd64")], [("clippy", "gates", "linux-test")],
                                {"1-clippy": "echo broken\nexit 3\n", "1-gates": flaky, "1-linux-test": "exit 78\n"},
                                pool_span=False)

        self.assertEqual((results["1-clippy"]["state"], results["1-clippy"]["exit"]), ("failed", 3))
        self.assertEqual(sum(line[0] == "1-clippy" for line in self.ran()), 2)
        self.assertEqual(results["1-gates"]["state"], "succeeded")
        gates = [line[2:] for line in self.ran() if line[0] == "1-gates"]
        self.assertEqual(len(gates), 2)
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
        deadly = f"if [[ ! -e {marker} ]]; then touch {marker}; pkill -KILL -P $(ps -o ppid= -p $PPID) || true; kill -KILL $(ps -o ppid= -p $PPID); fi\necho survived\n"
        results = self.run_pool([machine("acer"), machine("gx10")], [("gates", "dashboard"), ("gates", "dashboard")],
                                {"1-gates": deadly})

        self.assertEqual({r["state"] for r in results.values()}, {"succeeded"})
        self.assertEqual(sorted(call[0] for call in self.calls()), ["run", "run", "span"])
        self.assertEqual(results["1-gates"]["kind"], "run")

    def test_machines_that_cannot_take_a_check_stay_out(self):
        busy = machine("busy", free=2)
        brief = machine("mac", seconds=3600)
        small = machine("small")
        with patch.dict(os.environ, {"FAKE_DISK": str(8 << 30)}):
            results = self.run_pool([busy, brief, small], [("linux-test", "gates")], pool_span=False)

        self.assertEqual(results["1-linux-test"], {"state": "unavailable"})
        self.assertEqual(results["1-gates"]["state"], "succeeded")
        self.assertNotIn(busy["id"], [flag for call in self.calls() for flag in call])

    def test_a_machine_past_the_guest_cpu_limit_boots_several_guests(self):
        with patch.dict(os.environ, {"FAKE_CPUS": "8"}):
            results = self.run_pool([machine("ubuntu", "amd64", cores=112, free=108, memory=104745)],
                                    [("linux-test",), ("linux-test",)])

        self.assertEqual({r["state"] for r in results.values()}, {"succeeded"})
        sizes = [(call[call.index("--cpus") + 1], call[call.index("--memory-mib") + 1]) for call in self.calls()]
        self.assertEqual(sizes, [("54", "52224")] * 2)
        self.assertEqual(len({r["pool"] for r in results.values()}), 2)
        self.assertEqual(pool.guest_sizes(machine("gx10")), [(20, 81920)])
        self.assertEqual(pool.guest_sizes(machine("wide", cores=96, free=70, memory=40000)), [(64, 40000)])

    def test_a_machine_that_stops_answering_stays_out_without_ending_the_sweep(self):
        away = dict(id="SHA256:" + "a" * 64, name="away", state="unreachable")
        results = self.run_pool([away, machine("acer")], [("gates",)], pool_span=False)

        self.assertEqual(results["1-gates"]["state"], "succeeded")
        self.assertEqual(results["1-gates"]["provider"], "acer")

    def test_span_members_take_their_own_maximum_when_fabric_offers_it(self):
        with patch.dict(os.environ, {"FAKE_MAX": "1"}):
            results = self.run_pool([machine("a", memory=40000), machine("b")], [("gates",), ("gates",)])

        self.assertEqual({r["request"] for r in results.values()}, {"max-resources"})
        self.assertIn("--max-resources", self.calls()[0])

    def test_dispatcher_refuses_to_report_success_after_its_submitter_leaves(self):
        root = self.home / "root"
        bundle = self.home / "bundle.tar"
        with tarfile.open(bundle, "w") as tar:
            tar.add(self.worker, arcname="worker")
        script = b"sleep 30\n"
        request = (json.dumps(dict(op="bundle", bytes=bundle.stat().st_size)).encode() + b"\n" + bundle.read_bytes()
                   + json.dumps(dict(op="run", key="1-gates", target="", slot="main", minutes=1, args=[],
                                     bytes=len(script))).encode() + b"\n" + script)
        done = subprocess.run([sys.executable, str(pool.DISPATCHER)], input=request, capture_output=True,
                              env=dict(os.environ, FABRIC_POOL_ROOT=str(root)), timeout=20)

        self.assertEqual(done.returncode, 1)
        events = [json.loads(line) for line in done.stdout.splitlines() if line.startswith(b"{")]
        self.assertEqual(events[0], {"event": "ready"})
        self.assertNotIn(0, [event.get("exit") for event in events])


if __name__ == "__main__":
    unittest.main()
