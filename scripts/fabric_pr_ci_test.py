from contextlib import redirect_stdout
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from scripts import fabric_pr_ci as ci


class PullRequestTests(unittest.TestCase):
    def setUp(self):
        clean = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
        environment = patch.dict(os.environ, clean, clear=True)
        environment.start()
        self.addCleanup(environment.stop)
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.repo = Path(directory.name)
        self.git("init", "-q", "-b", "parent")
        self.git("config", "user.name", "Test")
        self.git("config", "user.email", "test@localhost")
        (self.repo / "scripts").mkdir()
        self.commit("scripts/ci-change-scope.py", (ci.ROOT / "scripts/ci-change-scope.py").read_text())
        self.git("checkout", "-qb", "child")
        self.head = self.commit("README.md", "draft")
        self.git("update-ref", "refs/pr/42", self.head)
        self.git("checkout", "-q", "parent")
        self.base = self.commit("parent.txt", "a later parent commit")

    def git(self, *args):
        return ci.output("git", *args, cwd=self.repo)

    def commit(self, path, text):
        (self.repo / path).write_text(text)
        self.git("add", path)
        self.git("commit", "-qm", "test: edit " + path)
        return self.git("rev-parse", "HEAD")

    def resolve(self, **changes):
        pr = dict(head=self.head, base="parent", branch="child", draft=True, fork=False)
        return ci.integrate(self.repo, 42, {**pr, **changes})

    def test_draft_tests_latest_parent_with_full_linux_jobs(self):
        resolved = self.resolve()
        merge = resolved["commit"]
        self.assertEqual(self.git("show", "-s", "--format=%P", merge), self.base + " " + self.head)
        self.assertEqual(self.git("show", merge + ":parent.txt"), "a later parent commit")
        self.assertEqual(self.git("show", merge + ":README.md"), "draft")
        self.assertEqual(merge, self.resolve()["commit"])
        self.assertIn("linux-test", resolved["checks"])
        self.assertIn("clippy", resolved["checks"])
        self.assertNotIn("linux-test", self.resolve(draft=False)["checks"])
        self.assertIn("linux-test", self.resolve(fork=True, draft=False)["checks"])
        self.assertEqual(self.git("branch", "--show-current"), "parent")

    def test_uses_merged_workflow_without_running_its_commands_on_submitter(self):
        self.git("checkout", "-q", "child")
        (self.repo / ".github/workflows").mkdir(parents=True)
        marker = self.repo / "marker"
        self.head = self.commit(".github/workflows/ci.yml", f"""
jobs:
  benchmark-harness:
    timeout-minutes: 10
    steps:
      - name: Run the branch harness
        run: touch {marker}
""")
        self.git("update-ref", "refs/pr/42", self.head)
        resolved = self.resolve()
        scripts = ci.workflow(self.repo, resolved, ["benchmark-harness"])
        self.assertFalse(marker.exists())
        minutes, command = scripts["benchmark-harness"]
        self.assertEqual(minutes, 10)
        self.assertIn(str(marker), command)

    def test_moved_head_and_conflicts_do_not_schedule_work(self):
        self.assertNotIn("checks", self.resolve(head=self.base))
        self.commit("README.md", "incompatible")
        result = self.resolve()
        self.assertNotIn("checks", result)
        self.assertIn("README.md", result["detail"])

    def test_standalone_and_span_checks_can_plan_this_checkouts_workflow(self):
        for path in [ci.ROOT / ".github/workflows/ci.yml", *(ci.ROOT / ".github/actions").glob("*/action.yml")]:
            dest = self.repo / path.relative_to(ci.ROOT)
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(path.read_bytes())
        self.git("add", ".github")
        self.git("commit", "-qm", "test: include the workflow and its actions")
        for use_span in (False, True):
            pr = dict(commit="HEAD", checks=list(ci.CHECKS))
            scripts = ci.workflow(self.repo, pr, ci.CHECKS, use_span)
            self.assertEqual(list(scripts), pr["checks"])
            self.assertLessEqual({"benchmark-harness", "gates", "dashboard", "linux-test", "clippy"}, set(scripts))
            packaged = (ci.ROOT / ".github/actions/build-cli/action.yml").is_file()
            self.assertEqual("shipped-cli" in scripts, packaged)
            self.assertEqual(pr.get("unsupported"), None if packaged else ["shipped-cli"])
            for minutes, command in scripts.values():
                self.assertGreater(minutes, 0)
                subprocess.run(["bash", "-n"], input=command, text=True, check=True)

    def test_success_cannot_survive_a_base_change(self):
        prs = {42: dict(head=self.head, base="parent", base_sha=self.base, checks=["gates"])}
        tips = {"refs/heads/parent": self.base, "refs/pull/42/head": self.head}
        results = {"42-gates": {"state": "succeeded"}}
        ci.summarize(prs, results, prs, tips)
        self.assertEqual(prs[42]["state"], "succeeded")
        tips["refs/heads/parent"] = self.commit("parent.txt", "new")
        ci.summarize(prs, results, prs, tips)
        self.assertEqual(prs[42]["state"], "stale")


