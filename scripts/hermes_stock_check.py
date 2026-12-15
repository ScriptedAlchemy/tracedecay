#!/usr/bin/env python3
"""Verify the generated tracedecay plugin against STOCK (upstream) Hermes.

Run from the fixture project using a Hermes source environment or an installed
stock wheel. First run `tracedecay install --agent hermes` in the throwaway
profile, as done by `scripts/hermes_stock_integration.sh`:

    HOME=<throwaway> \
    .venv/bin/python scripts/hermes_stock_check.py

Asserts the surfaces stock Hermes actually exposes:
  1. the general PluginManager loads + enables the plugin (hook, command),
  2. Hermes keeps its native compressor while LCM readers register as tools,
  3. the memory provider is discovered via `memory.provider` config
     (stock routes providers through plugins/memory, not PluginContext),
  4. the agent renders and dispatches active and inactive fact tools, including
     routing and approvals, and both LCM aliases and exact routes reach the CLI.

Tool calls use predetermined inputs and only the synthetic approval decision
and curation dispatch are intercepted. No model request is made.
"""

import json
import os
import subprocess
import sys
import time
from pathlib import Path
from unittest.mock import patch

PASS = 0


def ok(label, detail=""):
    global PASS
    PASS += 1
    suffix = f" ({detail})" if detail else ""
    print(f"ok {PASS} - {label}{suffix}")


def assert_tool_dispatch_success(raw):
    """Validate the stock provider's raw MCP envelope without decoding its text."""
    outer = json.loads(raw)
    assert isinstance(outer, dict), outer
    assert "error" not in outer, f"tool dispatch returned an error: {outer}"
    assert outer.get("isError") is not True, f"tool dispatch failed: {outer}"
    content = outer["content"]
    assert content and content[0]["type"] == "text", outer
    return outer


def _as_payload(value):
    if isinstance(value, dict):
        return value
    try:
        parsed = json.loads(value)
    except (TypeError, json.JSONDecodeError):
        return None
    return parsed if isinstance(parsed, dict) else None


def _retryable_retained_pressure(value):
    """True when a just-opened or saturated retained route asks the caller to retry."""
    payload = _as_payload(value)
    if payload is None:
        return False
    problem = payload.get("problem")
    if not isinstance(problem, dict):
        return False
    code = str(problem.get("code") or "")
    return problem.get("retryable") is True and code.startswith("application.retained.")


def call_when_ready(dispatch, *, timeout_seconds=15):
    """Retry a dispatch while retained authority is mounting or briefly saturated."""
    deadline = time.time() + timeout_seconds
    result = dispatch()
    while _retryable_retained_pressure(result) and time.time() < deadline:
        time.sleep(0.25)
        result = dispatch()
    return result


def assert_tool_dispatch_success_when_ready(dispatch, *, timeout_seconds=15):
    """Retry a just-opened project's first write while retained authority mounts."""
    return assert_tool_dispatch_success(
        call_when_ready(dispatch, timeout_seconds=timeout_seconds)
    )


def assert_lcm_status_argv(argv, project_root):
    """Validate the canonical CLI route used by LCM retrieval."""
    assert len(argv) >= 6, argv
    assert argv[1] == "tool", argv
    name_index = 2
    if argv[name_index] == "--project":
        assert len(argv) >= 8, argv
        assert os.path.realpath(argv[name_index + 1]) == os.path.realpath(project_root), argv
        name_index += 2
    else:
        raise AssertionError(f"lcm status must carry the project route: {argv!r}")
    assert argv[name_index] == "tracedecay_lcm_status", argv
    assert argv[name_index + 1 : name_index + 3] == ["--json", "--args"], argv
    assert len(argv) == name_index + 4, argv
    return argv[-1]


def assert_decoded_result(payload, *required_fields):
    """Require a host-facing result, rather than an application transport envelope."""
    assert isinstance(payload, dict), payload
    assert "error" not in payload, payload
    assert "contract" not in payload and "outcome" not in payload, payload
    for field in required_fields:
        assert field in payload, (field, payload)
    return payload


def decoded_tool_result(raw, plugin):
    outer = assert_tool_dispatch_success(raw)
    payloads = plugin._content_json_payloads(outer["content"])
    assert len(payloads) == 1, outer
    payload, error = plugin._application_envelope_payload(payloads[0])
    assert error is None, error
    return payload


