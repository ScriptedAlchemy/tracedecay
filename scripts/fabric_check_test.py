import hashlib
import json
import os
from pathlib import Path
import runpy
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from scripts import fabric_check as check


class FabricCheckTest(unittest.TestCase):
    def launch(self, *args):
        script = Path(__file__).with_name("dev")
        with patch("sys.argv", [str(script), "--root", str(script), *args]), \
                patch("os.execvp") as execute, \
                patch("subprocess.check_output", side_effect=["a" * 40, " M file"]):
            runpy.run_path(str(script), run_name="__main__")
            execute.assert_called_once()
            return execute.call_args.args[1]

    def test_fleet_arguments(self):
        argv = self.launch("python3", "-c", "print('$HOME')", "--on", "guest argument")
        split = argv.index("--")
        self.assertEqual(argv[:2], ["fabric", "run"])
        self.assertIn("fleet", argv[:split])
        self.assertEqual(argv[argv.index("--memory-mib") + 1], "16384")
        self.assertEqual(argv[argv.index("--requires") + 1], "host=linux")
        self.assertEqual(argv[argv.index("--deadline") + 1], "15m")
        self.assertEqual(argv[argv.index("--network") + 1], "direct")
        self.assertEqual(argv[split + 1:], ["python3", "-c", "print('$HOME')", "--on", "guest argument"])

    def test_bazel_in_guest(self):
        argv = self.launch("--on", "worker", "bazel", "test", "//scripts:fabric_check_test")
        self.assertNotIn("--preset", argv)
        self.assertNotIn("--requires", argv)
        self.assertEqual(argv[argv.index("--on") + 1], "worker")
        self.assertIn("TRACEDECAY_FABRIC_REVISION=" + "a" * 40 + ".dirty", argv)
        self.assertIn("--bazelrc=scripts/bazel/fabric.bazelrc", argv)
        self.assertEqual(argv[-2:], ["test", "//scripts:fabric_check_test"])

    def test_span_is_explicit(self):
        argv = self.launch("--distributed", "--network", "isolated", "make", "-j4")
        self.assertEqual(argv[argv.index("--network") + 1], "isolated")
        self.assertIn("--distributed", argv)
        self.assertNotIn("--preset", argv)
        self.assertNotIn("--requires", argv)
        connected = self.launch("--distributed", "--memory-mib", "24576", "make")
        self.assertEqual(connected[connected.index("--memory-mib") + 1], "24576")
        self.assertEqual(connected[connected.index("--requires") + 1], "host=linux")

    def test_guest_writes_are_explicit(self):
        default = self.launch("make")
        self.assertNotIn("--live", default)
        self.assertNotIn("--output", default)
        live = self.launch("--live", "--on", "worker", "make")
        self.assertIn("--live", live[:live.index("--")])
        outputs = self.launch("--output", "a.txt", "--output", "b/c.txt", "make")
        self.assertEqual(outputs[outputs.index("--output"):outputs.index("--output") + 4],
                         ["--output", "a.txt", "--output", "b/c.txt"])
        for refused in (["--live", "--output", "a.txt"], ["--distributed", "--output", "a.txt"]):
            with self.subTest(refused=refused), self.assertRaises(SystemExit) as exit, \
                    patch("sys.stderr"):
                self.launch(*refused, "make")
            self.assertEqual(exit.exception.code, 2)

    def test_prepared_guest_is_shared_by_the_python_dispatcher(self):
        with tempfile.TemporaryDirectory() as home:
            root = Path(home, ".local/share/tracedecay/dev.tar")
            root.parent.mkdir(parents=True)
            root.touch()
            with patch.object(Path, "home", return_value=Path(home)), \
                    patch.dict(os.environ, {}, clear=True), \
                    patch("sys.argv", ["fabric_check.py"]), \
                    patch.object(check, "providers", return_value=[("worker", "id")]), \
                    patch.object(check, "run", return_value={"tests": {"suite": 1}}) as run:
                check.main()
                self.assertEqual(run.call_args.args[-2:], (str(root.resolve()), "direct"))

    def test_failed_image_export_preserves_the_prepared_guest(self):
        script = Path(__file__).with_name("prepare-fabric")
        prepare = runpy.run_path(str(script))["prepare"]
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "dev.tar"
            output.write_bytes(b"previous")

            def docker(argv, **options):
                if argv[1] == "export":
                    options["stdout"].write(b"incomplete")
                    raise subprocess.CalledProcessError(1, argv)

            with patch.object(subprocess, "check_output", side_effect=[b"scripts/dev\0", "id"]), \
                    patch.object(subprocess, "Popen") as process, \
                    patch.object(subprocess, "run", side_effect=docker) as run:
                copy = process.return_value.__enter__.return_value
                copy.returncode = 0
                with self.assertRaises(subprocess.CalledProcessError):
                    prepare(output, [])
                run.assert_called_with(["docker", "rm", "-f", "id"], check=True)
            self.assertEqual(list(output.parent.iterdir()), [output])
            self.assertEqual(output.read_bytes(), b"previous")

    def test_duplicate_provider(self):
        host = dict(state="ready", backends=["native-vm"], platform="linux",
                    architecture="arm64", freeSlots=1, freeCores=1, freeMemoryMiB=16384,
                    freeGuestBudgetMiB=16384, maxGuestMemoryMiB=16384,
                    name="worker", id="same", directNetworking=True)
        with patch.object(subprocess, "check_output", return_value=json.dumps({"machines": [host]})):
            with self.assertRaisesRegex(ValueError, "distinct provider"):
                check.providers(["worker", "worker"])

    def test_isolated_provider_requires_an_explicit_isolated_run(self):
        host = dict(state="ready", backends=["native-vm"], platform="linux",
                    architecture="arm64", freeSlots=1, freeCores=1, freeMemoryMiB=16384,
                    freeGuestBudgetMiB=16384, maxGuestMemoryMiB=16384,
                    name="worker", id="same")
        with patch.object(subprocess, "check_output", return_value=json.dumps({"machines": [host]})):
            with self.assertRaises(ValueError):
                check.providers(["worker"])
            self.assertEqual(check.providers(["worker"], "isolated"), [("worker", "same")])

    def test_busy_and_small_providers_sit_out(self):
        ready = dict(state="ready", backends=["native-vm"], platform="linux", directNetworking=True,
                     architecture="arm64", freeSlots=1, freeCores=1, freeMemoryMiB=16384,
                     freeGuestBudgetMiB=16384, maxGuestMemoryMiB=16384, name="ready", id="ok")
        for key in ("freeSlots", "freeCores", "freeMemoryMiB", "freeGuestBudgetMiB", "maxGuestMemoryMiB"):
            short = {**ready, "name": "short", "id": "short", key: ready[key] - 1}
            with self.subTest(key=key), patch.object(subprocess, "check_output",
                                                    return_value=json.dumps({"machines": [short, ready]})):
                self.assertEqual(check.providers([]), [("ready", "ok")])

    def test_receipt_and_suite_must_match(self):
        suite = check.SUITES[0]
        receipt = dict(provider={"id": "worker"}, backend={"kind": "native-vm"},
                       job="job", root={"cache": "hit"})

        def invoke(command, input, pass_fds, **kwargs):
            self.assertEqual(command[command.index("--memory-mib") + 1], "16384")
            line = "fabric: receipt " + json.dumps(receipt) + "\n"
            os.write(pass_fds[0], b"fabric: job local-id\n" + line.encode() * copies)
            output = json.dumps([hashlib.sha256(input).hexdigest(), counts])
            return subprocess.CompletedProcess(command, code, output.encode(), line.encode())

        with patch.object(subprocess, "run", side_effect=invoke):
            for copies, code, counts in [(0, 0, {"test-" + suite + ".py": 1}),
                                         (2, 0, {}), (1, 0, {}), (1, 1, {})]:
                with self.subTest(copies=copies, code=code), self.assertRaises(
                        RuntimeError if code else ValueError):
                    check.run(("worker", "worker"), [suite])
            copies, code, counts = 1, 0, {"test-" + suite + ".py": 1}
            with self.assertRaises(ValueError):
                check.run(("worker", "other"), [suite])
            result = check.run(("worker", "worker"), [suite])
            self.assertEqual(result["tests"], counts)
            self.assertEqual(result["job"], "local-id")
            self.assertEqual(result["provider_job"], "job")


if __name__ == "__main__":
    unittest.main()
