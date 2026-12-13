"""Behavioral contracts for catalog-sweep response accounting."""

from __future__ import annotations

import importlib.util
import json
from subprocess import CompletedProcess
import sys
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch


RUNNER = Path(__file__).with_name("runner.py")


def load_runner():
    spec = importlib.util.spec_from_file_location("tool_sweep_runner", RUNNER)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


class ManagedSkillReadTests(unittest.TestCase):
    def test_skill_view_requires_and_preserves_producer_identity(self) -> None:
        runner = load_runner()
        definition = {
            "name": "tracedecay_skill_view",
            "inputSchema": {"type": "object", "properties": {"id": {"type": "string"}}, "required": ["id"]},
        }
        with self.assertRaises(KeyError):
            runner.materialize_tool_arguments(definition, {})
        skill = {
            "metadata": {"id": "produced-skill", "checksum": "sha256:produced"},
            "body_markdown": "Retain the producer identity.",
            "support_files": [],
        }
        self.assertEqual(
            runner.materialize_tool_arguments(definition, {"managed_skill": skill}),
            {"id": "produced-skill", "include_support_files": True, "format": "json"},
        )
        runner.validate_managed_skill_read({"skill": skill}, {"managed_skill": skill})
        with self.assertRaises(runner.SweepError):
            runner.validate_managed_skill_read(
                {"skill": {**skill, "body_markdown": "Wrong content"}},
                {"managed_skill": skill},
            )


class CatalogEvidenceReadTests(unittest.TestCase):
    def read(self, name, fixture, expected_arguments, payload):
        runner = load_runner()
        test = self
        node_ids = {
            "sweep_peer": "symbol:caller", "sweep_anchor": "symbol:callee",
            "catalog_clone_first": "symbol:clone-first", "catalog_clone_second": "symbol:clone-second",
        }
        producer = "tracedecay_code_symbol_search"

        class Client:
            def call_tool(self, tool, arguments, _deadline_ms):
                if tool == producer:
                    symbol = arguments["query"]
                    value = {"items": [{"name": symbol, "node_id": node_ids[symbol]}]}
                else:
                    test.assertEqual(tool, name)
                    test.assertEqual(arguments, expected_arguments)
                    value = payload
                return {"result": {"content": [{"type": "text", "text": json.dumps(value)}],
                                   "_meta": {"duration_us": 41}}}, 1

        policy = runner.ToolPolicy(name=name, availability="available", effect="read", deadline_ms=1_000)
        search = runner.ToolPolicy(name=producer, availability="available", effect="read", deadline_ms=1_000)
        definition = {"name": name, "inputSchema": {"type": "object"}}
        if name == "tracedecay_source_lines":
            original = "first committed line\nsecond committed line\nthird committed line\n"
            with patch.object(runner, "_run_checked", return_value=CompletedProcess([], 0, stdout=original)) as git:
                row = runner._read_tool_row(Client(), definition, policy, fixture, {producer: search})
            self.assertEqual(git.call_args.args[0], ["git", "show", f"{fixture['commit']}:{fixture['file']}"])
            return row
        return runner._read_tool_row(Client(), definition, policy, fixture, {producer: search})

    def test_call_chain_requires_real_endpoints_and_the_direct_call_edge(self):
        args = {"from_node_id": "symbol:caller", "to_node_id": "symbol:callee", "format": "json"}
        for edge_kinds, verdict in ((["calls"], "PASS"), ([], "FAIL")):
            with self.subTest(edge_kinds=edge_kinds):
                row = self.read("tracedecay_call_chain", {"symbol": "sweep_anchor"}, args,
                                {"node_ids": ["symbol:caller", "symbol:callee"], "edge_kinds": edge_kinds})
                self.assertEqual(row["verdict"], verdict)

    def test_clone_reads_require_the_fixture_family(self):
        scope = {"project_id": "project:active", "repository_id": "repository:active"}
        base = {**scope, "match_classes": ["conservative_exact"], "work_limit": 100, "format": "json"}
        first, second = "symbol:clone-first", "symbol:clone-second"
        similar = {**base, "result_limit": 4,
                   "target": {"kind": "symbol_occurrence", "symbol_occurrence_id": first}}
        redundancy = {**base, "scope": {"kind": "repository"}, "include_generated_paths": False,
                      "family_limit": 4, "member_limit": 4}
        def family(*ids):
            return {"complete": True, "match_class": "conservative_exact",
                    "members": [{"symbol_occurrence_id": node_id} for node_id in ids]}
        cases = (
            ("tracedecay_similar", similar, {"source": {"symbol_occurrence_id": first}}, family(second)),
            ("tracedecay_redundancy", redundancy, {}, {"family": family(first, second)}),
        )
        for name, args, fields, entry in cases:
            for families, verdict in (([entry], "PASS"), ([], "FAIL")):
                with self.subTest(name=name, verdict=verdict):
                    row = self.read(name, dict(scope), args,
                                    {**fields, "coverage": {"status": "complete"}, "families": families})
                    self.assertEqual(row["verdict"], verdict)

    def test_source_lines_requires_the_committed_excerpt(self):
        revision = "a" * 40
        args = {"revision": revision, "file": "src/lib.rs", "start_line": 1, "end_line": 2, "format": "json"}
        fixture = {"commit": revision, "file": "src/lib.rs", "root": "/fixture"}
        payload = {k: v for k, v in args.items() if k != "format"}
        for body, verdict in (("first committed line\nsecond committed line\n", "PASS"), ("uncommitted content", "FAIL")):
            with self.subTest(verdict=verdict):
                row = self.read("tracedecay_source_lines", fixture, args, {**payload, "body": body})
                self.assertEqual(row["verdict"], verdict)


class ArgumentTests(unittest.TestCase):
    def test_reads_phase_accepts_one_targeted_read(self) -> None:
        runner = load_runner()
        with tempfile.TemporaryDirectory() as raw_out:
            args = runner.parse_args(
                [
                    "--bin",
                    sys.executable,
                    "--out",
                    raw_out,
                    "--phase",
                    "reads",
                    "--read",
                    "tracedecay_context_scout_status",
                ]
            )

        self.assertEqual(args.read, "tracedecay_context_scout_status")
        self.assertIsNone(args.effect)

    def test_context_scout_reads_request_machine_readable_results(self) -> None:
        runner = load_runner()
        fixture = {"context_scout_address": {"project_id": [1] * 16}}

        for name in (
            "tracedecay_context_scout_status",
            "tracedecay_context_scout_recent",
            "tracedecay_context_scout_explain",
            "tracedecay_context_scout_capability",
            "tracedecay_context_scout_budget",
        ):
            arguments = runner.materialize_tool_arguments({"name": name}, fixture)
            self.assertEqual(arguments["format"], "json")

    def test_context_scout_primes_from_the_opencode_saved_edit_callback(self) -> None:
        runner = load_runner()
        source = Path("/fixture/src/lib.rs")
        fixture = {"binary": "/bin/tracedecay", "root": "/fixture"}
        address = {"project_id": [3] * 16}
        work = {"generation": 7}

        def run_hook(command, cwd, stage, *, timeout_s, input_text):
            self.assertEqual(command, ["/bin/tracedecay", "hook-opencode-tool-after"])
            self.assertEqual(cwd, source.parent.parent)
            event = json.loads(input_text)
            self.assertEqual(event["tool"], "edit")
            self.assertEqual(event["status"], "completed")
            self.assertEqual(event["input"]["path"], str(source))
            self.assertTrue(event["sessionID"])
            self.assertTrue(event["id"])
            return runner.subprocess.CompletedProcess(
                command, 0, stdout=(
                    "TraceDecay Context Scout address for authorized operations: "
                    + json.dumps(address)
                )
            )

        def read_recent(client, name, arguments, deadline_ms):
            self.assertEqual(name, "tracedecay_context_scout_recent")
            self.assertEqual(arguments["address"], address)
            return {"pending": [{"delivery_window": "next_boundary", "work": work}]}

        with (
            patch.object(runner, "_publish_context_scout_diagnostic"),
            patch.object(runner, "_run_checked", side_effect=run_hook),
            patch.object(runner, "_producer_call", side_effect=read_recent),
            patch.object(runner.time, "sleep", side_effect=AssertionError("unexpected replay")),
        ):
            runner._prime_context_scout_diagnostic(None, fixture, lambda _: 2_000, "revision", source, None)

        self.assertEqual(fixture["context_scout_address"], address)
        self.assertEqual(fixture["context_scout_work"], work)

    def test_context_scout_pending_requires_the_exact_claim_window(self) -> None:
        runner = load_runner()
        response = {
            "result": {
                "content": [
                    {
                        "type": "text",
                        "text": json.dumps(
                            {
                                "pending": [
                                    {"delivery_window": "next_boundary", "work": {"generation": 1}},
                                    {"delivery_window": "idle_window", "work": {"generation": 2}},
                                ]
                            }
                        ),
                    }
                ]
            }
        }

        pending = runner._context_scout_pending(response, "idle_window")

        self.assertEqual(pending["work"]["generation"], 2)
        self.assertIsNone(runner._context_scout_pending(response, "on_request"))

    def test_context_scout_recent_rejects_internal_wire_shape(self) -> None:
        runner = load_runner()
        work = {"generation": 1}
        response = {"pending": [{"work": work, "envelope": {"envelope_id": "hidden"}}]}

        with self.assertRaisesRegex(runner.SweepError, "declared flat suggestion"):
            runner.validate_context_scout_read_response(
                "tracedecay_context_scout_recent", response, {"context_scout_work": work}
            )

    def test_context_scout_refuses_configuration_drift_before_the_hook(self) -> None:
        runner = load_runner()
        setting = {
            "revision_id": "new",
            "effective_value": {"kind": "context_scout_settings", "value": {
                "state": "active", "mode": "deterministic", "model_path": None,
            }},
        }
        with (
            patch.object(runner, "scout_configuration", return_value=setting),
            patch.object(runner, "_prime_context_scout_diagnostic") as hook,
        ):
            with self.assertRaisesRegex(runner.SweepError, "prepared deterministic configuration"):
                runner.prime_context_scout(None, {"prepared_scout_revision": "old"}, lambda _: 2_000, None)
            hook.assert_not_called()

    def test_scout_claim_refuses_empty_and_replaced_work_without_retrying(self) -> None:
        runner = load_runner()
        fixture = {
            "context_scout_address": {"project_id": [3] * 16},
            "context_scout_work": {"generation": 7},
            "context_scout_envelope": [4] * 16,
            "context_scout_pin": [5] * 32,
        }
        suggestion = {
            "work": fixture["context_scout_work"], "envelope_id": fixture["context_scout_envelope"],
            "configuration_revision": fixture["context_scout_pin"], "delivery_window": "idle_window",
        }
        claim = {"work": suggestion["work"], "envelope_id": suggestion["envelope_id"], "lease_id": [2] * 16}
        for payload, error in (
            ({"outcome": "empty"}, "outcome='empty' for generation=7"),
            ({"outcome": "claimed", "claim": {**claim, "work": {"generation": 8}},
              "suggestion": suggestion}, "did not match"),
            ({"outcome": "claimed", "claim": claim,
              "suggestion": {**suggestion, "configuration_revision": [6] * 32}}, "did not match"),
        ):
            calls = []

            def call(tool, _arguments, _deadline_ms):
                calls.append(tool)
                return {"outcome": {"outcome": "effect", "value": {"payload": payload}}}

            with self.subTest(error=error), self.assertRaisesRegex(runner.JourneyError, error):
                runner.prepare_journey("tracedecay_context_scout_feedback", object(), fixture, lambda _: 1_000, call)
            self.assertEqual(calls, ["tracedecay_context_scout_claim"])

    def test_context_scout_delivery_uses_the_public_payload_receipt(self) -> None:
        runner = load_runner()
        receipt_id = [1] * 16
        fixture = {
            "context_scout_address": {"project_id": [3] * 16},
            "context_scout_work": {"generation": 7},
            "context_scout_envelope": [4] * 16,
            "context_scout_pin": [5] * 32,
        }

        def response(payload):
            return {
                "result": {
                    "content": [{"type": "text", "text": json.dumps(payload)}]
                }
            }

        def call(tool, _arguments, _deadline_ms):
            self.assertEqual(tool, "tracedecay_context_scout_claim")
            identity = {"work": fixture["context_scout_work"], "envelope_id": fixture["context_scout_envelope"]}
            return response({"outcome": {"outcome": "effect", "value": {"payload": {
                "outcome": "claimed",
                "claim": {**identity, "lease_id": [2] * 16},
                "suggestion": {**identity, "configuration_revision": fixture["context_scout_pin"],
                               "delivery_window": "idle_window"},
            }}}})

        prepared = runner.prepare_journey(
            "tracedecay_context_scout_delivery", object(), fixture, lambda _tool: 1_000, call,
        )
        wire_response = response({
            "outcome": {
                "outcome": "effect",
                "value": {
                    "payload": {
                        "outcome": "stored",
                        "receipt": {"receipt_id": receipt_id},
                    },
                    "receipt": {"outcome": "completed"},
                },
            }
        })

        self.assertEqual(
            prepared.cleanup(wire_response),
            "real claim lease produced a daemon delivery receipt",
        )


