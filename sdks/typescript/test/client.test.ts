import { once } from "node:events";
import { readFileSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";

import { describe, expect, it } from "vitest";

import {
  OPERATIONS,
  type NativeWorktreeSurfaceResultV1,
  type OperationApplicationDistributionResult,
  type PrimitiveSearchFreshnessV1,
} from "../src/operations";
import {
  OPERATION_TERMINATIONS,
  decodeCanonicalSchema,
  decodeHttpSuccessEnvelope,
  factStoreCurateReceiptMatches,
  isHttpProblemEnvelope,
  type HttpSuccessEnvelope,
  type PageState,
} from "../src/types";

import {
  TraceDecayAbortError,
  TraceDecayDisconnectedError,
  TraceDecayDeniedError,
  TraceDecayMalformedResponseError,
  TraceDecayProtocolError,
  TraceDecayResetRequiredError,
  TraceDecayStaleError,
  TraceDecayUnavailableError,
  TraceDecayUnsupportedError,
  createClient as createSdkClient,
  type ClientOptions,
  type OperationRequestOptions,
} from "../src/client";
import { addonPath } from "./support/daemon";

/** Every client in this suite drives the built native binding. */
function createClient(options: ClientOptions) {
  return createSdkClient({ addon: addonPath(), ...options });
}

/**
 * Canonical problems derived from typed details. The Rust SDK suite proves
 * each entry is `ApplicationProblem::from_detail` of its detail.
 */
const CANONICAL_DETAILED_PROBLEMS = (JSON.parse(readFileSync(new URL(
  "../../../crates/tracedecay-sdk/tests/fixtures/problem-details.json",
  import.meta.url,
), "utf8")) as {
  problems: Array<{
    detail: { kind: string } & Record<string, unknown>;
    kind: string;
    code: string;
    message: string;
    retry: string;
    legal_actions: string[];
  }>;
}).problems;

/** A wire problem envelope for a canonical detail, optionally with a substituted detail. */
function detailedProblemEnvelope(detailKind: string, detail?: unknown) {
  const canonical = CANONICAL_DETAILED_PROBLEMS.find((problem) => problem.detail.kind === detailKind);
  if (canonical === undefined) throw new Error(`no canonical problem for detail ${detailKind}`);
  return problemEnvelope(canonical.kind, canonical.code, {
    bindingId: "binding.http.workflows.v1",
    retry: canonical.retry,
    retryable: canonical.retry !== "never",
    legalActions: canonical.legal_actions,
    diagnostic: { code: canonical.code, message: canonical.message },
    detail: detail ?? canonical.detail,
    ...(canonical.retry === "after_delay"
      ? { retryAfterMillis: (canonical.detail.retry_after_millis ?? 250) as number }
      : {}),
  });
}

type RequestHandler = (
  request: IncomingMessage,
  response: ServerResponse,
  body: string,
) => void | Promise<void>;

const RECEIPT = {
  started_at: 10,
  ended_at: 20,
  effective_deadline: { expires_at: 30 },
  cancellation: null,
  budget: {
    units_consumed: 1,
    bytes_consumed: 2,
    elapsed_micros: 3,
  },
  termination: "completed",
  future_receipt_field: "preserved",
};

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

async function canonicalDigest(value: unknown): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(canonicalJson(value)),
  );
  return `sha256:${Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0")).join("")}`;
}

function successEnvelope(payload: unknown, cursor: unknown = null) {
  return {
    kind: "success",
    value: {
      binding_id: "binding.http.workflows.v1",
      contract: {
        schema_id: "schema.application.retained.workflows.result",
        schema_revision: 1,
      },
      request_id: "request.http.1",
      scope: {
        project_id: "project.sdk",
        future_scope_field: true,
      },
      outcome: {
        outcome: "evidence",
        value: {
          temporal: {},
          authority: {},
          evidence_authorities: [],
          coverage: {},
          omissions: [],
          scores: [],
          contributions: [],
          page: {
            sort_contract_id: "sort.sdk-test",
            sort_revision: 1,
            total: 1,
            returned: 1,
            cursor,
            expires_at: null,
          },
          payload,
          execution: structuredClone(RECEIPT),
          future_outcome_field: "preserved",
        },
      },
      future_envelope_field: "preserved",
    },
  };
}

async function curatorScope() {
  return {
    project_id: "project.sdk",
    repository_id: "repository.sdk",
    worktree_id: "worktree.sdk",
    reference: null,
    scope_digest: await canonicalDigest([
      "tracedecay.application.scope.v1", "project.sdk", "repository.sdk", "worktree.sdk", null,
    ]),
  };
}

/** The `fact_store_curate` answer at admission: a pending effect receipt. */
async function curateSuccessEnvelope(payload: unknown) {
  const envelope = successEnvelope(payload);
  return {
    ...envelope,
    value: {
      ...envelope.value,
      binding_id: "binding.http.fact_store_curate.v1",
      contract: {
        schema_id: "schema.application.retained.fact-store-curate.result",
        schema_revision: 1,
      },
      request_id: "request.sdk.curate",
      scope: await curatorScope(),
      outcome: {
        outcome: "effect",
        value: {
          effect_id: "effect.retained.fact_store_curate.request.sdk.curate",
          effect_class: "administrative",
          idempotency_key: "idempotency.retained.fact_store_curate.sdk",
          authority: {},
          expected_state: "sha256:" + "0".repeat(64),
          reconciliation: "pending",
          receipt: { outcome: "effect_unknown", committed_state: null },
          payload,
          execution: { ...structuredClone(RECEIPT), termination: "effect_unknown" },
        },
      },
    },
  };
}

/** A retained fact-store evidence envelope for the named HTTP binding. */
function factStoreEnvelope(
  operation: "fact_store_search" | "fact_store_list",
  payload: unknown,
  cursor: unknown,
) {
  const envelope = successEnvelope(payload, cursor);
  envelope.value.binding_id = `binding.http.${operation}.v1`;
  envelope.value.contract.schema_id =
    `schema.application.retained.${operation.replaceAll("_", "-")}.result`;
  return envelope;
}

function evidencePage(envelope: HttpSuccessEnvelope<unknown>): PageState {
  if (envelope.outcome.outcome !== "evidence") {
    throw new Error(`expected evidence, received ${envelope.outcome.outcome}`);
  }
  return envelope.outcome.value.page;
}

function problemEnvelope(
  kind: string,
  code: string,
  options: {
    bindingId?: string;
    retry?: string;
    retryable?: boolean;
    legalActions?: string[];
    retryAfterMillis?: number | null;
    committedReceipt?: unknown;
    cancellationStage?: string | null;
    unavailableClassification?: string | null;
    executionFailureClassification?: string | null;
    diagnostic?: unknown;
    detail?: unknown;
    terminality?: string;
  } = {},
) {
  const retry = options.retry ?? "never";
  const cancellationStage =
    options.cancellationStage ??
    (kind === "cancelled" || kind === "timed_out"
      ? "before_admission"
      : null);
  const unavailableClassification =
    options.unavailableClassification ??
    (kind === "unavailable" ? "authority" : null);
  const executionFailureClassification =
    options.executionFailureClassification ??
    (kind === "execution_failed" ? "permanent" : null);
  const admitted =
    kind === "partial_effect" ||
    kind === "reset_required" ||
    kind === "execution_failed" ||
    (cancellationStage !== null && cancellationStage !== "before_admission") ||
    (unavailableClassification !== null && unavailableClassification !== "authority");
  const diagnostic =
    options.diagnostic !== undefined
      ? options.diagnostic
      : kind === "not_found_or_not_authorized" ||
          kind === "cancelled" ||
          kind === "timed_out"
        ? null
        : { code, message: code };
  // Kinds without a diagnostic carry their own canonical code and safe message.
  const safeMessages: Record<string, string> = {
    not_found_or_not_authorized: "The requested resource was not found or is not authorized",
    cancelled: cancellationStage === "before_admission"
      ? "The request was cancelled before admission"
      : "The admitted request was cancelled",
    timed_out: cancellationStage === "before_admission"
      ? "The request timed out before admission"
      : "The admitted request timed out",
  };
  const canonicalCode = diagnostic === null && kind in safeMessages ? kind : code;
  const message = diagnostic === null && kind in safeMessages
    ? safeMessages[kind]
    : (diagnostic as { message?: string } | null)?.message ?? code;
  const value: Record<string, unknown> = {
    contract: {
      schema_id: "schema.application.problem",
      schema_revision: 1,
    },
    request_id: `request.${code}`,
    problem: {
      revision: 1,
      kind,
      code: canonicalCode,
      message,
      diagnostic,
      detail: options.detail ?? null,
      committed_receipt: options.committedReceipt ?? null,
      owning_layer: "application",
      terminality:
        options.terminality ??
        (admitted ? "admitted_terminal" : "pre_admission"),
      retryable: options.retryable ?? false,
      retry,
      retry_scope:
        retry === "never"
          ? null
          : retry === "same_request" || retry === "after_delay"
            ? "same_request"
            : retry === "after_revalidate"
              ? "fresh_request"
              : "same_operation",
      retry_after_millis: options.retryAfterMillis ?? null,
      cancellation_stage: cancellationStage,
      unavailable_classification: unavailableClassification,
      execution_failure_classification: executionFailureClassification,
      request_id: `request.${code}`,
      // The daemon traces a problem under its request identity.
      trace_id: `request.${code}`,
      details: [],
      legal_actions: options.legalActions ?? [],
      coverage: null,
    },
  };
  if (options.bindingId !== undefined) {
    value.binding_id = options.bindingId;
  }
  return { kind: "problem", value };
}

