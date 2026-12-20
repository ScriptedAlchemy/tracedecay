import { describe, it, expect } from "vitest";
import { createSseReducer } from "./reducer.ts";
import {
  MAX_OBSERVED_IDENTITIES,
  MAX_QUEUED_EVENTS,
  type SseEventEnvelope,
} from "./types.ts";

interface Body {
  n: number;
}

function ev(
  overrides: Partial<{
    stream_id: string;
    generation: number;
    event_id: string;
    event_revision: number;
    entity_revision: number;
    n: number;
  }> = {},
): SseEventEnvelope<Body> {
  const event_revision = overrides.event_revision ?? 1;
  return {
    stream: { stream_id: overrides.stream_id ?? "s1", generation: overrides.generation ?? 1 },
    event_id: overrides.event_id ?? `e${event_revision}`,
    revision: {
      event_revision,
      entity_revision: overrides.entity_revision ?? event_revision,
    },
    scope: "scope-1",
    observation_time: "ot",
    watermark: "wm",
    coverage: null,
    payload: { n: overrides.n ?? event_revision },
  };
}

describe("SSE reducer, ordering", () => {
  it("preserves monotone acceptance order in the batch", () => {
    const r = createSseReducer<Body>();
    r.ingest(ev({ event_revision: 1 }));
    r.ingest(ev({ event_revision: 2 }));
    r.ingest(ev({ event_revision: 3 }));
    const batch = r.takeBatch();
    expect(batch.events.map((e) => e.revision.event_revision)).toEqual([1, 2, 3]);
    expect(batch.refetch).toBe(false);
    expect(batch.stale).toBe(false);
  });

  it("drops an out-of-order event older than the watermark", () => {
    const r = createSseReducer<Body>();
    expect(r.ingest(ev({ event_revision: 5, event_id: "e5" }))).toBe(true);
    expect(r.ingest(ev({ event_revision: 3, event_id: "e3" }))).toBe(false);
    const batch = r.takeBatch();
    expect(batch.events.map((e) => e.revision.event_revision)).toEqual([5]);
  });
});

describe("SSE reducer, dedupe by stream/event/revision", () => {
  it("drops a duplicate (same stream/event/revision) event", () => {
    const r = createSseReducer<Body>();
    expect(r.ingest(ev({ event_revision: 1, event_id: "e1" }))).toBe(true);
    expect(r.ingest(ev({ event_revision: 1, event_id: "e1" }))).toBe(false);
    expect(r.takeBatch().events).toEqual([ev({ event_revision: 1, event_id: "e1" })]);
    expect(r.stats().observedEvents).toBe(1);
  });

  it("treats different streams as independent identities", () => {
    const r = createSseReducer<Body>();
    r.ingest(ev({ stream_id: "a", event_revision: 1, event_id: "x" }));
    expect(r.ingest(ev({ stream_id: "b", event_revision: 1, event_id: "x" }))).toBe(true);
    expect(r.takeBatch().events).toEqual([
      ev({ stream_id: "a", event_revision: 1, event_id: "x" }),
      ev({ stream_id: "b", event_revision: 1, event_id: "x" }),
    ]);
  });
});

describe("SSE reducer, stale-generation rejection", () => {
  it("rejects events from an older generation and accepts newer ones", () => {
    const r = createSseReducer<Body>();
    r.ingest(ev({ generation: 2, event_revision: 1, event_id: "e1" }));
    expect(r.ingest(ev({ generation: 1, event_revision: 2, event_id: "e2" }))).toBe(false);
    expect(r.ingest(ev({ generation: 3, event_revision: 2, event_id: "e2" }))).toBe(true);
    const batch = r.takeBatch();
    expect(batch.events.map((e) => e.revision.event_revision)).toEqual([1, 2]);
    expect(r.stats().generation).toBe(3);
  });

  it("still detects a revision gap across a reconnect", () => {
    const r = createSseReducer<Body>();
    r.ingest(ev({ generation: 1, event_revision: 1, event_id: "e1" }));
    r.ingest(ev({ generation: 2, event_revision: 4, event_id: "e4" }));
    expect(r.takeBatch().refetch).toBe(true);
  });

  it("accepts a restarted revision sequence and refetches on a newer generation", () => {
    const r = createSseReducer<Body>();
    r.ingest(ev({ generation: 1, event_revision: 7, event_id: "run-1-e7" }));
    r.takeBatch();

    expect(
      r.ingest(ev({ generation: 2, event_revision: 1, event_id: "run-2-e1" })),
    ).toBe(true);
    const batch = r.takeBatch();
    expect(batch.events.map((event) => event.revision.event_revision)).toEqual([1]);
    expect(batch.refetch).toBe(true);
  });
});

