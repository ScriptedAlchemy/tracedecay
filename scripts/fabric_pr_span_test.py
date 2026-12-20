import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

from scripts import fabric_pr_span as span

FIRST, SECOND = "SHA256:" + "a" * 64, "SHA256:" + "b" * 64
BOOT_A = "11111111-2222-3333-4444-555555555555"
BOOT_B = "66666666-7777-8888-9999-000000000000"


def machine(identity, name, host):
    return dict(id=identity, name=name, host=host)


def reading(boot, cpus, kib):
    return f"boot={boot}\ncpus={cpus}\nmemtotal_kib={kib}\n"


def receipt(*members):
    return span.RECEIPT + json.dumps(dict(kind="span", exit=dict(status=0), members=list(members))) + "\n"


def member(identity, processes=1, **extra):
    return dict(provider=dict(id=identity), processes=processes, backend=dict(kind="native-vm"), **extra)


def archive(files):
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w") as tar:
        for name, data in files.items():
            info = tarfile.TarInfo(name)
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
    buffer.seek(0)
    return buffer


class ObservedResourcesTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.directory = Path(directory.name)
        self.keys = {"1-gates": machine(FIRST, "gb10", "h1"), "2-dashboard": machine(FIRST, "gb10", "h1"),
                     "3-benchmark-harness": machine(SECOND, "studio", "h2")}
        for key in self.keys:
            (self.directory / key).mkdir()

    def write(self, key, text):
        (self.directory / key / "guest").write_text(text)

    def test_each_task_gets_its_providers_receipt_cpus_and_its_guest_memtotal(self):
        self.write("1-gates", reading(BOOT_A, 20, 125_000_000))
        self.write("2-dashboard", reading(BOOT_A, 20, 125_000_000))
        self.write("3-benchmark-harness", reading(BOOT_B, 28, 50_331_648))
        observed = span.observe(receipt(member(FIRST, onlineCpus=20), member(SECOND, onlineCpus=28)),
                                self.directory, self.keys)
        self.assertEqual(observed, {
            "1-gates": dict(provider_id=FIRST, online_cpus=20, linux_mem_total_mib=122_070),
            "2-dashboard": dict(provider_id=FIRST, online_cpus=20, linux_mem_total_mib=122_070),
            "3-benchmark-harness": dict(provider_id=SECOND, online_cpus=28, linux_mem_total_mib=49_152)})

    def test_readings_that_cannot_be_tied_to_their_provider_record_no_memory(self):
        self.write("1-gates", reading(BOOT_A, 20, 1 << 20))
        self.write("2-dashboard", reading(BOOT_B, 20, 1 << 20))
        self.write("3-benchmark-harness", reading(BOOT_B, 8, 1 << 20))
        observed = span.observe(receipt(member(FIRST, onlineCpus=20), member(SECOND, onlineCpus=28)),
                                self.directory, self.keys)
        for key in self.keys:
            self.assertIsNone(observed[key]["linux_mem_total_mib"], key)
            self.assertIn("unattributed", observed[key])
        self.assertEqual(observed["3-benchmark-harness"]["online_cpus"], 28)

    def test_a_cpu_count_that_disagrees_with_the_receipt_is_not_attributed(self):
        self.write("3-benchmark-harness", reading(BOOT_B, 8, 1 << 20))
        observed = span.observe(receipt(member(FIRST, onlineCpus=20), member(SECOND, onlineCpus=28)),
                                self.directory, self.keys)["3-benchmark-harness"]
        self.assertEqual(observed, dict(provider_id=SECOND, online_cpus=28, linux_mem_total_mib=None,
                                        unattributed="the guest saw 8 CPUs, the receipt 28"))

    def test_older_receipts_and_missing_or_malformed_readings_stay_unknown(self):
        self.write("1-gates", reading(BOOT_A, 20, 1 << 20))
        self.write("2-dashboard", "boot=x\ncpus=20\nmemtotal_kib=\n")
        observed = span.observe(receipt(member(FIRST), member(SECOND, onlineCpus=0)), self.directory, self.keys)
        self.assertEqual(observed["1-gates"], dict(provider_id=FIRST, online_cpus=None, linux_mem_total_mib=1024))
        self.assertEqual(observed["2-dashboard"]["linux_mem_total_mib"], None)
        self.assertEqual(observed["3-benchmark-harness"],
                         dict(provider_id=SECOND, online_cpus=None, linux_mem_total_mib=None,
                              unattributed="the guest reported no reading"))
        self.assertEqual(span.described_observation(observed["1-gates"]),
                         "observed unknown online CPUs, 1024 MiB MemTotal")

    def test_collection_keeps_valid_outputs_when_one_exit_file_is_malformed(self):
        output = archive({"1-gates.log": b"log", "1-gates.exit": b"\n", "1-gates.guest": b"g",
                          "2-dashboard.exit": b"0\n", "2-dashboard.log": b"ok",
                          "3-benchmark-harness.guest": b"x" * 4097, "other.exit": b"0\n"})
        self.assertEqual(span.read_span_reports(output, self.directory, self.keys), {"2-dashboard": 0})
        self.assertEqual((self.directory / "1-gates" / "guest").read_text(), "g")
        self.assertFalse((self.directory / "3-benchmark-harness" / "guest").exists())

    def test_malformed_span_evidence_is_unverified_rather_than_an_error(self):
        events = '{"type":"registered","id":"j"}\n{"type":"settled","id":"j","state":"succeeded","exitCode":0}'
        processes = json.dumps(dict(provider=dict(id=FIRST), exit=dict(status=0)))
        for report in ("fabric: receipt {", span.RECEIPT + '{"kind":"span","exit":{"status":0}}',
                       span.RECEIPT + '{"kind":"span","exit":{"status":0},"members":[{}]}'):
            self.assertEqual(span.verified(events, report, processes, {FIRST}, 0), ("j", False))
        self.assertEqual(span.verified("{", receipt(member(FIRST)), processes, {FIRST}, 0), (None, False))
        self.assertEqual(span.verified(events, receipt(member(FIRST)), processes, {FIRST}, 0), ("j", True))