def stock_agent(toolsets, session_id="stock-check-session"):
    from run_agent import AIAgent

    return AIAgent(
        base_url="http://127.0.0.1:1/v1",
        api_key="offline",
        provider="custom",
        model="stock-check-model",
        session_id=session_id,
        enabled_toolsets=toolsets,
        quiet_mode=True,
        skip_context_files=True,
        tool_delay=0,
    )


def model_call(agent, name, args):
    """Feed one deterministic tool call through the normal stock executor."""
    from types import SimpleNamespace

    messages = []
    response = SimpleNamespace(tool_calls=[SimpleNamespace(
        id="stock-check-call",
        function=SimpleNamespace(name=name, arguments=json.dumps(args)),
    )])
    agent._execute_tool_calls(response, messages, "stock-check-task")
    raw = next(message["content"] for message in messages if message["role"] == "tool")
    # Hermes can append guardrail advice after the plugin's JSON error.
    _, end = json.JSONDecoder().raw_decode(raw)
    return raw[:end]


def verify_memory_schemas(agent, plugin):
    from agent.anthropic_adapter import convert_tools_to_anthropic
    from agent.gemini_native_adapter import build_gemini_request

    stock_tools = {item["function"]["name"]: item for item in agent.tools}
    assert {"fact_store", "fact_feedback", "memory_status", "fact_store_schema"} <= stock_tools.keys()
    assert not plugin.MEMORY_PROVIDER_TOOLS.intersection(stock_tools)
    raw = stock_tools["fact_store"]["function"]["parameters"]
    rendered = convert_tools_to_anthropic([stock_tools["fact_store"]])[0]
    rendered_schema = rendered["input_schema"]
    assert "query" in rendered_schema["properties"], rendered_schema["properties"].keys()
    gemini = build_gemini_request(
        messages=[{"role": "user", "content": "Recall a project fact."}],
        tools=[stock_tools["fact_store"]],
    )["tools"][0]["functionDeclarations"][0]["parameters"]
    assert all(gemini["properties"].values()), gemini
    selector_schema = gemini["properties"]["project_selector"]
    selector_object = next(choice for choice in selector_schema["anyOf"] if choice.get("type") == "object")
    assert selector_object["properties"]["project_id"]["type"] == "string", selector_schema
    branches = {branch["properties"]["action"]["const"]: branch for branch in raw["oneOf"]}
    assert branches.keys() == plugin.FACT_STORE_EXACT_ROUTES.keys()
    for action, route in plugin.FACT_STORE_EXACT_ROUTES.items():
        exact = plugin.TOOL_SCHEMAS_BY_NAME[route]["parameters"]
        branch = branches[action]
        assert set(branch["required"]) == {"action", *exact.get("required", ())}
        assert branch["additionalProperties"] is False
        lookup = json.loads(model_call(agent, "fact_store_schema", {"action": action}))
        assert lookup["tool"] == route, lookup
        schema = lookup["parameters"]
        assert schema["required"] == branch["required"], schema
        assert schema.get("$defs", {}) == exact.get("$defs", {}), schema
        assert all(rendered_schema["properties"].get(field) for field in branch["required"])
        assert set(branch["required"]) <= gemini["properties"].keys(), (action, gemini)
    ok("stock agent injects all fact schemas and two provider adapters retain flat call fields")