describe("SSE reducer, revision gap => refetch once", () => {
  it("emits exactly one refetch signal for a gap and coalesces multiple gaps", () => {
    const r = createSseReducer<Body>();
    r.ingest(ev({ event_revision: 1, event_id: "e1" }));
    r.ingest(ev({ event_revision: 5, event_id: "e5" }));
    r.ingest(ev({ event_revision: 9, event_id: "e9" }));
    const batch = r.takeBatch();
    expect(batch.refetch).toBe(true);
    expect(batch.events.map((e) => e.revision.event_revision)).toEqual([1, 5, 9]);
    r.ingest(ev({ event_revision: 10, event_id: "e10" }));
    expect(r.takeBatch().refetch).toBe(false);
  });

  it("does not signal a refetch for a contiguous sequence", () => {
    const r = createSseReducer<Body>();
    for (let i = 1; i <= 4; i++) r.ingest(ev({ event_revision: i, event_id: `e${i}` }));
    expect(r.takeBatch().refetch).toBe(false);
  });
});

describe("SSE reducer, sparse streams", () => {
  it("accepts skipped revisions on a sparse stream without a refetch", () => {
    const r = createSseReducer<Body>({ sparseStreams: new Set(["lane"]) });
    for (const rev of [2, 3, 4, 6, 8, 40]) {
      expect(r.ingest(ev({ stream_id: "lane", event_revision: rev, event_id: `e${rev}` }))).toBe(true);
    }
    const batch = r.takeBatch();
    expect(batch.refetch).toBe(false);
    expect(batch.events.map((e) => e.revision.event_revision)).toEqual([2, 3, 4, 6, 8, 40]);
    expect(r.stats().canonicalRefreshOutstanding).toBe(false);
  });

  it("still orders and dedupes a sparse stream", () => {
    const r = createSseReducer<Body>({ sparseStreams: new Set(["lane"]) });
    r.ingest(ev({ stream_id: "lane", event_revision: 10, event_id: "e10" }));
    expect(r.ingest(ev({ stream_id: "lane", event_revision: 10, event_id: "e10" }))).toBe(false);
    expect(r.ingest(ev({ stream_id: "lane", event_revision: 7, event_id: "e7" }))).toBe(false);
    expect(r.takeBatch().events.map((e) => e.revision.event_revision)).toEqual([10]);
  });

  it("keeps gap detection for every stream not declared sparse", () => {
    const r = createSseReducer<Body>({ sparseStreams: new Set(["lane"]) });
    r.ingest(ev({ stream_id: "lane", event_revision: 1, event_id: "a1" }));
    r.ingest(ev({ stream_id: "lane", event_revision: 9, event_id: "a9" }));
    r.ingest(ev({ stream_id: "poll", event_revision: 1, event_id: "p1" }));
    r.ingest(ev({ stream_id: "poll", event_revision: 3, event_id: "p3" }));
    expect(r.takeBatch().refetch).toBe(true);
    expect(r.stats().refetchReason).toBe("revision_gap");
  });
});

