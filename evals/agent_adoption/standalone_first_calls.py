"""First requests and evidence checks for the Effect standalone fixtures."""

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
    return graph(operation, "symbol", symbol(name, path), "nodes", *names, **options)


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

# The evidence is a fact from the fixture that the first response must contain.
# A task can still require follow-up calls or ordinary source and Git reads.
FIRST_CALLS = {
    "affected_tests_reserve_stock": related("tests", "compute_total", PRICING, "total_of_two_items"),
    "analysis_blast_radius_check_availability": related("impact", "check_availability", INVENTORY, "reserve_stock"),
    "analysis_coupling_orders_module": graph("dependencies", "filePath", ORDERS, "nodes", "reserve_stock",
                                               direction="imports"),
    "analysis_tests_before_pricing_change": related("tests", "compute_total", PRICING, "total_of_two_items"),
    "analysis_unsafe_panic_audit": source("raw_total_len", AUDIT, "unsafe"),
    "architecture_map": (SURVEY, {"directory": "src", "offset": 0, "branches": False, "filesOnly": True},
                         "entries", (INVENTORY, ORDERS, PRICING)),
    "diag_index_health_check": (GRAPH, {"operation": "status"}, "index", ("partial",)),
    "diag_todo_inventory": source("raw_total_len", AUDIT, "TODO"),
    "edit_insert_average_unit_price": source("compute_total", PRICING, "fn compute_total"),
    "edit_move_compute_grand_total_out": source("compute_grand_total", PRICING, "fn compute_grand_total"),
    "edit_rename_check_availability_safely": related("references", "check_availability", INVENTORY, "reserve_stock"),
    "edit_replace_discount_cap_value": source("apply_discount", DISCOUNT, "fn apply_discount"),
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
    "nav_find_symbol_compute_total": graph("search", "text", "compute_total", "matches", "compute_total", PRICING),
    "nav_half_remembered_availability_check": graph("search", "text", "availability", "matches", "check_availability"),
    "nav_how_discount_cap_works": source("apply_discount", DISCOUNT, "25", "capped"),
    "nav_pricing_file_outline": outline(PRICING, "LineItem", "compute_total", "compute_grand_total"),
    "nav_read_apply_discount_body": source("apply_discount", DISCOUNT, "fn apply_discount", "capped"),
    "nav_structural_reserve_stock_call_shape": related("references", "reserve_stock", INVENTORY, ORDERS),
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
    "analysis_dead_code_hunt": "Dead-code hints exclude the exported function in this fixture.",
    "analysis_health_scorecard": "No repository-wide health scorecard or duplicate-body query.",
    "diag_build_failure_plain_english": "MCP has no compiler diagnostic command.",
    "diag_registered_projects": "MCP binds one checkout and cannot list a project registry.",
    "diagnostics_build_error": "MCP has no compiler diagnostic command.",
    "mem_record_new_decision": "MCP is read-only. The CLI can save a decision with a source citation.",
    "scope_branch_pricing_notes": "MCP does not compare two named Git refs or prove merge ancestry.",
}
