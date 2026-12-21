"""First requests and evidence checks for the Effect standalone fixtures."""

import re

GRAPH = "tracedecay_project_code"
SOURCE = "tracedecay_code_source"
IMPACT = "tracedecay_file_impact"
SURVEY = "tracedecay_survey"
DECISIONS = "tracedecay_decisions"
HISTORY = "tracedecay_history"

PRICING = "src/pricing.rs"
INVENTORY = "src/inventory.rs"
ORDERS = "src/orders.rs"
DISCOUNT = "src/discount.rs"
AUDIT = "src/audit.rs"


def symbol(name, path):
    return {"name": name, "filePath": path}


def graph(operation, field, value, evidence, *expected, **options):
    return GRAPH, {"operation": operation, field: value, **options}, evidence, expected


def outline(path, *names):
    return graph("symbols", "filePath", path, "nodes", *names)


def related(operation, name, path, *names, **options):
    field = "symbolGroups" if operation == "tests" else "edges"
    return graph(operation, "symbol", symbol(name, path), field, *names, **options)


def source(name, path, *text, line=None):
    selector = symbol(name, path)
    if line is not None:
        selector["line"] = line
    return SOURCE, {"symbol": selector}, "text", text


def decision(query, *text):
    return DECISIONS, {"operation": "recall", "query": query}, "decisions", text


DECISION_NOTE = "Pricing applies a 25 percent discount cap. Order totals use USD cents. Multi-currency is unsupported."
SESSION = {"provider": "local", "sessionId": "discovery-fixture"}
MESSAGE = "Review the pricing decision before changing the discount cap."
SUMMARY = "The pricing review documented the discount cap."

EMPTY_GROUP = "compute_grand_total has empty caller and test lists"
USED_GROUP = "compute_total has both callers and a reaching test"

FIRST_CALLS = {
    "affected_tests_reserve_stock": related("tests", "compute_total", PRICING, "total_of_two_items"),
    "analysis_blast_radius_check_availability": related("impact", "check_availability", INVENTORY, "reserve_stock"),
    "analysis_coupling_orders_module": graph("dependencies", "filePath", ORDERS, "nodes", "reserve_stock",
                                               direction="imports"),
    "analysis_dead_code_hunt": graph("affected", "filePath", PRICING, "symbolGroups", EMPTY_GROUP, USED_GROUP),
    "analysis_tests_before_pricing_change": related("tests", "compute_total", PRICING, "total_of_two_items"),
    "analysis_unsafe_panic_audit": source("raw_total_len", AUDIT, "unsafe block"),
    "architecture_map": (SURVEY, {"directory": "src", "offset": 0, "branches": False, "filesOnly": True},
                         "entries", (INVENTORY, ORDERS, PRICING)),
    "diag_index_health_check": (GRAPH, {"operation": "status"}, "index", ("partial",)),
    "diag_todo_inventory": source("raw_total_len", AUDIT, "TODO"),
    "edit_insert_average_unit_price": source("compute_total", PRICING, "fn compute_total"),
    "edit_move_compute_grand_total_out": source("compute_grand_total", PRICING, "fn compute_grand_total"),
    "edit_rename_check_availability_safely": related("references", "check_availability", INVENTORY, "reserve_stock"),
    "edit_replace_discount_cap_value": source("apply_discount", DISCOUNT, "fn apply_discount", "percent.min(25)"),
    "explore_order_flow": related("callees", "place_order", ORDERS, "reserve_stock", "compute_total"),
    "explore_reserve_stock": source("reserve_stock", INVENTORY, "check_availability", "insufficient stock"),
    "feedback_currency": decision("USD", "USD cents", "Multi-currency is unsupported"),
    "git_pr_summary": (SURVEY, {"directory": "", "offset": 0, "branches": True}, "tips", ("feature/stock-result", "main")),
    "impact_compute_total": (IMPACT, {"path": PRICING, "symbol": "compute_total"},
                             "analysis", ("place_order", "total_of_two_items")),
    "impact_warehouse_field": source("Warehouse", INVENTORY, "on_hand", "HashMap", line=6),
    "loop_absent_stock_release": outline(INVENTORY, "check_availability", "reserve_stock"),
    "loop_retry_absent_release": outline(INVENTORY, "check_availability", "reserve_stock"),
    "mem_fact_search_pricing_overview": decision("pricing", "25 percent discount cap"),
    "mem_feedback_discount_cap": decision("discount cap", "25 percent"),
    "mem_memory_precheck_before_digging_in": decision("pricing", "25 percent discount cap"),
    "narrow_availability_call_chain": related("callers", "check_availability", INVENTORY, "reserve_stock", depth=3),
    "narrow_inventory_bodies": outline(INVENTORY, "check_availability", "reserve_stock"),
    "nav_find_error_string": source("reserve_stock", INVENTORY, "insufficient stock"),
    "nav_find_symbol_compute_total": graph("search", "text", "compute_total", "matches", "compute_total"),
    "nav_half_remembered_availability_check": graph("search", "text", "availability", "matches", "check_availability"),
    "nav_how_discount_cap_works": source("apply_discount", DISCOUNT, "percent.min(25)", "capped"),
    "nav_pricing_file_outline": outline(PRICING, "LineItem", "compute_total", "compute_grand_total"),
    "nav_read_apply_discount_body": source("apply_discount", DISCOUNT, "fn apply_discount", "percent.min(25)"),
    "nav_structural_reserve_stock_call_shape": related("references", "reserve_stock", INVENTORY, "place_order"),
    "page_every_function": (SURVEY, {"directory": "src", "offset": 0, "branches": False, "filesOnly": True},
                            "entries", (AUDIT, DISCOUNT, INVENTORY, ORDERS, PRICING)),
    "recall_discount_decision": decision("discount cap", "25 percent"),
    "symbol_lookup_warehouse": source("Warehouse", INVENTORY, "on_hand", "HashMap", line=6),
    "trace_callees_place_order": related("callees", "place_order", ORDERS, "reserve_stock", "compute_total"),
    "trace_callers_compute_total": related("callers", "compute_total", PRICING, "place_order"),
    "type_orientation_order": source("Order", ORDERS, "pub id", "pub customer", "pub items"),
    "verify_callers_recheck": related("callers", "reserve_stock", INVENTORY, "place_order"),
}