describe("SSE reducer, overflow => stale + single invalidation", () => {
  it("marks stale and emits one invalidation on event-count overflow", () => {
    const r = createSseReducer<Body>({ maxEvents: 3, sizeOf: () => 1 });
    r.ingest(ev({ event_revision: 1, event_id: "e1" }));
    r.ingest(ev({ event_revision: 2, event_id: "e2" }));
    r.ingest(ev({ event_revision: 3, event_id: "e3" }));
    expect(r.ingest(ev({ event_revision: 4, event_id: "e4" }))).toBe(false);
    const batch = r.takeBatch();
    expect(batch.stale).toBe(true);
    expect(batch.refetch).toBe(true);
    expect(batch.events).toEqual([
      ev({ event_revision: 1, event_id: "e1" }),
      ev({ event_revision: 2, event_id: "e2" }),
      ev({ event_revision: 3, event_id: "e3" }),
    ]);
  });

  it("marks stale on byte overflow", () => {
    const r = createSseReducer<Body>({ maxBytes: 10, sizeOf: () => 4 });
    r.ingest(ev({ event_revision: 1, event_id: "e1" }));
    r.ingest(ev({ event_revision: 2, event_id: "e2" }));
    expect(r.ingest(ev({ event_revision: 3, event_id: "e3" }))).toBe(false);
    const batch = r.takeBatch();
    expect(batch.stale).toBe(true);
    expect(batch.refetch).toBe(true);
    expect(batch.events).toEqual([
      ev({ event_revision: 1, event_id: "e1" }),
      ev({ event_revision: 2, event_id: "e2" }),
    ]);
  });

  it("emits the invalidation only ONCE while stale", () => {
    const r = createSseReducer<Body>({ maxEvents: 1, sizeOf: () => 1 });
    r.ingest(ev({ event_revision: 1, event_id: "e1" }));
    r.ingest(ev({ event_revision: 2, event_id: "e2" }));
    const first = r.takeBatch();
    expect(first.refetch).toBe(true);
    expect(first.stale).toBe(true);
    expect(first.events).toEqual([ev({ event_revision: 1, event_id: "e1" })]);
    r.ingest(ev({ event_revision: 3, event_id: "e3" }));
    const second = r.takeBatch();
    expect(second.refetch).toBe(false);
    expect(second.stale).toBe(true);
    expect(second.events).toHaveLength(0);
  });

  it("keeps sparse updates that arrive after the overflow refresh starts", () => {
    const r = createSseReducer<Body>({ maxEvents: 1, sparseStreams: new Set(["s1"]) });
    r.ingest(ev({ event_revision: 1 }));
    r.ingest(ev({ event_revision: 2 }));
    expect(r.takeBatch().stale).toBe(true);
    const token = r.beginReseed();
    expect(r.ingest(ev({ event_revision: 1 }))).toBe(false);
    const update = ev({ event_revision: 3 });
    expect(r.ingest(update)).toBe(true);
    expect(r.ingest(update)).toBe(false);
    expect(r.commitReseed(token).status).toBe("committed");
    expect(r.takeBatch()).toEqual({ events: [update], stale: false, refetch: false });
  });

  it("clears stale when the canonical refresh commits", () => {
    const r = createSseReducer<Body>({ maxEvents: 1, sizeOf: () => 1 });
    r.ingest(ev({ event_revision: 1, event_id: "e1" }));
    r.ingest(ev({ event_revision: 2, event_id: "e2" }));
    expect(r.takeBatch().stale).toBe(true);
    const token = r.beginReseed();
    expect(r.commitReseed(token)).toEqual({ status: "committed", epoch: 1 });
    expect(r.stats().stale).toBe(false);
    expect(r.ingest(ev({ generation: 2, event_revision: 101, event_id: "e101" }))).toBe(true);
    expect(r.takeBatch().events).toEqual([
      ev({ generation: 2, event_revision: 101, event_id: "e101" }),
    ]);
  });
});