class ProblemCodeTests(unittest.TestCase):
    def test_plain_resource_unavailability_is_not_success(self) -> None:
        runner = load_runner()
        for text, expected_verdict, expected_code in [
            (
                "status: unavailable\nreason: authority_unavailable",
                "FAIL",
                "authority_unavailable",
            ),
            ("status: unavailable", "FAIL", "tool_sweep.problem_code_missing"),
            ("Project: /isolated/project\nGraph statistics: unavailable", "PASS", None),
        ]:
            with self.subTest(text=text):
                response = {"result": {"contents": [{
                    "uri": "tracedecay://files",
                    "mimeType": "text/plain",
                    "text": text,
                }]}}
                row = runner.response_row(
                    "resource", "tracedecay://files", response, 17, 30_000
                )
                self.assertEqual(row["verdict"], expected_verdict)
                self.assertEqual(row["problem_code"], expected_code)
                self.assertEqual(row["elapsed_ms"], 17)

    def test_problem_code_is_a_first_class_field_for_success_framed_unavailable(self) -> None:
        """A rendered unavailable result must not become an apparently clean response."""
        runner = load_runner()
        response = {
            "result": {
                "content": [
                    {
                        "type": "text",
                        "text": '{"problem":{"kind":"unavailable","code":"resource.authority_unavailable"}}',
                    }
                ]
            }
        }

        row = runner.response_row("resource", "tracedecay://health", response, 17, 30_000)

        self.assertEqual(row["verdict"], "FAIL")
        self.assertEqual(row["problem_code"], "resource.authority_unavailable")
        self.assertEqual(row["deadline_ms"], 30_000)

    def test_journey_call_retries_the_products_transient_stale_graph_response(self) -> None:
        runner = load_runner()
        stale = {
            "result": {
                "_meta": {"duration_us": 5},
                "isError": True,
                "content": [{
                    "type": "text",
                    "text": '{"failed":true,"message":"project route error (code-graph-stale): retry after the rebuild completes"}',
                }],
            }
        }
        claim_stale = {
            "result": {
                "_meta": {"duration_us": 6},
                "isError": True,
                "content": [{
                    "type": "text",
                    "text": '{"problem":{"kind":"unavailable","code":"application.symbol-graph.claim-generation-stale"}}',
                }],
            }
        }
        settled = {
            "result": {
                "_meta": {"duration_us": 7},
                "content": [{"type": "text", "text": '{"success":true}'}],
            }
        }

        class Client:
            def __init__(self):
                self.responses = [stale, claim_stale, settled]

            def call_tool(self, _tool, _arguments, _deadline_ms):
                return self.responses.pop(0), 1

        response = runner._journey_call(Client(), "tracedecay_replace_symbol", {}, 1_000)

        self.assertIs(response, settled)

    def test_prompt_denial_retains_its_typed_problem_code(self) -> None:
        """A prompt failure must keep policy diagnosis in the aggregate artifact."""
        runner = load_runner()
        response = {
            "error": {
                "data": {
                    "problem": {"kind": "denied", "code": "policy.prompt_denied"},
                }
            }
        }

        row = runner.response_row("prompt", "triage", response, 3, 30_000)

        self.assertEqual(row["verdict"], "FAIL")
        self.assertEqual(row["problem_code"], "policy.prompt_denied")

    def test_declared_unavailable_does_not_accept_a_different_typed_failure(self) -> None:
        """An unavailable contract cannot be green merely because a denial has a code."""
        runner = load_runner()

        class Client:
            def call_tool(self, _name: str, _arguments: dict[str, object], _deadline_ms: int):
                return {"error": {"data": {"problem": {"kind": "denied", "code": "policy.denied"}}}}, 4

        row = runner._unavailable_tool_row(
            Client(), runner.ToolPolicy("tracedecay_unavailable", "unavailable", "read", 1_000)
        )

        self.assertEqual(row["verdict"], "FAIL")
        self.assertEqual(row["problem_code"], "policy.denied")

    def test_success_framed_markdown_not_found_is_not_coverage(self) -> None:
        """A human-friendly not-found message cannot masquerade as a completed journey."""
        runner = load_runner()

        row = runner.response_row(
            "tool",
            "tracedecay_node",
            {"result": {"content": [{"type": "text", "text": "## Node\n\nNode not found: fixture-node"}]}},
            2,
            30_000,
        )

        self.assertEqual(row["verdict"], "FAIL")
        self.assertEqual(row["problem_code"], "tool_sweep.success_framed_not_found")

    def test_markdown_fact_identity_is_consumable_by_rollback(self) -> None:
        """The default Markdown renderer remains a valid producer for fact removal."""
        runner = load_runner()
        content = "catalog sweep temporary isolated fact"

        fact_id = runner.fact_id_with_content(
            {"result": {"content": [{"type": "text", "text": f"## Fact Store\n\n### Fact\n- #42 tool trust 0.500: {content}\n"}]}},
            content,
        )

        self.assertEqual(fact_id, 42)

    def test_nested_string_fact_identity_is_consumable_by_rollback(self) -> None:
        """The retained fact contract nests an opaque string id inside fact envelopes."""
        runner = load_runner()
        content = "catalog sweep temporary isolated fact"
        response = {
            "result": {
                "content": [{
                    "type": "text",
                    "text": json.dumps({
                        "outcome": {
                            "outcome": "effect",
                            "value": {
                                "payload": {
                                    "result": {
                                        "fact": {
                                            "fact": {
                                                "fact_id": "fact.v1.fixture",
                                                "content": content,
                                            }
                                        }
                                    }
                                }
                            },
                        }
                    }),
                }]
            }
        }

        self.assertEqual(runner.fact_id_with_content(response, content), "fact.v1.fixture")

    def test_indented_markdown_node_identity_is_consumable(self) -> None:
        """Nested Markdown fields from a live qualified-name producer retain their identity."""
        runner = load_runner()

        node_id = runner.first_value(
            {"result": {"content": [{"type": "text", "text": "  **node_id:** `function:fixture`\n"}]}},
            {"node_id"},
        )

        self.assertEqual(node_id, "function:fixture")

    def test_truncated_markdown_preview_exposes_its_retrieval_handle(self) -> None:
        """A source preview may defer its full expected state to tracedecay_retrieve."""
        runner = load_runner()

        handle = runner.response_handle(
            {"result": {"content": [{"type": "text", "text": "# Truncated Response\n\nRetrieve it with handle `rh_fixture`."}]}}
        )

        self.assertEqual(handle, "rh_fixture")

    def test_effect_unknown_markdown_exposes_reconciliation_identity(self) -> None:
        """Reconciliation consumes the daemon's original effect receipt, not a guessed journal."""
        runner = load_runner()

        identity = runner._reconciliation_identity(
            {"result": {"content": [{"type": "text", "text": "\n".join((
                "**effect_unknown:** true",
                "**effect_id:** `effect.source-edit.fixture`",
                "**idempotency_key:** fixture-key",
                "**input_digest:** sha256:" + "a" * 64,
            ))}]}}
        )

        self.assertEqual(
            identity,
            ("effect.source-edit.fixture", "sha256:" + "a" * 64, "fixture-key"),
        )