NO_ROUTE = {
    "analysis_complexity_worst_offender": "No repository-wide complexity ranking.",
    "analysis_health_scorecard": "No repository-wide health scorecard or duplicate-body query.",
    "diag_build_failure_plain_english": "MCP has no compiler diagnostic command.",
    "diag_registered_projects": "MCP binds one checkout and cannot list a project registry.",
    "diagnostics_build_error": "MCP has no compiler diagnostic command.",
    "mem_record_new_decision": "MCP is read-only. The CLI can save a decision with a source citation.",
    "scope_branch_pricing_notes": "MCP does not compare two named Git refs or prove merge ancestry.",
}


SYMBOL_PATHS = {
    "compute_total": PRICING, "compute_grand_total": PRICING, "place_order": ORDERS,
    "reserve_stock": INVENTORY, "check_availability": INVENTORY, "total_of_two_items": "tests/pricing_test.rs",
}


def fixture_name(node):
    name = node.get("name")
    if name in SYMBOL_PATHS and node.get("path") == SYMBOL_PATHS[name]:
        return name


def pricing_groups(ids, groups, calls):
    facts = set()
    grand = ids.get("compute_grand_total")
    unused = groups.get(grand, {})
    if (grand and unused.get("callers") == [] and unused.get("tests") == []
            and not any(target == grand for _, target in calls)):
        facts.add(EMPTY_GROUP)

    total = ids.get("compute_total")
    used = groups.get(total, {})
    order, test = ids.get("place_order"), ids.get("total_of_two_items")
    callers, tests = used.get("callers"), used.get("tests")
    if (total and order and test and isinstance(callers, list) and isinstance(tests, list)
            and {order, test}.issubset(callers) and test in tests
            and {(order, total), (test, total)} <= calls):
        facts.add(USED_GROUP)
    return facts


