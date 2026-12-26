import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "@rstest/core";
import type { HistoryArchive } from "../../src/historyArchive.ts";
import { installStandalone, runCli } from "../standaloneFixture.mjs";

const session = { provider: "synthetic", sessionId: "review" };
const messages = [
  { id: "q", role: "user", text: "Why keep this interface?" },
  { id: "a", role: "assistant", text: "Synthetic downstream callers use this export." },
];
const summary = "Retain the public interface for synthetic callers.";
type HistoryRequest = { operation: string; [key: string]: unknown };
type ArchivePage = { archive: HistoryArchive };
type ArchiveEntry = HistoryArchive["entries"][number];
const record = ({ consentRevision, cursor }: { consentRevision: number; cursor: number }, runId: string, sources = messages) => ({
  operation: "record",
  consentRevision,
  cursor,
  runId,
  revision: null,
  messages: sources,
});
const revisionOf = ({ runId, revision }: { runId: string; revision: string }) => ({ runId, revision });

async function fixture(t: TestContext) {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), "td-portable-history-")));
  t.onTestFinished(() => rm(scratch, { recursive: true, force: true }));
  const install = await installStandalone(scratch, { withAddon: false });
  const root = join(scratch, "checkout");
  const other = join(scratch, "independent");
  for (const repo of [root, other]) {
    execFileSync("git", ["init", "-q", "--template=", repo], { env: install.env });
  }
  const source = join(scratch, "source.sqlite");
  const replica = join(scratch, "replica.sqlite");
  const args = (file: string, repo: string) => [repo, "--history", file, "--conversation"];
  const input = (request: HistoryRequest) => JSON.stringify({ ...session, ...request });
  const cli = (file: string, request: HistoryRequest, status = 0, repo = root) =>
    runCli(install, scratch, request.operation, args(file, repo), {
      input: input(request),
      status,
    });

  // Stop the real writer after all of its SQL and identity checks. A hard exit
  // skips Effect finalizers and forces the next process to reopen the journal.
  function crash(file: string, request: HistoryRequest) {
    const stopBeforeCommit = `
      import { DatabaseSync } from 'node:sqlite';
      const exec = DatabaseSync.prototype.exec;
      DatabaseSync.prototype.exec = function (statement) {
        if (statement === 'BEGIN IMMEDIATE') exec.call(this, 'PRAGMA cache_size=1');
        if (this.isTransaction && statement === 'COMMIT') process.kill(process.pid, 'SIGKILL');
        return exec.call(this, statement);
      };
    `;
    const child = spawnSync(
      process.execPath,
      [
        "--import",
        "data:text/javascript," + encodeURIComponent(stopBeforeCommit),
        install.cli,
        ...args(file, root),
      ],
      { cwd: scratch, env: install.env, input: input(request), encoding: "utf8", timeout: 30_000 },
    );
    assert.ifError(child.error);
    assert.equal(child.signal, "SIGKILL", child.stderr || child.stdout);
    assert.equal(child.stdout, "");
    assert.ok(existsSync(file + "-journal"));
  }
  return { cli, crash, source, replica, scratch, other };
}

