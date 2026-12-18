import hashlib
import json
import os
from pathlib import Path
import runpy
import subprocess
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
        self.assertIn("isolated", argv[:split])
        self.assertEqual(argv[split + 1:], ["python3", "-c", "print('$HOME')", "--on", "guest argument"])

    def test_bazel_in_guest(self):
        argv = self.launch("--on", "worker", "bazel", "test", "//scripts:fabric_check_test")
        self.assertNotIn("--preset", argv)
        self.assertEqual(argv[argv.index("--on") + 1], "worker")
        self.assertIn("TRACEDECAY_FABRIC_REVISION=" + "a" * 40 + ".dirty", argv)
        self.assertIn("--bazelrc=scripts/bazel/fabric.bazelrc", argv)
        self.assertEqual(argv[-2:], ["test", "//scripts:fabric_check_test"])

    def test_span_is_explicit(self):
        argv = self.launch("--distributed", "make", "-j4")
        self.assertIn("--distributed", argv)
        self.assertNotIn("--preset", argv)

    def test_duplicate_provider(self):
        host = dict(state="ready", backends=["native-vm"], platform="linux",
                    architecture="arm64", freeSlots=1, freeCores=1, freeMemoryMiB=512,
                    name="worker", id="same")
        with patch.object(subprocess, "check_output", return_value=json.dumps({"machines": [host]})):
            with self.assertRaisesRegex(ValueError, "distinct provider"):
                check.providers(["worker", "worker"])

    def test_receipt_and_suite_must_match(self):
        suite = check.SUITES[0]
        receipt = dict(provider={"id": "worker"}, backend={"kind": "native-vm"},
                       job="job", root={"cache": "hit"})

        def invoke(command, input, pass_fds, **kwargs):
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
