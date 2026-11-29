#!/usr/bin/env python3
"""Behavioral checks for file-open accounting and real strace ancestry."""

from __future__ import annotations

import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
SPEC = importlib.util.spec_from_file_location("audit_file_opens", ROOT / "scripts/audit-file-opens.py")
assert SPEC is not None and SPEC.loader is not None
AUDIT = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = AUDIT
SPEC.loader.exec_module(AUDIT)


class OpenAuditTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        self.addCleanup(self.temporary.cleanup)
        self.roots = {"profile": "/private/profile", "repo": "/private/repo", "run": "/private"}
        self.phases = [{"name": "publish", "start_ns": 10_000_000_000,
                        "end_ns": 20_000_000_000, "complete": True}]

    def trace(self, pid, text):
        path = self.root / f"trace.{pid}"
        path.write_text(text, encoding="utf-8")
        return path

    def test_threads_inherit_daemon_role_even_before_clone_returns(self):
        self.trace(10, '10.000000 execve("/bin/td", ["/bin/td", "daemon", "run"], 0x0) = 0\n'
                   '10.100000 clone(child_stack=NULL, flags=CLONE_VM|CLONE_THREAD) = 11\n')
        self.trace(11, '10.100001 openat(AT_FDCWD</private>, "profile/segment-a.json", O_RDONLY) = 3</private/profile/segment-a.json>\n'
                   '10.200000 openat(3</private/profile>, "missing", O_RDONLY) = -1 ENOENT (No such file or directory)\n')
        result = AUDIT.summarize(self.root, self.phases, self.roots, "/bin/td")
        self.assertEqual(result["counted_open_attempts"], 2)
        payload = next(row for row in result["rows"] if row["family"] == "sealed_source_payload")
        self.assertEqual(payload["role"], "daemon")
        self.assertEqual(payload["successes"], 1)
        self.assertEqual(payload["paths"], {"$PROFILE/segment-a.json": 1})
        failure = next(row for row in result["rows"] if row["family"] == "profile_control")
        self.assertEqual(failure["failures"], 1)

    def test_resumed_calls_use_entry_time_and_do_not_count_helper_opens(self):
        self.trace(10, '9.000000 execve("/bin/td", ["/bin/td", "daemon", "run"], 0x0) = 0\n'
                   '10.000001 openat(AT_FDCWD</private>, "profile/a", O_RDONLY <unfinished ...>\n'
                   '20.000000 <... openat resumed>) = 3</private/profile/a>\n'
                   '20.100000 clone(child_stack=NULL, flags=SIGCHLD) = 12\n')
        self.trace(12, '20.100001 execve("/bin/git", ["git", "status"], 0x0) = 0\n'
                   '20.200000 openat(AT_FDCWD</private>, "profile/a", O_RDONLY) = 3</private/profile/a>\n')
        result = AUDIT.summarize(self.root, self.phases, self.roots, "/bin/td")
        self.assertEqual(result["counted_open_attempts"], 1)
        self.assertEqual(result["rows"][0]["phase"], "publish")

    def test_client_and_daemon_calls_are_separate(self):
        self.trace(10, '10.000000 execve("/bin/td", ["/bin/td", "daemon", "run"], 0x0) = 0\n'
                   '10.100000 open("/private/profile/global.db", O_RDWR|O_CREAT, 0600) = 3</private/profile/global.db>\n'
                   '10.200000 clone(child_stack=NULL, flags=SIGCHLD) = 12\n')
        self.trace(12, '10.300000 execve("/bin/td", ["/bin/td", "tool", "status"], 0x0) = 0\n'
                   '10.400000 openat2(AT_FDCWD</private>, "profile/global.db", {flags=O_RDONLY|O_CLOEXEC, resolve=RESOLVE_BENEATH}, 24) = 3</private/profile/global.db>\n')
        result = AUDIT.summarize(self.root, self.phases, self.roots, "/bin/td")
        self.assertEqual({row["role"] for row in result["rows"]}, {"daemon", "client"})
        self.assertEqual(sum(row["write_attempts"] for row in result["rows"]), 1)

    def test_truncated_or_unfinished_input_cannot_report_zero_success(self):
        for text in [
            '10.000000 openat(AT_FDCWD, "/private/profile/"..., O_RDONLY) = 3</private/profile/a>\n',
            '10.000000 openat(AT_FDCWD, "/private/profile/a", O_RDONLY <unfinished ...>\n',
        ]:
            with self.subTest(text=text):
                path = self.trace(10, text)
                with self.assertRaises(AUDIT.AuditError):
                    for event in AUDIT.events(path):
                        AUDIT.opened_path(event)

    def test_complete_audit_requires_every_phase_and_valid_intervals(self):
        phases = [{"name": name, "start_ns": index * 10 + 1, "end_ns": index * 10 + 5,
                   "complete": True} for index, name in enumerate(AUDIT.REQUIRED_PHASES)]
        AUDIT.validate_phases(phases)
        with self.assertRaises(AUDIT.AuditError):
            AUDIT.validate_phases(phases[:-1])
        with self.assertRaises(AUDIT.AuditError):
            AUDIT.validate_phases([phases[0], *phases])
        for invalid in [
            {"complete": False}, {"end_ns": 0}, {"start_ns": "1"}, {"start_ns": -1},
            {"name": "unrelated"},
        ]:
            changed = [dict(row) for row in phases]
            changed[1].update(invalid)
            with self.subTest(invalid=invalid), self.assertRaises(AUDIT.AuditError):
                AUDIT.validate_phases(changed)

    def test_refused_or_absent_sampled_reads_cannot_qualify_an_audit(self):
        operations = {
            "cli_startup": ["version", "help"],
            "request": ["status", "search_symbol", "search_identifier", "grep",
                        "callers", "context", "plan_context"],
        }
        rows = [{"lane": lane, "op": operation, "sample": index, "ok": True}
                for lane, names in operations.items() for operation in names for index in range(2)]
        self.assertEqual(AUDIT.sampled_read_gaps(rows, 2), [])
        refused = [dict(row) for row in rows]
        next(row for row in refused if row["op"] == "grep")["ok"] = False
        self.assertIn("request/grep: 1 sampled calls did not succeed",
                      AUDIT.sampled_read_gaps(refused, 2))
        missing = [row for row in rows if row["op"] != "callers"]
        self.assertIn("request/callers: missing or duplicate sampled call receipts",
                      AUDIT.sampled_read_gaps(missing, 2))
        duplicate = [*rows, dict(rows[0])]
        self.assertIn("cli_startup/version: missing or duplicate sampled call receipts",
                      AUDIT.sampled_read_gaps(duplicate, 2))

    def test_only_completed_native_imports_end_the_scan_phase(self):
        receipt = b"session import completed (operation.fixture)\n"
        self.assertEqual(AUDIT.completed_import_receipt(receipt), receipt.decode().strip())
        with self.assertRaises(AUDIT.AuditError):
            AUDIT.completed_import_receipt(
                b"session import scheduled (operation.fixture); historical catch-up continues\n")
        with self.assertRaises(AUDIT.AuditError):
            AUDIT.completed_import_receipt(b"an unrelated operation completed\n")

    def make_run(self):
        run_dir = self.root / "run"
        run_dir.mkdir()
        output = self.root / "output"
        output.mkdir()
        args = SimpleNamespace(bin=sys.executable, samples=1, out=str(output),
                               index_timeout=1, skip_edit_reconcile=False,
                               target_repo=str(self.root), seed_symbol=None)
        run = AUDIT.AuditRun(args, run_dir, "fixture-revision")
        self.addCleanup(run.rows.close)
        return run

    def test_hostile_provider_overrides_cannot_escape_the_private_home(self):
        keys = ["CODEX_HOME", "CLAUDE_CONFIG_DIR", "KIMI_CODE_HOME", "KIRO_HOME",
                "PI_CODING_AGENT_DIR", "VIBE_HOME", "HERMES_HOME", "USERPROFILE",
                "XDG_STATE_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR"]
        hostile = {key: "/operator/real-agent-data" for key in keys}
        hostile["DBUS_SESSION_BUS_ADDRESS"] = "unix:path=/operator/real-bus"
        with mock.patch.dict(os.environ, hostile):
            run = self.make_run()
        home = Path(run.env["HOME"])
        for key in keys:
            self.assertTrue(Path(run.env[key]).is_relative_to(home), key)
            self.assertNotEqual(run.env[key], hostile[key], key)
        self.assertNotIn("DBUS_SESSION_BUS_ADDRESS", run.env)
        self.assertNotIn("TRACEDECAY_DISABLE_GLOBAL_DB", run.env)

    def capped_search_client(self, run, queries, omit_last=False):
        def client(arguments):
            if arguments[:2] == ["sessions", "import"]:
                return SimpleNamespace(ok=True, stderr=b"",
                                       stdout=b"session import completed (operation.fixture)")
            self.assertEqual(arguments[:2], ["sessions", "search"])
            query = arguments[2]
            queries.append(query)
            self.assertLessEqual(len(queries), 64, "verification must not repeat an impossible page")
            messages = []
            for path in sorted(Path(run.env["CODEX_HOME"]).rglob("*.jsonl")):
                rows = [json.loads(line) for line in path.read_text().splitlines()]
                self.assertEqual(len(rows), 2, "all 64 native fixtures keep one message")
                messages.append(rows[1]["payload"]["message"])
            self.assertEqual(len(set(messages)), 64)
            limit = min(50, 4, int(arguments[arguments.index("--limit") + 1]))
            selected = [message for message in messages if query in message][:limit]
            if omit_last:
                selected = selected[:-1]
            results = [{"message": {"text": message}} for message in selected]
            return SimpleNamespace(ok=True, stderr=b"",
                                   stdout=json.dumps({"results": results}).encode())
        return client

    def test_all_64_transcripts_verify_under_page_and_provider_diversity_caps(self):
        run = self.make_run()
        queries = []
        with mock.patch.object(run, "client", side_effect=self.capped_search_client(run, queries)):
            run.import_and_search("transcript_import", seed=True)
        self.assertEqual(len(set(queries)), 64)
        records = [json.loads(line) for line in (run.out / "samples.jsonl").read_text().splitlines()]
        verified = [row for row in records if row["op"] == "verified_import"]
        self.assertEqual(len(verified), 1)
        self.assertEqual(verified[0]["expected_messages"], 64)
        self.assertEqual(verified[0]["observed_results"], 64)

    def test_partitioned_verification_still_rejects_missing_exact_messages(self):
        run = self.make_run()
        queries = []
        client = self.capped_search_client(run, queries, omit_last=True)
        with (
            mock.patch.object(run, "client", side_effect=client),
            mock.patch.object(AUDIT.time, "monotonic", side_effect=[0, *([0] * 64), 121]),
        ):
            with self.assertRaisesRegex(AUDIT.AuditError, "all 64 exact transcript messages"):
                run.import_and_search("transcript_import", seed=True)
        self.assertFalse(run.phases[-1]["complete"])
        records = [json.loads(line) for line in (run.out / "samples.jsonl").read_text().splitlines()]
        self.assertFalse(any(row["op"] == "verified_import" for row in records))

    def test_transcript_queries_do_not_start_after_the_shared_deadline(self):
        run = self.make_run()
        queries = []
        with (
            mock.patch.object(run, "client", side_effect=self.capped_search_client(run, queries)),
            mock.patch.object(AUDIT.time, "monotonic", side_effect=[0, 121]),
        ):
            with self.assertRaisesRegex(AUDIT.AuditError, "within 120 s"):
                run.import_and_search("transcript_import", seed=True)
        self.assertEqual(queries, [])
        self.assertFalse(run.phases[-1]["complete"])

    def test_late_successful_final_query_cannot_pass_the_shared_deadline(self):
        run = self.make_run()
        queries = []
        with (
            mock.patch.object(run, "client", side_effect=self.capped_search_client(run, queries)),
            mock.patch.object(AUDIT.time, "monotonic", side_effect=[0, *([0] * 64), 121]),
        ):
            with self.assertRaisesRegex(AUDIT.AuditError, "within 120 s"):
                run.import_and_search("transcript_import", seed=True)
        self.assertEqual(len(queries), 64)
        self.assertFalse(run.phases[-1]["complete"])
        records = [json.loads(line) for line in (run.out / "samples.jsonl").read_text().splitlines()]
        self.assertFalse(any(row["op"] == "verified_import" for row in records))

    @staticmethod
    def native_graph_result(generation="generation.fixture"):
        path = ROOT / "scripts" / "fixtures" / "file-open-audit-callees-beta104.json"
        result = json.loads(path.read_text(encoding="utf-8"))["result"]
        evidence = result["outcome"]["value"]
        evidence["temporal"]["source_generation"] = generation
        evidence["payload"]["generation"] = generation
        return result

    def test_both_pinned_native_callable_receipts_qualify_the_exact_generation(self):
        for release in ["beta104", "beta115"]:
            path = ROOT / "scripts" / "fixtures" / f"file-open-audit-callees-{release}.json"
            fixture = json.loads(path.read_text(encoding="utf-8"))
            result = fixture["result"]
            generation = result["outcome"]["value"]["temporal"]["source_generation"]
            with self.subTest(release=release):
                self.assertEqual(fixture["provenance"]["run_id"], 46300698414)
                self.assertNotIn("code_graph", result)
                self.assertNotIn("freshness", result["outcome"]["value"]["payload"])
                self.assertTrue(AUDIT.current_graph_page(result, generation))
                self.assertFalse(AUDIT.current_graph_page(result, "generation.other"))

    @staticmethod
    def native_status(generation="generation.fixture", state="warming"):
        return {"code_index_freshness": {"status": "current", "worktree": {
            "latest_generation_id": generation, "code_graph_serving": {"state": state},
        }}}

    @staticmethod
    def tool_call(value, ok=True):
        return SimpleNamespace(ok=ok, stderr=b"",
                               stdout=json.dumps({"structuredContent": value}).encode())

    def test_graph_read_requires_completed_matching_native_generation(self):
        good = self.native_graph_result()
        self.assertTrue(AUDIT.current_graph_page(good, "generation.fixture"))
        self.assertFalse(AUDIT.current_graph_page(good, "generation.other"))
        cases = [
            (["outcome", "value", "execution", "termination"], "partial"),
            (["outcome", "value", "execution", "termination"], "failed"),
            (["outcome", "value", "payload", "generation"], "generation.other"),
            (["outcome", "value", "temporal", "source_generation"], "generation.other"),
            (["outcome", "value", "temporal", "source_generation"], None),
            (["outcome", "value", "temporal", "freshness"], "stale"),
            (["outcome", "value", "coverage", "completeness"], "partial"),
            (["contract", "schema_id"], "schema.application.unrelated.result"),
            (["contract", "schema_revision"], 2),
            (["cost", "point_reads", "graph_sealed"], 0),
            (["cost", "point_reads", "graph_sealed"], True),
            (["cost", "adjacency_queries"], 0),
            (["outcome", "value", "payload", "items"], None),
        ]
        for path, value in cases:
            damaged = json.loads(json.dumps(good))
            parent = damaged
            for key in path[:-1]:
                parent = parent[key]
            parent[path[-1]] = value
            with self.subTest(path=path, value=value):
                self.assertFalse(AUDIT.current_graph_page(damaged, "generation.fixture"))
        self.assertFalse(AUDIT.current_graph_page({"problem": {"code": "unavailable"}},
                                                  "generation.fixture"))

    def test_resident_state_is_not_a_substitute_for_an_actual_read(self):
        run = self.make_run()
        generation = "generation.fixture"
        run._probe_nodes[generation] = "node.fixture"
        good = self.tool_call(self.native_graph_result())
        with (
            mock.patch.object(run, "tool", return_value=good) as tool,
            mock.patch.object(run, "status_payload", return_value=self.native_status()),
        ):
            self.assertTrue(run.verify_graph_read(generation))
            self.assertEqual(tool.call_args.args[0], "tracedecay_callees")
        with (
            mock.patch.object(run, "tool", return_value=self.tool_call({}, ok=False)),
            mock.patch.object(run, "status_payload", return_value=self.native_status(state="ready")),
        ):
            self.assertFalse(run.verify_graph_read(generation))
        with (
            mock.patch.object(run, "tool", return_value=good),
            mock.patch.object(run, "status_payload",
                              return_value=self.native_status(generation="generation.other")),
        ):
            self.assertFalse(run.verify_graph_read(generation))

    def test_wait_accepts_a_completed_current_read_after_memory_release(self):
        run = self.make_run()
        run._probe_nodes["generation.fixture"] = "node.fixture"
        with (
            mock.patch.object(run, "daemon_pid", return_value=123),
            mock.patch.object(AUDIT.BENCH, "proc_status", return_value=None),
            mock.patch.object(run, "status_payload", return_value=self.native_status()),
            mock.patch.object(run, "tool",
                              return_value=self.tool_call(self.native_graph_result())) as tool,
            mock.patch.object(AUDIT.time, "monotonic", side_effect=[0, 0, 0, 0]),
        ):
            result = run.wait_for_ready("restore", None)
        self.assertEqual(result["generation_id"], "generation.fixture")
        tool.assert_called_once_with("tracedecay_callees",
                                     {"node_id": "node.fixture", "maximum_depth": 1,
                                      "format": "json"})

    def test_wait_cannot_accept_warming_without_a_completed_read(self):
        run = self.make_run()
        with (
            mock.patch.object(run, "daemon_pid", return_value=123),
            mock.patch.object(AUDIT.BENCH, "proc_status", return_value=None),
            mock.patch.object(run, "status_payload", return_value=self.native_status()),
            mock.patch.object(run, "verify_graph_read", return_value=False) as read,
            mock.patch.object(AUDIT.time, "monotonic", side_effect=[0, 0, 0, 0, 2]),
            mock.patch.object(AUDIT.time, "sleep"),
        ):
            with self.assertRaisesRegex(AUDIT.AuditError, "no completed native read"):
                run.wait_for_ready("index", None)
        read.assert_called_once_with("generation.fixture")
        self.assertEqual(run.last_readiness["status"], self.native_status())

    def test_wait_checks_the_deadline_after_the_native_read(self):
        run = self.make_run()
        with (
            mock.patch.object(run, "daemon_pid", return_value=123),
            mock.patch.object(AUDIT.BENCH, "proc_status", return_value=None),
            mock.patch.object(run, "status_payload", return_value=self.native_status()),
            mock.patch.object(run, "verify_graph_read", return_value=True),
            mock.patch.object(AUDIT.time, "monotonic", side_effect=[0, 0, 0, 2, 2, 2]),
            mock.patch.object(AUDIT.time, "sleep"),
        ):
            with self.assertRaisesRegex(AUDIT.AuditError, "no completed native read"):
                run.wait_for_ready("index", None)

    def test_predecessor_reads_have_their_own_interval_before_the_source_edit(self):
        run = self.make_run()
        prepared = object()
        with (
            mock.patch.object(run, "prepare_edit", return_value=prepared) as preflight,
            mock.patch.object(run, "edit_and_verify") as edit,
            mock.patch.object(AUDIT.time, "time_ns",
                              side_effect=[10_000_000_000, 20_000_000_000,
                                           30_000_000_000, 40_000_000_000]),
        ):
            run.lane_edit_reconcile()
        preflight.assert_called_once_with()
        edit.assert_called_once_with(prepared)
        self.assertEqual([row["name"] for row in run.phases],
                         ["predecessor_graph_preflight", "successor_publication_and_verification"])
        self.trace(10, '9.000000 execve("/bin/td", ["/bin/td", "daemon", "run"], 0x0) = 0\n'
                       '15.000000 openat(AT_FDCWD</private>, "profile/old.grafeo", O_RDONLY) = 3\n'
                       '35.000000 openat(AT_FDCWD</private>, "profile/new.grafeo", O_RDONLY) = 3\n')
        result = AUDIT.summarize(self.root, run.phases, self.roots, "/bin/td")
        rows = {row["phase"]: row for row in result["rows"]}
        self.assertEqual(rows["predecessor_graph_preflight"]["paths"],
                         {"$PROFILE/old.grafeo": 1})
        self.assertEqual(rows["successor_publication_and_verification"]["paths"],
                         {"$PROFILE/new.grafeo": 1})

    def test_semantic_successor_still_requires_its_own_exact_symbol(self):
        run = self.make_run()
        generation = "generation.fixture"
        symbol = "edited_symbol"
        for hit_name, hit_generation, status_generation, expected in [
            (symbol, generation, generation, True),
            ("unrelated_symbol", generation, generation, False),
            (symbol, "generation.other", generation, False),
            (symbol, generation, "generation.other", False),
        ]:
            result = {"code_generation": hit_generation,
                      "results": [{"node_id": "node.edit", "display": {"name": hit_name}}]}
            with (
                self.subTest(hit_name=hit_name, hit_generation=hit_generation,
                             status_generation=status_generation),
                mock.patch.object(run, "tool", return_value=self.tool_call(result)),
                mock.patch.object(run, "status_payload",
                                  return_value=self.native_status(status_generation)),
            ):
                self.assertEqual(run.edited_symbol_in_generation(symbol, generation), expected)

    def handle_client(self, run, wrong_body=False, missing_handle=False, wrong_page=False):
        symbol, edit = AUDIT.response_fixture_source(Path("src/lib.rs"))
        run.generation = "generation.fixture"
        run.response_fixture = {"symbol": symbol, "file": "src/lib.rs", "body": edit.strip("\n"),
                                "extension_bytes": len(edit.encode())}
        payload = {"node_id": "node.fixture", "file": "src/lib.rs",
                   "body": "wrong" if wrong_body else edit.strip("\n")}
        value = {"outcome": {"outcome": "evidence", "value": {
            "execution": {"termination": "completed"}, "payload": payload}}}
        original = json.dumps(value, separators=(",", ":"))
        preview = {"truncated": True, "handle": "handle.fixture",
                   "preview": original[:12000], "original_chars": len(original)}
        if missing_handle:
            del preview["handle"]

        def tool(name, arguments):
            if name == "tracedecay_source_body":
                return SimpleNamespace(ok=True, stderr=b"", stdout=json.dumps({
                    "structuredContent": value,
                    "content": [{"text": json.dumps(preview)}],
                }).encode())
            self.assertEqual(name, "tracedecay_retrieve")
            self.assertEqual(arguments["handle"], "handle.fixture")
            self.assertEqual((arguments["offset"], arguments["max_chars"]), (0, 1000))
            return self.tool_call({"handle": "handle.fixture", "offset": 0,
                                   "content": "wrong" if wrong_page else original[:1000]})
        return tool

    def test_response_handle_reads_the_original_serialized_body_page(self):
        run = self.make_run()
        tool = self.handle_client(run)
        with (mock.patch.object(run, "lookup_node", return_value="node.fixture"),
              mock.patch.object(run, "tool", side_effect=tool)):
            run.response_handles()
        self.assertTrue(all(row["complete"] for row in run.phases))
        self.assertGreater(len(run.response_fixture["body"]), 32 * 1024)
        for extension in [".rs", ".py"]:
            first = AUDIT.response_fixture_source(Path("a" + extension))
            second = AUDIT.response_fixture_source(Path("b" + extension))
            self.assertEqual(first, second, "before and after must append identical bytes")

    def test_response_handle_rejects_wrong_body_absent_handle_and_wrong_page(self):
        run = self.make_run()
        for keyword in ["wrong_body", "missing_handle", "wrong_page"]:
            tool = self.handle_client(run, **{keyword: True})
            with (self.subTest(corruption=keyword),
                  mock.patch.object(run, "lookup_node", return_value="node.fixture"),
                  mock.patch.object(run, "tool", side_effect=tool)):
                with self.assertRaises(AUDIT.AuditError):
                    run.response_handles()
            self.assertFalse(run.phases[-1]["complete"])

    def test_family_does_not_call_every_temporary_file_sqlite(self):
        self.assertEqual(AUDIT.family("/tmp/random", "O_RDWR", self.roots), "runtime_other")
        self.assertEqual(AUDIT.family("/tmp/etilqs_abcd", "O_RDWR", self.roots), "sqlite_temp")
        self.assertEqual(AUDIT.family("/tmp", "O_RDWR|O_TMPFILE", self.roots), "anonymous_temp")
        self.assertEqual(AUDIT.family("/private/profile/response-handles/rh_abc.json",
                                      "O_RDONLY", self.roots), "response_handle_file")
        self.assertEqual(AUDIT.family("/private/profile/.sealed/abc/generation.grafeo",
                                      "O_RDONLY", self.roots), "sealed_graph_payload")
        self.assertEqual(AUDIT.family("/private/repo/src/lib.rs", "O_RDONLY", self.roots), "source")
        self.assertEqual(AUDIT.family(
            "/private/profile/projects/p/tracedecay.sealed/abc/generation.grafeo",
            "O_RDONLY", self.roots), "sealed_graph_payload")
        self.assertEqual(AUDIT.family(
            "/private/profile/projects/p/tracedecay.sealed/abc/sealed.json",
            "O_RDONLY", self.roots), "sealed_graph_control")
        self.assertEqual(AUDIT.family("/private/repo/segment-fixture.json", "O_RDONLY", self.roots),
                         "source", "storage-looking source names are still source inputs")
        self.assertEqual(AUDIT.family("/private/repo/fixture.db", "O_RDONLY", self.roots), "source")

    @unittest.skipUnless(sys.platform.startswith("linux") and shutil.which("strace"),
                         "real ancestry control requires Linux strace")
    def test_real_strace_counts_thread_opens_and_excludes_exec_helper(self):
        actual_temp = self.root / "actual-temp"
        actual_temp.mkdir()
        linked_temp = self.root / "linked-temp"
        linked_temp.symlink_to(actual_temp, target_is_directory=True)
        with mock.patch.object(tempfile, "tempdir", str(linked_temp)):
            run_dir = AUDIT.create_run_directory()
        self.addCleanup(shutil.rmtree, run_dir)
        self.assertTrue(run_dir.is_relative_to(actual_temp.resolve()))
        fixture = run_dir / "profile"
        fixture.mkdir()
        target = fixture / "global.db"
        target.write_bytes(b"x")
        program = self.root / "daemon"
        program.write_text(
            "import pathlib, subprocess, threading\n"
            f"target = pathlib.Path({str(target)!r})\n"
            "target.read_bytes()\n"
            "worker = threading.Thread(target=lambda: (target.read_bytes(), target.read_bytes()))\n"
            "worker.start()\nworker.join()\n"
            "subprocess.run(['/bin/cat', str(target)], check=True, stdout=subprocess.DEVNULL)\n"
        )
        raw = self.root / "raw"
        raw.mkdir()
        subprocess.run(
            ["strace", "--kill-on-exit", "-ff", "-qq", "-ttt", "-yy", "-s", "4096",
             "-e", "trace=" + ",".join(AUDIT.TRACE_CALLS), "-o", str(raw / "trace"),
             sys.executable, "daemon", "run"],
            cwd=self.root, check=True, capture_output=True, timeout=30,
        )
        roots = {"profile": str(fixture), "repo": str(run_dir / "repo"), "run": str(run_dir)}
        phases = [{"name": "control", "start_ns": 0, "end_ns": 2**63, "complete": True}]
        result = AUDIT.summarize(raw, phases, roots, sys.executable)
        opens = sum(row["paths"].get("$PROFILE/global.db", 0) for row in result["rows"])
        self.assertEqual(opens, 3, "the helper's fourth open must be excluded")
        sqlite = [row for row in result["rows"] if row["family"] == "sqlite_database"]
        self.assertEqual(sum(row["successes"] for row in sqlite), 3,
                         "descriptor paths under symlinked TMPDIR keep their storage family")
        self.assertEqual({row["role"] for row in result["rows"]}, {"daemon"})


if __name__ == "__main__":
    unittest.main()