class ExpectedHermeticDenialTests(unittest.TestCase):
    @staticmethod
    def policy(runner, name):
        return runner.ToolPolicy(name=name, availability="available", effect="read", deadline_ms=1_000)

    @staticmethod
    def client(text):
        class Client:
            def call_tool(self, _name, _arguments, _deadline_ms):
                return {"result": {"isError": True, "content": [{"type": "text", "text": text}]}}, 3

        return Client()

    @staticmethod
    def definition(name):
        return {"name": name, "inputSchema": {"type": "object", "properties": {}, "required": []}}

    def test_exact_expected_denial_is_the_passing_hermetic_verdict(self) -> None:
        """A declared non-producible surface passes only on its exact typed denial."""
        runner = load_runner()
        name = "tracedecay_test_results"
        self.assertIn(name, runner.EXPECTED_HERMETIC_DENIALS)
        kind = code = "not_found_or_not_authorized"

        row = runner._read_tool_row(
            self.client(f'{{"problem":{{"kind":"{kind}","code":"{code}"}}}}'),
            self.definition(name),
            self.policy(runner, name),
            fixture={},
        )

        self.assertEqual(row["verdict"], "PASS")
        self.assertTrue(row["expected_denial"])
        self.assertEqual(row["problem_code"], code)

    def test_automation_artifact_denial_requires_the_exact_missing_artifact(self) -> None:
        runner = load_runner()
        name = "tracedecay_automation_run_artifact_view"
        fixture = {"automation_run_id": "automation.run.fixture"}

        for message, verdict in (
            ("automation run artifact not found: automation.run.fixture/codex_handoff", "PASS"),
            ("automation run not found: automation.run.fixture", "FAIL"),
            ("invalid artifact arguments", "FAIL"),
        ):
            with self.subTest(message=message):
                client = self.client(json.dumps({"problem": {
                    "kind": "invalid_request",
                    "code": "application.surface.invalid_request",
                    "message": message,
                }}))
                row = runner._read_tool_row(
                    client, self.definition(name), self.policy(runner, name), fixture,
                )
                self.assertEqual(row["verdict"], verdict)
                self.assertEqual(row.get("expected_denial", False), verdict == "PASS")

    def test_a_different_typed_problem_stays_a_failure(self) -> None:
        """The expected-denial verdict is exact; it is not a blanket allowlist."""
        runner = load_runner()
        name = "tracedecay_test_results"

        row = runner._read_tool_row(
            self.client('{"problem":{"kind":"unavailable","code":"store.offline"}}'),
            self.definition(name),
            self.policy(runner, name),
            fixture={},
        )

        self.assertEqual(row["verdict"], "FAIL")
        self.assertEqual(row["problem_code"], "store.offline")

    def test_hermetic_success_supersedes_a_stale_denial_entry(self) -> None:
        """A tool that gains a hermetic success path fails until its entry is removed."""
        runner = load_runner()
        name = "tracedecay_test_results"

        class Client:
            def call_tool(self, _name, _arguments, _deadline_ms):
                return {"result": {"content": [{"type": "text", "text": '{"results":[]}'}]}}, 3

        row = runner._read_tool_row(
            Client(), self.definition(name), self.policy(runner, name), fixture={}
        )

        self.assertEqual(row["verdict"], "FAIL")
        self.assertEqual(row["problem_code"], "tool_sweep.expected_denial_superseded")

    def test_mutation_denial_with_a_different_problem_stays_a_failure(self) -> None:
        runner = load_runner()
        name = "tracedecay_context_scout_pause"
        policy = runner.ToolPolicy(
            name=name, availability="available", effect="administrative", deadline_ms=1_000
        )

        row = runner.execute_effect(
            self.client('{"problem":{"kind":"conflict","code":"revision_mismatch"}}'),
            self.definition(name),
            policy,
            fixture={},
            policies={},
        )

        self.assertEqual(row["verdict"], "FAIL")
        self.assertNotIn("rollback", row)

    def test_session_outcome_error_framing_is_a_typed_problem(self) -> None:
        """The session-tool `outcome`/`error.code` framing is consumable as a typed problem."""
        runner = load_runner()
        response = {
            "result": {
                "isError": True,
                "content": [{
                    "type": "text",
                    "text": (
                        '{"outcome":"unavailable","error":{"code":"refresh_service_unavailable",'
                        '"message":"no session-temporal refresh authority"}}'
                    ),
                }],
            }
        }

        kind, code = runner.response_problem_code(response)

        self.assertEqual(kind, "unavailable")
        self.assertEqual(code, "refresh_service_unavailable")

    def test_git_preview_consumes_only_minted_hunk_preview_input(self) -> None:
        """The stage preview rides the git_hunks producer instead of invented state."""
        runner = load_runner()

        arguments = runner.git_preview_arguments(
            {
                "preview_input_id": "preview.fixture",
                "selected_hunk_digests": '["sha256:' + "a" * 64 + '"]',
            }
        )
        self.assertEqual(arguments["operation"], "stage_hunks")
        self.assertEqual(arguments["preview_input_id"], "preview.fixture")
        with self.assertRaises(runner.SweepError):
            runner.git_preview_arguments({})

    def test_code_navigation_consumes_the_code_query_node_identity(self) -> None:
        """Code navigation must consume the symbol-search producer's identity, not the graph node."""
        runner = load_runner()
        definition = {
            "name": "tracedecay_code_declaration",
            "inputSchema": {
                "type": "object",
                "properties": {"node_id": {"type": "string"}},
                "required": ["node_id"],
            },
        }

        arguments = runner.materialize_tool_arguments(
            definition,
            {
                "node_id": "function:graph",
                "code_navigation_node_ids": {
                    "tracedecay_code_declaration": "sym:code",
                },
            },
        )
        self.assertEqual(arguments, {"node_id": "sym:code", "format": "json"})
        with self.assertRaises(runner.SweepError):
            runner.materialize_tool_arguments(definition, {"node_id": "function:graph"})

    def test_each_navigation_consumer_uses_its_matching_search_result(self) -> None:
        runner = load_runner()
        identities = {
            name: f"symbol:{index}"
            for index, name in enumerate(runner.CODE_NAVIGATION_NODE_NAMES, 1)
        }
        for name, node_id in identities.items():
            arguments = runner.materialize_tool_arguments(
                {
                    "name": name,
                    "inputSchema": {
                        "type": "object",
                        "properties": {"node_id": {"type": "string"}},
                        "required": ["node_id"],
                    },
                },
                {"code_navigation_node_ids": identities},
            )
            self.assertEqual(arguments, {"node_id": node_id, "format": "json"}, name)

    def test_type_hierarchy_uses_the_searched_type_identity(self) -> None:
        runner = load_runner()

        arguments = runner.materialize_tool_arguments(
            {
                "name": "tracedecay_type_hierarchy",
                "inputSchema": {
                    "type": "object",
                    "properties": {"node_id": {"type": "string"}},
                    "required": ["node_id"],
                },
            },
            {
                "node_id": "symbol:function",
                "code_navigation_node_ids": {
                    "tracedecay_type_hierarchy": "symbol:type",
                },
            },
        )

        self.assertEqual(arguments, {"node_id": "symbol:type", "format": "json"})

    def test_graph_file_consumers_use_the_seeded_source_file(self) -> None:
        runner = load_runner()
        schema = {
            "type": "object",
            "properties": {"files": {"type": "array", "items": {"type": "string"}}},
            "required": ["files"],
        }
        for name in ("tracedecay_affected", "tracedecay_diff_context"):
            arguments = runner.materialize_tool_arguments(
                {"name": name, "inputSchema": schema}, {"file": "src/lib.rs"}
            )
            self.assertEqual(arguments, {"files": ["src/lib.rs"], "format": "json"})

    def test_configuration_consumers_use_the_current_read_revision(self) -> None:
        runner = load_runner()
        fixture = {
            "configuration_key": "git.review_policy.v1",
            "configuration_revision": "configuration.fixture.v1",
            "configuration_git_review_policy": {
                "allowed": ["no_review", "independent_review", "standard_pull_requests"],
                "github_stacked_prs": "disabled",
            },
            "configuration_rollback_target_revision": "configuration.fixture.previous",
        }
        placeholder = {"type": "object", "properties": {}, "required": []}

        get = runner.materialize_tool_arguments(
            {"name": "tracedecay_configuration_get", "inputSchema": placeholder}, fixture
        )
        protected = runner.materialize_tool_arguments(
            {"name": "tracedecay_configuration_protected_preview", "inputSchema": placeholder},
            fixture,
        )
        rollback = runner.materialize_tool_arguments(
            {"name": "tracedecay_configuration_rollback_preview", "inputSchema": placeholder},
            fixture,
        )

        self.assertEqual(get["key"], "git.review_policy.v1")
        self.assertEqual(protected["expected_revision"], "configuration.fixture.v1")
        self.assertEqual(
            protected["change"],
            {
                "kind": "replace_git_review_policy",
                "value": {
                    "allowed": ["no_review", "independent_review"],
                    "github_stacked_prs": "disabled",
                },
            },
        )
        self.assertEqual(
            rollback["target_revision_id"], "configuration.fixture.previous"
        )

    def test_automation_consumers_require_the_settled_run_id(self) -> None:
        runner = load_runner()
        fixture = {"automation_run_id": "automation.run.fixture"}
        for name, kind in (
            ("tracedecay_automation_run_view", {}),
            ("tracedecay_automation_run_artifact_view", {"kind": "codex_handoff"}),
        ):
            with self.subTest(name=name):
                with self.assertRaises(runner.SweepError):
                    runner.materialize_tool_arguments({"name": name}, {})
                self.assertEqual(
                    runner.materialize_tool_arguments({"name": name}, fixture),
                    {"run_id": fixture["automation_run_id"], "format": "json", **kind},
                )

    def test_lcm_reads_consume_the_captured_session_identity(self) -> None:
        """Neither LCM read may describe or expand an invented provider."""
        runner = load_runner()
        fixture = {"session_id": "session.fixture", "lcm_message_id": "message.fixture"}
        for name, target in (
            ("tracedecay_lcm_describe", {"kind": "session"}),
            (
                "tracedecay_lcm_expand",
                {"kind": "canonical_occurrence", "message_id": "message.fixture"},
            ),
        ):
            with self.subTest(name):
                arguments = runner.materialize_tool_arguments(
                    {
                        "name": name,
                        "inputSchema": {
                            "type": "object",
                            "properties": {"provider": {"type": "string"}},
                            "required": ["provider"],
                        },
                    },
                    fixture,
                )
                self.assertEqual(
                    arguments,
                    {
                        "provider": "codex",
                        "session_id": "session.fixture",
                        "target": target,
                        "format": "json",
                    },
                )

    def test_session_refresh_status_consumes_the_begin_producer_handle(self) -> None:
        runner = load_runner()
        arguments = runner.materialize_tool_arguments(
            {
                "name": "tracedecay_session_refresh_status",
                "inputSchema": {"type": "object", "properties": {}, "required": []},
            },
            {
                "session_id": "session.fixture",
                "session_refresh_handle": "srh_fixture",
            },
        )
        self.assertEqual(arguments["handle"], "srh_fixture")
        self.assertEqual(arguments["scope"], {"kind": "profile"})
        self.assertEqual(arguments["session"], {"id": "session.fixture"})


class NegotiatedSurfaceTests(unittest.TestCase):
    def test_resources_and_prompts_are_exercised_from_live_discovery(self) -> None:
        """A resource/prompt added to negotiation cannot be silently tool-only coverage."""
        runner = load_runner()

        class Client:
            def __init__(self) -> None:
                self.calls: list[tuple[str, object]] = []

            def read_resource(self, uri: str, deadline_ms: int):
                self.calls.append(("resource", (uri, deadline_ms)))
                return {"result": {"contents": [{"uri": uri, "text": "ready"}]}}, 9

            def get_prompt(self, name: str, arguments: dict[str, str], deadline_ms: int):
                self.calls.append(("prompt", (name, arguments, deadline_ms)))
                return {"result": {"messages": []}}, 11

        client = Client()
        rows = runner.exercise_discovered_surfaces(
            client,
            resources=[{"uri": "tracedecay://health"}],
            prompts=[{"name": "triage", "arguments": [{"name": "question", "required": True}]}],
            fixture={"question": "inspect sweep anchor"},
            deadline_ms=30_000,
        )

        self.assertEqual([row["kind"] for row in rows], ["resource", "prompt"])
        self.assertTrue(all(row["verdict"] == "PASS" for row in rows))
        self.assertEqual(
            client.calls,
            [
                ("resource", ("tracedecay://health", 30_000)),
                ("prompt", ("triage", {"question": "inspect sweep anchor"}, 30_000)),
            ],
        )


class DispatchMetadataTests(unittest.TestCase):
    @staticmethod
    def definition(*, availability=None, terminal_states=None):
        return {
            "name": "tracedecay_fixture_read",
            "annotations": {"readOnlyHint": True},
            "_meta": {
                "tracedecay/dispatch": {
                    "version": 1,
                    "fingerprint": "sha256:fixture",
                    "availability": availability or {"state": "available"},
                    "effect": "read",
                    "read_only": True,
                    "deadline": {"maximum_millis": 1_000},
                    "idempotency": "not_provided",
                    "inverse": {"mode": "not_applicable"},
                    "cancellation": {"mode": "cooperative", "points": ["during_read"]},
                    "terminal_states": terminal_states
                    or [
                        "completed",
                        "cancelled",
                        "deadline_exceeded",
                        "denied",
                        "failed",
                        "unavailable",
                    ],
                }
            },
        }

    def test_policy_rejects_cancellation_terminal_drift(self) -> None:
        runner = load_runner()
        definition = self.definition(
            terminal_states=[
                "completed",
                "deadline_exceeded",
                "denied",
                "failed",
                "unavailable",
            ]
        )

        with self.assertRaises(runner.SweepError):
            runner.tool_policy(definition)

    def test_owner_side_effects_remain_isolated_mutation_targets(self) -> None:
        import test_orchestrator
        runner = load_runner()
        orchestrator = test_orchestrator.load_orchestrator()
        for effect in (
            "spawns_process", "binds_server", "schedules_work",
            "maintains_owner_state", "maintains_profile_state", "records_host_evidence",
        ):
            with self.subTest(effect=effect):
                definition = self.definition()
                definition["name"] = f"tracedecay_fixture_{effect}"
                definition["annotations"]["readOnlyHint"] = False
                definition["_meta"]["tracedecay/dispatch"].update({
                    "effect": effect,
                    "read_only": False,
                    "inverse": {"mode": "unavailable", "reason": "no_verified_inverse"},
                })
                self.assertEqual(runner.tool_policy(definition).effect, effect)
                self.assertEqual(
                    orchestrator.effect_targets({"tools": [definition]}),
                    [definition["name"]],
                )
                definition["annotations"]["readOnlyHint"] = True
                with self.assertRaises(runner.SweepError):
                    runner.tool_policy(definition)

    def test_policy_rejects_retired_and_unknown_effect_classes(self) -> None:
        runner = load_runner()
        for effect in ("git_index_commit", "unknown_effect"):
            with self.subTest(effect=effect):
                definition = self.definition()
                definition["_meta"]["tracedecay/dispatch"]["effect"] = effect
                with self.assertRaises(runner.SweepError):
                    runner.tool_policy(definition)

class DeadlineTests(unittest.TestCase):
    def test_post_deadline_settlement_cannot_become_a_passing_response(self) -> None:
        runner = load_runner()
        client = object.__new__(runner.McpClient)
        waits = iter([None, {"result": {"content": []}}])
        sent = []
        client._new_id = lambda: 1
        client._send = sent.append
        client._wait = lambda _request_id, _deadline_ms: next(waits)

        with self.assertRaises(runner.CallDeadlineExceeded) as raised:
            client.request("tools/call", {"name": "tracedecay_grep"}, 10, cancel_on_timeout=True)

        self.assertTrue(raised.exception.cancellation_settled)
        self.assertEqual(sent[-1]["method"], "notifications/cancelled")
        row = runner._call_failure_row("tool", "tracedecay_grep", 10, raised.exception)
        self.assertEqual(row["problem_code"], "tool_sweep.call_deadline_exceeded")