describe("SSE reducer, canonical refresh transaction", () => {
  it("detects a gap that spans the reseed boundary", () => {
    const r = createSseReducer<Body>();
    r.ingest(ev({ event_revision: 1, event_id: "e1" }));
    r.ingest(ev({ event_revision: 2, event_id: "e2" }));
    expect(r.takeBatch().refetch).toBe(false);
    // A canonical refresh commits mid-stream...
    expect(r.commitReseed(r.beginReseed()).status).toBe("committed");
    // ...and the next event skips revisions. With the watermark cleared there
    // would be nothing left to compare against, so the gap would go unseen and
    // the client would believe it had the whole sequence.
    expect(r.ingest(ev({ event_revision: 9, event_id: "e9" }))).toBe(true);
    const batch = r.takeBatch();
    expect(batch.refetch).toBe(true);
    expect(batch.events).toEqual([ev({ event_revision: 9, event_id: "e9" })]);
  });

  it("still dedupes an event redelivered after a commit", () => {
    const r = createSseReducer<Body>();
    expect(r.ingest(ev({ event_revision: 1, event_id: "e1" }))).toBe(true);
    expect(r.ingest(ev({ event_revision: 2, event_id: "e2" }))).toBe(true);
    r.takeBatch();
    expect(r.commitReseed(r.beginReseed()).status).toBe("committed");
    // The same envelope arrives again, as a reconnect replays it. Clearing the
    // dedupe identities on reseed let an applied event be applied twice.
    expect(r.ingest(ev({ event_revision: 2, event_id: "e2" }))).toBe(false);
    const batch = r.takeBatch();
    expect(batch.events).toHaveLength(0);
    expect(batch.refetch).toBe(false);
    expect(r.stats().observedEvents).toBe(2);
  });

  it("clears nothing when a signal supersedes the refresh in flight", () => {
    const r = createSseReducer<Body>({ maxEvents: 2, sizeOf: () => 1 });
    r.ingest(ev({ event_revision: 1, event_id: "e1" }));
    r.ingest(ev({ event_revision: 2, event_id: "e2" }));
    r.ingest(ev({ event_revision: 3, event_id: "e3" }));
    expect(r.takeBatch().stale).toBe(true);

    const token = r.beginReseed();
    // A reconnect lands after the refresh was issued, so the data it fetched
    // cannot account for it.
    r.ingest(ev({ generation: 2, event_revision: 1, event_id: "g2-e1" }));

    expect(r.commitReseed(token)).toEqual({
      status: "superseded",
      epoch: 1,
      outstandingEpoch: 2,
    });
    const superseded = r.stats();
    expect(superseded.stale).toBe(true);
    expect(superseded.canonicalRefreshOutstanding).toBe(true);
    expect(superseded.reseed).toEqual({ phase: "superseded", epoch: 1, outstandingEpoch: 2 });

    // Exactly one follow-up is owed, and it is the one that clears staleness.
    expect(r.commitReseed(r.beginReseed())).toEqual({ status: "committed", epoch: 2 });
    expect(r.stats().stale).toBe(false);
    expect(r.stats().canonicalRefreshOutstanding).toBe(false);
  });

  it("keeps a failed refresh distinct from a successful one", () => {
    const r = createSseReducer<Body>({ maxEvents: 1, sizeOf: () => 1 });
    r.ingest(ev({ event_revision: 1, event_id: "e1" }));
    r.ingest(ev({ event_revision: 2, event_id: "e2" }));
    expect(r.takeBatch().stale).toBe(true);

    const token = r.beginReseed();
    expect(r.abortReseed(token, "network error")).toEqual({
      status: "failed",
      epoch: 1,
      reason: "network error",
    });

    const failed = r.stats();
    expect(failed.stale).toBe(true);
    expect(failed.reseed).toEqual({ phase: "failed", epoch: 1, reason: "network error" });
    // A refresh that never happened superseded nothing.
    expect(failed.supersededEpoch).toBe(0);
    expect(failed.lastEventRevision).toBe(1);
    expect(failed.refetchReason).toBe("overflow");
    // The identical refresh is not retried on the next tick...
    expect(failed.canonicalRefreshOutstanding).toBe(false);
    // ...but a newer signal is a new attempt.
    r.ingest(ev({ generation: 2, event_revision: 1, event_id: "g2-e1" }));
    expect(r.stats().canonicalRefreshOutstanding).toBe(true);
  });

  it("ignores a token that no longer names the active transaction", () => {
    const r = createSseReducer<Body>({ maxEvents: 1, sizeOf: () => 1 });
    r.ingest(ev({ event_revision: 1, event_id: "e1" }));
    r.ingest(ev({ event_revision: 2, event_id: "e2" }));
    r.takeBatch();
    const token = r.beginReseed();
    expect(r.commitReseed(token).status).toBe("committed");

    r.ingest(ev({ event_revision: 9, event_id: "e9" }));
    // Settling the same transaction twice must not claim to have covered it.
    expect(r.commitReseed(token)).toEqual({ status: "stale_token", epoch: 1 });
    expect(r.stats().canonicalRefreshOutstanding).toBe(true);
    expect(r.stats().reseed).toEqual({ phase: "committed", epoch: 1 });
  });
});

