import { describe, expect, it } from "vitest";

import type { SseEventEnvelope } from "./types.ts";
import { invalidationKeysForBatch, targetedInvalidationKeys } from "./useEvents.tsx";

function event(
  family: string,
  projectId?: string,
): SseEventEnvelope<Record<string, unknown>> {
  return {
    stream: { stream_id: family, generation: 1 },
    event_id: `${family}:1`,
    revision: { event_revision: 1, entity_revision: 1 },
    scope: projectId === undefined ? "scope" : JSON.stringify({ project_id: projectId }),
    observation_time: "1",
    watermark: "1",
    coverage: {},
    payload: { family },
  };
}

describe("SSE query invalidation", () => {
  it("maps typed invalidations to canonical query roots", () => {
    expect(
      invalidationKeysForBatch({
        events: [
          event("storage_telemetry_invalidated"),
          event("project_registry_changed"),
          event("code_index_activity", "project.alpha"),
          event("heartbeat"),
        ],
        refetch: false,
        stale: false,
      }),
    ).toEqual([
      ["storage", "telemetry"],
      ["projects"],
      ["code-index", "freshness", "project:project.alpha"],
    ]);
  });

  it("scopes code_index_activity to the event's project freshness key", () => {
    expect(
      targetedInvalidationKeys({
        events: [event("code_index_activity", "project.alpha")],
        refetch: false,
        stale: false,
      }),
    ).toEqual([["code-index", "freshness", "project:project.alpha"]]);
    expect(
      targetedInvalidationKeys({
        events: [event("code_index_activity", "project.beta")],
        refetch: false,
        stale: false,
      }),
    ).toEqual([["code-index", "freshness", "project:project.beta"]]);
  });

  it("invalidates the all-projects freshness key when the event is the active project", () => {
    expect(
      targetedInvalidationKeys(
        {
          events: [event("code_index_activity", "project.alpha")],
          refetch: false,
          stale: false,
        },
        "project.alpha",
      ),
    ).toEqual([
      ["code-index", "freshness", "project:project.alpha"],
      ["code-index", "freshness", "all"],
    ]);
  });

  it("does not invalidate all-projects freshness for a foreign project's activity", () => {
    expect(
      targetedInvalidationKeys(
        {
          events: [event("code_index_activity", "project.beta")],
          refetch: false,
          stale: false,
        },
        "project.alpha",
      ),
    ).toEqual([["code-index", "freshness", "project:project.beta"]]);
  });

  it("does not invent a code-index target for activity without a project", () => {
    expect(
      targetedInvalidationKeys({
        events: [event("code_index_activity")],
        refetch: false,
        stale: false,
      }),
    ).toEqual([]);
  });

  it("invalidates all canonical queries after a revision gap", () => {
    expect(
      invalidationKeysForBatch({
        events: [],
        refetch: true,
        stale: false,
      }),
    ).toEqual([[]]);
  });

  it("keeps the targeted keys of a canonical batch reachable on their own", () => {
    const batch = {
      events: [event("project_registry_changed"), event("heartbeat")],
      refetch: true,
      stale: true,
    };
    expect(invalidationKeysForBatch(batch)).toEqual([[]]);
    expect(targetedInvalidationKeys(batch)).toEqual([["projects"]]);
  });

  it("ignores the removed Work task-activity family for query invalidation", () => {
    expect(
      targetedInvalidationKeys(
        {
          events: [event("task_activity")],
          refetch: false,
          stale: false,
        },
        "project.alpha",
      ),
    ).toEqual([]);
    expect(
      targetedInvalidationKeys(
        {
          events: [event("task_activity", "project.alpha")],
          refetch: false,
          stale: false,
        },
        "project.alpha",
      ),
    ).toEqual([]);
  });
});