class ProviderSetupTests(unittest.TestCase):
    def test_selects_only_the_provider_ca(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            directory = home / ".local/share/tracedecay/ci/provider-ca"
            directory.mkdir(parents=True)
            config = home / "openssl.cnf"
            config.write_text(
                "[req]\ndistinguished_name=dn\n[dn]\n"
                "[ca]\nbasicConstraints=critical,CA:TRUE\n"
                "[leaf]\nbasicConstraints=critical,CA:FALSE\n"
            )

            def make_cert(extension):
                result = subprocess.run(
                    ["openssl", "req", "-config", config, "-x509", "-newkey", "rsa:2048",
                     "-nodes", "-keyout", os.devnull, "-subj", "/CN=Fabric CI test",
                     "-days", "1", "-extensions", extension],
                    check=True, capture_output=True,
                )
                return result.stdout

            ca = make_cert("ca")
            identity = "SHA256:" + "a" * 64
            path = directory / ("a" * 64 + ".pem")
            path.write_bytes(ca.rstrip(b"\n").replace(b"\n", b"\r\n"))
            with patch.object(Path, "home", return_value=home):
                self.assertEqual(ci.span.provider_setup("SHA256:" + "b" * 64), "")
                prelude = ci.span.provider_setup(identity)
            self.assertIn(ca.decode("ascii"), prelude)
            self.assertEqual(prelude.count("-----BEGIN CERTIFICATE-----"), 1)
            self.assertIn('mount --bind "$HOME/provider-ca.crt" /etc/ssl/certs/ca-certificates.crt', prelude)
            self.assertTrue(prelude.endswith("\n"))

            for invalid in (
                make_cert("leaf"),
                ca * 2,
                ca + b"-----BEGIN PRIVATE KEY-----\nYQ==\n-----END PRIVATE KEY-----\n",
                b"-----BEGIN CERTIFICATE-----\nYQ==\n-----END CERTIFICATE-----\n",
            ):
                path.write_bytes(invalid)
                with self.assertRaises(ValueError):
                    ci.span.provider_setup(identity, directory)

    def test_refuses_malformed_provider_ids(self):
        with tempfile.TemporaryDirectory() as tmp:
            for identity in ("SHA256:../other", "SHA256:" + "A" * 64, "SHA256:" + "a" * 63):
                with self.subTest(identity=identity), self.assertRaises(ValueError):
                    ci.span.provider_setup(identity, tmp)


class JobTests(unittest.TestCase):
    def test_open_list_preserves_stacked_drafts_and_forks_across_pages(self):
        def page(number, head_repo):
            pr = dict(number=number, headRefOid="ab", headRefName="topic", baseRefName="parent",
                      isDraft=True, headRepository=head_repo)
            return {"data": {"repository": {"pullRequests": {"nodes": [pr]}}}}

        pages = [page(10, {"nameWithOwner": ci.REPO}), page(12, None)]
        with patch.object(ci, "output", return_value=json.dumps(pages)):
            prs = ci.open_prs()
        self.assertEqual(prs[10], dict(head="ab", branch="topic", base="parent", draft=True, fork=False))
        self.assertTrue(prs[12]["fork"])

    def test_missing_final_github_response_preserves_evidence_without_claiming_a_pass(self):
        prs = {4: dict(head="pr", base="master", checks=["gates"])}
        results = {"4-gates": dict(state="succeeded", job="confirmed")}
        ci.summarize(prs, results, None, {})
        self.assertEqual(prs[4]["state"], "incomplete")
        self.assertEqual(prs[4]["results"]["gates"], results["4-gates"])

    def test_filtered_check_skips_unrelated_pr_but_keeps_a_blocked_merge(self):
        prs = {n: dict(head="pr", base="master", base_sha="tip", checks=[]) for n in (4, 5)}
        prs[5]["problem"] = "merge conflict"
        tips = {"refs/heads/master": "tip", "refs/pull/4/head": "pr", "refs/pull/5/head": "pr"}
        ci.summarize(prs, {}, prs, tips)
        self.assertEqual(prs[4]["state"], "skipped")
        self.assertEqual(prs[5]["state"], "blocked")

    def test_span_needs_matching_native_members_and_completed_work_on_each(self):
        events = [{"type": "registered", "id": "j"},
                  {"type": "settled", "id": "j", "state": "succeeded", "exitCode": 0}]
        ids = {"first", "second"}
        receipt = dict(kind="span", exit=dict(status=0), members=[
            dict(provider=dict(id=name), processes=1, backend=dict(kind="native-vm")) for name in sorted(ids)])
        processes = [dict(provider=dict(id=name), exit=dict(status=0)) for name in sorted(ids)]

        def verified():
            return ci.span.verified("\n".join(map(json.dumps, events)), "fabric: receipt " + json.dumps(receipt),
                                    "\n".join(map(json.dumps, processes)), ids, 0)

        self.assertEqual(verified(), ("j", True))
        receipt["members"][1]["processes"] = 0
        self.assertEqual(verified(), ("j", False))
        receipt["members"][1]["processes"] = 1
        processes.append(processes[1])
        self.assertEqual(verified(), ("j", False))
        processes.pop()
        processes[1]["exit"]["status"] = 1
        self.assertEqual(verified(), ("j", False))
        processes.pop()
        self.assertEqual(verified(), ("j", False))
        events.pop()
        self.assertEqual(verified(), ("j", False))

    def test_a_failing_check_copies_out_the_logs_of_the_tests_that_failed(self):
        """The guest and its Bazel output base are gone once the check ends, so the log must carry them."""
        worker = (ci.ROOT / "scripts/bazel/fabric-pool-worker.sh").read_text()
        start = worker.index("if [[ $rc != 0 ]]; then\n    # This guest")
        capture = worker[start:worker.index("\nfi\n", start) + 4]
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            failed = root / "bazel-testlogs/crates/tracedecay-sessions/unit_test"
            failed.mkdir(parents=True)
            (failed / "test.log").write_text("assertion failed: duplicate capture\n")
            (root / "check.log").write_text(
                "//crates/tracedecay-sessions:unit_test                    FAILED in 96.4s\n"
                "//crates/tracedecay-cli:unit_test                         PASSED in 3.0s\n"
                "//crates/tracedecay-gone:unit_test                        FAILED in 1.0s\n")
            shown = ci.output("bash", "-eo", "pipefail", "-c", f'log=check.log\nrc=1\n{capture}', cwd=root)

        self.assertIn("+++ //crates/tracedecay-sessions:unit_test", shown)
        self.assertIn("assertion failed: duplicate capture", shown)
        self.assertNotIn("tracedecay-cli", shown)
        # A target whose log the guest no longer has is skipped, not an error.
        self.assertNotIn("tracedecay-gone", shown)

    @unittest.skipUnless(shutil.which("unshare"), "needs unshare from util-linux")
    def test_span_worker_preserves_check_failure_even_when_sibling_succeeds(self):
        with tempfile.TemporaryDirectory(dir=ci.ROOT) as tmp:
            root = Path(tmp)
            shared = root / "shared"
            (shared / "checks").mkdir(parents=True)
            for name, contents in ci.span.GUEST_SCRIPTS.items():
                (shared / name).write_text(contents)
            (root / "history").mkdir()
            subprocess.run(["tar", "-cf", shared / "history.tar", "-C", root, "history"], check=True)
            for n, code in enumerate((3, 0)):
                key = f"{n}-benchmark-harness"
                (shared / "checks" / key).write_text(
                    f"set -e\nmkdir /tmp/pnpm-store-operation-locks-0\n"
                    f"test -d \"$TMPDIR/pnpm-store-operation-locks-0\"\necho job-{n}; exit {code}\n")
                subprocess.run(["bash", shared / "worker", key, "1"], check=True, cwd=shared,
                               env=dict(os.environ, TMPDIR=str(root / "private")))
                self.assertEqual(int((shared / f"{key}.exit").read_text()), code)
                self.assertIn(f"job-{n}", (shared / f"{key}.log").read_text())

    @unittest.skipUnless(shutil.which("unshare"), "needs unshare from util-linux")
    def test_linux_test_disk_is_private_and_does_not_hide_the_launchers_tmp(self):
        with tempfile.TemporaryDirectory(dir=ci.ROOT) as tmp:
            shared = Path(tmp)
            (shared / "launcher").write_text("shared")
            script = 'mount --bind "$HOME" /tmp\ntest -f /tmp/launcher\n' + ci.span.GUEST_SCRIPTS["work-disk"] + """
test ! -e /tmp/launcher
echo private > "$TMPDIR/worker"
test "$(cat /tmp/worker)" = private
"""
            subprocess.run(["unshare", "--mount", "--propagation", "private", "bash", "-euc", script],
                           check=True, env=dict(os.environ, HOME=tmp))
            self.assertEqual((shared / "launcher").read_text(), "shared")
            self.assertFalse((shared / "worker").exists())

    def test_missing_or_wrong_receipts_are_inconclusive(self):
        record = '{"type":"registered","id":"j"}\n{"type":"settled","id":"j","state":"succeeded","exitCode":0}'
        provider = {"id": "provider"}
        report = "fabric: receipt " + json.dumps(dict(provider=provider, backend=dict(kind="native-vm"),
                                                        job="remote", root={}, timings={})) + "\n"
        self.assertEqual(ci.outcome(record, report, provider, 0)["state"], "succeeded")
        for evidence in ("", report * 2, report.replace('"id": "provider"', '"id": "other"')):
            self.assertEqual(ci.outcome(record, evidence, provider, 0)["state"], "unknown")
        self.assertEqual(ci.outcome(record.splitlines()[0], report, provider, 0)["state"], "unknown")
        self.assertEqual(ci.outcome(record, report, provider, 1)["state"], "unknown")

    @unittest.skipUnless(shutil.which("unshare"), "needs unshare from util-linux")
    def test_bazel_fixtures_use_private_disk_and_tests_cannot_create_device_locks(self):
        with tempfile.TemporaryDirectory(dir=ci.ROOT) as tmp:
            script = ci.span.GUEST_SCRIPTS["work-disk"] + """
mkdir "$HOME/var"
mount --bind "$HOME/var" /var
""" + ci.LINUX_TEST_SETUP + """
if lock=$(mktemp /dev/.fabric-ci-lock.XXXXXX 2>/dev/null); then
    rm "$lock"
    exit 1
fi
echo test >/dev/null
test -c /dev/full
test -w /dev/shm
root=$(sed -n 's/^startup --output_user_root=//p' "$HOME/.bazelrc")
test -d "$root"
case "$(realpath "$root")/" in "$TMPDIR/"*) exit 1 ;; esac
test "$(stat -c %d "$root")" = "$(stat -c %d "$TMPDIR")"
test "$(findmnt -n -o FSTYPE -T "$root")" = ext4
"""
            subprocess.run(["unshare", "--mount", "--propagation", "private", "bash", "-euc", script],
                           check=True, env=dict(os.environ, HOME=tmp))

    def test_resume_does_not_dispatch_a_job_missing_its_reply(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            (directory / "4-gates").mkdir()
            results = ci.schedule(None, directory, {4: {"checks": ["gates"]}}, {}, {}, None)
            self.assertEqual(results["4-gates"]["state"], "unknown")

    def test_missing_span_report_needs_a_confirmed_nonzero_guest_exit_to_retry(self):
        check = dict(state="unknown", span="batch", provider="mac", job="job")
        receipt = dict(kind="span", members=[dict(provider=dict(name="mac"))], exit=dict(status=126))
        record = dict(id="job", mode="span", state="failed", finished=1, exitCode=126, receipt=receipt)
        for change in ({}, dict(state="lost"), dict(receipt=None), dict(finished=None),
                       dict(exitCode=1), dict(receipt=dict(receipt, members=[])), dict(id="other")):
            with patch.object(ci, "output", return_value=json.dumps({**record, **change})):
                self.assertEqual(ci.confirmed_retry(check), not change)

    def test_native_failure_retry_checks_the_guest_and_exit(self):
        check = dict(state="failed", job="job", provider="linux", provider_job="guest", exit=3)
        receipt = dict(job="guest", provider=dict(name="linux"), backend=dict(kind="native-vm"))
        record = dict(id="job", mode="fleet", state="failed", finished=1, exitCode=3, receipt=receipt)
        for change in ({}, dict(exitCode=2), dict(receipt=None), dict(receipt=dict(receipt, job="other")),
                       dict(receipt=dict(receipt, provider=dict(name="other"))), dict(state="lost")):
            with patch.object(ci, "output", return_value=json.dumps({**record, **change})):
                self.assertEqual(ci.confirmed_retry(check), not change)

    def test_retry_needs_a_confirmed_outcome_and_honors_resume_priority(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            prs = {4: dict(commit="test", checks=["gates", "dashboard", "clippy", "linux-test"])}
            previous = [directory / "first", directory / "second"]
            for run in previous:
                run.mkdir()
                (run / "plan.json").write_text(json.dumps(dict(prs=prs)))
                for check in prs[4]["checks"]:
                    (run / f"4-{check}").mkdir()
            first = previous[0]
            (first / "4-gates/result.json").write_text(json.dumps(
                dict(span="batch", state="failed", job="span-id", exit=1)))
            (first / "4-dashboard/result.json").write_text(json.dumps(dict(state="lost", job="lost-id")))
            (first / "4-clippy/result.json").write_text(json.dumps(dict(state="queued", job="active-id")))
            evidence = [dict(id="span-id", state="succeeded", exitCode=0, finished=10),
                        dict(id="active-id", state="queued")]
            with patch.object(ci, "output", side_effect=map(json.dumps, evidence)) as inspect:
                ci.retain_checks(directory, prs, previous, [f"4-{c}" for c in prs[4]["checks"]])
            self.assertEqual(inspect.call_count, 2)
            self.assertFalse((directory / "4-gates").exists())
            for check in ("dashboard", "clippy", "linux-test"):
                self.assertEqual((directory / f"4-{check}").resolve(), first / f"4-{check}")

    def test_resume_reruns_pool_checks_that_never_reported(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            prs = {4: dict(commit="test", checks=["gates", "dashboard", "clippy"])}
            previous = directory / "first"
            previous.mkdir()
            (previous / "plan.json").write_text(json.dumps(dict(prs=prs, pool=True)))
            for check in prs[4]["checks"]:
                (previous / f"4-{check}").mkdir()
            (previous / "4-gates/result.json").write_text(json.dumps(dict(pool="p", state="succeeded")))
            (previous / "4-dashboard/result.json").write_text(json.dumps(dict(pool="p", state="unknown")))
            ci.retain_checks(directory, prs, [previous], [])
            self.assertEqual((directory / "4-gates").resolve(), (previous / "4-gates").resolve())
            self.assertFalse((directory / "4-dashboard").exists())
            self.assertFalse((directory / "4-clippy").exists())

    def test_active_span_reserves_hosts_across_changing_enrollments(self):
        args = SimpleNamespace(span=True, provider=None, cpus=8, memory_mib=32768, autosize=True, wait_minutes=0)
        prs = {n: dict(draft=False, fork=n == 3, checks=["gates"]) for n in range(1, 4)}
        recipes = {n: {"gates": (30, "true")} for n in prs}
        offers = [json.dumps(dict(machines=[
            dict(name=f"{m}-{index}", id=f"{m}-{index}", host=m,
                 architecture="arm64", backends=["native-vm"], state="ready",
                 directNetworking=True, maxSeconds=3600, freeSlots=3, cores=16, freeCores=16, maxGuestMemoryMiB=65536,
                 freeMemoryMiB=ram, freeGuestBudgetMiB=ram) for m in ("first", "second")]))
            for index, ram in enumerate((65536, 65000, 64000))]
        batch = {f"{n}-gates": dict(state="succeeded") for n in (1, 2)}
        real_wait = ci.wait
        observed = []

        def wait_for_workers(futures, **kwargs):
            observed.append(len(futures))
            if len(observed) == 1:
                return set(), set(futures)
            return real_wait(futures)

        with tempfile.TemporaryDirectory() as tmp, patch.object(ci, "output", side_effect=offers), \
                patch.object(ci, "wait", side_effect=wait_for_workers), \
                patch.object(ci.span, "execute", return_value=batch), \
                patch.object(ci, "execute", return_value=dict(state="succeeded")):
            results = ci.schedule(None, Path(tmp), prs, recipes, {"arm64": "root"}, args)
        self.assertEqual(observed, [1, 1, 1])
        self.assertEqual({name for name, r in results.items() if r["state"] == "succeeded"},
                         {"1-gates", "2-gates", "3-gates"})

    def test_guest_step_failure_stops_the_check(self):
        script = ci.shell_step("failed", "false | true") + "\n" + ci.shell_step("later", "echo unexpected")
        result = subprocess.run(["bash", "-ec", script], capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("unexpected", result.stdout)

    def test_short_span_and_independent_builds_use_each_providers_capacity(self):
        args = SimpleNamespace(span=True, provider=None, cpus=8, memory_mib=32768, autosize=True, wait_minutes=0)
        jobs = {1: "linux-test", 2: "linux-test", 3: "gates", 4: "gates", 5: "clippy"}
        prs = {n: dict(draft=False, fork=False, checks=[check]) for n, check in jobs.items()}
        recipes = {n: {c: (30 if c == "gates" else 240 if c == "linux-test" else 120, "true")}
                   for n, c in jobs.items()}
        machines = [dict(name=m, id=m, host=m, architecture="arm64", backends=["native-vm"], state="ready",
                         directNetworking=True, maxSeconds=minutes * 60, freeSlots=3, cores=limit, freeCores=20,
                         freeMemoryMiB=65536, maxGuestMemoryMiB=65536, freeGuestBudgetMiB=65536)
                    for m, minutes, limit in (("a", 240, 12), ("b", 240, 16), ("c", 60, 4),
                                               ("d", 60, 4), ("e", 240, 8))]
        batches = []

        def run_span(stage, directory, tasks, prs, recipes, root, size):
            batches.append((sorted(m["name"] for m in tasks.values()), size))
            return {f"{n}-{c}": dict(state="succeeded") for n, c in tasks}

        with tempfile.TemporaryDirectory() as tmp, patch.object(ci, "output", return_value=json.dumps(dict(machines=machines))) as status, \
                patch.object(ci.span, "execute", side_effect=run_span), \
                patch.object(ci, "execute", return_value=dict(state="succeeded")) as single:
            results = ci.schedule(Path(tmp), Path(tmp), prs, recipes, {"arm64": "root"}, args)
        self.assertEqual(status.call_count, 1)
        self.assertEqual(batches, [(["c", "d"], None)])
        sizes = {call.args[4]["name"]: call.args[-2:] for call in single.call_args_list}
        self.assertEqual(sizes, {"a": (12, 65536), "b": (16, 65536), "e": (8, 65536)})
        self.assertEqual(len(results), len(jobs))

    def test_autosize_takes_each_machines_full_offer_above_the_check_minimum(self):
        autosize = SimpleNamespace(autosize=True, cpus=8, memory_mib=32768)

        def machine(cores, free_ram, budget=131072, largest=131072, free_cores=None):
            return dict(cores=cores, freeCores=cores if free_cores is None else free_cores,
                        freeMemoryMiB=free_ram, freeGuestBudgetMiB=budget, maxGuestMemoryMiB=largest)

        # A 112-core host with about 100 GiB free gets every core, not 25 CPUs at 4 GiB each.
        big = machine(112, 102_700, budget=110_000)
        self.assertEqual(ci.guest_size(autosize, "linux-test", big), (112, 102_400))
        self.assertEqual(ci.guest_size(autosize, "gates", big), (112, 102_400))
        self.assertEqual(ci.guest_size(autosize, ci.span.LIGHT, big), (112, 102_400))
        # Only volatile live RAM is rounded; a budget or per-guest limit is used exactly.
        self.assertEqual(ci.guest_size(autosize, "clippy", machine(16, 200_000, budget=100_001)), (16, 100_001))
        self.assertEqual(ci.guest_size(autosize, "clippy", machine(16, 200_000, largest=70_001)), (16, 70_001))
        # CPU follows the free cores and the per-guest limit independently of RAM.
        self.assertEqual(ci.guest_size(autosize, "clippy", machine(16, 40_000, free_cores=10)), (10, 39_936))
        # Rounding never drops a request below a minimum the machine still meets.
        self.assertEqual(ci.guest_size(autosize, "clippy", machine(8, 32_800)), (8, 32_768))
        self.assertEqual(ci.guest_size(autosize, "gates", machine(4, 16_500)), (4, 16_384))
        # Builds and short fallbacks keep their thresholds; the Python harness still fits a small host.
        small = machine(2, 3000)
        for check in ("linux-test", "gates"):
            self.assertIsNone(ci.guest_size(autosize, check, small))
        self.assertIsNone(ci.guest_size(autosize, "linux-test", machine(64, 32_000)))
        self.assertIsNone(ci.guest_size(autosize, "linux-test", machine(7, 65536)))
        self.assertEqual(ci.guest_size(autosize, ci.span.LIGHT, small), (2, 2048))
        self.assertEqual(ci.guest_size(autosize, ci.span.LIGHT, machine(1, 1024)), (1, 1024))

    def test_fixed_and_standalone_sizes_ignore_the_offer(self):
        big = dict(cores=112, freeCores=112, freeMemoryMiB=102_700, freeGuestBudgetMiB=110_000,
                   maxGuestMemoryMiB=131072)
        small = dict(cores=1, freeCores=1, freeMemoryMiB=1024, freeGuestBudgetMiB=1024, maxGuestMemoryMiB=1024)
        for args in (SimpleNamespace(autosize=False, cpus=4, memory_mib=16384),
                     SimpleNamespace(autosize=False, cpus=12, memory_mib=49152)):
            for check in ("linux-test", "gates", "clippy"):
                self.assertEqual(ci.guest_size(args, check, big), (args.cpus, args.memory_mib))
                self.assertIsNone(ci.guest_size(args, check, small))
            self.assertEqual(ci.guest_size(args, ci.span.LIGHT, big), (1, 1024))
            self.assertEqual(ci.guest_size(args, ci.span.LIGHT, small), (1, 1024))

    def test_scheduler_charges_a_full_offer_before_placing_more_work(self):
        args = SimpleNamespace(span=True, provider=None, cpus=8, memory_mib=32768, autosize=True, wait_minutes=0)
        prs = {n: dict(draft=False, fork=True, checks=["clippy"]) for n in (1, 2)}
        recipes = {n: {"clippy": (120, "true")} for n in prs}
        machines = [dict(name="big", id="big", host="big", architecture="arm64", backends=["native-vm"],
                         state="ready", maxSeconds=14400, freeSlots=4, cores=112, freeCores=112,
                         freeMemoryMiB=102_700, freeGuestBudgetMiB=110_000, maxGuestMemoryMiB=131072)]
        real_wait = ci.wait
        concurrent = []

        def wait_for_workers(futures, **kwargs):
            concurrent.append(len(futures))
            return real_wait(futures, **kwargs)

        with tempfile.TemporaryDirectory() as tmp, \
                patch.object(ci, "output", return_value=json.dumps(dict(machines=machines))), \
                patch.object(ci, "wait", side_effect=wait_for_workers), \
                patch.object(ci, "execute", return_value=dict(state="succeeded")) as single:
            results = ci.schedule(Path(tmp), Path(tmp), prs, recipes, {"arm64": "root"}, args)
        self.assertEqual(concurrent, [1, 1])
        self.assertEqual([call.args[-2:] for call in single.call_args_list], [(112, 102_400)] * 2)
        self.assertEqual({r["state"] for r in results.values()}, {"succeeded"})

    def test_autosized_span_uses_per_member_maxima_or_separate_common_minima(self):
        members = {(1, "gates"): dict(cores=112, freeCores=112, freeMemoryMiB=102_700,
                                      freeGuestBudgetMiB=110_000, maxGuestMemoryMiB=131072),
                   (2, "gates"): dict(cores=16, freeCores=16, freeMemoryMiB=200_000,
                                      freeGuestBudgetMiB=131_072, maxGuestMemoryMiB=131072)}
        with patch.object(ci.span, "max_resources", return_value=True):
            self.assertEqual(ci.span.sizing(members, None), ("max-resources", ["--max-resources"]))
            self.assertEqual(ci.span.sizing(members, (8, 32768)),
                             (dict(cpus=8, memory_mib=32768), ["--cpus", "8", "--memory-mib", "32768"]))
        with patch.object(ci.span, "max_resources", return_value=False):
            self.assertEqual(ci.span.sizing(members, None),
                             (dict(cpus=16, memory_mib=102_400), ["--cpus", "16", "--memory-mib", "102400"]))

    def test_max_resources_probe_reads_help_from_either_stream_once(self):
        cases = (("", "usage: fabric span [--cpus N] | --max-resources] ...", True),
                 ("  fabric span [--max-resources] -- COMMAND", "", True),
                 ("  fabric span [--cpus N] [--memory-mib N] -- COMMAND", "", False),
                 ("  --max-resources-per-member", "", False))
        for stdout, stderr, expected in cases:
            ci.span._max_resources.cache_clear()
            self.addCleanup(ci.span._max_resources.cache_clear)
            usage = subprocess.CompletedProcess([], 0, stdout=stdout, stderr=stderr)
            with self.subTest(stdout=stdout, stderr=stderr), \
                    patch.object(ci.span.subprocess, "run", return_value=usage) as run:
                self.assertEqual([ci.span.max_resources() for _ in range(3)], [expected] * 3)
                run.assert_called_once()
                self.assertEqual(run.call_args.args[0], ["fabric", "span", "--help"])

    def test_real_workflow_selects_the_full_linux_build_before_tests(self):
        jobs = ci.yaml.safe_load((ci.ROOT / ".github/workflows/ci.yml").read_text())["jobs"]
        with tempfile.TemporaryDirectory() as tmp:
            executable = Path(tmp) / "bazel"
            executable.write_text('#!/bin/bash\necho "invoked $*"\n')
            executable.chmod(0o755)
            env = dict(os.environ, GITHUB_OUTPUT=str(Path(tmp) / "outputs"), PATH=tmp + ":" + os.environ["PATH"])
            run = ci.output("bash", "-ec", ci.recipe("linux-test", jobs), env=env, cwd=tmp)
            self.assertEqual([line for line in run.splitlines() if line.startswith("invoked ")],
                             ["invoked build --config=ci -- //...", "invoked test --config=ci -- //..."])


class SchedulerTests(unittest.TestCase):
    def provider(self, name, **overrides):
        return dict(dict(name=name, id=name, host=name, state="ready", architecture="arm64", backends=["native-vm"],
                         directNetworking=True, maxSeconds=14400, freeSlots=2, cores=4, freeCores=4,
                         freeMemoryMiB=16384, freeGuestBudgetMiB=16384, maxGuestMemoryMiB=16384), **overrides)

    def queue(self, checks, snapshots, *, args=None, roots=None, result=None, fork=True):
        args = args or SimpleNamespace(span=False, provider=None, autosize=False, cpus=4,
                                       memory_mib=16384, wait_minutes=0)
        roots = roots if roots is not None else {"arm64": "root"}
        prs = {n: dict(draft=False, fork=fork, checks=[check]) for n, check in enumerate(checks, 1)}
        recipes = {n: {check: (90, "true")} for n, check in enumerate(checks, 1)}
        log = io.StringIO()
        with tempfile.TemporaryDirectory() as tmp, redirect_stdout(log), \
                patch.object(ci, "output", side_effect=(json.dumps(dict(machines=ms)) for ms in snapshots)), \
                patch.object(ci, "execute", return_value=result or dict(state="succeeded")) as run:
            results = ci.schedule(Path(tmp), Path(tmp), prs, recipes, roots, args)
        return results, [call.args[4]["id"] for call in run.call_args_list], log.getvalue().splitlines()

    def test_one_physical_offer_even_after_status_switches_to_an_alias(self):
        first = self.provider("first")
        alias = self.provider("alias", host="first")
        original_wait = ci.wait
        waiting = []

        def wait_for_workers(futures, **kwargs):
            waiting.append(len(futures))
            if len(waiting) == 1:
                return set(), set(futures)
            return original_wait(futures, **kwargs)

        with patch.object(ci, "wait", side_effect=wait_for_workers):
            results, launches, log = self.queue(["clippy", "clippy"], [[first, alias], [alias], [alias]])
        self.assertEqual(launches, ["first", "alias"])
        self.assertEqual(waiting, [1, 1, 1])
        self.assertIn("4 CPUs and 16.0 GiB free on first", log[0])
        self.assertTrue(any("alias (queue guest active)" in line for line in log))
        self.assertEqual({r["state"] for r in results.values()}, {"succeeded"})

    def test_unknown_outcome_keeps_the_host_reserved_under_another_enrollment(self):
        first = self.provider("first")
        alias = self.provider("alias", host="first")
        results, launches, log = self.queue(["clippy", "clippy"], [[first], [alias]],
                                             result=dict(state="unknown", job="job"))
        self.assertEqual(launches, ["first"])
        self.assertEqual(results, {"1-clippy": dict(state="unknown", job="job"), "2-clippy": dict(state="unavailable")})
        self.assertTrue(any("alias (no confirmed guest exit)" in line for line in log))

    def test_uncertain_span_keeps_both_hosts_reserved(self):
        args = SimpleNamespace(span=True, provider=None, autosize=False, cpus=4,
                               memory_mib=16384, wait_minutes=0)
        first, second = self.provider("first"), self.provider("second")
        aliases = [self.provider(name + "-alias", host=name) for name in ("first", "second")]
        batch = {"1-gates": dict(state="succeeded"), "2-gates": dict(state="unknown", job="span-job")}
        with patch.object(ci.span, "execute", return_value=batch):
            results, launches, log = self.queue(["gates", "gates", "clippy"], [[first, second], aliases],
                                                 args=args, fork=False)
        self.assertEqual(launches, [])
        self.assertEqual(results, {**batch, "3-clippy": dict(state="unavailable")})
        for alias in aliases:
            self.assertTrue(any(f"{alias['name']} (no confirmed guest exit)" in line for line in log))

    def test_capacity_excludes_offers_that_cannot_run_the_waiting_check(self):
        arm = self.provider("arm", cores=128, freeCores=128, freeMemoryMiB=131072)
        short = self.provider("short", architecture="amd64", maxSeconds=1800, cores=80, freeCores=80)
        fit = self.provider("fit", architecture="amd64", host="short", freeCores=6, freeMemoryMiB=17777)
        roots = {"arm64": "arm-root", "amd64": "amd-root"}
        _, launches, log = self.queue(["shipped-cli"], [[arm, short, fit]], roots=roots)
        self.assertEqual(launches, ["fit"])
        self.assertIn("6 CPUs and 17.4 GiB free on fit", log[0])

    def test_idle_reasons_print_once_when_offers_change_but_still_cannot_fit(self):
        arm = self.provider("arm")
        slots = self.provider("slots", architecture="amd64", freeSlots=0)
        timeout = self.provider("timeout", architecture="amd64", maxSeconds=1800)
        disk = self.provider("disk", architecture="amd64", nativeAdmissionRefusal="missing disk space")
        memory = self.provider("memory", architecture="amd64", freeMemoryMiB=2048, freeCores=2)
        offers = [[arm, slots, timeout, disk, dict(memory, freeMemoryMiB=ram)] for ram in (2048, 3072, 4096)]
        args = SimpleNamespace(span=False, provider=None, autosize=False, cpus=4,
                               memory_mib=16384, wait_minutes=1)
        with patch.object(ci.time, "monotonic", side_effect=(0, 0, 30, 60)), patch.object(ci.time, "sleep"):
            results, launches, log = self.queue(["shipped-cli"], offers, args=args,
                                                 roots={"arm64": "arm-root", "amd64": "amd-root"})
        self.assertEqual(results, {"1-shipped-cli": dict(state="unavailable")})
        self.assertEqual(launches, [])
        self.assertEqual(len(log), 1)
        for reason in ("arm (needs AMD64)", "slots (no free slots)", "timeout (job limit 30m)",
                       "disk (work disk refused)", "memory (insufficient CPUs, insufficient RAM)"):
            self.assertIn(reason, log[0])

    def test_a_machine_without_its_guest_root_is_excluded(self):
        amd = self.provider("amd", architecture="amd64")
        results, launches, log = self.queue(["shipped-cli"], [[amd]])
        self.assertEqual(results, {"1-shipped-cli": dict(state="unavailable")})
        self.assertEqual(launches, [])
        self.assertIn("amd (missing amd64 root)", log[0])

    def test_an_explicit_enrollment_is_used_even_when_an_alias_has_more_capacity(self):
        first = self.provider("first")
        alias = self.provider("alias", host="first", freeCores=64, freeMemoryMiB=65536)
        args = SimpleNamespace(span=False, provider=["first"], autosize=False, cpus=4,
                               memory_mib=16384, wait_minutes=0)
        _, launches, log = self.queue(["clippy"], [[first, alias]], args=args)
        self.assertEqual(launches, ["first"])
        self.assertIn("4 CPUs and 16.0 GiB free on first", log[0])

    def test_launch_pins_the_selected_id_when_the_name_is_shared(self):
        provider = self.provider("shared", id="chosen-id")
        pr = dict(fork=True, base_sha="parent", head="head", commit="merged")
        with tempfile.TemporaryDirectory() as tmp, patch.object(ci.subprocess, "run", return_value=SimpleNamespace(returncode=1)) as run:
            ci.execute(Path(tmp), Path(tmp) / "check", pr, "true", provider, "root", 90, 4, 16384)
        command = run.call_args.args[0]
        self.assertEqual(command[command.index("--on") + 1], "chosen-id")


if __name__ == "__main__":
    unittest.main()
