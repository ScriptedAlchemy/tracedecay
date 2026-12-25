import { createHash } from "node:crypto";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resolveFixture } from "../../../stories/fixtures/data.ts";
import { KnowledgePage } from "./KnowledgePage.tsx";
import { useScope } from "../../data/scope/store.ts";
import { CurationConsole } from "./CurationConsole.tsx";

// The Facts tab uses a canvas chart, which jsdom cannot draw.
vi.mock("../../viz/chart/Chart.tsx", () => ({ Chart: () => null }));

afterEach(() => {
  vi.unstubAllGlobals();
  useScope.getState().selectAllProjects();
});

describe("curation console", () => {
  it("shows canonical automatic runs and their post-activation outcomes", async () => {
    const fetchMock = stubRoutes();
    renderConsole();

    await screen.findByText("memory_curator");
    fireEvent.click(screen.getByRole("button", { name: /memory_curator/ }));
    expect(await screen.findByText(/chain integrity: verified/)).toBeTruthy();
    fireEvent.click(
      await screen.findByRole("button", { name: /inspect traces/i }),
    );
    expect(
      (await screen.findByLabelText("traces artifact payload")).textContent,
    ).toContain("rejected_ops");
    expect(await screen.findByText(/recalled and helpful/)).toBeTruthy();
    expect(
      screen.queryByRole("button", {
        name: /^(approve|reject|apply|submit|review|plan|config)\b/i,
      }),
    ).toBeNull();
    expect(
      fetchMock.mock.calls.filter(([, init]) =>
        (init as RequestInit | undefined)?.method === "POST"
      ),
    ).toEqual([]);
  });

  it("keeps computed outcome rows visible when only the activation snapshot failed", async () => {
    stubRoutes({ outcomesError: "snapshot store could not be read" });
    renderConsole();

    expect(await screen.findByText(/recalled and helpful/)).toBeTruthy();
    expect(
      await screen.findByText(/activation snapshot is unavailable: snapshot store could not be read/),
    ).toBeTruthy();
  });

  it("starts the policy-owned automatic curator with closed review bounds", async () => {
    const fetchMock = stubRoutes({ settlesAfterRunReads: 2 });
    renderConsole();

    fireEvent.click(
      await screen.findByRole("button", { name: "Run automatic curator now" }),
    );

    expect(
      await screen.findByText(
        "automatic curator run request.dashboard.run started · waiting for it to settle",
      ),
    ).toBeTruthy();
    expect(
      (
        await screen.findByText(/run request\.dashboard\.run settled/, {}, { timeout: 5_000 })
      ).textContent?.replace(/\s+/g, " "),
    ).toBe("automatic curator run request.dashboard.run settled succeeded · 1 accepted of 1 reviewed");
    const dispatch = fetchMock.mock.calls.find(
      ([input, init]) =>
        String(input) === "/api/application/retained/fact_store_curate" &&
        (init as RequestInit | undefined)?.method === "POST",
    );
    expect(dispatch).toBeTruthy();
    expect(JSON.parse(String((dispatch?.[1] as RequestInit).body))).toEqual({
      fact_review_limit: 24,
      min_confidence_millionths: 720_000,
    });
  });

  it.each([0, 1])("refreshes memory once on settlement across tabs with %i accepted", async (accepted) => {
    vi.useFakeTimers();
    try {
      const fetchMock = stubRoutes({ settlesAfterRunReads: 2, accepted });
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const projection = ["memory", "projection", "", 400, "all"];
      client.setQueryData(projection, { outcome: "ok", data: {} });
      render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/knowledge?view=curation"]}>
            <KnowledgePage />
          </MemoryRouter>
        </QueryClientProvider>,
      );
      const advance = async (ms: number) => {
        await act(() => vi.advanceTimersByTimeAsync(ms));
        await act(() => vi.advanceTimersByTimeAsync(50));
      };
      const reads = (path: string) => fetchMock.mock.calls.filter(([url]) => String(url).includes(path)).length;
      await advance(50);
      await startCurator(client);
      await advance(50);
      expect(screen.getByText(/waiting for it to settle/)).toBeTruthy();
      expect(client.getQueryState(projection)?.isInvalidated).toBe(false);
      expect(reads("/automation/outcomes")).toBe(1);
      fireEvent.click(screen.getByRole("tab", { name: "Facts" }));
      await advance(50);
      expect(reads("/holographic?")).toBe(1);
      await advance(1_000);
      await advance(1_000);
      expect(client.getQueryState(projection)?.isInvalidated).toBe(accepted > 0);
      expect(reads("/holographic?")).toBe(1 + accepted);
      expect(reads("/holographic/status")).toBe(1 + accepted);
      expect(reads("/projection")).toBe(0);
      fireEvent.click(screen.getByRole("tab", { name: "Curation" }));
      await advance(50);
      expect(screen.getByText(/run request\.dashboard\.run settled/)).toBeTruthy();
      expect(reads("/automation/outcomes")).toBe(1 + accepted);
      const runReads = reads("/automation/runs");
      await advance(5_000);
      expect(reads("/automation/runs")).toBe(runReads);
      expect(reads("/automation/outcomes")).toBe(1 + accepted);
    } finally {
      vi.useRealTimers();
    }
  });

  it("backs off a missing run and only refreshes the visible ledger and outcomes once a minute", async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = stubRoutes();
      const client = renderConsole();
      const advance = async (ms: number) => {
        await act(() => vi.advanceTimersByTimeAsync(ms));
        await act(() => vi.advanceTimersByTimeAsync(50));
      };
      await advance(50);
      await startCurator(client);
      await advance(50);
      await advance(61_000);
      expect(screen.getByText(/waiting for it to settle/)).toBeTruthy();
      fetchMock.mockClear();
      await advance(60_000);
      expect(fetchMock.mock.calls.map(([url]) => String(url)).sort()).toEqual([
        "/api/automation/outcomes",
        "/api/automation/runs",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects a receipt for a run the request did not admit", async () => {
    stubRoutes({
      runResponse: curatorSuccess(startedRun("request.dashboard.other"), "request.dashboard.run"),
    });
    renderConsole();

    fireEvent.click(
      await screen.findByRole("button", { name: "Run automatic curator now" }),
    );

    expect(
      await screen.findByText("the automatic curator result does not match this build"),
    ).toBeTruthy();
  });

  it("preserves a committed partial-effect receipt and reconcile action", async () => {
    stubRoutes({ status: 409, runResponse: partialEffectProblem() });
    renderConsole();

    fireEvent.click(
      await screen.findByRole("button", { name: "Run automatic curator now" }),
    );

    expect(await screen.findByText(/curation committed before projection failed/)).toBeTruthy();
    expect(
      await screen.findByText(
        /reconciliation required · committed effect use-case\.application\.retained\.fact-store-curate · request request\.dashboard\.partial/,
      ),
    ).toBeTruthy();
  });

  it("keeps reset-required separate from availability failure", async () => {
    stubRoutes({ status: 503, runResponse: resetRequiredProblem() });
    renderConsole();

    fireEvent.click(
      await screen.findByRole("button", { name: "Run automatic curator now" }),
    );

    expect(
      await screen.findByText(/reset required · the retained memory store must be reset/),
    ).toBeTruthy();
  });

  it("does not dispatch from a selected read-only project", async () => {
    const fetchMock = stubRoutes();
    useScope.getState().selectProject("project-selected", "Selected", "selected");
    renderConsole();

    const button = await screen.findByRole("button", {
      name: "Run automatic curator now",
    });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    expect(await screen.findByText(/not the active project/)).toBeTruthy();
    expect(
      fetchMock.mock.calls.some(
        ([input, init]) =>
          String(input) ===
            "/api/projects/project-active/application/retained/fact_store_curate" &&
          (init as RequestInit | undefined)?.method === "POST",
      ),
    ).toBe(false);
  });

  it("dispatches an active project through the canonical application route", async () => {
    const fetchMock = stubRoutes();
    useScope.getState().selectProject("project-active", "Active", "active");
    renderConsole();

    fireEvent.click(
      await screen.findByRole("button", { name: "Run automatic curator now" }),
    );

    expect(
      await screen.findByText(/run request\.dashboard\.run started/),
    ).toBeTruthy();
    expect(
      fetchMock.mock.calls.some(
        ([input, init]) =>
          String(input) ===
            "/api/projects/project-active/application/retained/fact_store_curate" &&
          (init as RequestInit | undefined)?.method === "POST",
      ),
    ).toBe(true);
    expect(
      fetchMock.mock.calls.filter(
        ([input, init]) =>
          String(input) ===
            "/api/projects/project-active/application/retained/fact_store_curate" &&
          (init as RequestInit | undefined)?.method === "POST",
      ).length,
    ).toBe(1);
  });

  it("does not show project A's settled run after scope changes to project B", async () => {
    let settleRun!: (body: unknown) => void;
    const delayedRun = new Promise<unknown>((resolve) => {
      settleRun = resolve;
    });
    stubRoutes({ runResponse: delayedRun });
    useScope.getState().selectProject("project-a", "Project A", "active");
    renderConsole();

    fireEvent.click(
      await screen.findByRole("button", { name: "Run automatic curator now" }),
    );
    act(() => {
      useScope.getState().selectProject("project-b", "Project B", "active");
    });

    await waitFor(() =>
      expect(
        (screen.getByRole("button", {
          name: "Run automatic curator now",
        }) as HTMLButtonElement).disabled,
      ).toBe(false),
    );
    expect(screen.queryByText("Running automatic curator…")).toBeNull();

    act(() => {
      settleRun({ run: startedRun("request.dashboard.project-a") });
    });

    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Run automatic curator now" }),
      ).toBeTruthy(),
    );
    expect(screen.queryByText(/request\.dashboard\.project-a/)).toBeNull();
    expect(screen.getByText(/target: Project B/)).toBeTruthy();
  });
});