class ExecuteTests(unittest.TestCase):
    def run_batch(self, members, outputs, code=0):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        (root / "stage").mkdir()
        (root / "history.tar").write_bytes(b"")
        directory = root / "run"
        directory.mkdir()
        tasks = {(1, "gates"): machine(FIRST, "gb10", "h1"), (2, "benchmark-harness"): machine(SECOND, "studio", "h2")}
        prs = {n: dict(fork=False, base_sha="b", head="h", commit="c") for n in (1, 2)}
        recipes = {1: {"gates": (10, "true\n")}, 2: {"benchmark-harness": (5, "true\n")}}

        def fake_run(command, stdin, stdout, stderr, pass_fds):
            report, records = (int(command[command.index(flag) + 1]) for flag in ("--report-fd", "--record-fd"))
            os.write(records, b'{"type":"registered","id":"job"}\n'
                              b'{"type":"settled","id":"job","state":"succeeded","exitCode":0}\n')
            os.write(report, receipt(*members).encode())
            record = Path(command[command.index("--record") + 1])
            record.write_text("".join(json.dumps(dict(provider=dict(id=m["provider"]["id"]), exit=dict(status=0)))
                                      + "\n" for m in members for _ in range(m["processes"])))
            stdout.write(archive(outputs).getvalue())
            return subprocess.CompletedProcess(command, code)

        with patch.object(span.subprocess, "run", side_effect=fake_run), patch("builtins.print"):
            results = span.execute(root / "stage", directory, tasks, prs, recipes, "root.tar", (4, 8192))
        saved = {key: json.loads((directory / key / "result.json").read_text()) for key in results}
        self.assertEqual(saved, results)
        return results

    def test_results_keep_the_request_and_add_what_each_guest_observed(self):
        results = self.run_batch(
            [member(FIRST, onlineCpus=20), member(SECOND, onlineCpus=28)],
            {"1-gates.log": b"", "1-gates.exit": b"0\n", "1-gates.guest": reading(BOOT_A, 20, 1 << 27).encode(),
             "2-benchmark-harness.log": b"", "2-benchmark-harness.exit": b"3\n",
             "2-benchmark-harness.guest": reading(BOOT_B, 28, 1 << 26).encode()})
        self.assertEqual(results["1-gates"]["state"], "succeeded")
        self.assertEqual(results["2-benchmark-harness"]["state"], "failed")
        for key, cpus, mib, provider in (("1-gates", 20, 131072, FIRST), ("2-benchmark-harness", 28, 65536, SECOND)):
            self.assertEqual(results[key]["request"], dict(cpus=4, memory_mib=8192))
            self.assertEqual(results[key]["observed"],
                             dict(provider_id=provider, online_cpus=cpus, linux_mem_total_mib=mib))

    def test_an_unverified_span_records_no_observation_or_success(self):
        results = self.run_batch(
            [member(FIRST, onlineCpus=20), member(SECOND, processes=0, onlineCpus=28)],
            {"1-gates.log": b"", "1-gates.exit": b"0\n", "1-gates.guest": reading(BOOT_A, 20, 1 << 27).encode()})
        for result in results.values():
            self.assertEqual(result["state"], "unknown")
            self.assertNotIn("observed", result)
            self.assertNotIn("exit", result)


@unittest.skipUnless(sys.platform == "linux", "reads Linux /proc")
class WorkerTests(unittest.TestCase):
    def test_worker_reports_the_guest_it_ran_in_beside_its_exit(self):
        with tempfile.TemporaryDirectory() as tmp:
            shared = Path(tmp) / "shared"
            (shared / "checks").mkdir(parents=True)
            for name, contents in span.GUEST_SCRIPTS.items():
                (shared / name).write_text(contents)
            subprocess.run(["tar", "-cf", shared / "history.tar", "-T", "/dev/null"], check=True)
            (shared / "checks" / "1-benchmark-harness").write_text("exit 0\n")
            subprocess.run(["bash", shared / "worker", "1-benchmark-harness", "1"], cwd=shared,
                           env=dict(os.environ, TMPDIR=str(Path(tmp) / "private"), OMP_NUM_THREADS="1"))
            boot, cpus, kib = span.guest(shared / "1-benchmark-harness.guest")
            self.assertEqual(boot, Path("/proc/sys/kernel/random/boot_id").read_text().strip())
            self.assertEqual(cpus, len(os.sched_getaffinity(0)))
            self.assertGreater(kib, 0)


if __name__ == "__main__":
    unittest.main()
