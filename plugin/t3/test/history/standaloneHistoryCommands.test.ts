import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from '@rstest/core';
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { conversationHistory, decodeHistoryFrame } from "../../src/standaloneHistory.ts";

type HistoryResult = Effect.Success<ReturnType<typeof conversationHistory>>;
type WithField<Key extends PropertyKey> = Extract<HistoryResult, Record<Key, unknown>>;
type Consent = Pick<WithField<"consentRevision">, "consentRevision" | "cursor">;
type ArchivePage = WithField<"archive">;
type Archive = ArchivePage["archive"];
type Results = {
  "capture-grant": Consent;
  "capture-status": Consent;
  record: Extract<HistoryResult, { cursor: number; sources: unknown }>;
  "capture-gap": Extract<HistoryResult, { cursor: number; gap: unknown }>;
  plan: Extract<HistoryResult, { leaves: unknown; revision: string }>;
  expand: WithField<"nextOffset">;
  recall: WithField<"hits"> & Partial<Pick<WithField<"gaps">, "gaps">>;
  export: ArchivePage;
  import: WithField<"inserted">;
  erase: WithField<"erased">;
};
type HistoryRequest = { operation: string };
type Response<Request> = Request extends { operation: keyof Results } ? Results[Request["operation"]] : unknown;
type Options = { frame?: Buffer; file?: string; checkout?: Effect.Effect<string>; signal?: AbortSignal };
type CaptureFields = { sessionId?: string; runId?: string; messages?: { id: string; role: string; text: string }[] };

const scope = { provider: "synthetic", sessionId: "capture" };
const marker = "captured-source-before-scoped-erasure";
const summary = "summary-before-scoped-erasure";
const checkout = Effect.succeed("synthetic-checkout");

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "td-history-commands-"));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "history.sqlite");
  const execute = <const Request extends HistoryRequest | Record<string, never>>(request: Request, options: Options = {}): Promise<Response<Request>> =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const input = yield* decodeHistoryFrame(
            options.frame ?? Buffer.from(JSON.stringify({ ...scope, ...request })),
          );
          return yield* conversationHistory(
            options.file ?? file,
            input,
            options.checkout ?? checkout,
          );
        }),
      ),
      options.signal && { signal: options.signal },
    ) as Promise<Response<Request>>;
  return { execute, file, root };
}

const capture = ({ consentRevision, cursor }: Consent, fields: CaptureFields = {}) => ({
  operation: "record" as const,
  runId: "exchange",
  revision: null,
  consentRevision,
  cursor,
  messages: [{ id: "source", role: "user", text: marker }],
  ...fields,
});