describe("a curator run across a project change", () => {
  it("offers no second run while the first is unanswered, and follows it on return", async () => {
    let settleRun!: (body: unknown) => void;
    const fetchMock = stubRoutes({
      runResponse: new Promise<unknown>((resolve) => { settleRun = resolve; }),
    });
    const running = () => screen.findByRole<HTMLButtonElement>("button", { name: /Running automatic curator/ });
    useScope.getState().selectProject("project-a", "Project A", "active");
    renderConsole();
    fireEvent.click(await screen.findByRole("button", { name: "Run automatic curator now" }));
    await running();

    act(() => useScope.getState().selectProject("project-b", "Project B", "active"));
    await screen.findByRole("button", { name: "Run automatic curator now" });
    // All projects writes to the active project, so it is the same run.
    act(() => useScope.getState().selectAllProjects());
    expect((await running()).disabled).toBe(true);
    act(() => useScope.getState().selectProject("project-a", "Project A", "active"));
    expect((await running()).disabled).toBe(true);
    fireEvent.click(await running());
    const posts = fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === "POST");
    expect(posts).toHaveLength(1);

    act(() => useScope.getState().selectProject("project-b", "Project B", "active"));
    act(() => settleRun({ run: startedRun("request.dashboard.project-a") }));
    act(() => useScope.getState().selectProject("project-a", "Project A", "active"));
    expect(await screen.findByText(/run request\.dashboard\.project-a started/)).toBeTruthy();
  });
});

