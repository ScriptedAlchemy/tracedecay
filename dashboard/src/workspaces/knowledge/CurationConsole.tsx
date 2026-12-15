/** Agent-managed curation control plus automation-owned run observability. */
import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useSessionRefresh as useVisibleRefresh } from "../sessions/useSessionRefresh.ts";
import type { AutomationOutcomesPayloadV1, AutomationRunRowV1, AutomationRunsPayloadV1 } from "../../contracts/generated.ts";
import type { PayloadResult } from "../../data/query/payload.ts";
import { useAutomaticCurator, useAutomationOutcomes, useAutomationRuns, type AutomaticCuratorReceipt, type AutomaticCuratorResult } from "../../data/query/automation.ts";
import { PayloadBoundary } from "../../ui/ReadSection.tsx";
import { Panel, Readout } from "../../ui/instrument.tsx";
import { RunHistory } from "../automations/RunHistory.tsx";

export function CurationConsole({ active = true }: { active?: boolean }) {
  const curator = useAutomaticCurator();
  const runId = curator.data?.outcome === "started" ? curator.data.receipt.run_id : undefined;
  const settled = useCuratorSettlement(runId, curator.submittedAt, active);
  const outcomes = useAutomationOutcomes(active);
  useVisibleRefresh(outcomes, active);
  if (!active) return null;

  return (
    <div
      role="region"
      aria-label="Curation console"
      tabIndex={0}
      className="flex h-full flex-col gap-3 overflow-auto p-3"
    >
      <Panel legend="Automatic memory curator" elevation="well">
        <AutomaticCuratorControl curator={curator} settled={settled} />
      </Panel>
      <Panel legend="Automatic run history" elevation="well">
        <RunHistory />
      </Panel>
      <Panel legend="Post-activation outcomes" elevation="well">
        <PayloadBoundary
          title="Post-activation outcomes"
          pending={outcomes.isPending}
          result={outcomes.data}
        >
          {(data) => <OutcomesBody data={data} />}
        </PayloadBoundary>
      </Panel>
    </div>
  );
}

function AutomaticCuratorControl({
  curator,
  settled,
}: {
  curator: ReturnType<typeof useAutomaticCurator>;
  settled: AutomationRunRowV1 | undefined;
}) {
  const { data: result, isPending: pending, writability } = curator;
  const unavailableReason =
    writability.state === "writable" ? null : writability.reason;
  return (
    <div className="flex flex-col gap-2">
      <p className="text-2xs leading-relaxed text-text-muted">
        Start one agent-managed review against the active project. Policy owns
        the review limit and confidence threshold; this control does not approve
        or apply individual facts.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={pending || unavailableReason !== null}
          onClick={() => curator.mutate()}
          className="border border-edge-strong bg-surface-2 px-2.5 py-1.5 text-2xs font-medium text-text-secondary disabled:cursor-not-allowed disabled:opacity-50"
        >
          {pending ? "Running automatic curator…" : "Run automatic curator now"}
        </button>
        {writability.state === "writable" ? (
          <span className="text-3xs text-text-muted">
            target: {writability.target}
          </span>
        ) : null}
      </div>
      {unavailableReason ? (
        <p role="status" className="text-2xs leading-relaxed text-state-locked">
          {unavailableReason}
        </p>
      ) : null}
      {result ? <AutomaticCuratorSettlement result={result} settled={settled} /> : null}
    </div>
  );
}

function AutomaticCuratorSettlement({
  result,
  settled,
}: {
  result: AutomaticCuratorResult;
  settled: AutomationRunRowV1 | undefined;
}) {
  switch (result.outcome) {
    case "started":
      return <StartedCuratorRun receipt={result.receipt} settled={settled} />;
    case "partial_effect": {
      const receipt = result.problem.problem.committed_receipt;
      if (receipt === null) {
        return (
          <p role="status" className="text-2xs leading-relaxed text-state-error">
            the canonical partial terminal omitted its committed effect receipt
          </p>
        );
      }
      return (
        <div role="status" className="text-2xs leading-relaxed text-state-partial">
          <p>{result.problem.problem.message}</p>
          <p>
            reconciliation required · committed effect {receipt.operation} · request {receipt.request_id}
          </p>
        </div>
      );
    }
    case "reset_required":
      return (
        <p role="status" className="text-2xs leading-relaxed text-state-error">
          reset required · {result.problem.problem.message}
        </p>
      );
    case "not_dispatched":
      return result.writability.state === "writable" ? null : (
        <p role="status" className="text-2xs leading-relaxed text-state-locked">
          {result.writability.reason}
        </p>
      );
    default:
      return (
        <p role="status" className="text-2xs leading-relaxed text-state-error">
          {result.detail}
        </p>
      );
  }
}