test("portable capture, transfer and erasure preserve scope, consent, citations and gaps across process loss", async (t) => {
  const { cli, crash, source, replica, other } = await fixture(t);
  const grant = cli(source, { operation: "capture-grant" });
  const save = record(grant, "decision");
  crash(source, save);
  assert.deepEqual(cli(source, { operation: "capture-status" }), grant);
  assert.deepEqual(cli(source, { operation: "export" }).archive.entries, []);
  const saved = cli(source, save);
  const published = cli(source, {
    operation: "publish",
    runId: saved.runId,
    revision: saved.revision,
    summary,
  });
  const gap = cli(source, {
    operation: "capture-gap",
    runId: "omitted",
    revision: null,
    consentRevision: grant.consentRevision,
    cursor: saved.cursor,
    gap: "source-withheld",
  });
  const { archive, nextAfter } = cli(source, { operation: "export" });
  assert.equal(nextAfter, null);
  assert.deepEqual(
    archive.entries.map((row: ArchiveEntry) => row.revision),
    [published.revision, gap.revision],
  );
  assert.equal(JSON.parse(archive.entries[0].record).previous, saved.revision);
  assert.ok(!JSON.stringify(archive).includes(grant.consentRevision));
  const replay = { operation: "import", archive };
  assert.deepEqual(cli(replica, replay, 1, other), { state: "denied" });
  assert.deepEqual(cli(replica, { ...replay, provider: "another" }, 1), { state: "denied" });
  assert.equal(existsSync(replica), false);

  const neighbour = { sessionId: "neighbour" };
  const [firstMessage] = messages;
  assert.ok(firstMessage);
  const siblingGrant = cli(replica, { operation: "capture-grant", ...neighbour });
  const sibling = cli(replica, {
    ...record(siblingGrant, saved.runId, [{ ...firstMessage, text: "Independent source" }]),
    ...neighbour,
  });
  crash(replica, replay);
  assert.deepEqual(cli(replica, { operation: "export" }).archive.entries, []);
  assert.equal(cli(replica, replay).inserted, 2);
  assert.deepEqual(cli(replica, { operation: "capture-status" }), { state: "disabled", cursor: 0 });
  assert.deepEqual(cli(replica, { operation: "export" }).archive, archive);
  const expand = {
    operation: "expand",
    runId: saved.runId,
    revision: published.revision,
    budget: 1000,
  };
  const expanded = cli(replica, expand);
  assert.equal(expanded.summary, summary);
  assert.deepEqual(
    expanded.sources,
    messages.map(({ id, role, text }) => ({
      ref: { id, role, runId: saved.runId, revision: published.revision },
      text,
    })),
  );
  const missing = { runId: gap.runId, revision: gap.revision, gap: "source-withheld" };
  const handoff = cli(replica, { operation: "handoff" });
  assert.deepEqual(handoff.gaps, [missing]);
  assert.deepEqual(
    handoff.offers.map((row: { sources: unknown }) => row.sources),
    [published.sources],
  );
  assert.deepEqual(cli(replica, { ...expand, runId: gap.runId, revision: gap.revision }), {
    state: "evidence-gap",
    ...missing,
  });

  const erase = { operation: "erase" };
  crash(source, erase);
  assert.deepEqual(cli(source, { operation: "capture-status" }), { ...grant, cursor: gap.cursor });
  assert.deepEqual(cli(source, { operation: "export" }).archive, archive);
  assert.deepEqual(cli(source, erase), { erased: 2 });
  assert.deepEqual(cli(source, { operation: "capture-status" }), {
    state: "disabled",
    cursor: gap.cursor,
  });
  assert.deepEqual(cli(source, record({ ...grant, cursor: gap.cursor }, "new"), 1), {
    state: "denied",
  });
  const erased = cli(source, { operation: "export" }).archive;
  assert.deepEqual(
    erased.entries.map((row: ArchiveEntry) => row.record),
    [null, null],
  );
  assert.equal(cli(replica, { operation: "import", archive: erased }).tombstoned, 2);
  for (const file of [source, replica]) {
    assert.equal(cli(file, replay).suppressed, 2);
    assert.deepEqual(cli(file, expand, 1), { state: "stale" });
    assert.deepEqual(cli(file, { operation: "plan", runId: gap.runId }, 1), { state: "stale" });
    assert.deepEqual(cli(file, { operation: "handoff" }, 1), { state: "unavailable" });
    assert.deepEqual(cli(file, { operation: "export" }).archive, erased);
    const bytes = await readFile(file);
    for (const text of [summary, ...messages.map((row) => row.text), missing.gap]) {
      assert.equal(bytes.includes(Buffer.from(text)), false);
    }
    assert.equal(existsSync(file + "-journal"), false);
  }
  assert.deepEqual(cli(replica, { operation: "capture-status", ...neighbour }), {
    ...siblingGrant,
    cursor: 1,
  });
  assert.deepEqual(
    cli(replica, { operation: "plan", ...neighbour, runId: sibling.runId }).sources,
    sibling.sources,
  );
});