function renderConsole() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  render(
    <QueryClientProvider client={client}>
      <CurationConsole />
    </QueryClientProvider>,
  );
  return client;
}

// Receipt verification uses Web Crypto, which runs independently of the
// simulated clock. Start timing the poll only once the dispatch has settled.
async function startCurator(client: QueryClient) {
  const dispatched = new Promise<void>((resolve) => {
    const unsubscribe = client.getMutationCache().subscribe((event) => {
      if (event.type === "updated" && event.mutation.state.status === "success") {
        unsubscribe();
        resolve();
      }
    });
  });
  fireEvent.click(screen.getByRole("button", { name: "Run automatic curator now" }));
  await act(() => dispatched);
}

function startedRun(runId: string) {
  return {
    run_id: runId,
    task: "memory_curator",
    request_digest: automaticRequestDigest(),
    state: "started",
  };
}

function automaticRequestDigest(): string {
  return canonicalSha([
    "tracedecay.automation-run.request-identity.v1",
    {
      kind: "memory_curator",
      options: {
        fact_review_limit: 24,
        min_confidence_millionths: 720_000,
      },
    },
  ]);
}

const sha = (seed: string) => `sha256:${seed.repeat(64)}`;

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function canonicalSha(value: unknown): string {
  return `sha256:${createHash("sha256").update(canonicalJson(value)).digest("hex")}`;
}