test("a captured evidence gap survives reopening, scoped transfer and erasure without fabricated sources", async (t) => {
  const { execute, file, root } = await fixture(t);
  const grant = await execute({ operation: "capture-grant" });
  const { messages: _messages, ...captureRequest } = capture(grant);
  const gap = {
    ...captureRequest,
    operation: "capture-gap",
    runId: "missing-source",
    gap: "source-unavailable",
  } as const;
  const recorded = await execute(gap);
  const receipt = {
    state: "evidence-gap",
    runId: gap.runId,
    revision: recorded.revision,
    gap: gap.gap,
  };
  assert.deepEqual(recorded, { ...receipt, cursor: 1 });
  assert.deepEqual(await execute({ operation: "capture-status" }), { ...grant, cursor: 1 });
  await assert.rejects(execute(gap), { reason: "stale" });
  assert.deepEqual(await execute({ operation: "plan", runId: gap.runId }), receipt);
  assert.deepEqual(
    await execute({
      operation: "expand",
      runId: gap.runId,
      revision: recorded.revision,
      budget: 50,
    }),
    receipt,
  );
  await assert.rejects(
    execute({ operation: "publish", runId: gap.runId, revision: recorded.revision, summary }),
    { reason: "denied" },
  );
  const { hits, gaps } = await execute({
    operation: "recall",
    query: "missing",
    target: "messages",
  });
  assert.deepEqual(hits, []);
  assert.deepEqual(gaps, [{ runId: gap.runId, revision: recorded.revision, gap: gap.gap }]);

  const saved = await execute(capture({ ...grant, cursor: 1 }));
  await execute({ operation: "publish", runId: saved.runId, revision: saved.revision, summary });
  const other = { sessionId: "other" };
  const otherGrant = await execute({ operation: "capture-grant", ...other });
  const otherSource = "separate retained source";
  await execute(
    capture(otherGrant, {
      ...other,
      messages: [{ id: "source", role: "user", text: otherSource }],
    }),
  );
  const before = await readFile(file);
  assert.ok(before.includes(Buffer.from(marker)));
  assert.ok(before.includes(Buffer.from(summary)));

  const { archive } = await execute({ operation: "export" });
  assert.deepEqual(
    archive.entries.map((row) => row.runId),
    [gap.runId, saved.runId],
  );
  const replica = { file: join(root, "replica.sqlite") };
  const replay = (page: Archive) => execute({ operation: "import", archive: page }, replica);
  assert.equal((await replay(archive)).inserted, 2);
  assert.deepEqual(await execute({ operation: "plan", runId: gap.runId }, replica), receipt);
  assert.deepEqual(await execute({ operation: "capture-status" }, replica), {
    state: "disabled",
    cursor: 0,
  });

  assert.deepEqual(await execute({ operation: "erase" }), { erased: 2 });
  const after = await readFile(file);
  assert.ok(after.includes(Buffer.from(otherSource)));
  for (const erased of [marker, summary]) assert.equal(after.includes(Buffer.from(erased)), false);
  assert.deepEqual(await readdir(root), ["history.sqlite", "replica.sqlite"]);
  assert.deepEqual(await execute({ operation: "capture-status", ...other }), {
    ...otherGrant,
    cursor: 1,
  });
  assert.deepEqual(await execute({ operation: "capture-status" }), {
    state: "disabled",
    cursor: 2,
  });
  await assert.rejects(execute(capture({ ...grant, cursor: 2 })), { reason: "denied" });
  const tombstones = (await execute({ operation: "export" })).archive;
  assert.ok(tombstones.entries.every((row) => row.record === null));
  assert.equal((await replay(tombstones)).tombstoned, 2);
  assert.equal((await replay(archive)).suppressed, 2);
  await assert.rejects(execute({ operation: "plan", runId: gap.runId }, replica), {
    reason: "stale",
  });
});

test("interrupted erasure rolls back both content and capture consent before a clean retry", async (t) => {
  const { execute } = await fixture(t);
  const grant = await execute({ operation: "capture-grant" });
  const saved = await execute(capture(grant));
  const controller = new AbortController();
  const writing = await Effect.runPromise(Deferred.make());
  let checks = 0;
  const heldCheckout = Effect.gen(function* () {
    if (++checks === 2) {
      yield* Deferred.succeed(writing, undefined);
      yield* Effect.never;
    }
    return yield* checkout;
  });
  const pending = execute(
    { operation: "erase" },
    { checkout: heldCheckout, signal: controller.signal },
  );
  await Effect.runPromise(Deferred.await(writing));
  try {
    assert.deepEqual(await execute({ operation: "capture-status" }), {
      ...grant,
      cursor: saved.cursor,
    });
    await assert.rejects(execute({ operation: "erase" }), { reason: "conflict" });
  } finally {
    controller.abort();
    await assert.rejects(pending, /interrupt/i);
  }
  assert.equal((await execute({ operation: "plan", runId: saved.runId })).revision, saved.revision);
  assert.deepEqual(await execute({ operation: "erase" }), { erased: 1 });
  assert.deepEqual(await execute({ operation: "erase" }), { erased: 0 });
  assert.deepEqual(await execute({ operation: "capture-status" }), {
    state: "disabled",
    cursor: saved.cursor,
  });
});

test("malformed requests fail before creating history and foreign SQLite profiles are left intact", async (t) => {
  const { execute, root } = await fixture(t);
  for (const frame of [
    Buffer.from([0xc3, 0x28]),
    Buffer.alloc(262_145),
    Buffer.from(JSON.stringify({ ...scope, operation: "erase", archive: {} })),
    Buffer.from(JSON.stringify({ ...scope, operation: "capture-gap", gap: "invented" })),
  ])
    await assert.rejects(execute({}, { frame }), { reason: "invalid-input" });
  await assert.rejects(execute({}, { frame: Buffer.from("{") }), { reason: "incomplete-input" });
  assert.deepEqual(await readdir(root), []);
  for (const name of ["user-sessions.db", "user-memory.db", "remote.db"]) {
    const file = join(root, name);
    const grant = () => execute({ operation: "capture-grant" }, { file });
    await assert.rejects(grant(), { reason: "incompatible" });
    assert.deepEqual(await readdir(root), []);
    await writeFile(file, "", { mode: 0o600 });
    await assert.rejects(grant(), { reason: "incompatible" });
    assert.equal((await readFile(file)).length, 0);
    await rm(file);
  }
  assert.deepEqual(await readdir(root), []);

  const file = join(root, "renamed-profile.sqlite");
  await writeFile(file, "", { mode: 0o600 });
  const legacy = new DatabaseSync(file);
  legacy.exec(
    "CREATE TABLE sessions (content TEXT); INSERT INTO sessions VALUES ('synthetic legacy row')",
  );
  legacy.close();
  const original = await readFile(file);
  for (const operation of ["capture-status", "capture-grant", "erase", "export"]) {
    await assert.rejects(execute({ operation }, { file }), { reason: "incompatible" });
  }
  assert.deepEqual(await readFile(file), original);
  assert.deepEqual(await readdir(root), ["renamed-profile.sqlite"]);
});