def verify_memory_routing(agent, plugin, project_root):
    import tempfile
    from agent.runtime_cwd import clear_session_cwd, set_session_cwd

    project = plugin.call_tracedecay_json("tracedecay_project_context", {"path": project_root})
    selector = {"project_id": project["project"]["project_id"]}
    real_run = plugin.tools.subprocess.run
    calls = []

    def record(argv, *args, **kwargs):
        if argv[1:2] == ["tool"] and "--args" in argv:
            index = argv.index("--args")
            calls.append((argv, json.loads(argv[index + 1])))
            if "tracedecay_fact_store_curate" in argv:
                return subprocess.CompletedProcess(argv, 0, stdout="{}", stderr="")
        return real_run(argv, *args, **kwargs)

    def call(args):
        return model_call(agent, "fact_store", args)

    required_values = {
        "content": "fixture", "query": "fixture", "entity": "fixture",
        "entities": ["fixture"], "fact_id": "fact.fixture", "superseded_by": "fact.replacement",
    }
    with patch.object(plugin.tools.subprocess, "run", record):
        for action, route in plugin.FACT_STORE_EXACT_ROUTES.items():
            required = plugin.TOOL_SCHEMAS_BY_NAME[route]["parameters"].get("required", [])
            for omitted in required:
                args = {"action": action, **{key: required_values[key] for key in required if key != omitted}}
                assert omitted in json.loads(call(args))["error"], args
        for args in (
            {"action": "search"}, {"action": "search", "query": "fixture", "fact_id": "wrong"},
            {"action": "unknown"}, {"action": "curate", "memory_scope": "user"},
            {"action": "list", "project_selector": {}},
        ):
            assert json.loads(call(args)).get("error"), args
        assert not calls, calls

        assert json.loads(call({"action": "curate", "fact_review_limit": 2})) == {}
        (argv, payload), = calls
        assert argv[argv.index("--project") + 1] == project_root
        assert payload == {"fact_review_limit": 2, "format": "json"}, payload
        calls.clear()

        with tempfile.TemporaryDirectory() as directory:
            set_session_cwd(directory)
            try:
                unregistered = stock_agent(["memory"], "stock-check-unregistered")
                error = json.loads(model_call(unregistered, "fact_store", {"action": "curate"}))
                assert "requires a registered project" in error["error"], error
                assert not calls, calls
            finally:
                clear_session_cwd()

        preference = "stock Hermes prefers fixture-local testing"
        assert_tool_dispatch_success(call({"action": "add", "content": preference, "category": "user_pref"}))
        (argv, payload), = calls
        assert "--project" not in argv and payload["memory_scope"] == "user", calls
        calls.clear()

        fact = "stock Hermes selected project fact"
        assert_tool_dispatch_success(call({"action": "add", "content": fact, "project_selector": selector}))
        effects = [(argv, payload) for argv, payload in calls if "tracedecay_fact_store_add" in argv]
        (argv, payload), = effects
        assert argv[argv.index("--project") + 1] == project_root and "project_selector" not in payload
        selected = decoded_tool_result(call({"action": "search", "query": fact, "project_selector": selector}), plugin)
        assert selected["hits"], selected
    ok("stock fact calls validate before dispatch, preserve curation bounds and route preferences and selectors")


def verify_inactive_memory(plugin, project_root):
    from model_tools import get_tool_definitions
    from plugins.memory import _get_active_memory_provider
    from tools.registry import registry

    assert _get_active_memory_provider() != "tracedecay"
    definitions = get_tool_definitions(
        enabled_toolsets=["tracedecay"], quiet_mode=True, skip_tool_search_assembly=True,
    )
    visible = {tool["function"]["name"]: tool["function"]["parameters"] for tool in definitions}
    assert plugin.MEMORY_PROVIDER_TOOLS <= visible.keys()
    assert not {"fact_store", "fact_store_schema"} & visible.keys()
    for route in plugin.FACT_STORE_EXACT_ROUTES.values():
        exact = plugin.TOOL_SCHEMAS_BY_NAME[route]["parameters"]
        assert registry.get_schema(route)["parameters"] == exact, route
        assert visible[route].get("required", []) == exact.get("required", []), route
        assert visible[route]["properties"].keys() >= exact["properties"].keys(), route
    found = registry.dispatch("tracedecay_fact_store_search", {"query": "stock hermes"}, project_root=project_root)
    assert_decoded_result(decoded_tool_result(found, plugin), "hits", "owner")
    ok("inactive provider exposes and dispatches the exact registered fact actions")