test("a delayed archive page cannot repopulate a locally erased scope after fresh consent", async (t) => {
  const { cli, crash, source, replica, scratch } = await fixture(t);
  const grant = cli(source, { operation: "capture-grant" });
  const large = messages.map((row) => ({ ...row, text: '"'.repeat(15_000) }));
  for (let cursor = 0; cursor < 3; cursor++) {
    cli(source, record({ ...grant, cursor }, "large-" + cursor, large));
  }
  cli(source, {
    operation: "capture-gap",
    runId: "missing",
    revision: null,
    consentRevision: grant.consentRevision,
    cursor: 3,
    gap: "source-truncated",
  });
  const first = cli(source, { operation: "export" });
  assert.ok(first.nextAfter.sequence > 0);
  assert.match(first.nextAfter.revision, /^[a-f0-9]{64}$/);
  assert.match(first.nextAfter.previousPage, /^[a-f0-9]{64}$/);
  const last = cli(source, { operation: "export", after: first.nextAfter });
  assert.equal(last.nextAfter, null);
  assert.equal(last.archive.previousPage, first.nextAfter.previousPage);
  assert.deepEqual(
    last.archive.entries.map((row: ArchiveEntry) => row.runId),
    ["large-2", "missing"],
  );
  cli(replica, { operation: "capture-grant" });
  crash(replica, { operation: "import", archive: first.archive });
  assert.deepEqual(cli(replica, { operation: "export" }).archive.entries, []);
  assert.equal(existsSync(replica + "-journal"), false);
  assert.equal(cli(replica, { operation: "import", archive: first.archive }).inserted, 2);
  assert.deepEqual(cli(replica, { operation: "erase" }), { erased: 2 });
  const fresh = cli(replica, { operation: "capture-grant" });
  const saved = cli(replica, record(fresh, "fresh"));
  assert.deepEqual(cli(replica, { operation: "import", archive: last.archive }), {
    inserted: 0,
    tombstoned: 0,
    unchanged: 0,
    suppressed: 2,
  });
  assert.deepEqual(
    cli(replica, { operation: "export" }).archive.entries.map((row: ArchiveEntry) => row.runId),
    ["large-0", "large-1", saved.runId],
  );
  assert.deepEqual(cli(replica, { operation: "capture-status" }), {
    ...fresh,
    cursor: saved.cursor,
  });

  // An ordered rebuild must accept all post-erasure evidence and then refuse
  // the old page, including both the exchange and the missing observation.
  for (let cursor = saved.cursor; cursor <= 3; cursor++) {
    cli(replica, record({ ...fresh, cursor }, "fresh-" + cursor, large));
  }
  const rebuilt = join(scratch, "rebuilt.sqlite");
  const start = cli(replica, { operation: "export" });
  assert.ok(start.nextAfter.sequence > 0);
  assert.equal(start.archive.scopeErased, true);
  assert.match(start.archive.remaining, /^[a-f0-9]{64}$/);
  const end = cli(replica, { operation: "export", after: start.nextAfter });
  assert.equal(end.nextAfter, null);
  assert.equal(end.archive.scopeErased, true);
  assert.equal(end.archive.previousPage, start.nextAfter.previousPage);
  const restore = (page: ArchivePage) => ({ operation: "import", archive: page.archive });
  crash(rebuilt, restore(start));
  assert.equal(cli(rebuilt, restore(start)).inserted, start.archive.entries.length);
  assert.equal(cli(rebuilt, restore(last)).suppressed, 2);
  crash(rebuilt, restore(end));
  assert.equal(cli(rebuilt, restore(last)).suppressed, 2);
  assert.equal(cli(rebuilt, restore(start)).unchanged, start.archive.entries.length);
  assert.equal(cli(rebuilt, restore(end)).inserted, end.archive.entries.length);
  assert.equal(cli(rebuilt, restore(end)).unchanged, end.archive.entries.length);
  assert.equal(cli(rebuilt, { operation: "import", archive: last.archive }).suppressed, 2);
  assert.deepEqual(cli(rebuilt, { operation: "export" }), start);
  assert.deepEqual(cli(rebuilt, { operation: "export", after: start.nextAfter }), end);
  assert.deepEqual(cli(rebuilt, { operation: "capture-status" }), { state: "disabled", cursor: 0 });
  assert.equal(cli(replica, { operation: "erase" }).erased, 4);
  assert.deepEqual(cli(replica, { operation: "export", after: start.nextAfter }, 1), {
    state: "stale",
  });
  const deleted = cli(replica, { operation: "export" });
  assert.equal(cli(rebuilt, restore(deleted)).tombstoned, 4);
  assert.equal(cli(rebuilt, restore(end)).suppressed, end.archive.entries.length);
  assert.deepEqual(cli(rebuilt, { operation: "export" }), deleted);
});