const STARTED_RUN_POLL_MILLIS = 1_000;
const FAST_POLL_WINDOW_MILLIS = 60_000;

/** The started run's ledger row, or `undefined` while it is still running. */
function settledRow(
  latest: PayloadResult<AutomationRunsPayloadV1> | undefined,
  runId: string,
) {
  if (latest?.outcome !== "ok") return undefined;
  const row = latest.data.runs.find((run) => run.run_id === runId);
  return row !== undefined &&
    (row.status === "succeeded" || row.status === "failed" || row.status === "skipped")
    ? row
    : undefined;
}

/** Keep following an admitted run across Knowledge tabs. A missing row in
 * the bounded ledger cannot justify polling every second indefinitely. */
function useCuratorSettlement(runId: string | undefined, submittedAt: number, active: boolean) {
  const client = useQueryClient();
  const [terminal, setTerminal] = useState<AutomationRunRowV1>();
  const settled = terminal?.run_id === runId ? terminal : undefined;
  const waiting = runId !== undefined && settled === undefined;
  const runs = useAutomationRuns({
    enabled: active || waiting,
    refetchInterval: (latest) =>
      waiting && Date.now() - submittedAt < FAST_POLL_WINDOW_MILLIS && latest?.outcome === "ok" &&
      settledRow(latest, runId) === undefined ? STARTED_RUN_POLL_MILLIS : false,
  });
  useVisibleRefresh(runs, active || waiting);
  useEffect(() => {
    if (!waiting) return;
    const row = settledRow(runs.data, runId);
    if (!row) return;
    setTerminal(row);
    if (row.accepted_count <= 0) return;
    void client.invalidateQueries({ queryKey: ["memory"] });
    void client.invalidateQueries({ queryKey: ["automation", "outcomes"] });
    void client.invalidateQueries({ queryKey: ["automation", "automatic-fact-receipts"] });
  }, [client, waiting, runs.data, runId]);
  return settled;
}

function StartedCuratorRun({ receipt, settled }: {
  receipt: AutomaticCuratorReceipt;
  settled: AutomationRunRowV1 | undefined;
}) {
  if (settled === undefined) {
    return (
      <p role="status" className="text-2xs leading-relaxed text-text-secondary">
        automatic curator run {receipt.run_id} started · waiting for it to settle
      </p>
    );
  }
  return (
    <p
      role="status"
      className={
        settled.status === "failed"
          ? "text-2xs leading-relaxed text-state-error"
          : "text-2xs leading-relaxed text-state-ready"
      }
    >
      automatic curator run {receipt.run_id} settled {settled.status}
      {settled.error ? ` · ${settled.error}` : ""} ·{" "}
      {settled.accepted_count.toLocaleString()} accepted of{" "}
      {settled.reviewed_count.toLocaleString()} reviewed
    </p>
  );
}

function OutcomesBody({ data }: { data: AutomationOutcomesPayloadV1 }) {
  return (
    <div className="flex flex-col gap-2">
      {data.error !== "" ? (
        <p role="status" className="text-2xs leading-relaxed text-state-partial">
          outcome rows were refreshed, but their activation snapshot is unavailable: {data.error}
        </p>
      ) : null}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Readout label="skills" size="sm" value={data.skills.length.toLocaleString()} />
        <Readout label="facts" size="sm" value={data.facts.length.toLocaleString()} />
        <Readout
          label="snapshot"
          size="sm"
          value={data.snapshot.available ? "available" : "unavailable"}
        />
        <Readout label="generated" size="sm" value={data.generated_at.toLocaleString()} />
      </div>
      {data.skills.length > 0 ? (
        <p className="text-2xs text-text-secondary">
          skills: {summarizeOutcomes(data.skills.map((skill) => skill.verdict))}
        </p>
      ) : null}
      {data.facts.length > 0 ? (
        <p className="text-2xs text-text-secondary">
          facts: {summarizeOutcomes(data.facts.map((fact) => fact.verdict))}
        </p>
      ) : null}
    </div>
  );
}

function summarizeOutcomes(values: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts]
    .map(([value, count]) => `${count} ${value.replaceAll("_", " ")}`)
    .join(" · ");
}