class MutationJourneyTests(unittest.TestCase):
    def test_unrecognised_negotiated_mutation_is_a_failure_not_a_skip(self) -> None:
        """A new mutable catalog entry needs a real rollback recipe before it can pass."""
        runner = load_runner()
        policy = runner.ToolPolicy(
            name="tracedecay_new_mutation", availability="available", effect="administrative", deadline_ms=2_000
        )

        row = runner.missing_effect_journey_row(policy)

        self.assertEqual(row["verdict"], "FAIL")
        self.assertEqual(row["problem_code"], "tool_sweep.effect_journey_unavailable")

    def test_a_cataloged_journey_reports_its_priming_failure_not_a_missing_recipe(self) -> None:
        """A cataloged Scout journey exists; when its fixture never mints, say exactly that."""
        runner = load_runner()
        policy = runner.ToolPolicy(
            name="tracedecay_context_scout_claim", availability="available", effect="administrative", deadline_ms=2_000
        )

        row = runner.missing_effect_journey_row(
            policy,
            {"context_scout": {"type": "SweepError", "message": "scout address producer timed out"}},
        )

        self.assertEqual(row["verdict"], "FAIL")
        self.assertEqual(row["problem_code"], "tool_sweep.effect_journey_fixture_unavailable")
        self.assertIn("scout address producer timed out", row["note"])
        # Another group's failure says nothing about this journey's fixture.
        unrelated = runner.missing_effect_journey_row(
            policy, {"graph": {"type": "SweepError", "message": "code-graph-unavailable"}}
        )
        self.assertEqual(unrelated["problem_code"], "tool_sweep.effect_journey_unavailable")

    def test_git_apply_consumes_preview_and_verifies_its_inverse(self) -> None:
        runner = load_runner()
        calls = []

        def call(tool, arguments, _deadline_ms):
            calls.append((tool, dict(arguments)))
            if tool == "tracedecay_git_hunks":
                scope = arguments["scope"]
                if scope == "staged" and sum(
                    1 for called, _ in calls if called == "tracedecay_git_apply"
                ) >= 2:
                    return self.response('{"hunks":[]}')
                return self.response(
                    '{"preview_input_id":"preview.input.' + scope + '","hunks":'
                    '[{"digest":"sha256:' + scope + '","hunk":{}}]}'
                )
            if tool == "tracedecay_git_preview":
                operation = arguments["operation"]
                self.assertEqual(
                    arguments["preview_input_id"],
                    "preview.input.working_tree" if operation == "stage_hunks" else "preview.input.staged",
                )
                return self.response(
                    '{"outcome":"preview","preview_id":"preview.' + operation + '",'
                    '"preview_digest":"sha256:' + operation + '"}'
                )
            self.assertEqual(tool, "tracedecay_git_apply")
            inverse = arguments["preview_id"] == "preview.unstage_hunks"
            return self.response(
                '{"outcome":"effect","effect_id":"'
                + ("effect.inverse" if inverse else "effect.stage") + '"}'
            )

        prepared = runner.prepare_journey(
            "tracedecay_git_apply", object(), {}, lambda _tool: 1_000, call
        )
        self.assertEqual(prepared.arguments["preview_id"], "preview.stage_hunks")
        note = prepared.cleanup(
            self.response('{"outcome":"effect","effect_id":"effect.stage"}')
        )

        self.assertIn("inverse verified", note)
        self.assertEqual(
            [args["operation"] for tool, args in calls if tool == "tracedecay_git_preview"],
            ["stage_hunks", "unstage_hunks"],
        )

    def test_configuration_set_consumes_revision_and_restores_the_default(self) -> None:
        runner = load_runner()
        baseline = {"kind": "boolean", "value": False}
        changed = {"kind": "boolean", "value": True}
        state = {"revision": "configuration.r1", "value": baseline}
        calls = []

        def effect(receipt, base, result):
            return self.response(json.dumps({
                "outcome": "effect",
                "value": {"payload": {
                    "receipt_id": receipt,
                    "base_revision_id": base,
                    "result_revision_id": result,
                }},
            }))

        def setting():
            return self.response(json.dumps({"payload": {
                "key": "telemetry.timings.v1",
                "revision_id": state["revision"],
                "effective_value": state["value"],
            }}))

        def call(tool, arguments, _deadline_ms):
            calls.append((tool, dict(arguments)))
            if tool == "tracedecay_configuration_get":
                return setting()
            if tool == "tracedecay_configuration_set":
                if state["revision"] == "configuration.r1":
                    state.update(revision="configuration.r2", value=changed)
                return effect("receipt.set", "configuration.r1", "configuration.r2")
            self.assertEqual(tool, "tracedecay_configuration_unset")
            state.update(revision="configuration.r3", value=baseline)
            return effect("receipt.unset", "configuration.r2", "configuration.r3")

        prepared = runner.prepare_journey(
            "tracedecay_configuration_set",
            object(),
            {
                "configuration_scalar_key": "telemetry.timings.v1",
                "configuration_scalar_value": baseline,
                "project_id": "project.fixture",
            },
            lambda _tool: 1_000,
            call,
        )
        self.assertEqual(prepared.arguments["expected_revision"], "configuration.r1")
        self.assertEqual(prepared.arguments["value"], changed)
        note = prepared.cleanup(effect("receipt.set", "configuration.r1", "configuration.r2"))

        self.assertIn("inverse verified", note)
        self.assertEqual(state["value"], baseline)
        self.assertEqual(
            [tool for tool, _ in calls],
            [
                "tracedecay_configuration_get",
                "tracedecay_configuration_set",
                "tracedecay_configuration_get",
                "tracedecay_configuration_unset",
                "tracedecay_configuration_get",
            ],
        )

    def test_protected_configuration_apply_rolls_back_through_its_plan(self) -> None:
        runner = load_runner()
        policy = {
            "allowed": ["no_review", "independent_review", "standard_pull_requests"],
            "github_stacked_prs": "disabled",
        }
        changed = {
            "allowed": ["no_review", "independent_review"],
            "github_stacked_prs": "disabled",
        }
        state = {"revision": "configuration.r1", "policy": policy}

        def setting():
            return self.response(json.dumps({"payload": {
                "key": "git.review_policy.v1",
                "revision_id": state["revision"],
                "effective_value": {"kind": "git_review_policy", "value": state["policy"]},
            }}))

        def plan(plan_id, base):
            return self.response(json.dumps({
                "plan_id": plan_id,
                "base_revision_id": base,
                "operation_digest": "sha256:" + "4" * 64,
            }))

        def effect(receipt, base, result):
            return self.response(json.dumps({
                "outcome": "effect",
                "value": {"payload": {
                    "receipt_id": receipt,
                    "base_revision_id": base,
                    "result_revision_id": result,
                }},
            }))

        def call(tool, arguments, _deadline_ms):
            if tool == "tracedecay_configuration_get":
                return setting()
            if tool == "tracedecay_configuration_protected_preview":
                self.assertEqual(arguments["change"]["value"], changed)
                return plan("plan.protected", "configuration.r1")
            if tool == "tracedecay_configuration_protected_apply":
                return effect("receipt.protected", "configuration.r1", "configuration.r2")
            if tool == "tracedecay_configuration_rollback_preview":
                self.assertEqual(arguments["target_revision_id"], "configuration.r1")
                return plan("plan.rollback", "configuration.r2")
            self.assertEqual(tool, "tracedecay_configuration_rollback_apply")
            state.update(revision="configuration.r3", policy=policy)
            return effect("receipt.rollback", "configuration.r2", "configuration.r3")

        prepared = runner.prepare_journey(
            "tracedecay_configuration_protected_apply",
            object(),
            {"configuration_key": "git.review_policy.v1"},
            lambda _tool: 1_000,
            call,
        )
        self.assertEqual(prepared.arguments["plan_id"], "plan.protected")
        state.update(revision="configuration.r2", policy=changed)
        note = prepared.cleanup(
            effect("receipt.protected", "configuration.r1", "configuration.r2")
        )

        self.assertIn("rollback verified", note)
        self.assertEqual(state, {"revision": "configuration.r3", "policy": policy})

    @staticmethod
    def response(payload: str):
        return {"result": {"content": [{"type": "text", "text": payload}]}}


    def test_fact_reads_consume_one_seeded_connected_graph(self) -> None:
        runner = load_runner()
        fixture = {}
        produced = iter(("fact.v1.alpha", "fact.v1.related"))

        def call(tool, arguments, _deadline_ms):
            self.assertEqual(tool, "tracedecay_fact_store_add")
            fact_id = next(produced)
            return self.response(json.dumps({
                "fact": {"fact": {
                    "fact_id": fact_id,
                    "content": arguments["content"],
                    "entities": arguments["entities"],
                }},
            }))

        runner.prime_fact_read_lifecycle(fixture, call, lambda _tool: 1_000)

        self.assertEqual(
            fixture["fact_read_arguments"]["tracedecay_fact_store_get"]["fact_id"],
            "fact.v1.alpha",
        )
        response = self.response(json.dumps({"facts": [
            {"fact_id": "fact.v1.alpha", "content": fixture["fact_content"]},
            {
                "fact_id": "fact.v1.related",
                "content": fixture["fact_related_content"],
            },
        ]}))
        runner.validate_fact_read_response(
            "tracedecay_fact_store_related", response, fixture
        )
        with self.assertRaisesRegex(Exception, "shared entity"):
            runner.validate_fact_read_response(
                "tracedecay_fact_store_related",
                self.response(json.dumps({"facts": [{
                    "fact_id": "fact.v1.alpha",
                    "content": fixture["fact_content"],
                }]})),
                fixture,
            )

    @classmethod
    def refresh_response(cls, family: str, payload: dict[str, object]):
        return cls.response(json.dumps({
            "contract": {
                "schema_id": "schema.application.retained.session-refresh.result",
                "schema_revision": 1,
            },
            "request_id": "request.fixture",
            "scope": {"project_id": "profile.fixture"},
            "outcome": {"outcome": family, "value": {"payload": payload}},
        }))


    def test_fact_feedback_journey_requires_a_real_trust_change(self) -> None:
        """Helpful feedback must move the seeded fact's trust, then remove the fact."""
        runner = load_runner()
        state = {"trust_millionths": 500_000, "removed": False}

        def commit(disposition, event_id):
            return {
                "fact_id": "fact.v1.fixture",
                "disposition": disposition,
                "last_event_id": event_id,
                "committed_event_ids": [event_id],
            }

        def call(tool, arguments, _deadline_ms):
            if tool == "tracedecay_fact_store_add":
                self.assertEqual(arguments["source_label"], "catalog_sweep")
                self.assertNotIn("source", arguments)
                return self.response(
                    '{"result":{"fact":{"fact":{"fact_id":"fact.v1.fixture","content":"'
                    + arguments["content"] + '"}}}}'
                )
            if tool == "tracedecay_fact_store_get":
                if state["removed"]:
                    return self.response(json.dumps({
                        "fact": {"kind": "unavailable", "status": {
                            "fact_id": "fact.v1.fixture", "payload_access": "deleted",
                        }},
                    }))
                return self.response(
                    '{"fact":{"fact_id":"fact.v1.fixture","trust_score_millionths":'
                    + str(state["trust_millionths"]) + "}}"
                )
            if tool == "tracedecay_fact_store_remove":
                state["removed"] = True
                return self.response(json.dumps({
                    "outcome": "removed",
                    "commit": commit("committed", "fact-event.v1.remove"),
                }))
            if tool == "tracedecay_fact_feedback":
                return self.response(json.dumps({
                    "commit": commit("idempotent_replay", "fact-event.v1.feedback"),
                }))
            raise AssertionError(tool)

        prepared = runner.prepare_journey(
            "tracedecay_fact_feedback", object(), {}, lambda _tool: 1_000, call
        )
        self.assertEqual(prepared.arguments["fact_id"], "fact.v1.fixture")
        self.assertEqual(prepared.arguments["action"], "helpful")
        self.assertEqual(prepared.arguments["source_label"], "catalog_sweep")

        with self.assertRaises(Exception):
            prepared.cleanup(self.response('{"status":"recorded"}'))
        self.assertFalse(state["removed"])

        state["trust_millionths"] = 550_000
        note = prepared.cleanup(
            self.response(json.dumps({
                "outcome": "effect",
                "value": {"payload": {
                    "feedback": {
                        "fact_id": "fact.v1.fixture",
                        "action": "helpful",
                        "old_trust_millionths": 500_000,
                        "new_trust_millionths": 550_000,
                    },
                    "commit": commit("committed", "fact-event.v1.feedback"),
                }},
            }))
        )
        self.assertIn("trust", note)
        self.assertTrue(state["removed"])

    def test_fact_remove_journey_proves_tombstone_and_idempotent_replay(self) -> None:
        runner = load_runner()
        event_id = "fact-event.v1.remove"

        def removal(disposition):
            return self.response(json.dumps({
                "outcome": "removed",
                "commit": {
                    "fact_id": "fact.v1.remove",
                    "disposition": disposition,
                    "last_event_id": event_id,
                    "committed_event_ids": [event_id],
                },
            }))

        def call(tool, arguments, _deadline_ms):
            if tool == "tracedecay_fact_store_add":
                return self.response(json.dumps({"fact": {"fact": {
                    "fact_id": "fact.v1.remove",
                    "content": arguments["content"],
                }}}))
            if tool == "tracedecay_fact_store_get":
                return self.response(json.dumps({"fact": {
                    "kind": "unavailable",
                    "status": {
                        "fact_id": "fact.v1.remove",
                        "payload_access": "deleted",
                    },
                }}))
            if tool == "tracedecay_fact_store_list":
                return self.response('{"facts":[]}')
            self.assertEqual(tool, "tracedecay_fact_store_remove")
            return removal("idempotent_replay")

        prepared = runner.prepare_journey(
            "tracedecay_fact_store_remove", object(), {}, lambda _tool: 1_000, call
        )
        note = prepared.cleanup(removal("committed"))

        self.assertEqual(prepared.settlement, "irreversible_verified")
        self.assertIn("tombstone/default-absence/replay", note)

    def test_fact_supersede_journey_retires_default_but_preserves_exact_history(self) -> None:
        runner = load_runner()
        fact_ids = iter(("fact.v1.retired", "fact.v1.successor"))
        calls = []

        def call(tool, arguments, _deadline_ms):
            calls.append((tool, dict(arguments)))
            if tool == "tracedecay_fact_store_add":
                fact_id = next(fact_ids)
                return self.response(json.dumps({
                    "result": {"fact": {"fact": {
                        "fact_id": fact_id,
                        "content": arguments["content"],
                    }}},
                }))
            if tool == "tracedecay_fact_store_list":
                return self.response(json.dumps({"facts": [{
                    "fact_id": "fact.v1.successor",
                    "content": "catalog sweep fact after supersession",
                }]}))
            if tool == "tracedecay_fact_store_get":
                self.assertEqual(arguments["fact_id"], "fact.v1.retired")
                return self.response(json.dumps({"fact": {
                    "kind": "superseded",
                    "superseded_by": "fact.v1.successor",
                    "fact": {
                        "fact_id": "fact.v1.retired",
                        "content": "catalog sweep fact before supersession",
                    },
                }}))
            self.assertEqual(tool, "tracedecay_fact_store_supersede")
            return self.response(json.dumps({
                "outcome": "superseded",
                "superseded_by": "fact.v1.successor",
                "commit": {
                    "fact_id": "fact.v1.retired",
                    "disposition": "idempotent_replay",
                    "last_event_id": "fact-event.v1.retirement",
                    "committed_event_ids": ["fact-event.v1.retirement"],
                },
            }))

        prepared = runner.prepare_journey(
            "tracedecay_fact_store_supersede", object(), {}, lambda _tool: 1_000, call
        )
        self.assertEqual(prepared.arguments, {
            "fact_id": "fact.v1.retired",
            "superseded_by": "fact.v1.successor",
            "format": "json",
        })
        note = prepared.cleanup(self.response(json.dumps({
            "outcome": "superseded",
            "superseded_by": "fact.v1.successor",
            "commit": {
                "fact_id": "fact.v1.retired",
                "disposition": "committed",
                "last_event_id": "fact-event.v1.retirement",
                "committed_event_ids": ["fact-event.v1.retirement"],
            },
        })))

        self.assertIn("exact-get/replay", note)
        self.assertEqual(
            [tool for tool, _arguments in calls],
            [
                "tracedecay_fact_store_add",
                "tracedecay_fact_store_add",
                "tracedecay_fact_store_list",
                "tracedecay_fact_store_get",
                "tracedecay_fact_store_supersede",
            ],
        )

    def test_fact_curate_journey_consumes_its_durable_run(self) -> None:
        runner = load_runner()
        runs = [
            {"runs": [{"run_id": "automation.run.other", "status": "succeeded"}]},
            {"runs": [{
                "run_id": "automation.run.curator",
                "task": "memory_curator",
                "status": "succeeded",
            }]},
        ]

        def call(tool, arguments, _deadline_ms):
            if tool == "tracedecay_fact_store_add":
                return self.response(json.dumps({"fact": {"fact": {
                    "fact_id": "fact.v1.curator",
                    "content": arguments["content"],
                }}}))
            if tool == "tracedecay_automation_run_list":
                return self.response(json.dumps(runs.pop(0)))
            self.assertFalse(runs, "view must wait for the admitted run, not another terminal")
            self.assertEqual(tool, "tracedecay_automation_run_view")
            self.assertEqual(arguments["run_id"], "automation.run.curator")
            return self.response(json.dumps({
                "run_id": "automation.run.curator",
                "task": "memory_curator",
                "status": "succeeded",
            }))

        prepared = runner.prepare_journey(
            "tracedecay_fact_store_curate", object(), {}, lambda _tool: 1_000, call
        )
        note = prepared.cleanup(self.response(json.dumps({
            "run_id": "automation.run.curator",
            "task": "memory_curator",
        })))

        self.assertEqual(prepared.settlement, "isolated")
        self.assertIn("retained terminal succeeded", note)

    def test_fact_curate_journey_consumes_a_durable_failed_run(self) -> None:
        """An admitted backend denial remains a passing, inspectable failed terminal."""
        runner = load_runner()
        request_id = "request.mcp.curator-denied"

        def call(tool, arguments, _deadline_ms):
            if tool == "tracedecay_fact_store_add":
                return self.response(json.dumps({"fact": {"fact": {
                    "fact_id": "fact.v1.curator-denied",
                    "content": arguments["content"],
                }}}))
            if tool == "tracedecay_automation_run_list":
                return self.response(json.dumps({"runs": [{
                    "run_id": request_id,
                    "task": "memory_curator",
                    "status": "failed",
                }]}))
            self.assertEqual(tool, "tracedecay_automation_run_view")
            self.assertEqual(arguments["run_id"], request_id)
            return self.response(json.dumps({
                "run_id": request_id,
                "task": "memory_curator",
                "status": "failed",
            }))

        prepared = runner.prepare_journey(
            "tracedecay_fact_store_curate", object(), {}, lambda _tool: 1_000, call
        )
        denied = self.response(json.dumps({"problem": {
            "kind": "execution_failed",
            "code": "application.automation-run.execution-failed",
            "terminality": "admitted_terminal",
            "request_id": request_id,
        }}))
        denied["result"]["isError"] = True
        note = prepared.cleanup(denied)

        self.assertEqual(
            prepared.accepted_terminal_problem,
            ("execution_failed", "application.automation-run.execution-failed"),
        )
        self.assertIn("retained terminal failed", note)

    def test_memory_status_journey_counts_the_seeded_fact(self) -> None:
        """The repaired status must truthfully count the seeded fact before rollback."""
        runner = load_runner()

        def call(tool, arguments, _deadline_ms):
            if tool == "tracedecay_fact_store_add":
                return self.response(
                    '{"fact":{"fact_id":3,"content":"' + arguments["content"] + '"}}'
                )
            if tool == "tracedecay_fact_store_remove":
                return self.response(json.dumps({
                    "outcome": "removed",
                    "commit": {
                        "fact_id": 3,
                        "disposition": "committed",
                        "last_event_id": "fact-event.v1.remove",
                        "committed_event_ids": ["fact-event.v1.remove"],
                    },
                }))
            self.assertEqual(tool, "tracedecay_fact_store_get")
            return self.response(json.dumps({
                "fact": {"kind": "unavailable", "status": {
                    "fact_id": 3, "payload_access": "deleted",
                }},
            }))

        prepared = runner.prepare_journey(
            "tracedecay_memory_status", object(), {}, lambda _tool: 1_000, call
        )
        self.assertEqual(prepared.arguments, {"format": "json"})

        with self.assertRaises(Exception):
            prepared.cleanup(self.response('{"status":"ok","memory":{"fact_count":0}}'))
        note = prepared.cleanup(self.response('{"status":"ok","memory":{"fact_count":1}}'))
        self.assertIn("counted", note)

    def test_run_affected_tests_journey_proves_zero_coverage_retains_nothing(self) -> None:
        """A zero-coverage run requires the exact terminal absence response."""
        runner = load_runner()
        test = self

        class Client:
            payload = '{"problem":{"kind":"not_found_or_not_authorized","code":"not_found_or_not_authorized"}}'

            def call_tool(self, tool, arguments, _deadline_ms):
                test.assertEqual(tool, "tracedecay_test_results")
                test.assertEqual(arguments, {"format": "json"})
                response = test.response(self.payload)
                response["result"]["_meta"] = {"duration_us": 4}
                return response, 1

        client = Client()
        prepared = runner.prepare_journey(
            "tracedecay_run_affected_tests", client, {"file": "src/lib.rs"},
            lambda _tool: 1_000, None,
        )
        self.assertEqual(prepared.arguments["changed_paths"], ["src/lib.rs"])

        zero = '{"passed":0,"failed":0,"results":[],"note":"no tests cover the changed paths (1 file(s))"}'
        self.assertIn("no managed result retained", prepared.cleanup(self.response(zero)))

        for payload in (
            '{"results":[{"test":"phantom","passed":true}]}',
            '{"problem":{"kind":"unavailable","code":"application.retrieval.unavailable"}}',
        ):
            with self.subTest(payload=payload):
                client.payload = payload
                with self.assertRaises(runner.JourneyError):
                    prepared.cleanup(self.response(zero))

    def test_session_refresh_journey_requires_a_durable_terminal_receipt(self) -> None:
        """The refresh rollback is a receipt-backed durable cancel, verified terminal,
        bound to the daemon's mounted profile without exposing internal ids."""
        runner = load_runner()
        state = {"terminal": False}
        fixture = {"root": "/fixture/root", "session_id": "session.sweep"}

        def call(tool, arguments, _deadline_ms):
            self.assertEqual(arguments["scope"], {"kind": "profile"})
            self.assertEqual(arguments["session"], {"id": "session.sweep"})
            self.assertEqual(arguments["handle"], "srh_fixture")
            if tool == "tracedecay_session_refresh_cancel":
                state["terminal"] = True
                return self.refresh_response(
                    "effect",
                    {"outcome": "cancelled", "receipt": {
                        "operation_id": "refresh.op", "state": "cancelled",
                    }},
                )
            self.assertEqual(tool, "tracedecay_session_refresh_status")
            if not state["terminal"]:
                return self.refresh_response(
                    "evidence", {"outcome": "running", "progress": {"operation_id": "refresh.op"}}
                )
            return self.refresh_response(
                "evidence",
                {"outcome": "cancelled", "receipt": {
                    "operation_id": "refresh.op", "state": "cancelled",
                }},
            )

        prepared = runner.prepare_journey(
            "tracedecay_session_refresh_begin", object(), fixture, lambda _tool: 1_000, call
        )
        self.assertEqual(prepared.arguments["scope"], {"kind": "profile"})
        self.assertEqual(prepared.arguments["session"]["id"], "session.sweep")
        self.assertNotIn("action", prepared.arguments)
        self.assertNotIn("handle", prepared.arguments)

        with self.assertRaises(Exception):
            prepared.cleanup(self.refresh_response("effect", {"outcome": "running"}))

        note = prepared.cleanup(
            self.refresh_response(
                "effect",
                {"outcome": "started", "handle": "srh_fixture", "operation_id": "refresh.op"},
            )
        )
        self.assertIn("terminal", note)

    def test_session_refresh_cancel_journey_begins_then_settles_the_receipt(self) -> None:
        """The cancel journey begins its own refresh and proves the receipt stays terminal."""
        runner = load_runner()
        fixture = {"root": "/fixture/root", "session_id": "session.sweep"}

        def call(tool, arguments, _deadline_ms):
            if tool == "tracedecay_session_refresh_begin":
                self.assertNotIn("handle", arguments)
                return self.refresh_response(
                    "effect",
                    {"outcome": "started", "handle": "srh_fixture", "operation_id": "refresh.op"},
                )
            self.assertEqual(tool, "tracedecay_session_refresh_status")
            self.assertEqual(arguments["handle"], "srh_fixture")
            return self.refresh_response(
                "evidence",
                {"outcome": "cancelled", "receipt": {
                    "operation_id": "refresh.op", "state": "cancelled",
                }},
            )

        prepared = runner.prepare_journey(
            "tracedecay_session_refresh_cancel", object(), fixture, lambda _tool: 1_000, call
        )
        self.assertEqual(prepared.arguments["handle"], "srh_fixture")
        self.assertEqual(prepared.arguments["scope"]["kind"], "profile")

        with self.assertRaises(Exception):
            prepared.cleanup(self.refresh_response(
                "effect", {"outcome": "running", "progress": {"operation_id": "refresh.op"}}
            ))

        note = prepared.cleanup(
            self.refresh_response(
                "effect",
                {"outcome": "cancelled", "receipt": {
                    "operation_id": "refresh.op", "state": "cancelled",
                }},
            )
        )
        self.assertIn("terminal", note)

    def test_move_journey_replays_receipt_and_leaves_source_files_moved(self) -> None:
        runner = load_runner()
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            (root / "src").mkdir()
            source = root / "src/lib.rs"
            moved = "pub fn sweep_anchor() -> i32 { 7 }\n"
            source.write_text(moved)
            relocated = root / "src/relocated.rs"
            relocated.write_text("pub fn relocation_marker() -> i32 { 0 }\n")
            original_relocated = relocated.read_text()
            fixture = {
                "root": str(root),
                "file": "src/lib.rs",
                "symbol": "sweep_anchor",
                "qualified_name": "src/lib.rs::sweep_anchor",
            }
            digest = "sha256:" + "c" * 64
            calls = []

            def call(tool, arguments, _deadline_ms):
                calls.append((tool, dict(arguments)))
                if tool == "tracedecay_move_symbol" and arguments.get("dry_run") is True:
                    return self.response(f'{{"expected_state":"{digest}"}}')
                if tool == "tracedecay_move_symbol":
                    return self.response(
                        '{"success":true,"replayed":true,"effect_id":"effect.move",'
                        f'"input_digest":"{digest}","committed_state":"{digest}"}}'
                    )
                self.fail(f"unexpected tool call {tool}")

            prepared = runner.prepare_journey(
                "tracedecay_move_symbol", object(), fixture, lambda _tool: 1_000, call
            )
            self.assertEqual(prepared.settlement, "contained")
            source.write_text("")
            relocated.write_text(original_relocated + moved)
            response = self.response(
                '{"success":true,"effect_id":"effect.move",'
                f'"input_digest":"{digest}","committed_state":"{digest}"}}'
            )
            note = prepared.cleanup(response)
            observed_source = source.read_text()
            observed_relocated = relocated.read_text()

        self.assertIn("replay verified", note)
        self.assertEqual(observed_source, "")
        self.assertEqual(observed_relocated, original_relocated + moved)
        self.assertNotIn("tracedecay_by_qualified_name", [tool for tool, _ in calls])
        self.assertEqual([tool for tool, _ in calls], ["tracedecay_move_symbol", "tracedecay_move_symbol"])

    def test_rename_apply_copies_the_preview_capability_verbatim(self) -> None:
        runner = load_runner()
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            (root / "src").mkdir()
            (root / "src/lib.rs").write_text("pub fn sweep_anchor() -> i32 { 7 }\n")
            (root / "src/relocated.rs").write_text("pub fn relocation_marker() -> i32 { 0 }\n")
            fixture = {
                "root": str(root),
                "file": "src/lib.rs",
                "symbol": "sweep_anchor",
                "qualified_name": "src/lib.rs::sweep_anchor",
                "node_id": "function:fixture",
            }
            accepted = {
                "preview_id": "sha256:" + "0" * 64,
                "preview_digest": "sha256:" + "1" * 64,
                "plan_digest": "sha256:" + "2" * 64,
                "graph_revision": "sha256:" + "3" * 64,
                "repository_revision": "repository.fixture.v1",
            }
            calls = []

            def call(tool, arguments, _deadline_ms):
                calls.append((tool, dict(arguments)))
                if tool == "tracedecay_rename_preview":
                    return self.response(
                        '{"node":{"id":"function:fixture",'
                        '"qualified_name":"src/lib.rs::sweep_anchor","kind":"function",'
                        '"file":"src/lib.rs","name":"sweep_anchor"}}'
                    )
                self.assertEqual(tool, "tracedecay_rename_symbol")
                self.assertIs(arguments["dry_run"], True)
                self.assertNotIn("accepted_preview", arguments)
                return self.response(json.dumps({
                    **accepted,
                    "expected_state": accepted["preview_digest"],
                }))

            prepared = runner.prepare_journey(
                "tracedecay_rename_symbol", object(), fixture, lambda _tool: 1_000, call
            )

        self.assertEqual(prepared.arguments["accepted_preview"], accepted)
        self.assertEqual(prepared.arguments["expected_state"], accepted["preview_digest"])
        self.assertTrue(prepared.arguments["verify"])
        self.assertEqual([tool for tool, _ in calls], [
            "tracedecay_rename_preview", "tracedecay_rename_symbol",
        ])

    def test_source_edit_journey_replays_receipt_and_leaves_edit_in_place(self) -> None:
        runner = load_runner()
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            (root / "src").mkdir()
            source = root / "src/lib.rs"
            source.write_text("pub fn sweep_anchor() -> SweepType { SweepType { value: 7 } }\n")
            (root / "src/relocated.rs").write_text("pub fn relocation_marker() -> i32 { 0 }\n")
            fixture = {
                "root": str(root),
                "file": "src/lib.rs",
                "qualified_name": "sweep_anchor",
            }
            calls = []

            def call(tool, arguments, _deadline_ms):
                calls.append((tool, dict(arguments)))
                if arguments.get("dry_run") is True:
                    return {
                        "result": {
                            "content": [{
                                "type": "text",
                                "text": '{"expected_state":"sha256:' + "a" * 64 + '"}',
                            }]
                        }
                    }
                return {
                    "result": {
                        "content": [{
                            "type": "text",
                            "text": '{"success":true,"replayed":true,"effect_id":"effect.fixture"}',
                        }]
                    }
                }

            prepared = runner.prepare_journey(
                "tracedecay_str_replace",
                object(),
                fixture,
                lambda _tool: 1_000,
                call,
            )
            self.assertIsNotNone(prepared)
            self.assertEqual(prepared.settlement, "contained")
            source.write_text(
                "pub fn sweep_anchor() -> SweepType { SweepType { value: 8 } }\n"
            )
            note = prepared.cleanup(
                {
                    "result": {
                        "content": [{
                            "type": "text",
                            "text": '{"success":true,"effect_id":"effect.fixture"}',
                        }]
                    }
                }
            )
            observed_source = source.read_text()

        self.assertEqual(note, "preview/apply/consumer/replay verified")
        self.assertEqual(
            observed_source,
            "pub fn sweep_anchor() -> SweepType { SweepType { value: 8 } }\n",
        )
        self.assertTrue(all(arguments["format"] == "json" for _, arguments in calls))