function requestThroughTransport(
  client: ReturnType<typeof createClient>,
  options: OperationRequestOptions = {},
): Promise<HttpSuccessEnvelope<unknown>> {
  return client.operations.application_workflows({}, options);
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function listen(handlers: RequestHandler[]): Promise<{
  server: Server;
  baseUrl: string;
  requests: IncomingMessage[];
}> {
  const requests: IncomingMessage[] = [];
  let index = 0;
  const server = createServer(async (request, response) => {
    requests.push(request);
    const handler = handlers[index];
    index += 1;
    if (handler === undefined) {
      response.writeHead(500, { "content-type": "text/plain" });
      response.end(`unexpected request ${index}: ${request.url}`);
      return;
    }
    try {
      await handler(request, response, await readBody(request));
    } catch (error) {
      response.destroy(error instanceof Error ? error : new Error(String(error)));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("test server did not bind a TCP address");
  }
  return {
    server,
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
  };
}

async function withServer(
  handlers: RequestHandler[],
  run: (baseUrl: string, requests: IncomingMessage[]) => Promise<void>,
): Promise<void> {
  const fixture = await listen(handlers);
  try {
    await run(fixture.baseUrl, fixture.requests);
  } finally {
    fixture.server.closeAllConnections();
    fixture.server.close();
    await once(fixture.server, "close");
  }
}

const OPEN_EVENT = {
  event: "open",
  data: {
    correlation_id: "request.operation",
    frontier: {
      next_sequence: 0,
      retained_from_sequence: 0,
      resume_token: "resume",
    },
  },
};
const RESUME_URL =
  "/projects/project.sdk/application/operations/request.operation/events?next_sequence=0&resume_token=resume";

const openThenEof: RequestHandler = (_request, response) => {
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.end(["event: open", `data: ${JSON.stringify(OPEN_EVENT)}`, "", ""].join("\n"));
};

const refuseConnection: RequestHandler = (request) => {
  request.socket.destroy();
};

function json(
  response: ServerResponse,
  status: number,
  value: unknown,
): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
}

describe("canonical JSON Schema decoding", () => {
  it("enforces integer formats and rejects unsafe numbers", () => {
    const uint32 = { type: "integer", format: "uint32" } as const;
    const uint64 = { type: "integer", format: "uint64" } as const;
    const int64 = { type: "integer", format: "int64" } as const;

    expect(decodeCanonicalSchema(4_294_967_295, uint32)).toBe(4_294_967_295);
    expect(decodeCanonicalSchema(Number.MAX_SAFE_INTEGER, uint64)).toBe(
      Number.MAX_SAFE_INTEGER,
    );
    expect(decodeCanonicalSchema(Number.MIN_SAFE_INTEGER, int64)).toBe(
      Number.MIN_SAFE_INTEGER,
    );
    expect(() => decodeCanonicalSchema(4_294_967_296, uint32)).toThrow(
      "value is outside uint32",
    );
    expect(() => decodeCanonicalSchema(-1, uint64)).toThrow(
      "value is outside safely representable uint64",
    );
    expect(() =>
      decodeCanonicalSchema(Number.MAX_SAFE_INTEGER + 1, uint64),
    ).toThrow("value must be integer");
    expect(() => decodeCanonicalSchema(true, uint64)).toThrow(
      "value must be integer",
    );
  });

  it("treats key order as insignificant when rejecting duplicate items", () => {
    const schema = {
      type: "array",
      uniqueItems: true,
      items: { type: "object" },
    } as const;
    expect(() =>
      decodeCanonicalSchema(
        [
          { alpha: 1, beta: 2 },
          { beta: 2, alpha: 1 },
        ],
        schema,
      ),
    ).toThrow("value contains duplicate items");

    expect(
      decodeCanonicalSchema(
        [
          { index: 0, label: "item" },
          { index: 1, label: "item" },
          { index: 2, label: "item" },
        ],
        schema,
      ),
    ).toEqual([
      { index: 0, label: "item" },
      { index: 1, label: "item" },
      { index: 2, label: "item" },
    ]);
  });
});

describe("TraceDecayClient generated operation bindings", () => {
  it("decodes the worktree freshness verdict a graph read opens with", async () => {
    const possiblyStale = {
      state: "possibly_stale",
      indexing: { summary: "rebuilding generation.sdk.2", rebuild_in_flight: true },
    };
    const details = {
      id: "occurrence.sdk.main",
      name: "main",
      kind: "function",
      qualified_name: "crate::main",
      file: "src/main.rs",
      start_line: 1,
      end_line: 3,
      signature: null,
      docstring: null,
      is_async: false,
      derives: [],
      visibility: "public",
      branches: 0,
      loops: 0,
      max_nesting: 0,
      cyclomatic_complexity: 1,
      complexity_analysis: "complete",
      cost_to_expand: { body: 60, full_file: 10 },
      unresolved_calls: {
        code_generation: "generation.sdk.1",
        caller_node_id: "occurrence.sdk.main",
        file_occurrence_id: "file.sdk.main",
        file: "src/main.rs",
        outcome: { state: "complete", sites: [] },
      },
      unavailable_fields: [],
      freshness: possiblyStale,
    };
    const notFound = {
      status: "not_found",
      reason_code: "node_not_found",
      node_id: "occurrence.sdk.missing",
      message: "Node not found: occurrence.sdk.missing",
      freshness: { state: "fresh" },
    };
    const impact = {
      node_count: 0,
      complete: true,
      unavailable_fields: ["edge_count"],
      nodes: [],
      freshness: { state: "fresh" },
    };
    const responses: unknown[] = [details, notFound, impact];
    const client = createClient({
      baseUrl: "http://127.0.0.1:43123",
      projectId: "project.sdk",
      token: "sdk-secret",
      mcp: { callTool: async () => responses.shift() },
    });

    await expect(client.operations.node({ node_id: details.id })).resolves.toEqual(details);
    await expect(client.operations.node({ node_id: notFound.node_id })).resolves.toEqual(notFound);
    await expect(client.operations.impact({ node_id: details.id, max_depth: 2 })).resolves.toEqual(impact);

    const injectedReads: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
      [
        "similar",
        {
          source: {
            project_id: "x",
            repository_id: "x",
            source_generation: "x",
            snapshot_digest: "x",
            symbol_occurrence_id: "x",
            path: "x",
            body_span: { start_byte: 0, end_byte: 0 },
          },
          families: [],
          source_generation: "x",
          coverage: { status: "complete" },
        },
      ],
      [
        "redundancy",
        {
          source_generation: "x",
          ranked_by: "reviewable_source_bytes",
          families: [],
          coverage: { status: "complete", examined_families: 0, examined_members: 0 },
        },
      ],
      [
        "rename_preview",
        {
          read_only: false,
          note: "x",
          symbol: "x",
          node: { id: "x", name: "x", qualified_name: "x", kind: "x", file: "x", line: 0 },
          reference_count: 0,
          references: [],
          text_only_matches: [],
        },
      ],
      [
        "port_status",
        {
          source_dir: "x",
          target_dir: "x",
          source_count: 0,
          target_count: 0,
          matched: 0,
          unmatched: 0,
          target_only: 0,
          coverage_percent: 0,
          unmatched_by_file: {},
          matched_symbols: [],
          target_only_symbols: [],
        },
      ],
      ["port_order", { source_dir: "x", total_symbols: 0, returned: 0, levels: [], cycles: [] }],
      ["todos", { match_count: 0, by_kind: {}, markers: [] }],
      [
        "test_map",
        { covered_symbols: 0, uncovered_symbols: 0, test_files: [], coverage: [], uncovered: [] },
      ],
      [
        "test_risk",
        {
          risks: [],
          summary: {
            total_functions: 0,
            tested: 0,
            skipped: 0,
            coverage_pct: 0,
            top_risk_untested: "x",
            top_risk_unattributed: "x",
            attribution: {
              depth: 0,
              direct_unit_attributed: 0,
              closure_attributed: 0,
              trait_resolved_attributed: 0,
              public_api_attributed: 0,
              cli_entry_attributed: 0,
              total_attributed: 0,
            },
            buckets: { attributed: 0, reachable_unattributed: 0, orphan_entry: 0, excluded: 0 },
            confidence: "static_lower_bound",
            confidence_note: "x",
          },
        },
      ],
      [
        "gini",
        {
          gini: 0,
          interpretation: "x",
          total_items: 0,
          metric: "complexity",
          scope: "file",
          incomplete_complexity_symbols: 0,
          outliers: [],
        },
      ],
      ["dependency_depth", { max_depth: 0, ideal_depth: 0, depth_score: 0, chains: [] }],
      ["health", { quality_signal: 0, files_analyzed: 0 }],
      [
        "dsm",
        {
          shape: "stats",
          stats: { files: 0, edges: 0, density: 0, clusters: 0, largest_cluster: 0 },
          clusters: [],
        },
      ],
      [
        "diagnose",
        {
          diagnostics_parsed: 0,
          diagnostics_returned: 0,
          mapped_to_node: 0,
          unmapped: 0,
          truncated: false,
          published: { status: "skipped", reason: "x" },
          diagnostics: [],
        },
      ],
      ["dead_code", { dead_code_count: 0, symbols: [] }],
      [
        "circular",
        {
          cycle_count: 0,
          reported_cycle_count: 0,
          omitted_cycle_count: 0,
          limit: 0,
          member_limit: 0,
          cycles: [],
        },
      ],
      ["hotspots", { hotspot_count: 0, hotspots: [] }],
      [
        "unmounted_files",
        {
          unmounted_file_count: 0,
          returned_count: 0,
          omitted_count: 0,
          complete: false,
          ecosystems: [],
          limit: 0,
          unmounted: [],
        },
      ],
      ["rank", { edge_kind: "implements", direction: "incoming", result_count: 0, ranking: [] }],
      ["largest", { result_count: 0, ranking: [] }],
      ["coupling", { direction: "fan_in", result_count: 0, ranking: [] }],
      ["inheritance_depth", { result_count: 0, ranking: [] }],
      ["recursion", { cycle_count: 0, cycles: [] }],
      ["complexity", { formula: "x", note: "x", result_count: 0, ranking: [] }],
      [
        "doc_coverage",
        {
          total_undocumented: 0,
          returned_count: 0,
          omitted_count: 0,
          complete: false,
          limit: 0,
          file_count: 0,
          files: [],
        },
      ],
      ["god_class", { result_count: 0, ranking: [] }],
      [
        "unsafe_patterns",
        { match_count: 0, by_kind: {}, matches: [], coverage: "complete", omissions: [] },
      ],
      ["constructors", { found: false, struct: "x", message: "x", match_count: 0, sites: [] }],
      [
        "constructors",
        {
          struct: "x",
          candidate_count: 0,
          resolution_status: "unverified",
          resolution_reason: "ambiguous_simple_name",
          match_count: 0,
          sites: [],
        },
      ],
      ["field_sites", { field: "x", qualifier_applied: false, write_count: 0, write_sites: [] }],
      ["find_exact_symbol", { name: "x", count: 0, matches: [] }],
      [
        "grep",
        {
          results: [],
          match_count: 0,
          files_scanned: 0,
          truncated: false,
          coverage: { requested_domains: [], returned: 0, completeness: "complete", domains: [] },
          omissions: [],
          graph_enrichment: { status: "complete", enriched: 0, returned: 0 },
        },
      ],
      ["ast_grep_search", { results: [], match_count: 0, files_scanned: 0, truncated: false }],
      [
        "affected",
        {
          changed_files: [],
          count: 0,
          ranked_tests: [],
          recommended_tests: [],
          ranking_metadata: {
            strategy: "x",
            distance: "x",
            recommended_proximity: [],
          },
        },
      ],
      [
        "diff_context",
        {
          changed_files: [],
          modified_symbols: [],
          impacted_symbols_count: 0,
          impacted_symbols: [],
          impact_complete: false,
          affected_tests: [],
          test_gate: { verdict: "pass", exit_code: 0, untested: [] },
          missing_co_change_partners: [],
        },
      ],
      [
        "changelog",
        {
          status: "complete",
          from_ref: "x",
          to_ref: "x",
          changed_file_count: 0,
          changed_files: [],
          base_generation: "x",
          head_generation: "x",
          symbols_added: [],
          symbols_removed: [],
          symbols_modified: [],
          symbol_changes_coverage: { status: "complete" },
        },
      ],
      [
        "changelog",
        {
          status: "partial",
          from_ref: "x",
          to_ref: "x",
          changed_file_count: 0,
          changed_files: [],
          symbols_added: [],
          symbols_removed: [],
          symbols_modified: [],
          symbol_changes_coverage: { status: "unavailable", reason: "x", retryable: false },
        },
      ],
      [
        "commit_context",
        { changed_files: [], symbols_by_role: {}, recent_commits: [], summary: "x" },
      ],
      [
        "pr_context",
        {
          status: "complete",
          base: "x",
          head: "x",
          base_oid: "x",
          head_oid: "x",
          merge_base: "x",
          graph_generation: "x",
          commits: [],
          files_changed: 0,
          changes: [],
          missing_co_change_partners: [],
          symbols_added: 0,
          symbols_removed: 0,
          symbols_modified: 0,
          added: [],
          removed: [],
          modified: [],
          symbol_changes_coverage: {
            status: "complete",
            base_generation: "x",
            head_generation: "x",
          },
          symbol_page: {
            limit: 0,
            returned: 0,
            has_more: false,
            complete: false,
            selection: "unavailable",
            continuation_available: false,
          },
          analysis_coverage: {
            seed_symbols_analyzed: 0,
            symbols_returned: 0,
            symbols_complete: false,
            impact_nodes_admitted: 0,
            impact_nodes_returned: 0,
            direct_call_edges_admitted: 0,
            impact_bytes_admitted: 0,
            impact_partial: false,
            complete: false,
          },
          test_files_changed: [],
          affected_tests: [],
          affected_tests_coverage: { complete: false, selection: "unavailable" },
          impacted_modules: [],
          impacted_modules_coverage: { complete: false, selection: "unavailable" },
        },
      ],
      [
        "pr_context",
        {
          status: "partial",
          message: "x",
          base: "x",
          head: "x",
          base_oid: "x",
          head_oid: "x",
          merge_base: "x",
          graph_generation: "x",
          commits: [],
          files_changed: 0,
          changes: [],
          missing_co_change_partners: [],
          symbols_added: 0,
          symbols_removed: 0,
          symbols_modified: 0,
          added: [],
          removed: [],
          modified: [],
          symbol_changes_coverage: { status: "unavailable", reason: "x", retryable: false },
        },
      ],
      [
        "pr_context",
        {
          status: "partial",
          message: "x",
          base: "x",
          head: "x",
          base_oid: "x",
          head_oid: "x",
          merge_base: "x",
          commits: [],
          files_changed: 0,
          changes: [],
          missing_co_change_partners: [],
          symbols_added: 0,
          symbols_modified: 0,
          added: [],
          modified: [],
          symbol_page: {
            limit: 0,
            returned: 0,
            has_more: false,
            complete: false,
            selection: "unavailable",
            continuation_available: false,
          },
          analysis_coverage: {
            seed_symbols_analyzed: 0,
            symbols_returned: 0,
            symbols_complete: false,
            impact_nodes_admitted: 0,
            impact_nodes_returned: 0,
            direct_call_edges_admitted: 0,
            impact_bytes_admitted: 0,
            impact_partial: false,
            complete: false,
          },
          test_files_changed: [],
          affected_tests: [],
          affected_tests_coverage: { complete: false, selection: "unavailable" },
          impacted_modules: [],
          impacted_modules_coverage: { complete: false, selection: "unavailable" },
          verified_graph_evidence: {
            status: "unavailable",
            reason_code: "x",
            retryable: false,
            detail: "x",
          },
        },
      ],
      [
        "branch_search",
        {
          status: "complete",
          branch: "x",
          source_reference: "x",
          source_revision: "x",
          source_tree: "x",
          code_generation: "x",
          results: [],
        },
      ],
      [
        "branch_diff",
        {
          status: "complete",
          base: "x",
          head: "x",
          base_revision: "x",
          base_tree: "x",
          head_revision: "x",
          head_tree: "x",
          base_generation: "x",
          head_generation: "x",
          total_changes: 0,
          summary: { added: 0, removed: 0, changed: 0 },
          changes: [],
        },
      ],
      [
        "branch_diff",
        {
          status: "partial",
          reason: "result_limit",
          base: "x",
          head: "x",
          base_revision: "x",
          base_tree: "x",
          head_revision: "x",
          head_tree: "x",
          base_generation: "x",
          head_generation: "x",
          total_changes: 0,
          next_cursor: "x",
          summary: { added: 0, removed: 0, changed: 0 },
          changes: [],
        },
      ],
      [
        "branch_list",
        { status: "complete", snapshot_count: 0, examined: 0, limit: 0, snapshots: [] },
      ],
      ["files", { count: 0, layout: "flat", files: [] }],
      ["config", { match_count: 0, matches: [] }],
      [
        "retrieve",
        {
          handle: "x",
          expired: false,
          original_chars: 0,
          total_chars: 0,
          offset: 0,
          has_more: false,
          created_at: 0,
          expires_at: 0,
          content: "x",
        },
      ],
      [
        "retrieve",
        { handle: "x", reason_code: "x", message: "x", retryable: false, retry_instruction: "x" },
      ],
      [
        "retrieve",
        {
          handle: "x",
          expired: false,
          reason_code: "x",
          message: "x",
          retryable: false,
          retry_instruction: "x",
          created_at: 0,
          expires_at: 0,
        },
      ],
    ];
    for (const [tool, body] of injectedReads) {
      const descriptor = OPERATIONS.find(
        (operation) =>
          operation.transport.kind === "mcp_tool" &&
          operation.transport.toolName === `tracedecay_${tool}`,
      );
      expect(descriptor, tool).toBeDefined();
      const opened = { ...body, freshness: possiblyStale };
      expect(descriptor!.decodeResult(opened), tool).toEqual(opened);
      expect(descriptor!.decodeResult(body), `${tool} without a verdict`).toEqual(body);
    }
    const similar = OPERATIONS.find(
      (operation) =>
        operation.transport.kind === "mcp_tool" &&
        operation.transport.toolName === "tracedecay_similar",
    )!;
    expect(() => similar.decodeResult({
      ...injectedReads[0]![1], freshness: { state: "invented" },
    })).toThrow();
  });

  it("validates freshness on both distribution views", () => {
    const distribution = OPERATIONS.find(
      (operation) => operation.transport.kind === "mcp_tool"
        && operation.transport.toolName === "tracedecay_distribution",
    )!;
    for (const body of [
      { mode: "summary", total_kinds: 0, distribution: [] },
      { mode: "per_file", file_count: 0, total_file_count: 0, omitted_file_count: 0, files: [] },
    ]) {
      const result = { ...body, path_filter: "src", freshness: { state: "fresh" } };
      const decoded = distribution.decodeResult(result) as OperationApplicationDistributionResult;
      const freshness: PrimitiveSearchFreshnessV1 | null | undefined = decoded.freshness;
      expect(decoded).toEqual(result);
      expect(freshness).toEqual({ state: "fresh" });
      expect(() => distribution.decodeResult({ ...result, freshness: { state: "invented" } })).toThrow();
    }
  });

  it("preserves remote base paths and origin policy", async () => {
    await withServer(
      [(_request, response) => json(response, 200, successEnvelope({ status: "invented" }))],
      async (baseUrl, requests) => {
        const client = createClient({
          baseUrl: `${baseUrl}/api/v1/`,
          projectId: "project.sdk",
          token: "sdk-secret",
          origin: "https://consumer.example",
        });
        await expect(
          client.operations.application_workflows({}, { deadlineMicros: 1_800_000_000_000_003 }),
        ).rejects.toBeInstanceOf(TraceDecayMalformedResponseError);
        expect(requests[0]?.url).toBe(
          "/api/v1/projects/project.sdk/application/retained/workflows",
        );
        expect(requests[0]?.headers.origin).toBe("https://consumer.example");
        expect(requests[0]?.headers.authorization).toBe("Bearer sdk-secret");
        expect(requests[0]?.headers["x-tracedecay-deadline-micros"]).toBe("1800000000000003");
      },
    );
  });

  it("requires and sends the stable automatic-curation replay handle", async () => {
    await withServer([(_request, response) => json(response, 200, {})], async (baseUrl, requests) => {
      const client = createClient({ baseUrl, projectId: "project.sdk", token: "sdk-secret" });
      await expect(client.operations.application_fact_store_curate({}))
        .rejects.toBeInstanceOf(TraceDecayProtocolError);
      expect(requests).toHaveLength(0);
      await expect(client.operations.application_fact_store_curate(
        {},
        { requestId: "request.sdk.curate" },
      )).rejects.toBeInstanceOf(TraceDecayMalformedResponseError);
      expect(requests).toHaveLength(1);
      expect(requests[0]?.headers["x-tracedecay-request-id"]).toBe("request.sdk.curate");
    });
  });

  it("rejects an automatic-curation problem bound to a foreign replay handle", async () => {
    const envelope = problemEnvelope("conflict", "retained.request_already_active", {
      bindingId: "binding.http.fact_store_curate.v1",
      retry: "same_request",
      retryable: true,
      legalActions: ["retry"],
    });
    envelope.value.request_id = "request.foreign";
    (envelope.value.problem as Record<string, unknown>).request_id = "request.foreign";
    await withServer([(_request, response) => json(response, 409, envelope)], async (baseUrl) => {
      const client = createClient({ baseUrl, projectId: "project.sdk", token: "sdk-secret" });
      await expect(client.operations.application_fact_store_curate(
        {},
        { requestId: "request.sdk.curate" },
      )).rejects.toBeInstanceOf(TraceDecayMalformedResponseError);
    });
  });

  it("accepts only the started receipt of the run the request admitted", async () => {
    const requestDigest = await canonicalDigest([
      "tracedecay.automation-run.request-identity.v1",
      {
        kind: "memory_curator",
        options: { fact_review_limit: 24, min_confidence_millionths: 720_000 },
      },
    ]);
    const receipt = {
      run_id: "request.sdk.curate",
      task: "memory_curator",
      request_digest: requestDigest,
      state: "started",
    };
    const scope = await curatorScope();
    const envelope = (payload: unknown) => ({
      request_id: "request.sdk.curate",
      scope,
      outcome: { outcome: "effect", value: { reconciliation: "pending", payload } },
    });

    await expect(factStoreCurateReceiptMatches({}, envelope(receipt))).resolves.toBe(true);
    await expect(factStoreCurateReceiptMatches({}, envelope({
      ...receipt,
      run_id: "request.foreign",
    }))).resolves.toBe(false);
    await expect(factStoreCurateReceiptMatches(
      { fact_review_limit: 25 },
      envelope(receipt),
    )).resolves.toBe(false);
    await expect(factStoreCurateReceiptMatches({}, envelope({
      ...receipt,
      state: "completed",
    }))).resolves.toBe(false);
    const { state: _state, ...withoutState } = receipt;
    await expect(factStoreCurateReceiptMatches({}, envelope({
      ...withoutState,
      terminal: {
        status: "completed",
        summary: { reviewed_count: 0, accepted_count: 0, rejected_count: 0, skipped_count: 0 },
      },
      committed_receipts: [],
    }))).resolves.toBe(false);
  });

  it("returns the started receipt bound to the submitted bounds and scope", async () => {
    const bounds = { fact_review_limit: 37, min_confidence_millionths: 812_345 };
    const requestDigest = await canonicalDigest([
      "tracedecay.automation-run.request-identity.v1",
      { kind: "memory_curator", options: bounds },
    ]);
    const receipt = {
      run_id: "request.sdk.curate",
      task: "memory_curator",
      request_digest: requestDigest,
      state: "started",
    };
    const envelope = await curateSuccessEnvelope(receipt);
    const foreignScope = structuredClone(envelope);
    foreignScope.value.scope.scope_digest = "sha256:" + "9".repeat(64);
    await withServer(
      [
        (_request, response) => json(response, 200, envelope),
        (_request, response) => json(response, 200, foreignScope),
      ],
      async (baseUrl, requests) => {
        const client = createClient({ baseUrl, projectId: "project.sdk", token: "sdk-secret" });
        const response = await client.operations.application_fact_store_curate(
          bounds,
          { requestId: "request.sdk.curate" },
        );
        expect(response.request_id).toBe("request.sdk.curate");
        expect(response.outcome.outcome).toBe("effect");
        if (response.outcome.outcome !== "effect") throw new Error("expected an effect outcome");
        expect(response.outcome.value.reconciliation).toBe("pending");
        expect(response.outcome.value.payload).toEqual(receipt);

        await expect(client.operations.application_fact_store_curate(
          bounds,
          { requestId: "request.sdk.curate" },
        )).rejects.toBeInstanceOf(TraceDecayMalformedResponseError);
        expect(requests).toHaveLength(2);
      },
    );
  });

  it("fails closed on malformed typed history requests before transport", async () => {
    await withServer([], async (baseUrl, requests) => {
      const client = createClient({ baseUrl, projectId: "project.sdk", token: "sdk-secret" });
      await expect(
        client.operations.application_workflows(
          // @ts-expect-error Deliberately malformed at the package boundary.
          { limit: "1" },
        ),
      ).rejects.toBeInstanceOf(TraceDecayProtocolError);
      expect(requests).toHaveLength(0);
    });
  });

  it("rejects an operation-illegal terminal before decoding its payload", () => {
    const descriptor = OPERATIONS.find(
      (operation) => operation.operation === "application_configuration_set",
    );
    expect(descriptor).toBeDefined();
    const response = successEnvelope({});
    response.value.binding_id = "binding.http.configuration_set.v1";
    response.value.contract = {
      schema_id: "schema.application.configuration.configuration_set.result",
      schema_revision: 1,
    };
    // An effect outcome deliberately replaces the helper's evidence shape;
    // decodeSuccess treats the envelope as unknown wire input.
    response.value.outcome = {
      outcome: "effect",
      value: {
        effect_id: "effect.configuration.sdk",
        effect_class: "configuration_write",
        idempotency_key: "configuration.idempotency.sdk",
        authority: {},
        expected_state: "configuration.revision.sdk",
        reconciliation: "required",
        receipt: {},
        payload: {},
        execution: {
          ...structuredClone(RECEIPT),
          termination: "cancelled",
        },
      },
    } as unknown as typeof response.value.outcome;

    expect(() => descriptor?.decodeSuccess(response.value)).toThrow(
      /termination cancelled is not legal for this operation/,
    );
  });

  it("accepts the deadline observation of a non-cancellable effect over HTTP", async () => {
    const descriptor = OPERATIONS.find(
      (operation) => operation.operation === "application_configuration_set",
    );
    expect(descriptor?.cancellation).toEqual({ mode: "not_cancellable" });
    const response = successEnvelope({});
    response.value.binding_id = "binding.http.configuration_set.v1";
    response.value.contract = {
      schema_id: "schema.application.configuration.configuration_set.result",
      schema_revision: 1,
    };
    const effect = (termination: string) =>
      ({
        outcome: "effect",
        value: {
          effect_id: "effect.configuration.sdk",
          effect_class: "configuration_write",
          idempotency_key: "configuration.idempotency.sdk",
          authority: {},
          expected_state: "configuration.revision.sdk",
          reconciliation: "required",
          receipt: {},
          payload: null,
          execution: {
            ...structuredClone(RECEIPT),
            cancellation: { stage: "before_effect", observed_at: 20 },
            termination,
          },
        },
      }) as unknown as typeof response.value.outcome;

    response.value.outcome = effect("timed_out");
    expect(descriptor?.decodeSuccess(response.value).outcome.value.execution.termination).toBe(
      "timed_out",
    );

    response.value.outcome = effect("failed");
    expect(() => descriptor?.decodeSuccess(response.value)).toThrow(
      /non-cancellable operation returned cancellation evidence/,
    );

    await withServer(
      ["timed_out", "failed"].map((termination): RequestHandler => (_request, reply) => {
        response.value.outcome = effect(termination);
        reply.writeHead(200, { "content-type": "application/json" });
        reply.end(JSON.stringify(response));
      }),
      async (baseUrl, requests) => {
        const client = createClient({ baseUrl, projectId: "project.sdk", token: "sdk-secret" });
        const request = {
          layer: { kind: "default" },
          key: "index.track_call_sites.v1",
          value: { kind: "boolean", value: true },
          expected_revision: "configuration.fixture",
          idempotency_key: "mutation.fixture",
        } as const;
        const result = await client.operations.application_configuration_set(request);
        expect(result.outcome.value.execution.termination).toBe("timed_out");
        expect(result.outcome.value.payload).toBeNull();
        await expect(client.operations.application_configuration_set(request))
          .rejects.toBeInstanceOf(TraceDecayMalformedResponseError);
        expect(requests).toHaveLength(2);
      },
    );
  });

});

describe("native numeric representation", () => {
  function grepEnvelope(storeId: number | null, score: number) {
    const response = successEnvelope({ status: "ok", hits: [{
      kind: "message", provider: "test", session_id: "session.sdk", message_id: null,
      node_id: null, store_id: storeId, role: null, snippet: "needle", score,
    }] });
    response.value.binding_id = "binding.http.lcm_grep.v1";
    response.value.contract.schema_id = "schema.application.retained.lcm-grep.result";
    return response;
  }

  it("preserves large declared floating-point request and result values", async () => {
    const largeFloat = 2 ** 54;
    let requestBody = "";
    await withServer([
      (_request, reply, body) => {
        requestBody = body;
        json(reply, 200, factStoreEnvelope(
          "fact_store_list", { facts: [], next_after: null, owner: { kind: "profile" } }, null,
        ));
      },
      (_request, reply) => json(reply, 200, grepEnvelope(null, largeFloat)),
    ], async (baseUrl, requests) => {
      const client = createClient({ baseUrl, projectId: "project.sdk", token: "sdk-secret" });
      await client.operations.application_fact_store_list({ min_trust: largeFloat });
      expect(JSON.parse(requestBody).min_trust).toBe(largeFloat);
      expect(await client.operations.application_lcm_grep({ query: "needle" })).toMatchObject({
        outcome: { value: { payload: { hits: [{ score: largeFloat }] } } },
        future_envelope_field: "preserved",
      });
      expect(requests).toHaveLength(2);
    });
  });

  it("refuses unsafe typed request integers before contacting the daemon", async () => {
    await withServer([], async (baseUrl, requests) => {
      const client = createClient({ baseUrl, projectId: "project.sdk", token: "sdk-secret" });
      await expect(client.operations.application_workflows({
        limit: Number.MAX_SAFE_INTEGER + 1,
      })).rejects.toBeInstanceOf(TraceDecayProtocolError);
      expect(requests).toHaveLength(0);
    });
  });

  it.each([NaN, Infinity, -Infinity])("refuses a non-finite optional request number (%s)", async (value) => {
    await withServer([], async (baseUrl, requests) => {
      const client = createClient({ baseUrl, projectId: "project.sdk", token: "sdk-secret" });
      await expect(client.operations.application_fact_store_list({ min_trust: value }))
        .rejects.toBeInstanceOf(TraceDecayProtocolError);
      expect(requests).toHaveLength(0);
    });
  });

  it("refuses unsafe response integers in results, receipts, extensions and problems", async () => {
    const unsafe = Number.MAX_SAFE_INTEGER + 1;
    const result = grepEnvelope(unsafe, 1.5);
    const receipt = successEnvelope({ status: "ok" });
    receipt.value.outcome.value.execution.budget.units_consumed = unsafe;
    const extension = successEnvelope({ status: "ok" });
    (extension.value as Record<string, unknown>).future_counter = unsafe;
    // Send the exact odd integer that JSON.parse would silently round down.
    const wire = (body: unknown) => JSON.stringify(body).replaceAll(String(unsafe), "9007199254740993");
    const problem = JSON.stringify(detailedProblemEnvelope("code_graph_rewarming"))
      .replaceAll("7940", "9007199254740993");
    await withServer([
      ...[result, receipt, extension].map((body): RequestHandler => (_request, reply) => {
        reply.writeHead(200, { "content-type": "application/json" }).end(wire(body));
      }),
      (_request, reply) => { reply.writeHead(503, { "content-type": "application/json" }).end(problem); },
    ], async (baseUrl, requests) => {
      const client = createClient({ baseUrl, projectId: "project.sdk", token: "sdk-secret" });
      await expect(client.operations.application_lcm_grep({ query: "needle" }))
        .rejects.toBeInstanceOf(TraceDecayMalformedResponseError);
      for (let index = 0; index < 2; index += 1) {
        await expect(client.operations.application_workflows({}))
          .rejects.toBeInstanceOf(TraceDecayMalformedResponseError);
      }
      await expect(client.operations.application_workflows({})).rejects.toMatchObject({
        name: "TraceDecayMalformedResponseError", status: 503,
      });
      expect(requests).toHaveLength(4);
    });
  });
});

describe("TraceDecayClient transport envelopes", () => {
  it("requires concealed problems to omit identity and ordinary problems to bind it", async () => {
    const concealed = problemEnvelope("not_found_or_not_authorized", "concealed");
    const disclosed = problemEnvelope("not_found_or_not_authorized", "concealed", {
      bindingId: "binding.http.workflows.v1",
    });
    const wrongBinding = problemEnvelope("not_found_or_not_authorized", "concealed", {
      bindingId: "binding.http.different.v1",
    });
    const unbound = problemEnvelope("unavailable", "service_unavailable");

    await withServer(
      [
        (_request, response) => json(response, 404, concealed),
        (_request, response) => json(response, 404, disclosed),
        (_request, response) => json(response, 404, wrongBinding),
        (_request, response) => json(response, 503, unbound),
      ],
      async (baseUrl) => {
        const client = createClient({
          baseUrl,
          projectId: "project.sdk",
          token: "sdk-secret",
        });
        await expect(requestThroughTransport(client)).rejects.toBeInstanceOf(
          TraceDecayDeniedError,
        );
        for (let response = 0; response < 3; response += 1) {
          await expect(requestThroughTransport(client)).rejects.toBeInstanceOf(
            TraceDecayMalformedResponseError,
          );
        }
      },
    );
  });

  it("classifies admitted terminal problems and requires committed_receipt", async () => {
    const bindingId = "binding.http.workflows.v1";
    const reset = problemEnvelope("reset_required", "store_reset_required", {
      bindingId,
      legalActions: ["reset"],
    });
    const partial = problemEnvelope("partial_effect", "effect_partially_committed", {
      bindingId,
      legalActions: ["reconcile"],
      // The canonical effect receipt the daemon commits before the failure.
      committedReceipt: {
        operation: "operation.memory-automation-run",
        request_id: "request.effect_partially_committed",
        actor: "actor.sdk",
        scope: await curatorScope(),
        effect_class: "administrative",
        idempotency_key: "idempotency.partial",
        input_digest: `sha256:${"1".repeat(64)}`,
        expected_state: `sha256:${"2".repeat(64)}`,
        policy_digest: `sha256:${"3".repeat(64)}`,
        configuration_digest: `sha256:${"4".repeat(64)}`,
        catalog_digest: `sha256:${"5".repeat(64)}`,
        privacy_digest: `sha256:${"6".repeat(64)}`,
        outcome: "partial",
        committed_state: `sha256:${"7".repeat(64)}`,
        external_proof: null,
      },
    });
    const missingReceipt = problemEnvelope("reset_required", "missing_receipt_field", {
      bindingId,
      legalActions: ["reset"],
    });
    delete (missingReceipt.value.problem as Record<string, unknown>).committed_receipt;
    const wrongStatus = problemEnvelope("reset_required", "wrong_status", {
      bindingId,
      legalActions: ["reset"],
    });

    await withServer(
      [
        (_request, response) => json(response, 503, reset),
        (_request, response) => json(response, 409, partial),
        (_request, response) => json(response, 503, missingReceipt),
        (_request, response) => json(response, 409, wrongStatus),
      ],
      async (baseUrl) => {
        const client = createClient({
          baseUrl,
          projectId: "project.sdk",
          token: "sdk-secret",
        });

        await expect(requestThroughTransport(client)).rejects.toThrow(
          "reset_required/store_reset_required: store_reset_required",
        );
        await expect(requestThroughTransport(client)).rejects.toThrow(
          "partial_effect/effect_partially_committed: effect_partially_committed",
        );
        await expect(requestThroughTransport(client)).rejects.toBeInstanceOf(TraceDecayMalformedResponseError);
        await expect(requestThroughTransport(client)).rejects.toBeInstanceOf(TraceDecayMalformedResponseError);
      },
    );
  });

  it("rejects invalid canonical page options before transport", async () => {
    await withServer([], async (baseUrl, requests) => {
      const client = createClient({ baseUrl, projectId: "project.sdk", token: "sdk-secret" });
      for (const options of [
        { page: { size: 0 } },
        { page: { size: 1_001 } },
        { page: { size: 1.5 } },
        { page: { cursor: " cursor " } },
        { deadlineMicros: 0 },
        { deadlineMicros: 1.5 },
      ]) {
        await expect(requestThroughTransport(client, options), JSON.stringify(options))
          .rejects.toBeInstanceOf(TraceDecayProtocolError);
      }
      expect(requests).toHaveLength(0);
    });
  });

  it("fails closed when a success envelope contains an invalid page", async () => {
    const envelope = successEnvelope({ files: [] });
    envelope.value.outcome.value.page.returned = 2;
    envelope.value.outcome.value.page.total = 1;

    await withServer(
      [
        (request, response) => {
          expect(request.method).toBe("POST");
          expect(request.url).toBe(
            "/projects/project.sdk/application/retained/workflows",
          );
          json(response, 200, envelope);
        },
      ],
      async (baseUrl) => {
        const client = createClient({
          baseUrl,
          projectId: "project.sdk",
          token: "sdk-secret",
        });

        await expect(requestThroughTransport(client)).rejects.toBeInstanceOf(TraceDecayMalformedResponseError);
      },
    );
  });

  it("decodes the opaque page cursor and consumes its continuation", async () => {
    const searchCursor = "bc1.search-page-2";
    const listCursor = "bc1.list-page-2";
    const searchPayload = {
      graph_coverage: { kind: "not_applicable" },
      hits: [],
      next_after: searchCursor,
      owner: { kind: "profile" },
      retrieval_telemetry: { kind: "not_applicable" },
    };
    const listPayload = { facts: [], next_after: listCursor, owner: { kind: "profile" } };

    await withServer(
      [
        (_request, response) =>
          json(response, 200, successEnvelope({ status: "ok" }, { kind: "opaque", cursor: "cursor.page-2" })),
        (request, response) => {
          expect(request.url).toBe(
            "/projects/project.sdk/application/retained/workflows?cursor=cursor.page-2",
          );
          json(response, 200, successEnvelope({ status: "ok" }));
        },
        (_request, response) =>
          json(
            response,
            200,
            factStoreEnvelope("fact_store_search", searchPayload, {
              kind: "opaque",
              cursor: searchCursor,
            }),
          ),
        (request, response, body) => {
          expect(request.url).toBe("/projects/project.sdk/application/retained/fact_store_search");
          expect(JSON.parse(body)).toEqual({ query: "memory", after: searchCursor });
          json(response, 200, factStoreEnvelope("fact_store_search", searchPayload, null));
        },
        (_request, response) =>
          json(
            response,
            200,
            factStoreEnvelope("fact_store_list", listPayload, {
              kind: "opaque",
              cursor: listCursor,
            }),
          ),
        (request, response, body) => {
          expect(request.url).toBe("/projects/project.sdk/application/retained/fact_store_list");
          expect(JSON.parse(body)).toEqual({ after: listCursor });
          json(response, 200, factStoreEnvelope("fact_store_list", listPayload, null));
        },
      ],
      async (baseUrl) => {
        const client = createClient({ baseUrl, projectId: "project.sdk", token: "sdk-secret" });

        const opaque = evidencePage(await client.operations.application_workflows({})).cursor;
        expect(opaque).toEqual({ kind: "opaque", cursor: "cursor.page-2" });
        if (opaque?.kind !== "opaque") throw new Error("expected an opaque cursor");
        expect(
          evidencePage(
            await client.operations.application_workflows(
              {},
              { page: { cursor: opaque.cursor } },
            ),
          ).cursor,
        ).toBeNull();

        const search = evidencePage(
          await client.operations.application_fact_store_search({ query: "memory" }),
        ).cursor;
        expect(search).toEqual({ kind: "opaque", cursor: searchCursor });
        if (search?.kind !== "opaque") throw new Error("expected an opaque cursor");
        expect(
          evidencePage(
            await client.operations.application_fact_store_search({
              query: "memory",
              after: search.cursor,
            }),
          ).cursor,
        ).toBeNull();

        const list = evidencePage(await client.operations.application_fact_store_list({})).cursor;
        expect(list).toEqual({ kind: "opaque", cursor: listCursor });
        if (list?.kind !== "opaque") throw new Error("expected an opaque cursor");
        expect(
          evidencePage(await client.operations.application_fact_store_list({ after: list.cursor }))
            .cursor,
        ).toBeNull();
      },
    );
  });

  it("refuses non-canonical page cursors after decoding", async () => {
    const cursors: unknown[] = [
      "cursor.page-2",
      { kind: "opaque", cursor: "a".repeat(4_097) },
      { kind: "opaque", cursor: " padded " },
      { kind: "opaque", cursor: "" },
      { kind: "opaque", cursor: "tab\tseparated" },
      { kind: "fact_search", cursor: { score_millionths: 1, updated_at: 2 } },
      { kind: "fact_search", cursor: { score_millionths: 4_294_967_296, updated_at: 2, fact_id: "f" } },
      { kind: "fact_list_after", fact_id: 7 },
      { kind: "unknown_tag", cursor: "cursor.page-2" },
    ];
    const served = [successEnvelope({ status: "ok" }, { kind: "opaque", cursor: "a".repeat(4_096) })]
      .concat(cursors.map((cursor) => successEnvelope({ status: "ok" }, cursor)));
    await withServer(
      served.map((envelope): RequestHandler => (_request, response) => json(response, 200, envelope)),
      async (baseUrl) => {
        const client = createClient({ baseUrl, projectId: "project.sdk", token: "sdk-secret" });
        expect(evidencePage(await requestThroughTransport(client)).cursor).toEqual({
          kind: "opaque",
          cursor: "a".repeat(4_096),
        });
        for (const cursor of cursors) {
          await expect(requestThroughTransport(client), JSON.stringify(cursor).slice(0, 80))
            .rejects.toBeInstanceOf(TraceDecayMalformedResponseError);
        }
      },
    );
  });

  it("fails closed when problem envelope identities disagree", async () => {
    const envelope = problemEnvelope("unavailable", "service_unavailable");
    (envelope.value.problem as Record<string, unknown>).request_id =
      "request.different";

    await withServer(
      [
        (_request, response) => {
          json(response, 503, envelope);
        },
      ],
      async (baseUrl) => {
        const client = createClient({
          baseUrl,
          projectId: "project.sdk",
          token: "sdk-secret",
        });

        await expect(
          client.cancelOperation("request.operation"),
        ).rejects.toBeInstanceOf(TraceDecayMalformedResponseError);
      },
    );
  });

  it("surfaces a problem's typed detail and refuses one on a kind without detail", async () => {
    const detail = {
      kind: "parked",
      cause: "source unreadable",
      remedy: "restore the mode, then run `tracedecay sync`",
      retries_on_wake: false,
    };
    const parked = detailedProblemEnvelope("parked");
    const grafted = problemEnvelope("invalid_request", "request.invalid", {
      bindingId: "binding.http.workflows.v1",
      legalActions: ["correct_request"],
      detail,
    });

    await withServer(
      [
        (_request, response) => json(response, 503, parked),
        (_request, response) => json(response, 400, grafted),
      ],
      async (baseUrl) => {
        const client = createClient({
          baseUrl,
          projectId: "project.sdk",
          token: "sdk-secret",
        });

        const refusal = await requestThroughTransport(client).catch((error: unknown) => error);
        expect(refusal, String(refusal)).toBeInstanceOf(TraceDecayUnavailableError);
        expect((refusal as TraceDecayUnavailableError).problem.detail).toEqual(detail);
        await expect(requestThroughTransport(client)).rejects.toBeInstanceOf(
          TraceDecayMalformedResponseError,
        );
      },
    );
  });

  it("accepts a canonical daemon-unreachable detail and rejects a malformed unit", async () => {
    const detail = {
      kind: "daemon_unreachable",
      socket: "/tmp/tracedecay-daemon.sock",
      named_by: null,
      service_unit: { state: "not_installed" },
    };
    const reachable = detailedProblemEnvelope("daemon_unreachable");
    const malformedUnit = detailedProblemEnvelope("daemon_unreachable", {
      ...detail,
      service_unit: { state: "running" },
    });
    const malformedSocket = detailedProblemEnvelope("daemon_unreachable", {
      ...detail,
      socket: 42,
    });

    expect(isHttpProblemEnvelope(reachable.value)).toBe(true);
    expect(isHttpProblemEnvelope(malformedUnit.value)).toBe(false);
    expect(isHttpProblemEnvelope(malformedSocket.value)).toBe(false);

    await withServer(
      [
        (_request, response) => json(response, 503, reachable),
        (_request, response) => json(response, 503, malformedUnit),
        (_request, response) => json(response, 503, malformedSocket),
      ],
      async (baseUrl) => {
        const client = createClient({
          baseUrl,
          projectId: "project.sdk",
          token: "sdk-secret",
        });

        const refusal = await requestThroughTransport(client).catch((error: unknown) => error);
        expect(refusal, String(refusal)).toBeInstanceOf(TraceDecayUnavailableError);
        expect((refusal as TraceDecayUnavailableError).problem.detail).toEqual(detail);
        for (const envelope of [malformedUnit, malformedSocket]) {
          await expect(requestThroughTransport(client), JSON.stringify(envelope))
            .rejects.toBeInstanceOf(TraceDecayMalformedResponseError);
        }
      },
    );
  });

  it("surfaces the measured delay of a re-warming code graph", async () => {
    const detail = { kind: "code_graph_rewarming", retry_after_millis: 7_940 };
    const rewarming = detailedProblemEnvelope("code_graph_rewarming");
    const malformed = detailedProblemEnvelope("code_graph_rewarming", { ...detail, retry_after_millis: "7940" });

    await withServer(
      [
        (_request, response) => json(response, 503, rewarming),
        (_request, response) => json(response, 503, malformed),
      ],
      async (baseUrl) => {
        const client = createClient({
          baseUrl,
          projectId: "project.sdk",
          token: "sdk-secret",
        });

        const refusal = await requestThroughTransport(client).catch((error: unknown) => error);
        expect(refusal, String(refusal)).toBeInstanceOf(TraceDecayUnavailableError);
        const problem = (refusal as TraceDecayUnavailableError).problem;
        expect(problem.detail).toEqual(detail);
        expect(problem.retry_after_millis).toBe(7_940);
        await expect(requestThroughTransport(client)).rejects.toBeInstanceOf(
          TraceDecayMalformedResponseError,
        );
      },
    );
  });

  it("preserves a project-open failure's measured retry delay and cause", async () => {
    const detail = {
      kind: "project_open_backoff",
      retry_after_millis: 3_210,
      cause: "Project open is waiting after a bounded store-open failure.",
    };
    const malformed = [
      { ...detail, retry_after_millis: "3210" },
      { ...detail, retry_after_millis: -1 },
      { ...detail, retry_after_millis: 1.5 },
      { ...detail, retry_after_millis: Number.MAX_SAFE_INTEGER + 1 },
      { ...detail, cause: null },
      { ...detail, cause: 42 },
    ];
    const envelopes = [
      detailedProblemEnvelope("project_open_backoff"),
      ...malformed.map((value) => detailedProblemEnvelope("project_open_backoff", value)),
    ];
    await withServer(
      envelopes.map((envelope): RequestHandler => (_request, response) => json(response, 503, envelope)),
      async (baseUrl) => {
        const client = createClient({ baseUrl, projectId: "project.sdk", token: "sdk-secret" });
        const refusal = await requestThroughTransport(client).catch((error: unknown) => error);
        expect(refusal, String(refusal)).toBeInstanceOf(TraceDecayUnavailableError);
        const problem = (refusal as TraceDecayUnavailableError).problem;
        expect(problem.detail).toEqual(detail);
        expect(problem.retry_after_millis).toBe(3_210);
        expect(problem.code).toBe("project_route_open_backoff");
        expect(problem.diagnostic?.message).toBe(detail.cause);
        for (const value of malformed) {
          await expect(requestThroughTransport(client), JSON.stringify(value)).rejects.toBeInstanceOf(
            TraceDecayMalformedResponseError,
          );
        }
      },
    );
  });

  it("surfaces the diagnostics detail an unsupported problem carries", async () => {
    const detail = {
      kind: "diagnostics_unsupported",
      file: "src/main.rs",
      searched: [
        { path: "src/tsconfig.json", present: false },
        { path: "tsconfig.json", present: true },
      ],
    };
    const unsupported = detailedProblemEnvelope("diagnostics_unsupported");
    const malformed = detailedProblemEnvelope("diagnostics_unsupported", {
      ...detail,
      searched: [{ path: "tsconfig.json" }],
    });

    await withServer(
      [
        (_request, response) => json(response, 422, unsupported),
        (_request, response) => json(response, 422, malformed),
      ],
      async (baseUrl) => {
        const client = createClient({
          baseUrl,
          projectId: "project.sdk",
          token: "sdk-secret",
        });

        const refusal = await requestThroughTransport(client).catch((error: unknown) => error);
        expect(refusal, String(refusal)).toBeInstanceOf(TraceDecayUnsupportedError);
        expect((refusal as TraceDecayUnsupportedError).problem.detail).toEqual(detail);
        await expect(requestThroughTransport(client)).rejects.toBeInstanceOf(
          TraceDecayMalformedResponseError,
        );
      },
    );
  });

  it("surfaces the requested and current values of a stale precondition", async () => {
    const detail = {
      kind: "stale_precondition",
      field: "expected_revision",
      requested: 7,
      current: 1,
    };
    const stale = detailedProblemEnvelope("stale_precondition");
    const malformed = detailedProblemEnvelope("stale_precondition", { ...detail, current: "1" });

    await withServer(
      [
        (_request, response) => json(response, 409, stale),
        (_request, response) => json(response, 409, malformed),
      ],
      async (baseUrl) => {
        const client = createClient({
          baseUrl,
          projectId: "project.sdk",
          token: "sdk-secret",
        });

        const refusal = await requestThroughTransport(client).catch((error: unknown) => error);
        expect(refusal, String(refusal)).toBeInstanceOf(TraceDecayStaleError);
        expect((refusal as TraceDecayStaleError).problem.detail).toEqual(detail);
        await expect(requestThroughTransport(client)).rejects.toBeInstanceOf(
          TraceDecayMalformedResponseError,
        );
      },
    );
  });

  it("surfaces the reset-required store detail", async () => {
    const detail = {
      kind: "reset_required",
      authority: "project store",
      found_version: 3,
      required_version: 4,
      reason: "the store predates this binary",
      remedy: "tracedecay reset --project",
    };
    const reset = detailedProblemEnvelope("reset_required");

    await withServer([(_request, response) => json(response, 503, reset)], async (baseUrl) => {
      const client = createClient({
        baseUrl,
        projectId: "project.sdk",
        token: "sdk-secret",
      });

      const refusal = await requestThroughTransport(client).catch((error: unknown) => error);
      expect(refusal, String(refusal)).toBeInstanceOf(TraceDecayResetRequiredError);
      expect((refusal as TraceDecayResetRequiredError).problem.detail).toEqual(detail);
    });
  });

  it("rejects classified admitted terminals that Rust would reject", async () => {
    const unavailable = problemEnvelope("unavailable", "backend.unavailable", {
      unavailableClassification: "backend_unavailable",
      retry: "after_revalidate",
      retryable: true,
      legalActions: ["retry"],
    });
    (unavailable.value.problem as Record<string, unknown>).retry = "never";
    (unavailable.value.problem as Record<string, unknown>).retryable = false;
    (unavailable.value.problem as Record<string, unknown>).retry_scope = null;

    const executionFailed = problemEnvelope(
      "execution_failed",
      "backend.execution_failed",
      { legalActions: ["contact_administrator"], diagnostic: null },
    );

    await withServer(
      [
        (_request, response) => json(response, 503, unavailable),
        (_request, response) => json(response, 500, executionFailed),
      ],
      async (baseUrl) => {
        const client = createClient({
          baseUrl,
          projectId: "project.sdk",
          token: "sdk-secret",
        });

        await expect(requestThroughTransport(client)).rejects.toBeInstanceOf(TraceDecayMalformedResponseError);
        await expect(requestThroughTransport(client)).rejects.toBeInstanceOf(TraceDecayMalformedResponseError);
      },
    );
  });

  it("rejects a problem envelope from a different executable binding", async () => {
    const envelope = problemEnvelope("unavailable", "service_unavailable", {
      bindingId: "binding.http.different.v1",
    });

    await withServer(
      [
        (_request, response) => {
          json(response, 503, envelope);
        },
      ],
      async (baseUrl) => {
        const client = createClient({
          baseUrl,
          projectId: "project.sdk",
          token: "sdk-secret",
        });

        await expect(requestThroughTransport(client)).rejects.toBeInstanceOf(TraceDecayMalformedResponseError);
      },
    );
  });
});

describe("TraceDecayClient operation stream disposal", () => {
  const open = [
    "event: open",
    'data: {"event":"open","data":{"correlation_id":"request.operation","frontier":{"next_sequence":0,"retained_from_sequence":0,"resume_token":"resume"}}}',
    "",
    "",
  ].join("\n");

  it("closes a live HTTP body on early iterator return", async () => {
    let closed: Promise<void> | undefined;
    await withServer(
      [(_request, response) => {
        closed = new Promise<void>((resolve) => response.once("close", resolve));
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write(open);
      }],
      async (baseUrl) => {
        const client = createClient({ baseUrl, projectId: "project.sdk", token: "sdk-secret" });
        const iterator = client.streamOperation("request.operation");
        expect((await iterator.next()).value?.event).toBe("open");
        await iterator.return(undefined);
        await closed;
        expect(await iterator.next()).toEqual({ done: true, value: undefined });
      },
    );
  });

  it("refuses a successful non-SSE response and closes it unread", async () => {
    let closed: Promise<void> | undefined;
    await withServer(
      [(_request, response) => {
        closed = new Promise<void>((resolve) => response.once("close", resolve));
        response.writeHead(200, { "content-type": "text/plain" });
        response.write(open);
      }],
      async (baseUrl) => {
        const client = createClient({ baseUrl, projectId: "project.sdk", token: "sdk-secret" });
        await expect(client.streamOperation("request.operation").next())
          .rejects.toBeInstanceOf(TraceDecayMalformedResponseError);
        await closed;
      },
    );
  });

  it("closes a live HTTP watcher without posting an operation cancellation", async () => {
    let close: Promise<void> | undefined;
    await withServer(
      [
        (_request, response) => {
          close = new Promise<void>((resolve) => response.once("close", resolve));
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.write(open);
        },
      ],
      async (baseUrl, requests) => {
        const client = createClient({ baseUrl, projectId: "project.sdk", token: "sdk-secret" });
        for await (const event of client.streamOperation("request.operation")) {
          expect(event.event).toBe("open");
          break;
        }
        expect(close).toBeDefined();
        await Promise.race([
          close,
          new Promise<never>((_resolve, reject) =>
            setTimeout(() => reject(new Error("watcher HTTP connection never closed")), 2000)),
        ]);
        expect(requests.map(request => request.method)).toEqual(["GET"]);
      },
    );
  });
});

describe("TraceDecayClient operation lifecycle", () => {
  it("accepts the server media type, CRLF framing, and an inherited SSE event ID", async () => {
    await withServer(
      [
        (_request, response) => {
          response.writeHead(200, {
            "content-type": "text/event-stream; charset=utf-8",
          });
          response.end(
            [
              "event: open",
              'data: {"event":"open","data":{"correlation_id":"request.operation","frontier":{"next_sequence":0,"retained_from_sequence":0,"resume_token":"resume"}}}',
              "",
              "id: 0",
              "",
              "event: item",
              'data: {"event":"item","data":{"sequence":0,"item":{"kind":"accepted"}}}',
              "",
              "event: completed",
              "id: 1",
              `data: ${JSON.stringify({
                event: "completed",
                data: {
                  sequence: 1,
                  terminal: { termination: "completed", receipt: RECEIPT },
                },
              })}`,
              "",
              "",
            ].join("\r\n"),
          );
        },
      ],
      async (baseUrl) => {
        const client = createClient({
          baseUrl,
          projectId: "project.sdk",
          token: "sdk-secret",
        });
        const events = [];
        for await (const event of client.streamOperation("request.operation")) {
          events.push(event);
        }

        expect(events.map((event) => [event.event, event.id])).toEqual([
          ["open", null],
          ["item", "0"],
          ["completed", "1"],
        ]);
      },
    );
  });

  it("reconnects after a transport interruption following open", async () => {
    await withServer(
      [
        async (_request, response) => {
          response.writeHead(200, {
            "content-type": "text/event-stream",
            connection: "close",
          });
          response.write(
            [
              "event: open",
              'data: {"event":"open","data":{"correlation_id":"request.operation","frontier":{"next_sequence":0,"retained_from_sequence":0,"resume_token":"resume.interrupted"}}}',
              "",
              "",
            ].join("\n"),
          );
          await new Promise<void>((resolve) => setImmediate(resolve));
          response.destroy(new Error("simulated body interruption"));
        },
        (request, response) => {
          expect(request.url).toBe(
            "/projects/project.sdk/application/operations/request.operation/events?next_sequence=0&resume_token=resume.interrupted",
          );
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.end(
            [
              "event: open",
              'data: {"event":"open","data":{"correlation_id":"request.operation","frontier":{"next_sequence":0,"retained_from_sequence":0,"resume_token":"resume.interrupted"}}}',
              "",
              "event: completed",
              "id: 0",
              `data: ${JSON.stringify({
                event: "completed",
                data: {
                  sequence: 0,
                  terminal: { termination: "completed", receipt: RECEIPT },
                },
              })}`,
              "",
              "",
            ].join("\n"),
          );
        },
      ],
      async (baseUrl) => {
        const client = createClient({
          baseUrl,
          projectId: "project.sdk",
          token: "sdk-secret",
        });
        const events = [];
        for await (const event of client.streamOperation("request.operation", {
          maxReconnects: 1,
        })) {
          events.push(event.event);
        }
        expect(events).toEqual(["open", "open", "completed"]);
      },
    );
  });

  it.each(OPERATION_TERMINATIONS)(
    "ends the stream after a %s terminal without reconnecting",
    async (termination) => {
      await withServer(
        [
          (_request, response) => {
            response.writeHead(200, { "content-type": "text/event-stream" });
            response.end(
              [
                "event: open",
                `data: ${JSON.stringify(OPEN_EVENT)}`,
                "",
                `event: ${termination}`,
                "id: 0",
                `data: ${JSON.stringify({
                  event: termination,
                  data: {
                    sequence: 0,
                    terminal: {
                      termination,
                      receipt: {
                        ...RECEIPT,
                        termination,
                        cancellation: termination === "cancelled" || termination === "timed_out"
                          ? { stage: "during_read", observed_at: 20 }
                          : null,
                      },
                    },
                  },
                })}`,
                "",
                "",
              ].join("\n"),
            );
          },
        ],
        async (baseUrl, requests) => {
          const client = createClient({
            baseUrl,
            projectId: "project.sdk",
            token: "sdk-secret",
          });
          const events = [];
          for await (const event of client.streamOperation("request.operation", {
            maxReconnects: 3,
          })) {
            events.push(event.event);
          }
          expect(events).toEqual(["open", termination]);
          expect(requests).toHaveLength(1);
        },
      );
    },
  );

  it("rejects an unavailable terminal whose receipt disagrees", async () => {
    await withServer(
      [
        (_request, response) => {
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.end(
            [
              "event: unavailable",
              "id: 0",
              `data: ${JSON.stringify({
                event: "unavailable",
                data: {
                  sequence: 0,
                  terminal: { termination: "unavailable", receipt: RECEIPT },
                },
              })}`,
              "",
              "",
            ].join("\n"),
          );
        },
      ],
      async (baseUrl) => {
        const client = createClient({
          baseUrl,
          projectId: "project.sdk",
          token: "sdk-secret",
        });
        const consume = async () => {
          for await (const _event of client.streamOperation("request.operation")) {
            // Drain the stream.
          }
        };
        await expect(consume()).rejects.toBeInstanceOf(TraceDecayMalformedResponseError);
      },
    );
  });

  it("retries refused reconnects within the budget and keeps the frontier", async () => {
    await withServer(
      [
        openThenEof,
        refuseConnection,
        refuseConnection,
        (request, response) => {
          expect(request.url).toBe(RESUME_URL);
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.end(
            [
              "event: completed",
              "id: 0",
              `data: ${JSON.stringify({
                event: "completed",
                data: {
                  sequence: 0,
                  terminal: { termination: "completed", receipt: RECEIPT },
                },
              })}`,
              "",
              "",
            ].join("\n"),
          );
        },
      ],
      async (baseUrl, requests) => {
        const client = createClient({
          baseUrl,
          projectId: "project.sdk",
          token: "sdk-secret",
        });
        const events = [];
        for await (const event of client.streamOperation("request.operation", {
          maxReconnects: 3,
        })) {
          events.push(event.event);
        }
        expect(events).toEqual(["open", "completed"]);
        expect(requests).toHaveLength(4);
      },
    );
  });

  it("fails with a disconnect once refused reconnects exhaust the budget", async () => {
    await withServer(
      [openThenEof, refuseConnection, refuseConnection],
      async (baseUrl, requests) => {
        const client = createClient({
          baseUrl,
          projectId: "project.sdk",
          token: "sdk-secret",
        });
        const events: string[] = [];
        const consume = async () => {
          for await (const event of client.streamOperation("request.operation", {
            maxReconnects: 2,
          })) {
            events.push(event.event);
          }
        };
        await expect(consume()).rejects.toBeInstanceOf(TraceDecayDisconnectedError);
        expect(events).toEqual(["open"]);
        expect(requests).toHaveLength(3);
      },
    );
  });

  it("does not retry a refused first connection", async () => {
    await withServer([refuseConnection], async (baseUrl, requests) => {
      const client = createClient({
        baseUrl,
        projectId: "project.sdk",
        token: "sdk-secret",
      });
      const consume = async () => {
        for await (const _event of client.streamOperation("request.operation", {
          maxReconnects: 3,
        })) {
          // Drain the stream.
        }
      };
      await expect(consume()).rejects.toBeInstanceOf(TraceDecayDisconnectedError);
      expect(requests).toHaveLength(1);
    });
  });

  it("rejects an open event for a different operation", async () => {
    await withServer(
      [
        (_request, response) => {
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.end(
            [
              "event: open",
              'data: {"event":"open","data":{"correlation_id":"request.other","frontier":{"next_sequence":0,"retained_from_sequence":0,"resume_token":"resume"}}}',
              "",
              "",
            ].join("\n"),
          );
        },
      ],
      async (baseUrl) => {
        const client = createClient({
          baseUrl,
          projectId: "project.sdk",
          token: "sdk-secret",
        });
        const consume = async () => {
          for await (const _event of client.streamOperation("request.operation")) {
            // Drain the stream.
          }
        };
        await expect(consume()).rejects.toBeInstanceOf(TraceDecayMalformedResponseError);
      },
    );
  });

  it("rejects a successful stream response with a non-SSE media type", async () => {
    await withServer(
      [
        (_request, response) => {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(
            [
              "event: completed",
              "id: 0",
              `data: ${JSON.stringify({
                event: "completed",
                data: {
                  sequence: 0,
                  terminal: { termination: "completed", receipt: RECEIPT },
                },
              })}`,
              "",
              "",
            ].join("\n"),
          );
        },
      ],
      async (baseUrl) => {
        const client = createClient({
          baseUrl,
          projectId: "project.sdk",
          token: "sdk-secret",
        });
        const consume = async () => {
          for await (const _event of client.streamOperation("request.operation")) {
            // Drain the stream.
          }
        };

        await expect(consume()).rejects.toBeInstanceOf(TraceDecayMalformedResponseError);
      },
    );
  });

  it("preserves SSE order and resumes from the canonical frontier", async () => {
    await withServer(
      [
        (request, response) => {
          expect(request.method).toBe("GET");
          expect(request.url).toBe(
            "/projects/project.sdk/application/operations/request.operation/events",
          );
          response.writeHead(200, {
            "content-type": "text/event-stream",
            connection: "close",
          });
          response.end(
            [
              "event: open",
              'data: {"event":"open","data":{"correlation_id":"request.operation","frontier":{"next_sequence":1,"retained_from_sequence":0,"resume_token":"opaque+/token=="}}}',
              "",
              "event: item",
              "id: 0",
              'data: {"event":"item","data":{"sequence":0,"item":{"kind":"accepted","future_item_field":true}}}',
              "",
              "",
            ].join("\n"),
          );
        },
        (request, response) => {
          expect(request.method).toBe("GET");
          expect(request.url).toBe(
            "/projects/project.sdk/application/operations/request.operation/events?next_sequence=1&resume_token=opaque%2B%2Ftoken%3D%3D",
          );
          response.writeHead(200, {
            "content-type": "text/event-stream",
            connection: "close",
          });
          response.end(
            [
              "event: open",
              'data: {"event":"open","data":{"correlation_id":"request.operation","frontier":{"next_sequence":1,"retained_from_sequence":0,"resume_token":"opaque+/token=="}}}',
              "",
              "event: progress",
              "id: 1",
              'data: {"event":"progress","data":{"sequence":1,"completed":1,"total":2}}',
              "",
              "event: item",
              "id: 2",
              'data: {"event":"item","data":{"sequence":2,"item":{"kind":"accepted"},"future_field":{"kept":true}},"future_event_field":"preserved"}',
              "",
              "event: completed",
              "id: 3",
              `data: ${JSON.stringify({
                event: "completed",
                data: {
                  sequence: 3,
                  terminal: {
                    termination: "completed",
                    receipt: RECEIPT,
                  },
                },
              })}`,
              "",
              "",
            ].join("\n"),
          );
        },
      ],
      async (baseUrl, requests) => {
        const client = createClient({
          baseUrl,
          projectId: "project.sdk",
          token: "sdk-secret",
        });
        const events = [];
        for await (const event of client.streamOperation("request.operation", {
          maxReconnects: 1,
        })) {
          events.push(event);
        }

        expect(events.map((event) => event.event)).toEqual([
          "open",
          "item",
          "open",
          "progress",
          "item",
          "completed",
        ]);
        expect(events.filter((event) => event.id === "0")).toHaveLength(1);
        // Unknown fields inside a canonical frame survive delivery.
        expect(events[4]?.data).toMatchObject({
          event: "item",
          data: { future_field: { kept: true } },
          future_event_field: "preserved",
        });
        expect(events[5]?.data).toMatchObject({
          data: {
            terminal: {
              receipt: {
                termination: "completed",
                future_receipt_field: "preserved",
              },
            },
          },
        });
        expect(requests).toHaveLength(2);
      },
    );
  });

  it("parses canonical event-stream framing and publishes resume gaps explicitly", async () => {
    await withServer(
      [
        (_request, response) => {
          response.writeHead(200, {
            "content-type": "text/event-stream",
          });
          response.end(
            [
              ": heartbeat",
              "event: open",
              'data: {"event":"open","data":{"correlation_id":"request.operation",',
              'data: "frontier":{"next_sequence":6,"retained_from_sequence":5,"resume_token":"resume"}}}',
              "",
              "event: resume_gap",
              "id: 0",
              'data: {"event":"resume_gap","data":{"sequence":0,"gap":{"first_missing_sequence":0,',
              'data: "last_missing_sequence":4,"frontier":{"next_sequence":6,"retained_from_sequence":5,"resume_token":"resume"}}}}',
              "",
              "event: partial",
              "id: 5",
              `data: ${JSON.stringify({
                event: "partial",
                data: {
                  sequence: 5,
                  terminal: {
                    termination: "partial",
                    receipt: { ...RECEIPT, termination: "partial" },
                  },
                },
              })}`,
              "",
              "",
            ].join("\r\n"),
          );
        },
      ],
      async (baseUrl) => {
        const client = createClient({
          baseUrl,
          projectId: "project.sdk",
          token: "sdk-secret",
        });
        const events = [];
        for await (const event of client.streamOperation("request.operation")) {
          events.push(event);
        }

        expect(events.map((event) => event.event)).toEqual([
          "open",
          "resume_gap",
          "partial",
        ]);
        expect(events[1]?.data).toMatchObject({
          data: {
            gap: {
              first_missing_sequence: 0,
              last_missing_sequence: 4,
            },
          },
        });
      },
    );
  });

  it("ignores SSE retry fields and fails closed on incomplete events", async () => {
    await withServer(
      [
        (_request, response) => {
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.end(
            [
              "event: open",
              "retry: 1",
              "retry: invalid",
              'data: {"event":"open","data":{"correlation_id":"request.operation","frontier":{"next_sequence":1,"retained_from_sequence":0,"resume_token":"resume"}}}',
              "",
              "event: item",
              "id: 0",
              'data: {"event":"item","data":{"sequence":0,"item":{"kind":"accepted"}}}',
              "",
              "",
            ].join("\n"),
          );
        },
        (_request, response) => {
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.end(
            [
              "event: open",
              'data: {"event":"open","data":{"correlation_id":"request.operation","frontier":{"next_sequence":1,"retained_from_sequence":0,"resume_token":"resume"}}}',
              "",
              "event: completed",
              "id: 1",
              `data: ${JSON.stringify({
                event: "completed",
                data: {
                  sequence: 1,
                  terminal: { termination: "completed", receipt: RECEIPT },
                },
              })}`,
              "",
              "",
            ].join("\n"),
          );
        },
        (_request, response) => {
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.end(
            [
              "event: completed",
              "id: 0",
              `data: ${JSON.stringify({
                event: "completed",
                data: {
                  sequence: 0,
                  terminal: { termination: "completed", receipt: RECEIPT },
                },
              })}`,
            ].join("\n"),
          );
        },
      ],
      async (baseUrl) => {
        const client = createClient({
          baseUrl,
          projectId: "project.sdk",
          token: "sdk-secret",
        });

        const events = [];
        for await (const event of client.streamOperation("request.operation", {
          maxReconnects: 1,
        })) {
          events.push(event);
        }
        expect(events.map((event) => event.event)).toEqual([
          "open",
          "item",
          "open",
          "completed",
        ]);

        await expect(async () => {
          for await (const _event of client.streamOperation("request.operation")) {
            // Drain the stream.
          }
        }).rejects.toBeInstanceOf(TraceDecayMalformedResponseError);
      },
    );
  });

  it("cancels through the canonical operation route without claiming rollback", async () => {
    await withServer(
      [
        (request, response, body) => {
          expect(request.method).toBe("POST");
          expect(request.url).toBe(
            "/projects/project.sdk/application/operations/request.operation/cancel",
          );
          expect(body).toBe("");
          json(response, 202, { status: "requested", future_field: true });
        },
      ],
      async (baseUrl) => {
        const client = createClient({
          baseUrl,
          projectId: "project.sdk",
          token: "sdk-secret",
        });
        await expect(
          client.cancelOperation("request.operation"),
        ).resolves.toMatchObject({
          status: "requested",
          future_field: true,
        });
      },
    );
  });

  it("fails closed on a non-canonical cancellation outcome", async () => {
    await withServer(
      [
        (_request, response) => {
          json(response, 202, { status: "accepted" });
        },
      ],
      async (baseUrl) => {
        const client = createClient({
          baseUrl,
          projectId: "project.sdk",
          token: "sdk-secret",
        });

        await expect(
          client.cancelOperation("request.operation"),
        ).rejects.toBeInstanceOf(TraceDecayMalformedResponseError);
      },
    );
  });

  it("reports a non-resumable stream close as disconnected", async () => {
    await withServer(
      [
        (_request, response) => {
          response.writeHead(200, {
            "content-type": "text/event-stream",
            connection: "close",
          });
          response.end();
        },
      ],
      async (baseUrl) => {
        const client = createClient({
          baseUrl,
          projectId: "project.sdk",
          token: "sdk-secret",
        });
        const consume = async () => {
          for await (const _event of client.streamOperation(
            "request.operation",
            { maxReconnects: 0 },
          )) {
            // No canonical event is available before disconnect.
          }
        };

        await expect(consume()).rejects.toBeInstanceOf(TraceDecayDisconnectedError);
      },
    );
  });

  it("propagates caller abort without a rollback claim", async () => {
    await withServer(
      [
        (request, response) => {
          request.once("aborted", () => response.destroy());
        },
      ],
      async (baseUrl) => {
        const client = createClient({
          baseUrl,
          projectId: "project.sdk",
          token: "sdk-secret",
        });
        const controller = new AbortController();
        const pending = (async () => {
          for await (const _event of client.streamOperation(
            "request.operation",
            { signal: controller.signal },
          )) {
            // Drain the stream.
          }
        })();
        controller.abort("caller stopped waiting");

        const aborted = await pending.catch((error: unknown) => error);
        expect(aborted).toBeInstanceOf(TraceDecayAbortError);
        expect((aborted as Error).message).toBe("the caller aborted the request");
      },
    );
  });
});


describe("native worktree inspection wire", () => {
  it("keeps the surface tag separate from the active Git operation", () => {
    const inspection = {
      operation: "inspection",
      state: "inspection",
      target: {
        kind: "worktree",
        project_id: "project.worktree.clean",
        repository_id: "repository.worktree.clean",
        worktree_id: "worktree.clean",
      },
      presence: "present",
      kind: "linked",
      worktree_id: "worktree.clean",
      clean: "yes",
      locked: "no",
      holder: "no",
      unique_data: "no",
      operation_state: "merge",
      observed_at: 1,
      inspection_digest: `sha256:${"0".repeat(64)}`,
    } satisfies NativeWorktreeSurfaceResultV1;
    const operation = OPERATIONS.find(
      (entry) => entry.operation === "application_worktree_cleanup_inspect",
    );
    expect(operation).toBeDefined();
    expect(operation?.decodeResult({ outcome: "worktree", ...inspection })).toEqual({
      outcome: "worktree",
      ...inspection,
    });
  });
});