function partialEffectProblem() {
  return automaticProblem("partial_effect");
}

function resetRequiredProblem() {
  return automaticProblem("reset_required");
}

function automaticProblem(kind: "partial_effect" | "reset_required") {
  const requestId = kind === "partial_effect"
    ? "request.dashboard.partial"
    : "request.dashboard.reset";
  const scope = {
    project_id: "project.dashboard",
    repository_id: "repository.dashboard",
    worktree_id: "worktree.dashboard",
    reference: null,
    scope_digest: canonicalSha([
      "tracedecay.application.scope.v1",
      "project.dashboard",
      "repository.dashboard",
      "worktree.dashboard",
      null,
    ]),
  };
  const effectReceipt = kind === "partial_effect"
    ? {
        actor: "actor.dashboard",
        catalog_digest: sha("1"),
        committed_state: sha("2"),
        configuration_digest: sha("3"),
        effect_class: "administrative",
        expected_state: sha("4"),
        external_proof: null,
        idempotency_key: "idempotency.dashboard",
        input_digest: sha("5"),
        operation: "use-case.application.retained.fact-store-curate",
        outcome: "partial",
        policy_digest: sha("6"),
        privacy_digest: sha("7"),
        request_id: requestId,
        scope: { ...scope },
      }
    : null;
  return {
    kind: "problem",
    value: {
      binding_id: "binding.http.fact_store_curate.v1",
      contract: {
        schema_id: "schema.application.retained.fact-store-curate.result",
        schema_revision: 1,
      },
      request_id: requestId,
      problem: {
        revision: 1,
        kind,
        code: `automation.memory-curator.${kind}`,
        message: kind === "partial_effect"
          ? "curation committed before projection failed"
          : "the retained memory store must be reset",
        diagnostic: {
          code: `application.retained.${kind}`,
          message: "The retained operation could not complete.",
        },
        detail: null,
        committed_receipt: effectReceipt,
        owning_layer: "runtime",
        terminality: "admitted_terminal",
        retryable: false,
        retry: "never",
        retry_scope: null,
        retry_after_millis: null,
        cancellation_stage: null,
        execution_failure_classification: null,
        request_id: requestId,
        trace_id: requestId,
        details: [],
        legal_actions: [kind === "partial_effect" ? "reconcile" : "reset"],
        coverage: null,
        unavailable_classification: null,
      },
    },
  };
}

function curatorSuccess(run: { run_id: string }, requestId = run.run_id) {
  return {
    kind: "success",
    value: {
      binding_id: "binding.http.fact_store_curate.v1",
      contract: {
        schema_id: "schema.application.retained.fact-store-curate.result",
        schema_revision: 1,
      },
      request_id: requestId,
      scope: {
        project_id: "project.dashboard",
        repository_id: "repository.dashboard",
        worktree_id: "worktree.dashboard",
        reference: null,
        scope_digest: canonicalSha([
          "tracedecay.application.scope.v1",
          "project.dashboard",
          "repository.dashboard",
          "worktree.dashboard",
          null,
        ]),
      },
      outcome: {
        outcome: "effect",
        value: {
          effect_id: `effect.retained.fact_store_curate.${requestId}`,
          effect_class: "administrative",
          idempotency_key: `idempotency.${requestId}`,
          authority: {},
          expected_state: sha("0"),
          reconciliation: "pending",
          receipt: { outcome: "effect_unknown", committed_state: null },
          execution: {
            started_at: 10,
            ended_at: 20,
            effective_deadline: null,
            cancellation: null,
            budget: { units_consumed: 0, bytes_consumed: 0, elapsed_micros: 10 },
            termination: "effect_unknown",
          },
          payload: run,
        },
      },
    },
  };
}