class FixturePrimingRetryTests(unittest.TestCase):
    @staticmethod
    def response(payload, *, is_error=False):
        return {
            "result": {
                "_meta": {"duration_us": 5},
                "isError": is_error,
                "content": [{"type": "text", "text": payload}],
            }
        }

    @classmethod
    def application_response(cls, family, payload):
        return cls.response(json.dumps({
            "contract": {
                "schema_id": f"schema.application.retained.session-refresh-{family}.result",
                "schema_revision": 1,
            },
            "request_id": "request.fixture",
            "scope": {"project_id": "profile.fixture"},
            "outcome": {"outcome": family, "value": {"payload": payload}},
        }))

    @staticmethod
    def project_route_error(reason_code, *, retryable):
        return {
            "jsonrpc": "2.0",
            "id": 1,
            "error": {
                "code": -32603,
                "message": "tool project route failed: fixture authority is warming",
                "data": {
                    "tool": "tracedecay_by_qualified_name",
                    "reason_code": reason_code,
                    "retryable": retryable,
                    "detail": "fixture authority is warming",
                },
            },
        }

    @classmethod
    def client(cls, qualified_name_responses):
        responses = {
            "tracedecay_node": cls.response(
                '{"node":{"qualified_name":"sweep_anchor","kind":"function"}}'
            ),
            "tracedecay_grep": cls.response('{"handle":"rh_fixture"}'),
            "tracedecay_retrieve": cls.response("catalog sweep handle source"),
            "tracedecay_code_symbol_search": cls.response(
                '{"items":['
                '{"name":"sweep_anchor","kind":"function","node_id":"sym:anchor"},'
                '{"name":"sweep_peer","kind":"function","node_id":"sym:peer"},'
                '{"name":"sweep_typed","kind":"function","node_id":"sym:typed"},'
                '{"name":"SweepType","kind":"struct","node_id":"sym:type"}'
                ']}'
            ),
            "tracedecay_git_hunks": cls.response(
                '{"preview_input_id":"preview.fixture","hunks":'
                '[{"digest":"sha256:fixture","hunk":{}}]}'
            ),
            "tracedecay_configuration_list": cls.response(
                '{"payload":[{"key":"git.review_policy.v1"},'
                '{"key":"telemetry.timings.v1"}]}'
            ),
            "tracedecay_configuration_get": cls.response(
                '{"payload":{"key":"git.review_policy.v1",'
                '"revision_id":"configuration.fixture.current",'
                '"effective_value":{"kind":"git_review_policy",'
                '"value":{"allowed":'
                '["no_review","independent_review","standard_pull_requests"],'
                '"github_stacked_prs":"disabled"}}}}'
            ),
            "tracedecay_lcm_load_session": cls.response(
                '{"messages":[{"message_id":"message.fixture",'
                '"storage_kind":"canonical_occurrence",'
                '"content":"catalog sweep captured LCM message"}]}'
            ),
            "tracedecay_lcm_expand": cls.response(
                '{"expansion":{"content":"catalog sweep captured LCM message",'
                '"raw_message":{"message_id":"message.fixture"}}}'
            ),
            "tracedecay_session_refresh_begin": cls.application_response(
                "effect",
                {
                    "outcome": "started",
                    "handle": "srh_fixture",
                    "operation_id": "refresh.operation.fixture",
                },
            ),
            "tracedecay_session_refresh_status": cls.application_response(
                "evidence",
                {
                    "tool": "tracedecay_session_refresh_status",
                    "outcome": "complete",
                    "receipt": {
                        "operation_id": "refresh.operation.fixture",
                        "state": "complete",
                    },
                },
            ),
            "tracedecay_active_project": cls.response(
                '{"project_id":"project.fixture","repository_id":"repository.fixture"}'
            ),
            "tracedecay_configuration_set": cls.response(
                '{"outcome":"effect","value":{"payload":'
                '{"result_revision_id":"configuration.fixture.seeded"}}}'
            ),
            "tracedecay_configuration_unset": cls.response(
                '{"outcome":"effect","value":{"payload":'
                '{"result_revision_id":"configuration.fixture.restored"}}}'
            ),
        }

        class Client:
            def __init__(self):
                self.calls = []
                self.qualified_name_responses = list(qualified_name_responses)

            def call_tool(self, name, arguments, _deadline_ms):
                self.calls.append((name, arguments))
                if name == "tracedecay_by_qualified_name":
                    return self.qualified_name_responses.pop(0), 3
                if (
                    name == "tracedecay_configuration_get"
                    and arguments["key"] == "telemetry.timings.v1"
                ):
                    return cls.response(
                        '{"payload":{"key":"telemetry.timings.v1",'
                        '"revision_id":"configuration.fixture.v1",'
                        '"effective_value":{"kind":"boolean","value":false}}}'
                    ), 3
                return responses[name], 3

        return Client()

    @staticmethod
    def policies(runner):
        names = (
            "tracedecay_by_qualified_name",
            "tracedecay_node",
            "tracedecay_grep",
            "tracedecay_retrieve",
            "tracedecay_code_symbol_search",
            "tracedecay_git_hunks",
            "tracedecay_lcm_load_session",
            "tracedecay_lcm_expand",
            "tracedecay_session_refresh_begin",
            "tracedecay_session_refresh_status",
            "tracedecay_active_project",
            "tracedecay_configuration_set",
            "tracedecay_configuration_unset",
            "tracedecay_configuration_list",
            "tracedecay_configuration_get",
        )
        return {
            name: runner.ToolPolicy(name, "available", "read", 1_000)
            for name in names
        }

    def test_graph_warming_retries_into_the_real_fixture_identity(self) -> None:
        """Cold graph admission must not prevent every catalog journey from starting."""
        runner = load_runner()
        runner.MOUNT_RETRY_DELAY_S = 0.001
        warming = self.project_route_error(
            "code-graph-unavailable", retryable=True
        )
        ready = self.response('{"node_id":"function:fixture"}')
        client = self.client([warming, ready])
        fixture = {
            "symbol": "sweep_anchor",
            "qualified_name": "src/lib.rs::sweep_anchor",
            "session_id": "session.fixture",
            "lcm_message": "catalog sweep captured LCM message",
            "root": "/fixture/root",
            "commit": "a" * 40,
        }

        runner.prime_fixture_values(client, fixture, self.policies(runner))

        qualified_name_calls = [
            arguments for name, arguments in client.calls
            if name == "tracedecay_by_qualified_name"
        ]
        self.assertEqual(
            qualified_name_calls,
            [
                {"qualified_name": "src/lib.rs::sweep_anchor"},
                {"qualified_name": "src/lib.rs::sweep_anchor"},
            ],
        )
        self.assertEqual(fixture["node_id"], "sym:anchor")
        self.assertEqual(
            fixture["code_navigation_node_ids"],
            {
                "tracedecay_callees": "sym:peer",
                "tracedecay_callers": "sym:anchor",
                "tracedecay_code_declaration": "sym:anchor",
                "tracedecay_code_references": "sym:anchor",
                "tracedecay_code_type_definition": "sym:typed",
                "tracedecay_type_hierarchy": "sym:type",
            },
        )
        self.assertNotIn("preview_input_id", fixture)
        self.assertNotIn("tracedecay_git_hunks", [name for name, _ in client.calls])
        self.assertEqual(fixture["lcm_message_id"], "message.fixture")
        self.assertEqual(fixture["session_refresh_handle"], "srh_fixture")
        self.assertEqual(
            fixture["session_refresh_operation_id"],
            "refresh.operation.fixture",
        )
        self.assertEqual(fixture["project_id"], "project.fixture")
        self.assertIn(
            ("tracedecay_active_project", {"format": "json"}),
            client.calls,
        )
        self.assertEqual(fixture["configuration_scalar_value"], {"kind": "boolean", "value": False})
        self.assertEqual(fixture["configuration_revision"], "configuration.fixture.current")
        git_review_reads = [
            index
            for index, call in enumerate(client.calls)
            if call == (
                "tracedecay_configuration_get",
                {"key": "git.review_policy.v1", "format": "json"},
            )
        ]
        self.assertEqual(len(git_review_reads), 1)
        self.assertGreater(
            git_review_reads[-1],
            next(
                index
                for index, (name, _arguments) in enumerate(client.calls)
                if name == "tracedecay_configuration_unset"
            ),
        )

    def test_delayed_lcm_producer_is_consumed(self) -> None:
        runner = load_runner()
        client = self.client([self.response('{"node_id":"function:fixture"}')])
        original = client.call_tool
        attempts = {"tracedecay_lcm_load_session": 0}

        def delayed(name, arguments, deadline_ms):
            if name in attempts:
                attempts[name] += 1
                if attempts[name] == 1:
                    return self.response(
                        '{"problem":{"kind":"unavailable",'
                        '"code":"application.retained.authority-unavailable"}}',
                        is_error=True,
                    ), 3
            return original(name, arguments, deadline_ms)

        client.call_tool = delayed
        fixture = {
            "symbol": "sweep_anchor",
            "qualified_name": "src/lib.rs::sweep_anchor",
            "session_id": "session.fixture",
            "lcm_message": "catalog sweep captured LCM message",
            "root": "/fixture/root",
            "commit": "a" * 40,
        }
        runner.MOUNT_RETRY_DELAY_S = 0.001

        runner.prime_fixture_values(client, fixture, self.policies(runner))

        self.assertEqual(attempts, {
            "tracedecay_lcm_load_session": 2,
        })
        self.assertEqual(fixture["lcm_message_id"], "message.fixture")

    def test_automation_fixture_waits_for_the_ledger_and_launches_only_once(self) -> None:
        runner = load_runner()
        runner.MOUNT_RETRY_DELAY_S = 0
        listing, launch = "tracedecay_automation_run_list", "tracedecay_fact_store_curate"
        mounting = self.response(json.dumps({"problem": {
            "kind": "unavailable", "code": "application.runtime.mounting",
        }}), is_error=True)
        admitted = {"state": "started", "run_id": "run.fixture", "task": "memory_curator"}
        terminal = {**admitted, "status": "skipped", "backend": "disabled", "artifact_kinds": []}
        responses = iter([mounting, self.response('{"runs":[]}'), self.response(json.dumps(admitted)),
                          self.response(json.dumps({"runs": [terminal]}))])
        client = self.client([])
        calls = []

        def call(tool, _args, _limit):
            calls.append(tool)
            return next(responses), 1

        client.call_tool = call
        fixture = {}
        runner.prime_automation_run(client, fixture, lambda _: 1_000)
        self.assertEqual(calls, [listing, listing, launch, listing])
        self.assertEqual(fixture["automation_run_id"], "run.fixture")
        calls.clear()
        responses = iter([self.response('{"runs":[]}'), mounting])
        with self.assertRaisesRegex(runner.SweepError, "application.runtime.mounting"):
            runner.prime_automation_run(client, {}, lambda _: 1_000)
        self.assertEqual(calls, [listing, launch])

    def test_curator_effect_requires_disabled_backend_before_admission(self) -> None:
        from unittest.mock import patch
        runner = load_runner()
        client = self.client([])
        fixture = {"binary": "tracedecay", "root": "/fixture/root"}
        with patch.object(runner, "_run_checked", side_effect=runner.SweepError("offline")) as configure:
            with self.assertRaisesRegex(runner.SweepError, "offline"):
                runner.prime_fixture_values(
                    client, fixture, self.policies(runner), "tracedecay_fact_store_curate"
                )
        self.assertEqual(configure.call_args.args[0],
                         ["tracedecay", "automation", "config", "set", "--backend", "disabled"])
        self.assertEqual(client.calls, [])

    def test_effect_preparation_skips_read_only_automation_and_lcm_producers(self) -> None:
        runner = load_runner()
        client = self.client([self.response('{"node_id":"function:fixture"}')])
        fixture = {
            "symbol": "sweep_anchor",
            "qualified_name": "src/lib.rs::sweep_anchor",
            "session_id": "session.fixture",
            "lcm_message": "catalog sweep captured LCM message",
            "root": "/fixture/root",
            "commit": "a" * 40,
        }

        runner.prime_fixture_values(
            client, fixture, self.policies(runner), "tracedecay_str_replace"
        )

        names = {name for name, _arguments in client.calls}
        self.assertNotIn("tracedecay_fact_store_curate", names)
        self.assertNotIn("tracedecay_lcm_load_session", names)
        self.assertNotIn("tracedecay_session_refresh_begin", names)
        self.assertEqual(
            fixture["configuration_rollback_target_revision"],
            "configuration.fixture.seeded",
        )
        self.assertEqual(fixture["configuration_revision"], "configuration.fixture.restored")

    def test_code_navigation_failure_does_not_block_independent_groups(self) -> None:
        runner = load_runner()
        runner.CODE_INDEX_READY_TIMEOUT_S = 0
        client = self.client([self.response('{"node_id":"function:fixture"}')])
        original_call = client.call_tool

        def missing_code_node(name, arguments, deadline_ms):
            if name == "tracedecay_code_symbol_search":
                return self.response('{"nodes":[]}'), 3
            return original_call(name, arguments, deadline_ms)

        client.call_tool = missing_code_node
        fixture = {
            "symbol": "sweep_anchor",
            "qualified_name": "src/lib.rs::sweep_anchor",
            "session_id": "session.fixture",
            "lcm_message": "catalog sweep captured LCM message",
            "root": "/fixture/root",
            "commit": "a" * 40,
        }
        policies = self.policies(runner)
        policies["tracedecay_multi_root_scope_set_compare_and_swap"] = runner.ToolPolicy(
            "tracedecay_multi_root_scope_set_compare_and_swap",
            "available",
            "administrative",
            1_000,
        )
        # The native admin group is independent of code navigation; stub its
        # producer so the test isolates group-failure containment.
        original_native = runner.prime_native_admin_lifecycle

        def mark_native_group(fixture, call, deadline, effect_target=None):
            fixture["native_group_reached"] = True

        runner.prime_native_admin_lifecycle = mark_native_group
        try:
            runner.prime_fixture_values(client, fixture, policies)
        finally:
            runner.prime_native_admin_lifecycle = original_native

        self.assertIn(
            "navigation identities",
            fixture["priming_errors"]["code_navigation"]["message"],
        )
        self.assertNotIn("preview_input_id", fixture)
        self.assertTrue(fixture["native_group_reached"])
        self.assertNotIn("configuration", fixture["priming_errors"])

    def test_non_retryable_graph_failure_does_not_block_independent_groups(self) -> None:
        """A terminal graph failure only withholds graph-dependent identities."""
        runner = load_runner()
        terminal = self.project_route_error(
            "code-graph-unavailable", retryable=False
        )
        client = self.client([terminal])
        fixture = {
            "symbol": "sweep_anchor",
            "qualified_name": "src/lib.rs::sweep_anchor",
            "session_id": "session.fixture",
            "lcm_message": "catalog sweep captured LCM message",
            "root": "/fixture/root",
            "commit": "a" * 40,
        }

        runner.prime_fixture_values(client, fixture, self.policies(runner))

        qualified_name_calls = [
            name for name, _arguments in client.calls
            if name == "tracedecay_by_qualified_name"
        ]
        self.assertEqual(len(qualified_name_calls), 1)
        self.assertIn("code-graph-unavailable", fixture["priming_errors"]["graph"]["message"])
        self.assertEqual(fixture["node_id"], "sym:anchor")
        self.assertEqual(fixture["handle"], "rh_fixture")
        self.assertEqual(
            fixture["code_navigation_node_ids"],
            {
                "tracedecay_callees": "sym:peer",
                "tracedecay_callers": "sym:anchor",
                "tracedecay_code_declaration": "sym:anchor",
                "tracedecay_code_references": "sym:anchor",
                "tracedecay_code_type_definition": "sym:typed",
                "tracedecay_type_hierarchy": "sym:type",
            },
        )
        self.assertNotIn("preview_input_id", fixture)