def verify_approvals(agent, plugin, context, *, active):
    from tools import approval

    name = "fact_store" if active else "tracedecay_fact_store_add"
    mode = "active" if active else "inactive"
    args = {"content": f"stock {mode} approval fixture"}
    if active:
        args["action"] = "add"

    requests = []

    def require_approval(tool_name, **_kwargs):
        if tool_name == name:
            requests.append(tool_name)
            return {"action": "approve", "message": "Approve the synthetic fact write"}
        return None

    def count_facts():
        result = plugin.call_tracedecay_json("tracedecay_fact_store_list", {"limit": 200})
        assert_decoded_result(result, "facts", "owner")
        return len(result["facts"])

    context.register_hook("pre_tool_call", require_approval)
    token = approval.set_hermes_interactive_context(True)
    try:
        initial = count_facts()
        for choice in ("deny", "once"):
            with patch.object(approval, "prompt_dangerous_approval", return_value=choice) as prompt:
                result = model_call(agent, name, args)
            prompt.assert_called_once()
            if choice == "deny":
                assert "User denied" in json.loads(result)["error"], result
                assert count_facts() == initial
            else:
                assert_tool_dispatch_success(result)
                assert count_facts() == initial + 1
    finally:
        approval.reset_hermes_interactive_context(token)
    assert requests == [name, name], requests
    ok("stock Hermes honors deny and approve-once for fact writes")


def verify_lcm_aliases(agent, plugin):
    query = "hello"
    native = decoded_tool_result(model_call(agent, "lcm_grep", {"query": query}), plugin)
    prefixed = decoded_tool_result(model_call(agent, "tracedecay_lcm_grep", {
        "query": query, "scope": "current", "provider": "hermes", "session_id": agent.session_id,
    }), plugin)
    assert native["hits"] and native["hits"] == prefixed["hits"], (native, prefixed)
    assert native["sort"] == prefixed["sort"] == "relevance"
    all_sessions = decoded_tool_result(model_call(agent, "tracedecay_lcm_grep", {"query": query}), plugin)
    assert native["provider"] == "hermes" and all_sessions["provider"] == "all"
    assert all(hit["kind"] == "raw_message" and hit["session_id"] == agent.session_id for hit in native["hits"])
    assert any(hit["session_id"] != agent.session_id for hit in all_sessions["hits"]), all_sessions

    def page(name, **args):
        raw = model_call(agent, name, {"query": query, "limit": 1, **args})
        outer = assert_tool_dispatch_success(raw)
        packet, = plugin._content_json_payloads(outer["content"])
        return packet["outcome"]["value"]

    # Resume each cursor through the other spelling on a new dispatch. The
    # prefixed tool needs the native tool's explicit provider and session.
    current = {"scope": "current", "provider": "hermes", "session_id": agent.session_id}
    assert len(native["hits"]) >= 2
    native_page = page("lcm_grep")
    exact_page = page("tracedecay_lcm_grep", **current)
    assert native_page["payload"]["hits"] == exact_page["payload"]["hits"] == native["hits"][:1]
    resumed_exact = page("tracedecay_lcm_grep", **current, cursor=native_page["page"]["cursor"]["cursor"])
    resumed_native = page("lcm_grep", cursor=exact_page["page"]["cursor"]["cursor"])
    assert resumed_exact["payload"]["hits"] == resumed_native["payload"]["hits"] == native["hits"][1:2]
    ok("native and prefixed LCM cursors resume each other at the next matching message")

    opts = {"query": query, "include_summaries": True}
    with_bounds = decoded_tool_result(model_call(agent, "lcm_grep", {
        **opts, "time_from": "2100-01-01", "time_to": "2100-01-02",
    }), plugin)
    exact_bounds = decoded_tool_result(model_call(agent, "tracedecay_lcm_grep", {
        **opts, "start_time": "2100-01-01", "end_time": "2100-01-02",
        "scope": "current", "provider": "hermes", "session_id": agent.session_id,
    }), plugin)
    assert with_bounds["hits"] == exact_bounds["hits"] == [], (with_bounds, exact_bounds)
    assert "only relevance" in json.loads(model_call(agent, "lcm_grep", {"query": query, "sort": "recency"}))["error"]

    hit = next(hit for hit in native["hits"] if hit.get("store_id") is not None)
    native_expansion = decoded_tool_result(model_call(agent, "lcm_expand", {
        "store_id": hit["store_id"], "max_tokens": 25,
    }), plugin)
    exact_expansion = decoded_tool_result(model_call(agent, "tracedecay_lcm_expand", {
        "target": {"kind": "raw_message", "store_id": hit["store_id"]}, "content_limit": 100,
        "provider": "hermes", "session_id": agent.session_id,
    }), plugin)
    assert native_expansion["expansion"] and native_expansion["expansion"] == exact_expansion["expansion"]
    assert "exactly one" in json.loads(model_call(agent, "lcm_expand", {}))["error"]
    ok("native and exact LCM routes agree with matched scope, bounds, ranking and expansion inputs")



