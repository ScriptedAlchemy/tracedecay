import { describe, expect, it } from "vitest";

import type { SseEventEnvelope } from "./types.ts";
import {
  invalidationKeysForBatch,
  sealedGenerationScopes,
  targetedInvalidationKeys,
} from "./useEvents.tsx";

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

  it("maps task activity to no query, since the dashboard reads no Work projection", () => {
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

/** A decoded freshness read, reduced to the fields the seal check reads. */
function freshness(projectId: string | null, generations: Record<string, string | null>) {
  return {
    outcome: "envelope",
    envelope: {
      scope: { project_id: projectId, storage_mode: "profile_sharded", store_root: "/s" },
      payload: {
        note: "",
        worktrees: Object.entries(generations).map(([worktree_root, latest_generation_id]) => ({
          worktree_root,
          latest_generation_id,
        })),
      },
    },
  };
}

const ALPHA_KEY = ["code-index", "freshness", "project:project.alpha"];
const ALL_KEY = ["code-index", "freshness", "all"];

describe("graph invalidation on a sealed code-index generation", () => {
  it("takes the first reading as a baseline and repeats of it as no change", () => {
    const sealed = new Map<string, string | null>();
    const reading = freshness("project.alpha", { "/repo/a": "gen-1" });
    expect(sealedGenerationScopes(sealed, ALPHA_KEY, reading, null)).toEqual([]);
    expect(sealedGenerationScopes(sealed, ALPHA_KEY, reading, null)).toEqual([]);
  });

  it("names the project's graph scope when a worktree seals a new generation", () => {
    const sealed = new Map<string, string | null>();
    sealedGenerationScopes(sealed, ALPHA_KEY, freshness("project.alpha", { "/repo/a": null }), null);
    expect(
      sealedGenerationScopes(sealed, ALPHA_KEY, freshness("project.alpha", { "/repo/a": "gen-1" }), null),
    ).toEqual(["project:project.alpha"]);
  });

  it("includes the all-projects scope for the active project, once across both readings", () => {
    const sealed = new Map<string, string | null>();
    sealedGenerationScopes(sealed, ALPHA_KEY, freshness("project.alpha", { "/repo/a": "gen-1" }), "project.alpha");
    const resealed = freshness("project.alpha", { "/repo/a": "gen-2" });
    expect(sealedGenerationScopes(sealed, ALL_KEY, resealed, "project.alpha")).toEqual([
      "project:project.alpha",
      "all",
    ]);
    // The project-scoped reading of the same seal must not invalidate again.
    expect(sealedGenerationScopes(sealed, ALPHA_KEY, resealed, "project.alpha")).toEqual([]);
  });

  it("ignores reads that are not code-index freshness and transport failures", () => {
    const sealed = new Map<string, string | null>([["/repo/a", "gen-1"]]);
    const resealed = freshness("project.alpha", { "/repo/a": "gen-2" });
    expect(sealedGenerationScopes(sealed, ["graph", "overview", "all"], resealed, null)).toEqual([]);
    expect(
      sealedGenerationScopes(sealed, ALPHA_KEY, { outcome: "transport", state: "error" }, null),
    ).toEqual([]);
    expect(sealed.get("/repo/a")).toBe("gen-1");
  });
});