class GitHubStackSignalPrimingTests(unittest.TestCase):
    @staticmethod
    def response(payload):
        return {
            "result": {
                "_meta": {"duration_us": 5},
                "content": [{"type": "text", "text": json.dumps(payload)}],
            }
        }

    def test_native_signal_is_consumed_then_replayed_by_exact_durable_identity(self) -> None:
        runner = load_runner()
        runner.MOUNT_RETRY_DELAY_S = 0.001
        responses = [
            self.response({"outcome": "unavailable", "reason": "concealed"}),
            self.response(
                {
                    "outcome": "expanded",
                    "evidence": {
                        "signal_id": "stack-signal.fixture",
                        "watermark_id": "stack-watermark.fixture",
                        "kind": "dependency_ready",
                        "native_source": {
                            "source": "preflight",
                            "preview": {"preview_id": "preview.fixture"},
                        },
                    },
                }
            ),
        ]

        class Client:
            def __init__(self):
                self.calls = []

            def call_tool(self, name, arguments, deadline_ms):
                self.calls.append((name, arguments, deadline_ms))
                return responses.pop(0), 3

        client = Client()
        fixture = {}

        runner.prime_github_stack_signal(client, fixture, 1_000)

        expected = {
            "signal_id": "stack-signal.fixture",
            "expected_watermark_id": "stack-watermark.fixture",
            "format": "json",
        }
        self.assertEqual(fixture["github_stack_signal_arguments"], expected)
        self.assertEqual(len(client.calls), 2)
        self.assertEqual(
            runner.materialize_tool_arguments(
                {
                    "name": "tracedecay_github_stack_signal_expand",
                    "inputSchema": {"type": "object", "properties": {}},
                },
                fixture,
            ),
            expected,
        )