test("a history with an active WAL is refused before opening the database or erasing bytes", async (t) => {
  const { execute, file } = await fixture(t);
  await execute(capture(await execute({ operation: "capture-grant" })));
  const writer = new DatabaseSync(file);
  try {
    writer.exec(
      "PRAGMA journal_mode=WAL; UPDATE tracedecay_exchanges SET record=record || char(32)",
    );
    const wal = await readFile(file + "-wal");
    assert.ok(wal.includes(Buffer.from(marker)));
    await assert.rejects(execute({ operation: "erase" }), { reason: "incompatible" });
    assert.deepEqual(await readFile(file + "-wal"), wal);
    assert.equal(
      writer
        .prepare("SELECT count(*) AS n FROM tracedecay_exchanges WHERE record IS NOT NULL")
        .get()?.n,
      1,
    );
  } finally {
    writer.close();
  }
});

test("a retained exchange without a consent ledger can still be erased", async (t) => {
  const { execute, file } = await fixture(t);
  const saved = await execute(capture(await execute({ operation: "capture-grant" })));
  const writer = new DatabaseSync(file);
  try {
    writer.exec("DROP TABLE tracedecay_capture");
  } finally {
    writer.close();
  }
  assert.equal((await execute({ operation: "plan", runId: saved.runId })).revision, saved.revision);
  await assert.rejects(execute({ operation: "capture-grant" }), { reason: "unavailable" });
  assert.deepEqual(await execute({ operation: "erase" }), { erased: 1 });
  assert.deepEqual(
    (await execute({ operation: "export" })).archive.entries.map((row) => row.record),
    [null],
  );
  assert.equal((await readFile(file)).includes(Buffer.from(marker)), false);
});

async function paginatedHistory(t: TestContext, { erased = false } = {}) {
  const { execute, root } = await fixture(t);
  const replica = { file: join(root, "replica.sqlite") };
  const replay = ({ archive }: Pick<ArchivePage, "archive">) => execute({ operation: "import", archive }, replica);
  let grant = await execute({ operation: "capture-grant" });
  const old = await execute(capture(grant));
  const obsolete = await execute({ operation: "export" });
  if (erased) {
    await execute({ operation: "erase" });
    grant = await execute({ operation: "capture-grant" });
  } else grant = { ...grant, cursor: old.cursor };
  const messages = ["user", "assistant"].map((role) => ({
    id: role,
    role,
    text: '"'.repeat(15_000),
  }));
  for (let i = 0; i < 5; i++) {
    const saved = await execute(capture(grant, { runId: "large-" + i, messages }));
    grant = { ...grant, cursor: saved.cursor };
  }
  const first = await execute({ operation: "export" });
  const second = await execute({ operation: "export", after: first.nextAfter });
  const final = await execute({ operation: "export", after: second.nextAfter });
  assert.ok(first.nextAfter && second.nextAfter);
  assert.equal(final.nextAfter, null);
  return { execute, replica, replay, old, obsolete, first, second, final };
}

test("a continuation must still describe the exported scope and its earlier revisions", async (t) => {
  const { execute, old, first, second } = await paginatedHistory(t);
  await execute({ operation: "capture-grant", sessionId: "sibling" });
  const resume = { operation: "export", after: first.nextAfter } as const;
  assert.deepEqual(await execute(resume), second);
  await assert.rejects(execute({ ...resume, sessionId: "sibling" }), { reason: "stale" });
  await execute({ operation: "redact", runId: old.runId, revision: old.revision });
  await assert.rejects(execute(resume), { reason: "stale" });
  await assert.rejects(execute({ operation: "export", after: second.nextAfter }), {
    reason: "stale",
  });
  assert.equal((await execute({ operation: "export" })).archive.entries[0]?.record, null);
});