def main():
    hermes_home = os.path.join(os.environ["HOME"], ".hermes")
    project_root = os.getcwd()

    # The installer projects approved managed skills beside the bundled
    # plugin skill. Add one fixture before discovery to verify that stock
    # Hermes registers the complete plugin-native skill overlay.
    managed_skill = (
        Path(hermes_home)
        / "plugins"
        / "tracedecay"
        / "skills"
        / "agent-managed"
        / "managed-check"
        / "SKILL.md"
    )
    if "--inactive" not in sys.argv:
        managed_skill.parent.mkdir(parents=True, exist_ok=True)
        managed_skill.write_text(
            "---\nname: managed-check\ndescription: Managed skill registration check.\n---\n\n"
            "# Managed check\n\nHermes can load this exported managed skill.\n",
            encoding="utf-8",
        )

    # 1. Stock general plugin manager: discovery, enablement, registrations.
    from hermes_cli.plugins import PluginContext, get_plugin_manager, get_plugin_context_engine

    manager = get_plugin_manager()
    manager.discover_and_load()
    loaded = manager._plugins.get("tracedecay")
    assert loaded is not None, f"tracedecay missing from {sorted(manager._plugins)}"
    assert loaded.enabled, f"tracedecay plugin not enabled: {loaded.error}"
    assert loaded.error is None, f"tracedecay plugin load error: {loaded.error}"
    plugin = loaded.module
    ok("plugin loads via stock PluginManager")
    if "--inactive" in sys.argv:
        verify_inactive_memory(plugin, project_root)
        verify_approvals(stock_agent(["tracedecay"]), plugin, PluginContext(loaded.manifest, manager), active=False)
        return
    assert "pre_llm_call" in loaded.hooks_registered, loaded.hooks_registered
    ok("pre_llm_call hook registered")
    assert "tracedecay_status" in loaded.commands_registered, loaded.commands_registered
    ok("/tracedecay_status command registered")
    assert manager.list_plugin_skills("tracedecay") == [
        "managed-check",
        "tracedecay",
    ], manager.list_plugin_skills("tracedecay")
    from tools.skills_tool import skill_view

    managed_view = json.loads(skill_view("tracedecay:managed-check"))
    assert managed_view.get("success") is True, managed_view
    assert "Hermes can load this exported managed skill" in managed_view.get("content", "")
    ok("plugin-native managed skills resolve through qualified skill_view")
    # Retrieval uses stored transcripts, so all LCM readers register through
    # stock Hermes without live-message forwarding or context-engine takeover.
    registered = set(loaded.tools_registered)
    assert "tracedecay_search" in registered, sorted(registered)
    assert "tracedecay_context" in registered, sorted(registered)
    assert "tracedecay_message_search" in registered, sorted(registered)
    assert "tracedecay_lcm_compress" not in registered, sorted(registered)
    assert "tracedecay_lcm_preflight" not in registered, sorted(registered)
    assert set(plugin.LCM_TOOL_ALIASES).issubset(registered), sorted(registered)
    # memory.provider is tracedecay here, so the provider-owned fact trio
    # must not register as direct duplicates.
    assert "tracedecay_fact_store" not in registered, sorted(registered)
    assert not any(name.startswith("tracedecay_fact_store_") for name in registered), sorted(registered)
    assert "tracedecay_fact_feedback" not in registered, sorted(registered)
    assert "tracedecay_memory_status" not in registered, sorted(registered)
    ok(
        "code-graph and LCM readers register on stock; provider-owned tools deduplicate",
        f"{len(registered)} tools",
    )
    from model_tools import get_tool_definitions
    from tools.tool_search import (
        ToolSearchConfig,
        assemble_tool_defs,
        dispatch_tool_describe,
        dispatch_tool_search,
        resolve_underlying_call,
    )

    raw_tool_defs = get_tool_definitions(
        enabled_toolsets=["tracedecay"],
        quiet_mode=True,
        skip_tool_search_assembly=True,
    )
    raw_names = {(item.get("function") or {}).get("name") for item in raw_tool_defs}
    assert "tracedecay_search" in raw_names, sorted(raw_names)
    forced_search = ToolSearchConfig(
        enabled="on",
        threshold_pct=10.0,
        search_default_limit=5,
        max_search_limit=20,
    )
    assembled = assemble_tool_defs(raw_tool_defs, config=forced_search)
    visible_names = {
        (item.get("function") or {}).get("name") for item in assembled.tool_defs
    }
    assert assembled.activated is True, assembled
    assert "tracedecay_search" not in visible_names, sorted(visible_names)
    assert {"tool_search", "tool_describe", "tool_call"}.issubset(visible_names)
    search_result = json.loads(
        dispatch_tool_search(
            {"query": "exact lexical symbol search"},
            current_tool_defs=raw_tool_defs,
            config=forced_search,
        )
    )
    match_names = {item["name"] for item in search_result.get("matches", [])}
    assert "tracedecay_search" in match_names, search_result
    described = json.loads(
        dispatch_tool_describe(
            {"name": "tracedecay_search"}, current_tool_defs=raw_tool_defs
        )
    )
    assert described.get("name") == "tracedecay_search", described
    underlying, arguments, error = resolve_underlying_call(
        {
            "name": "tracedecay_search",
            "arguments": {"query": "register skill"},
        }
    )
    assert (underlying, arguments, error) == (
        "tracedecay_search",
        {"query": "register skill"},
        None,
    )
    ok("TraceDecay tools participate in stock progressive tool discovery")

    # 2. Exercise the real host selector and compressor. Registering a no-op
    # plugin engine here would silently disable native automatic compaction.
    from hermes_cli.config import load_config
    from agent.context_compressor import ContextCompressor

    config = load_config()
    engine_name = (config.get("context") or {}).get("engine") or "compressor"
    assert engine_name == "compressor", f"context.engine = {engine_name!r}"
    assert get_plugin_context_engine() is None
    agent = stock_agent(["tracedecay", "memory"])
    compressor = agent.context_compressor
    assert isinstance(compressor, ContextCompressor), type(compressor)
    assert compressor.should_compress(1000) is False
    assert compressor.should_compress(compressor.threshold_tokens) is True
    ok("stock Hermes retains native compaction and responds to context pressure")

    from tools.registry import registry

    def lcm_status():
        raw = registry.dispatch(
            "lcm_status", {}, session_id="stock-check-session", project_root=project_root,
        )
        return decoded_tool_result(raw, plugin)

    lcm_status_argv = []
    real_subprocess_run = plugin.tools.subprocess.run
    try:
        def capture_lcm_status_argv(argv, *args, **kwargs):
            if "tracedecay_lcm_status" in argv:
                lcm_status_argv.append(argv)
            return real_subprocess_run(argv, *args, **kwargs)

        plugin.tools.subprocess.run = capture_lcm_status_argv
        status = lcm_status()
    finally:
        plugin.tools.subprocess.run = real_subprocess_run
    assert lcm_status_argv, "registered reader did not invoke tracedecay_lcm_status"
    status_payload = json.loads(assert_lcm_status_argv(lcm_status_argv[-1], project_root))
    assert status_payload == {
        "provider": "hermes",
        "session_id": "stock-check-session",
        "format": "json",
    }, status_payload
    assert_decoded_result(status, "status")
    if status.get("status") == "not_ingested":
        assert status.get("store_exists") is False, status
        ok("lcm_status dispatch round-trips", "not_ingested before transcript sync")
    else:
        assert status.get("session_id") == "stock-check-session", status
        ok("lcm_status dispatch round-trips")

    messages = [
        {"role": "user", "content": "hello"},
        {"role": "assistant", "content": "hello from the assistant"},
    ]
    # 3. Memory provider: stock discovers providers via plugins/memory and the
    #    memory.provider config key (the general PluginContext has no
    #    register_memory_provider, so this is the only stock activation path).
    from plugins.memory import _get_active_memory_provider, load_memory_provider

    assert _get_active_memory_provider() == "tracedecay"
    ok("config.yaml selects memory.provider: tracedecay")

    provider = load_memory_provider("tracedecay")
    assert provider is not None, "stock plugins/memory failed to load tracedecay"
    from agent.memory_provider import MemoryProvider

    assert isinstance(provider, MemoryProvider)
    assert provider.name == "tracedecay"
    assert provider.is_available() is True
    ok("memory provider discovered and available on stock")

    provider.initialize("stock-check-session", project_root=project_root)
    verify_memory_schemas(agent, plugin)
    verify_memory_routing(agent, plugin, project_root)

    assert_tool_dispatch_success(
        model_call(
            agent,
            "fact_store",
            {
                "action": "add",
                "content": "stock hermes integration verified",
                "category": "decision",
                "format": "json",
            },
        )
    )
    found = plugin.call_tracedecay_json(
        "tracedecay_fact_store_search",
        {
            "query": "stock hermes integration",
            "limit": 1,
            "format": "json",
        },
        project_root=project_root,
    )
    assert_decoded_result(found, "hits", "owner")
    assert len(found.get("hits") or []) >= 1, found
    ok("memory fact add/search round-trips through the binary")

    # Passive-ingest / recall hooks (sync_turn, queue_prefetch, on_memory_write)
    # run before a second project is opened. Opening project-two saturates the
    # retained LCM authority long enough that grep cannot admit work.
    assert provider.prefetch("stock hermes integration") == ""
    provider.queue_prefetch("stock hermes integration")
    deadline = time.time() + 15
    prefetched = ""
    while time.time() < deadline and not prefetched:
        prefetched = provider.prefetch("stock hermes integration")
        time.sleep(0.1)
    assert "stock hermes integration" in prefetched, prefetched
    ok("queue_prefetch recalls stored facts for the next prefetch")
    provider.on_memory_write(
        "add", "memory", "stock on-memory-write mirror fact", {"session_id": "s"}
    )
    mirrored = call_when_ready(
        lambda: plugin.call_tracedecay_json(
            "tracedecay_fact_store_search",
            {
                "query": "on-memory-write mirror",
                "limit": 1,
                "format": "json",
            },
            project_root=project_root,
        )
    )
    assert_decoded_result(mirrored, "hits", "owner")
    assert len(mirrored.get("hits") or []) >= 1, mirrored
    ok("on_memory_write mirrors built-in memory writes")

    # A second Hermes session rooted in another registered project must get a
    # distinct provider instance and fact shard. This is the gateway/Desktop
    # routing invariant that prevents one project's memories leaking into
    # another project.
    other_project = os.path.join(os.path.dirname(project_root), "project-two")
    os.makedirs(other_project, exist_ok=True)
    with open(os.path.join(other_project, "README.md"), "w", encoding="utf-8") as handle:
        handle.write("# project two\n")
    subprocess.run(["git", "init", "-q"], cwd=other_project, check=True)
    subprocess.run(["git", "add", "-A"], cwd=other_project, check=True)
    subprocess.run(
        [
            "git",
            "-c",
            "user.email=ci@tracedecay",
            "-c",
            "user.name=ci",
            "commit",
            "-qm",
            "init",
        ],
        cwd=other_project,
        check=True,
    )
    init_result = subprocess.run(
        [loaded.module.tools.TRACEDECAY_BIN, "init"],
        cwd=other_project,
        check=False,
        capture_output=True,
        text=True,
    )
    assert init_result.returncode == 0 or "already initialized" in (
        init_result.stdout + init_result.stderr
    ).lower(), init_result.stderr
    other_provider = load_memory_provider("tracedecay")
    assert other_provider is not None and other_provider is not provider
    other_provider.initialize("stock-check-session-two", project_root=other_project)
    assert provider.project_root != other_provider.project_root, (
        provider.project_root,
        other_provider.project_root,
    )
    isolation_marker = "stock hermes project two isolated"
    assert_tool_dispatch_success_when_ready(
        lambda: other_provider.handle_tool_call(
            "fact_store",
            {
                "action": "add",
                "content": isolation_marker,
                "category": "decision",
                "format": "json",
            },
        )
    )
    first_project_result = plugin.call_tracedecay_json(
        "tracedecay_fact_store_list",
        {"limit": 200, "format": "json"},
        project_root=project_root,
    )
    second_project_result = plugin.call_tracedecay_json(
        "tracedecay_fact_store_list",
        {"limit": 200, "format": "json"},
        project_root=other_project,
    )
    assert_decoded_result(first_project_result, "facts", "owner")
    assert_decoded_result(second_project_result, "facts", "owner")
    first_contents = {
        item.get("fact", item).get("content") for item in first_project_result.get("facts", [])
    }
    second_contents = {
        item.get("fact", item).get("content") for item in second_project_result.get("facts", [])
    }
    assert isolation_marker not in first_contents, first_project_result
    assert isolation_marker in second_contents, second_project_result
    other_selector = {"project_id": second_project_result["owner"]["project_id"]}
    selected = decoded_tool_result(model_call(agent, "fact_store", {
        "action": "search", "query": isolation_marker, "project_selector": other_selector,
    }), plugin)
    assert any(hit["fact"]["content"] == isolation_marker for hit in selected["hits"]), selected
    cross_effect = json.loads(model_call(agent, "fact_store", {
        "action": "add", "content": "cross-project refusal fixture", "project_selector": other_selector,
    }))
    assert "requires the active project" in cross_effect["error"], cross_effect
    ok("memory facts remain isolated between Hermes session projects")

    # 4. Graph tool dispatch through generated tools.py against the real cwd,
    #    never the Hermes plugin/config directory.
    graph_status = plugin.call_tracedecay_json("tracedecay_status", {})
    assert_decoded_result(graph_status, "project_root", "code_index_freshness")
    assert os.path.realpath(graph_status["project_root"]) == os.path.realpath(
        project_root
    ), graph_status
    freshness = graph_status.get("code_index_freshness") or {}
    assert freshness.get("status") in ("current", "warming"), graph_status
    ok(
        "graph tool dispatch round-trips against the working project",
        f"freshness={freshness.get('status')}",
    )
    command_status = plugin._tracedecay_status(hermes_home=hermes_home)
    assert isinstance(command_status, str) and command_status.startswith(
        "tracedecay status:\n"
    ), command_status
    assert "project:" in command_status, command_status
    ok("registered /tracedecay_status command renders the mounted graph result")
    assert project_root != hermes_home
    ok("Hermes home does not select the TraceDecay project", project_root)

    provider.sync_turn(
        "hello", "hello from the assistant", session_id="stock-check-session", messages=messages
    )
    ingest_deadline = time.time() + 30
    ingest_status = lcm_status()
    while time.time() < ingest_deadline and (
        not isinstance(ingest_status, dict)
        or ingest_status.get("status") in (None, "not_ingested")
        or _retryable_retained_pressure(ingest_status)
    ):
        time.sleep(0.25)
        ingest_status = lcm_status()
    assert isinstance(ingest_status, dict), ingest_status
    assert ingest_status.get("status") not in (None, "not_ingested"), ingest_status
    grep = call_when_ready(
        lambda: plugin.call_tracedecay_json(
            "tracedecay_lcm_grep",
            {
                "provider": "hermes",
                "session_id": "stock-check-session",
                "query": "hello",
                "scope": "all",
            },
            project_root=project_root,
        ),
        timeout_seconds=30,
    )
    assert_decoded_result(grep, "status", "hits", "provider", "query")
    assert grep["provider"] == "hermes", grep
    assert grep["query"] == "hello", grep
    assert isinstance(grep["hits"], list), grep
    ok("sync_turn ingests the turn into the LCM raw store")
    second_session = "stock-check-session-other"
    provider.sync_turn("hello from the other conversation", "hello again", session_id=second_session)
    alternate = call_when_ready(lambda: plugin.call_tracedecay_json("tracedecay_lcm_status", {
        "provider": "hermes", "session_id": second_session,
    }, project_root=project_root), timeout_seconds=30)
    assert alternate.get("status") == "ok", alternate
    verify_lcm_aliases(agent, plugin)
    verify_approvals(agent, plugin, PluginContext(loaded.manifest, manager), active=True)

    print(f"1..{PASS}")
    print(f"stock hermes integration: all {PASS} checks passed")


if __name__ == "__main__":
    main()