function stubRoutes(options?: {
  status?: number;
  runResponse?: unknown | Promise<unknown>;
  outcomesError?: string;
  /** Runs-history reads after dispatch before the started run is terminal. */
  settlesAfterRunReads?: number;
  accepted?: number;
}) {
  let dispatched = false;
  let runReadsAfterDispatch = 0;
  const runs = {
    runs: [
      {
        run_id: "run-1",
        trigger: "scheduler",
        task: "memory_curator",
        task_key: "memory_curator",
        backend: "codex_app_server",
        model: null,
        status: "succeeded",
        reviewed_count: 0,
        accepted_count: 1,
        rejected_count: 1,
        skipped_count: 0,
        error: null,
        error_classification: null,
        error_retryable: null,
        backend_attempt_count: 1,
        started_at: "2026-08-08T12:00:00Z",
        completed_at: "2026-08-08T12:00:02Z",
        artifact_kinds: ["traces"],
      },
    ],
    count: 1,
    limit: 50,
    has_more: false,
    malformed_row_count: 0,
    completeness: "known",
    error: "",
  };
  const outcomes = {
    generated_at: 1_700_000_000,
    skills: [],
    facts: [
      {
        apply_id: "apply-1",
        run_id: "run-1",
        state: "applied",
        canonical_fact_id: "fact-1",
        recorded_at: 1_699_000_000,
        days_since_recorded: 1,
        retrieval_count: 2,
        access_count: 1,
        helpful_count: 1,
        unhelpful_count: 0,
        last_recalled_at: 1_700_000_000,
        still_exists: true,
        verdict: "recalled_and_helpful",
      },
    ],
    snapshot: {
      available: true,
      skills_refreshed_at: 1_700_000_000,
      facts_refreshed_at: 1_700_000_000,
    },
    error: options?.outcomesError ?? "",
  };
  const fetchMock = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("/api/plugins/holographic")) {
        return Response.json(resolveFixture(url.split("?")[0]!));
      }
      const isRunDispatch =
        (url === "/api/application/retained/fact_store_curate" ||
          /^\/api\/projects\/[^/]+\/application\/retained\/fact_store_curate$/.test(
            url,
          )) &&
        init?.method === "POST";
      const rawRunResponse = isRunDispatch
        ? await (options?.runResponse ?? { run: startedRun("request.dashboard.run") })
        : undefined;
      if (isRunDispatch) dispatched = true;
      if (url.endsWith("/automation/runs") && dispatched) runReadsAfterDispatch += 1;
      const body = isRunDispatch
        ? options?.status === undefined &&
          typeof rawRunResponse === "object" &&
          rawRunResponse !== null &&
          "run" in rawRunResponse
          ? curatorSuccess((rawRunResponse as { run: { run_id: string } }).run)
          : rawRunResponse
        : url.endsWith("/automation/runs/run-1/artifacts/traces")
          ? {
              run_id: "run-1",
              artifact: {
                schema_version: 1,
                kind: "traces",
                path: "runs/run-1/traces.json",
                sha256: "a".repeat(64),
                created_at: "2026-08-08T12:00:02Z",
              },
              payload: {
                curation_result: {
                  status: "succeeded",
                  reviewed_count: 2,
                  accepted_count: 1,
                  rejected_count: 1,
                  applied_ops: [{ op: "normalize_tags" }],
                  rejected_ops: [{ op: "link_facts", reason: "missing evidence" }],
                  validation_report: { decision: "automatic" },
                },
              },
              error: "",
            }
          : url.endsWith("/automation/runs/run-1/artifacts")
            ? {
                run_id: "run-1",
                artifacts: [{
                  schema_version: 1,
                  kind: "traces",
                  path: "runs/run-1/traces.json",
                  sha256: "a".repeat(64),
                  created_at: "2026-08-08T12:00:02Z",
                }],
                artifact_chain: {
                  expected_kinds: ["traces"],
                  present_kinds: ["traces"],
                  metadata_complete: true,
                  complete: true,
                  integrity_status: "verified",
                },
                count: 1,
                error: "",
              }
            : url.endsWith("/automation/runs")
              ? options?.settlesAfterRunReads !== undefined &&
                runReadsAfterDispatch >= options.settlesAfterRunReads
                ? {
                    ...runs,
                    runs: [
                      {
                        ...runs.runs[0]!,
                        run_id: "request.dashboard.run",
                        trigger: "application",
                        reviewed_count: 1,
                        accepted_count: options.accepted ?? 1,
                        rejected_count: options.accepted === 0 ? 1 : 0,
                      },
                      ...runs.runs,
                    ],
                    count: 2,
                  }
                : runs
          : url.includes("/automation/outcomes")
            ? outcomes
            : {};
      return new Response(JSON.stringify(body), {
        status: isRunDispatch ? (options?.status ?? 200) : 200,
        headers: { "content-type": "application/json" },
      });
    },
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}