test("ordinary imports reject missing predecessors and retries never skip a page", async (t) => {
  const { execute, replay, replica, first, second, final } = await paginatedHistory(t);
  await assert.rejects(replay(second), { reason: "stale" });
  assert.equal((await replay(first)).inserted, first.archive.entries.length);
  await assert.rejects(replay(final), { reason: "stale" });
  assert.equal((await replay(second)).inserted, second.archive.entries.length);
  assert.equal((await replay(first)).unchanged, first.archive.entries.length);
  await assert.rejects(replay(final), { reason: "stale" });
  assert.equal((await replay(second)).unchanged, second.archive.entries.length);
  assert.equal((await replay(final)).inserted, final.archive.entries.length);
  assert.equal((await replay(final)).unchanged, final.archive.entries.length);
  assert.deepEqual(await execute({ operation: "export" }, replica), first);
});

test("a grown history imports again when its first page is unchanged", async (t) => {
  const { execute, root } = await fixture(t);
  const replica = { file: join(root, "replica.sqlite") };
  const replay = (archive: Archive) => execute({ operation: "import", archive }, replica);
  const messages = ["user", "assistant"].map((role) => ({
    id: role,
    role,
    text: '"'.repeat(15_000),
  }));
  let consent = await execute({ operation: "capture-grant" });
  const append = async (runId: string) => {
    const { cursor } = await execute(capture(consent, { runId, messages }));
    consent = { ...consent, cursor };
  };
  for (const runId of ["first", "second", "third"]) await append(runId);
  const first = await execute({ operation: "export" });
  assert.ok(first.nextAfter);
  const second = await execute({ operation: "export", after: first.nextAfter });
  assert.equal(second.nextAfter, null);
  assert.equal((await replay(first.archive)).inserted, first.archive.entries.length);
  assert.equal((await replay(second.archive)).inserted, second.archive.entries.length);

  await append("fourth");
  const head = await execute({ operation: "export" });
  assert.ok(head.nextAfter);
  assert.deepEqual(head.archive, first.archive);
  const tail = await execute({ operation: "export", after: head.nextAfter });
  assert.equal(tail.nextAfter, null);
  assert.equal((await replay(head.archive)).unchanged, head.archive.entries.length);
  assert.deepEqual(await replay(tail.archive), { inserted: 1, tombstoned: 0, unchanged: 1, suppressed: 0 });
  assert.deepEqual(await execute({ operation: "export" }, replica), head);
  assert.deepEqual(await execute({ operation: "export", after: head.nextAfter }, replica), tail);
});

test("an interrupted erased-scope rebuild blocks unseen live rows between pages and verifies the exact tail", async (t) => {
  const { execute, replay, replica, obsolete, first, second, final } = await paginatedHistory(t, {
    erased: true,
  });
  await execute({ operation: "capture-grant" }, replica);
  await execute(
    capture(await execute({ operation: "capture-status" }, replica), { runId: "unseen" }),
    replica,
  );
  const delayed = await execute({ operation: "export" }, replica);
  // A different file holds the pre-erasure archive to be replayed during the rebuild.
  const rebuilding = { file: replica.file + ".rebuild" };
  const load = ({ archive }: Pick<ArchivePage, "archive">) => execute({ operation: "import", archive }, rebuilding);
  assert.equal((await load(first)).inserted, first.archive.entries.length);
  assert.equal((await load(delayed)).suppressed, 1);
  assert.equal((await load(obsolete)).suppressed, 1);
  await assert.rejects(load(final), { reason: "stale" });
  const mixed = { ...second.archive, entries: delayed.archive.entries };
  await assert.rejects(load({ archive: mixed }), { reason: "stale" });
  assert.equal((await load(first)).unchanged, first.archive.entries.length);
  assert.equal((await load(second)).inserted, second.archive.entries.length);
  const stripped = { ...final.archive };
  delete stripped.scopeErased;
  await assert.rejects(load({ archive: stripped }), { reason: "stale" });
  assert.equal((await load(final)).inserted, final.archive.entries.length);
  assert.equal((await load(delayed)).suppressed, 1);
  assert.deepEqual(await execute({ operation: "export" }, rebuilding), first);
  await replay(first);
  await execute({ operation: "erase" }, replica);
  await execute({ operation: "capture-grant" }, replica);
  assert.equal((await replay(second)).suppressed, second.archive.entries.length);
  assert.equal((await replay(final)).suppressed, final.archive.entries.length);
  assert.ok(
    (await execute({ operation: "export" }, replica)).archive.entries.every(
      (row) => row.record === null,
    ),
  );
});