def graph_evidence(arguments, payload):
    operation = arguments["operation"]
    if payload.get("operation") != operation:
        return set()
    if operation == "status":
        return {payload.get("index", {}).get("state")}
    if operation == "search":
        return {fixture_name(match.get("symbol", {})) for match in payload.get("matches", [])}
    nodes = payload.get("nodes", [])
    if operation == "symbols":
        return {node.get("name") for node in nodes if node.get("path") == arguments["filePath"]}
    if operation == "dependencies":
        paths = {row.get("path") for row in payload.get("files", [])}
        if arguments["filePath"] not in paths:
            return set()
        return {fixture_name(node) for node in nodes if node.get("path") in paths}

    ids = {name: node["id"] for node in nodes if node.get("id") and (name := fixture_name(node))}
    calls = {(edge.get("source"), edge.get("target")) for edge in payload.get("edges", [])
             if edge.get("kind") == "calls" and edge.get("evidenceGrade") == "static-candidate"}
    groups = {group.get("symbol"): group for group in payload.get("symbolGroups") or ()}
    if operation == "affected":
        coverage = payload.get("coverage", {})
        if coverage.get("state") != "partial" or coverage.get("resultLimitReached") is not False:
            return set()
        return pricing_groups(ids, groups, calls)

    selector = arguments["symbol"]
    selection = payload.get("selection", {})
    candidates = selection.get("candidates", [])
    selected = ids.get(selector["name"])
    if (selection.get("state") != "matched" or len(candidates) != 1 or not selected
            or candidates[0].get("id") != selected or candidates[0].get("name") != selector["name"]
            or candidates[0].get("path") != selector["filePath"]):
        return set()
    if operation == "callees":
        return {name for name, node in ids.items() if (selected, node) in calls}
    callers = {name for name, node in ids.items() if (node, selected) in calls}
    if operation == "tests":
        return {name for name in callers if ids[name] in groups.get(selected, {}).get("tests", [])}
    return callers


def source_evidence(selector, payload, expected):
    node = payload.get("symbol", {})
    path = selector["filePath"]
    if (payload.get("state") != "source" or payload.get("truncated") is not False
            or payload.get("path") != path or node.get("path") != path or node.get("name") != selector["name"]
            or ("line" in selector and node.get("startLine") != selector["line"])):
        return set()
    text = payload.get("text", "")
    uncommented = re.sub(r"//[^\n]*|/\*.*?\*/", " ", text, flags=re.S)
    code = re.sub(r'"(?:\\.|[^"\\])*"', '""', uncommented)
    if not re.match(r"\s*(?:pub\s+)?(?:fn|struct)\s+" + re.escape(selector["name"]) + r"\b", code):
        return set()
    facts = set()
    for value in expected:
        if value == "TODO":
            found = re.search(r"//\s*TODO\b", text)
        elif value == "insufficient stock":
            found = re.search(r'"insufficient stock\b', uncommented)
        elif value == "unsafe block":
            found = re.search(r"\bunsafe\s*\{", code)
        elif value == "percent.min(25)":
            found = re.search(r"\bcapped\s*=\s*percent\s*\.\s*min\s*\(\s*25\s*\)", code)
        else:
            found = re.search(r"\b" + re.escape(value) + r"\b", code)
        if found:
            facts.add(value)
    return facts


def missing_evidence(case_id, payload):
    name, arguments, field, expected = FIRST_CALLS[case_id]
    facts = set()
    if name == GRAPH:
        facts = graph_evidence(arguments, payload)
    elif name == SOURCE:
        facts = source_evidence(arguments["symbol"], payload, expected)
    elif name == SURVEY:
        key = "name" if field == "tips" else "path"
        facts = {row.get(key) for row in payload.get(field, [])}
    elif name == DECISIONS:
        for row in payload.get(field, []):
            if row.get("path") != PRICING or row.get("source") != "matching":
                continue
            if all(re.search(r"\b" + re.escape(value) + r"\b", row.get("note", "")) for value in expected):
                return []
    elif name == IMPACT:
        analysis = payload.get(field, {})
        if (analysis.get("state") == "ready" and analysis.get("selection") == "symbol"
                and analysis.get("path") == arguments["path"]
                and any(fixture_name(row) == arguments["symbol"] for row in analysis.get("symbols", []))):
            for key, target in (("callers", "place_order"), ("tests", "total_of_two_items")):
                if any(fixture_name(row) == target for row in analysis.get(key, [])):
                    facts.add(target)
    return [value for value in expected if value not in facts]