class MountRetryTests(unittest.TestCase):
    """Reads honor typed retryable-unavailable states within one bounded budget."""

    @staticmethod
    def policy(runner, name):
        return runner.ToolPolicy(name=name, availability="available", effect="read", deadline_ms=1_000)

    @staticmethod
    def definition(name):
        return {"name": name, "inputSchema": {"type": "object", "properties": {}, "required": []}}

    @staticmethod
    def scripted_client(responses_by_tool):
        class Client:
            def __init__(self):
                self.calls = []

            def call_tool(self, name, arguments, _deadline_ms):
                self.calls.append((name, arguments))
                queue = responses_by_tool[name]
                response = queue.pop(0) if len(queue) > 1 else queue[0]
                return response, 3

        return Client()

    @staticmethod
    def text_response(text, *, is_error=False):
        return {
            "result": {
                "_meta": {"duration_us": 5},
                "isError": is_error,
                "content": [{"type": "text", "text": text}],
            }
        }

    def navigation_identity_response(
        self, name="sweep_anchor", node_id="symbol:fixture"
    ):
        return self.text_response(
            '{"payload":{"items":[{"name":"'
            + name
            + '","kind":"function","node_id":"'
            + node_id
            + '"}]}}'
        )

    def test_retryable_unavailable_settles_to_the_real_success(self) -> None:
        """A mounting authority's typed unavailable retries into its real payload."""
        runner = load_runner()
        runner.MOUNT_RETRY_DELAY_S = 0.001
        name = "tracedecay_feedback_advisory_cycle"
        self.assertNotIn(name, runner.EXPECTED_HERMETIC_DENIALS)
        unavailable = self.text_response(
            '{"problem":{"kind":"unavailable","code":"feedback.advisory-cycle.unavailable"}}',
            is_error=True,
        )
        success = self.text_response('{"cycle":{"outcome":"evidence"},"finding_handles":[]}')
        client = self.scripted_client({name: [unavailable, unavailable, success]})

        row = runner._read_tool_row(client, self.definition(name), self.policy(runner, name), fixture={})

        self.assertEqual(row["verdict"], "PASS")
        self.assertEqual(len(client.calls), 3)

    def test_navigation_requires_nonempty_symbol_evidence(self) -> None:
        runner = load_runner()
        runner.MOUNT_RETRY_BUDGET_S = 0
        name = "tracedecay_code_declaration"
        definition = {
            "name": name,
            "inputSchema": {
                "type": "object",
                "properties": {"node_id": {"type": "string"}},
                "required": ["node_id"],
            },
        }
        fixture = {"code_navigation_node_ids": {name: "symbol:fixture"}}

        empty = self.scripted_client(
            {
                "tracedecay_code_symbol_search": [
                    self.navigation_identity_response()
                ],
                name: [self.text_response('{"payload":{"items":[]}}')],
            }
        )
        row = runner._read_tool_row(
            empty, definition, self.policy(runner, name), fixture
        )
        self.assertEqual(row["verdict"], "FAIL")
        self.assertEqual(row["problem_code"], "tool_sweep.navigation_evidence_empty")

        populated = self.scripted_client(
            {
                "tracedecay_code_symbol_search": [
                    self.navigation_identity_response()
                ],
                name: [
                    self.text_response(
                        '{"payload":{"items":[{"node_id":"symbol:fixture"}]}}'
                    )
                ],
            }
        )
        row = runner._read_tool_row(
            populated, definition, self.policy(runner, name), fixture
        )
        self.assertEqual(row["verdict"], "PASS")

    def test_navigation_retries_until_the_generation_has_symbol_evidence(self) -> None:
        runner = load_runner()
        runner.MOUNT_RETRY_BUDGET_S = 0.01
        runner.MOUNT_RETRY_DELAY_S = 0.001
        name = "tracedecay_code_declaration"
        definition = {
            "name": name,
            "inputSchema": {
                "type": "object",
                "properties": {"node_id": {"type": "string"}},
                "required": ["node_id"],
            },
        }
        fixture = {"code_navigation_node_ids": {name: "symbol:fixture"}}
        client = self.scripted_client(
            {
                "tracedecay_code_symbol_search": [
                    self.navigation_identity_response()
                ],
                name: [
                    self.text_response('{"payload":null}'),
                    self.text_response(
                        '{"payload":{"items":[{"node_id":"symbol:fixture"}]}}'
                    ),
                ]
            }
        )

        row = runner._read_tool_row(
            client, definition, self.policy(runner, name), fixture
        )

        self.assertEqual(row["verdict"], "PASS")
        self.assertEqual(
            [called for called, _arguments in client.calls],
            [
                "tracedecay_code_symbol_search",
                name,
                "tracedecay_code_symbol_search",
                name,
            ],
        )

    def test_persistent_unavailable_still_fails_after_the_budget(self) -> None:
        """The retry is falsifiable: an authority that never mounts stays a FAIL."""
        runner = load_runner()
        runner.MOUNT_RETRY_BUDGET_S = 0.01
        runner.MOUNT_RETRY_DELAY_S = 0.001
        name = "tracedecay_feedback_advisory_cycle"
        unavailable = self.text_response(
            '{"problem":{"kind":"unavailable","code":"feedback.advisory-cycle.unavailable"}}',
            is_error=True,
        )
        client = self.scripted_client({name: [unavailable]})

        row = runner._read_tool_row(client, self.definition(name), self.policy(runner, name), fixture={})

        self.assertEqual(row["verdict"], "FAIL")
        self.assertEqual(row["problem_code"], "feedback.advisory-cycle.unavailable")
        self.assertGreater(len(client.calls), 1)

    def test_expected_denials_are_terminal_and_never_retried(self) -> None:
        """An expected hermetic denial is the terminal contract; no retry burns time on it."""
        runner = load_runner()
        name = "tracedecay_test_results"
        kind, code = runner.EXPECTED_HERMETIC_DENIALS[name]
        denial = self.text_response(f'{{"problem":{{"kind":"{kind}","code":"{code}"}}}}', is_error=True)
        client = self.scripted_client({name: [denial]})

        row = runner._read_tool_row(client, self.definition(name), self.policy(runner, name), fixture={})

        self.assertEqual(row["verdict"], "PASS")
        self.assertTrue(row["expected_denial"])
        self.assertEqual(len(client.calls), 1)

    def test_branch_search_no_longer_claims_the_superseded_denial(self) -> None:
        runner = load_runner()
        self.assertNotIn("tracedecay_branch_search", runner.EXPECTED_HERMETIC_DENIALS)

    def test_multi_root_tools_use_producer_minted_arguments(self) -> None:
        runner = load_runner()
        for name in (
            "tracedecay_multi_root_scope_set_compare_and_swap",
            "tracedecay_multi_root_execute",
            "tracedecay_multi_root_scope_set_read",
        ):
            self.assertNotIn(name, runner.EXPECTED_HERMETIC_DENIALS)
            expected = {"scope_set_id": "scope.fixture", "format": "json"}
            arguments = runner.materialize_tool_arguments(
                self.definition(name), {"native_read_arguments": {name: expected}}
            )
            self.assertEqual(arguments, expected, name)

    def test_expired_preview_is_reminted_from_the_live_producer(self) -> None:
        """An expired stage-preview cursor re-mints through git_hunks, never a blind replay."""
        runner = load_runner()
        runner.MOUNT_RETRY_DELAY_S = 0.001
        name = "tracedecay_git_preview"
        expired = self.text_response(
            '{"problem":{"kind":"failed","code":"git_index.expired_preview"}}', is_error=True
        )
        minted = self.text_response(
            '{"preview_input_id":"preview.fresh","hunks":[{"digest":"d1","hunk":{}}]}'
        )
        success = self.text_response('{"operation":"stage_hunks","staged":1}')
        client = self.scripted_client(
            {name: [expired, success], "tracedecay_git_hunks": [minted, minted]}
        )
        fixture = {"preview_input_id": "preview.stale", "selected_hunk_digests": '["d0"]'}
        policies = {
            "tracedecay_git_hunks": self.policy(runner, "tracedecay_git_hunks"),
            name: self.policy(runner, name),
        }

        row = runner._read_tool_row(
            client, self.definition(name), self.policy(runner, name), fixture, policies=policies
        )

        self.assertEqual(row["verdict"], "PASS")
        self.assertEqual(fixture["preview_input_id"], "preview.fresh")
        replayed = [arguments for tool, arguments in client.calls if tool == name]
        self.assertEqual(len(replayed), 2)

    def test_git_preview_mints_its_input_immediately_before_the_read(self) -> None:
        runner = load_runner()
        name = "tracedecay_git_preview"
        minted = self.text_response(
            '{"preview_input_id":"preview.fresh","hunks":'
            '[{"digest":"d1","hunk":{}}]}'
        )
        success = self.text_response('{"operation":"stage_hunks","selected":1}')
        client = self.scripted_client(
            {"tracedecay_git_hunks": [minted], name: [success]}
        )
        policies = {
            "tracedecay_git_hunks": self.policy(runner, "tracedecay_git_hunks"),
            name: self.policy(runner, name),
        }

        row = runner._read_tool_row(
            client,
            self.definition(name),
            self.policy(runner, name),
            {},
            policies=policies,
        )

        self.assertEqual(row["verdict"], "PASS")
        self.assertEqual(
            [tool for tool, _arguments in client.calls],
            ["tracedecay_git_hunks", name],
        )

    def payload(self, value):
        return self.text_response(json.dumps({"payload": value}))

    def test_lcm_reads_require_the_captured_message_evidence(self) -> None:
        """A describe or expand payload without the captured message is not evidence."""
        runner = load_runner()
        runner.MOUNT_RETRY_BUDGET_S = 0
        content = "catalog sweep captured LCM message"
        fixture = {
            "session_id": "session.fixture",
            "lcm_message_id": "message.fixture",
            "lcm_message": content,
        }
        captured = {
            "message_id": "message.fixture",
            "content_range": {"total_chars": len(content)},
        }
        describe, expand = "tracedecay_lcm_describe", "tracedecay_lcm_expand"
        cases = (
            (describe, [], "omitted the captured message"),
            (describe, [{**captured, "content_range": {"total_chars": 7}}], "foreign length"),
            (describe, [captured], None),
            (expand, {"message_id": "message.other", "content": content}, "captured message identity"),
            (expand, {"message_id": "message.fixture", "content": "other"}, "captured message identity"),
            (expand, {"message_id": "message.fixture", "content": content}, None),
        )
        for name, value, expected_note in cases:
            with self.subTest(name, note=expected_note):
                body = (
                    {"description": {"raw_message_count": len(value), "raw_messages": value}}
                    if name == describe
                    else {"expansion": value}
                )
                client = self.scripted_client({name: [self.payload(body)]})
                row = runner._read_tool_row(
                    client, self.definition(name), self.policy(runner, name), fixture
                )
                if expected_note is None:
                    self.assertEqual(row["verdict"], "PASS")
                    continue
                self.assertEqual(row["verdict"], "FAIL")
                self.assertEqual(row["problem_code"], "tool_sweep.consumer_unverified")
                self.assertIn(expected_note, row["note"])


if __name__ == "__main__":
    unittest.main()