test("erasing a decision-only file also protects that scope from its first delayed import", async (t) => {
  const { execute, root } = await fixture(t);
  await execute(capture(await execute({ operation: "capture-grant" })));
  const { archive } = await execute({ operation: "export" });
  const replica = { file: join(root, "decisions.sqlite") };
  await writeFile(replica.file, "", { mode: 0o600 });
  const db = new DatabaseSync(replica.file);
  try {
    db.exec(
      "CREATE TABLE tracedecay_decisions (project TEXT, revision INTEGER, path TEXT, record TEXT)",
    );
  } finally {
    db.close();
  }
  assert.deepEqual(await execute({ operation: "erase" }, replica), { erased: 0 });
  assert.equal((await execute({ operation: "import", archive }, replica)).suppressed, 1);
  assert.deepEqual((await execute({ operation: "export" }, replica)).archive.entries, []);
});

test("row-bounded pages carry tombstones and gaps, and reject an edited continuation", async (t) => {
  const { execute, root } = await fixture(t);
  const { consentRevision } = await execute({ operation: "capture-grant" });
  for (let cursor = 0; cursor < 257; cursor++) {
    await execute({
      operation: "capture-gap",
      runId: "missing-" + cursor,
      revision: null,
      consentRevision,
      cursor,
      gap: "source-withheld",
    });
  }
  assert.equal((await execute({ operation: "erase" })).erased, 257);
  const fresh = await execute({ operation: "capture-grant" });
  const saved = await execute(capture(fresh, { runId: "current" }));
  const first = await execute({ operation: "export" });
  assert.equal(first.archive.entries.length, 256);
  assert.ok(first.archive.entries.every((row) => row.record === null));
  assert.equal(first.archive.scopeErased, true);
  assert.ok(first.nextAfter);
  const resume = (after: unknown) => execute({ operation: "export", after });
  await assert.rejects(resume(first.nextAfter.sequence), { reason: "invalid-input" });
  await assert.rejects(resume({ ...first.nextAfter, sequence: first.nextAfter.sequence - 1 }), {
    reason: "stale",
  });
  await assert.rejects(resume({ ...first.nextAfter, previousPage: "a".repeat(64) }), {
    reason: "stale",
  });
  const last = await resume(first.nextAfter);
  assert.equal(last.nextAfter, null);
  assert.deepEqual(
    last.archive.entries.map((row) => row.runId),
    ["missing-256", saved.runId],
  );
  const replica = { file: join(root, "rebuilt.sqlite") };
  const load = (archive: Archive) => execute({ operation: "import", archive }, replica);
  assert.equal((await load(first.archive)).inserted, 256);
  await assert.rejects(load({ ...last.archive, entries: last.archive.entries.slice(1) }), {
    reason: "stale",
  });
  assert.equal((await load(last.archive)).inserted, 2);
  assert.deepEqual(
    (await execute({ operation: "plan", runId: saved.runId }, replica)).sources,
    saved.sources,
  );
  await assert.rejects(execute({ operation: "plan", runId: "missing-256" }, replica), {
    reason: "stale",
  });
});

test("a cursor cannot skip records in a second file whose SQLite sequence differs", async (t) => {
  const { execute, replica, replay, first, second, final } = await paginatedHistory(t);
  const sibling = { sessionId: "sibling" };
  const grant = await execute({ operation: "capture-grant", ...sibling }, replica);
  await execute(capture(grant, sibling), replica);
  for (const page of [first, second, final]) await replay(page);
  const local = await execute({ operation: "export" }, replica);
  assert.deepEqual(local.archive, first.archive);
  assert.ok(local.nextAfter && first.nextAfter);
  assert.notEqual(local.nextAfter.sequence, first.nextAfter.sequence);
  await assert.rejects(execute({ operation: "export", after: first.nextAfter }, replica), {
    reason: "stale",
  });
  assert.deepEqual(
    (await execute({ operation: "export", after: local.nextAfter }, replica)).archive,
    second.archive,
  );
});