test("an interrupted erased archive withholds retained evidence until its exact continuation commits", async (t) => {
  const { cli, crash, source, replica, scratch } = await fixture(t);
  const localGrant = cli(replica, { operation: "capture-grant" });
  const local = cli(replica, record(localGrant, "old"));
  const published = cli(replica, { operation: "publish", ...revisionOf(local), summary });
  const otherScope = { sessionId: "unaffected" };
  const siblingGrant = cli(replica, { operation: "capture-grant", ...otherScope });
  const sibling = cli(replica, { ...record(siblingGrant, "neighbour"), ...otherScope });

  const original = cli(replica, { operation: "export" }).archive;
  assert.equal(cli(source, { operation: "import", archive: original }).inserted, 1);
  assert.equal(cli(source, { operation: "erase" }).erased, 1);
  const grant = cli(source, { operation: "capture-grant" });
  const large = messages.map((row) => ({ ...row, text: '"'.repeat(15_000) }));
  const retained = Array.from({ length: 3 }, (_, cursor) =>
    cli(source, record({ ...grant, cursor }, "retained-" + cursor, large)));
  const lateSource = cli(source, record({ ...grant, cursor: 3 }, "late"));
  const lateReplica = cli(replica, record({ ...localGrant, cursor: local.cursor }, lateSource.runId));
  const laterSummary = "Synthetic summary erased in the final archive page.";
  const delayed = cli(replica, { operation: "publish", ...revisionOf(lateReplica), summary: laterSummary });
  assert.equal(cli(source, { operation: "publish", ...revisionOf(lateSource), summary: laterSummary }).revision, delayed.revision);
  const first = cli(source, { operation: "export" });
  assert.ok(first.nextAfter);
  const last = cli(source, { operation: "export", after: first.nextAfter });
  assert.equal(last.nextAfter, null);

  const tailErase = cli(source, { operation: "redact", ...revisionOf(delayed) });
  const prefix = cli(source, { operation: "export" });
  const suffix = cli(source, { operation: "export", after: prefix.nextAfter });
  assert.deepEqual(suffix.archive.entries.at(-1), { ...revisionOf(tailErase), record: null });
  const restore = ({ archive }: ArchivePage) => ({ operation: "import", archive });
  assert.equal(cli(replica, { operation: "handoff" }).offers[0].text, laterSummary);

  assert.equal(cli(replica, restore(prefix)).tombstoned, 1);
  const assertPending = () => {
    for (const request of [
      { operation: "plan", runId: delayed.runId },
      { operation: "expand", ...revisionOf(delayed), budget: 20 },
      { operation: "publish", ...revisionOf(delayed), summary },
      { operation: "recall", query: "callers", target: "messages" },
      { operation: "handoff" },
      { operation: "export" },
    ]) {
      assert.deepEqual(cli(replica, request, 1), { state: "stale" }, request.operation);
    }
    assert.equal(cli(replica, { operation: "plan", ...otherScope, runId: sibling.runId }).revision, sibling.revision);
  };
  assertPending();
  assert.deepEqual(cli(replica, restore(last), 1), { state: "stale" });
  crash(replica, restore(suffix));
  assertPending();
  assert.equal(cli(replica, restore(suffix)).tombstoned, 1);
  assert.deepEqual(cli(replica, { operation: "plan", runId: delayed.runId }, 1), { state: "stale" });
  assert.deepEqual(cli(replica, { operation: "expand", ...revisionOf(published), budget: 20 }, 1), { state: "stale" });
  const kept = retained.at(-1);
  assert.deepEqual(cli(replica, { operation: "plan", runId: kept.runId }).sources, kept.sources);
  const reopened = cli(replica, { operation: "export" });
  const reopenedTail = cli(replica, { operation: "export", after: reopened.nextAfter });
  const byRun = (head: ArchivePage, tail: ArchivePage) => Object.fromEntries([...head.archive.entries, ...tail.archive.entries]
    .map((entry) => [entry.runId, entry]));
  assert.deepEqual(byRun(reopened, reopenedTail), byRun(prefix, suffix));

  const cancelled = join(scratch, "cancelled.sqlite");
  assert.ok(cli(cancelled, restore(prefix)).inserted > 0);
  const localRetained = retained[0];
  assert.equal(cli(cancelled, { operation: "redact", ...revisionOf(localRetained) }).redacted, true);
  const fresh = cli(cancelled, { operation: "capture-grant" });
  assert.deepEqual(cli(cancelled, record(fresh, "new"), 1), { state: "stale" });
  assert.ok(cli(cancelled, { operation: "erase" }).erased > 0);
  assert.equal(cli(cancelled, restore(suffix)).suppressed, 1);
  assert.ok(cli(cancelled, { operation: "export" }).archive.entries.every(({ record }: ArchiveEntry) => record === null));
});