describe("SSE reducer, housekeeping", () => {
  it("reports pending state for the coalescing scheduler", () => {
    const r = createSseReducer<Body>();
    expect(r.hasPending()).toBe(false);
    r.ingest(ev({ event_revision: 1, event_id: "e1" }));
    expect(r.hasPending()).toBe(true);
    r.takeBatch();
    expect(r.hasPending()).toBe(false);
  });

  it("bounds remembered identities without forgetting the watermark", () => {
    const r = createSseReducer<Body>({ sizeOf: () => 1 });
    // Past the identity cap, drained on the batch grid so the queue ceiling is
    // never the binding constraint: only the identity set grows.
    for (let revision = 1; revision <= MAX_OBSERVED_IDENTITIES + 1; revision += 1) {
      r.ingest(ev({ event_revision: revision, event_id: `e${revision}` }));
      if (revision % MAX_QUEUED_EVENTS === 0) r.takeBatch();
    }
    r.takeBatch();

    const stats = r.stats();
    expect(stats.observedEvents).toBe(MAX_OBSERVED_IDENTITIES + 1);
    expect(stats.observedIdentities).toBe(MAX_OBSERVED_IDENTITIES);
    // The evicted identity is still refused, because the per-stream watermark,
    // which a reseed no longer clears, is the primary guard.
    expect(r.ingest(ev({ event_revision: 1, event_id: "e1" }))).toBe(false);
    expect(r.takeBatch().events).toHaveLength(0);
  });

  it("keeps evicting the oldest identity across sustained churn, not only the first", () => {
    const r = createSseReducer<Body>({ sizeOf: () => 1 });
    const total = MAX_OBSERVED_IDENTITIES + MAX_OBSERVED_IDENTITIES / 2;
    for (let revision = 1; revision <= total; revision += 1) {
      r.ingest(ev({ event_revision: revision, event_id: `e${revision}` }));
      if (revision % MAX_QUEUED_EVENTS === 0) r.takeBatch();
    }
    r.takeBatch();
    // The cap has to hold through half a ceiling of evictions, not only at the
    // first one: an eviction cursor that stalls after its first advance would
    // leave the identity set growing without bound from here on.
    expect(r.stats().observedIdentities).toBe(MAX_OBSERVED_IDENTITIES);

    // A generation change restarts this stream's revision sequence, which is
    // the one case where the identity set, not the watermark, recognizes a
    // redelivery. The oldest identity has been evicted by now, the newest has
    // not, so a redelivery of each is the observable proof of FIFO eviction.
    const redelivered = (revision: number) =>
      ev({ event_revision: revision, event_id: `e${revision}`, generation: 2 });
    expect(r.ingest(redelivered(1))).toBe(true);
    expect(r.ingest(redelivered(total))).toBe(false);
  });
});