test("portable CLI explains unsupported profiles and leaves their bytes and directory intact", async (t) => {
  const { cli, scratch } = await fixture(t);
  const legacy = join(scratch, "legacy");
  await mkdir(legacy);
  for (const [name, sql, format, state = "incompatible"] of [
    ["sessions.db", "CREATE TABLE sessions(content TEXT)", "native-profile"],
    ["renamed.sqlite", "CREATE TABLE legacy_sessions(payload TEXT)", "foreign-schema"],
    [
      "same-name.sqlite",
      "CREATE TABLE tracedecay_exchanges(sequence,scope,runId,revision,record)",
      "foreign-schema",
    ],
    ["legacy.json", null, "unreadable-store", "unavailable"],
    ["versioned.sqlite", "PRAGMA user_version=17", "foreign-schema"],
    ["decisions.sqlite", "CREATE TABLE tracedecay_decisions(note TEXT)", "foreign-schema"],
  ] as const) {
    const file = join(legacy, name);
    await writeFile(file, sql ? "" : '{"legacy":"synthetic history"}', { mode: 0o600 });
    if (sql) {
      const db = new DatabaseSync(file);
      try {
        db.exec(sql);
      } finally {
        db.close();
      }
    }
    const before = await readFile(file);
    const files = await readdir(legacy);
    for (const operation of ["capture-grant", "erase"]) {
      const refusal = cli(file, { operation }, 1);
      assert.equal(refusal.state, state, name);
      assert.equal(refusal.diagnostic.format, format);
      assert.match(refusal.diagnostic.recovery, /separate private SQLite file/);
      assert.deepEqual(await readFile(file), before);
      assert.deepEqual(await readdir(legacy), files);
    }
  }
});

test("a crashed legacy store retains its original database and rollback journal", async (t) => {
  const { cli, source, scratch } = await fixture(t);
  await writeFile(source, "", { mode: 0o600 });
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(process.argv[1]);
    db.exec("CREATE TABLE legacy(payload); INSERT INTO legacy VALUES('before')");
    db.exec("PRAGMA cache_size=1; BEGIN IMMEDIATE; UPDATE legacy SET payload='pending'; INSERT INTO legacy VALUES(zeroblob(512000))");
    process.kill(process.pid, 'SIGKILL');
  `,
      source,
    ],
    { cwd: scratch, env: { HOME: scratch }, encoding: "utf8", timeout: 30_000 },
  );
  assert.ifError(child.error);
  assert.equal(child.signal, "SIGKILL", child.stderr);
  const journal = source + "-journal";
  const before = await readFile(source);
  const pending = await readFile(journal);
  assert.ok(before.length > 256_000 && pending.length > 512);
  const refused = cli(source, { operation: "capture-grant" }, 1);
  assert.equal(refused.state, "incompatible");
  assert.equal(refused.diagnostic.format, "foreign-schema");
  assert.deepEqual(await readFile(source), before);
  assert.deepEqual(await readFile(journal), pending);
});
