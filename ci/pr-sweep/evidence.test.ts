import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { display } from "./cli.ts";
import { collect, follow, prior } from "./evidence.ts";
import type { Cursor, Piece } from "./evidence.ts";
import { controller } from "./results.ts";
import { save } from "./sweep.ts";
import type { Input } from "./sweep.ts";
import type { Verdict } from "./verdict.ts";

type Finish = (value: Verdict[] | Error) => void;
type Result = "passed" | "failed" | "unknown" | "cancelled";
const input = (id: string): Input & { previous: [] } =>
  ({ id, prs: [], checks: [], resume: null, retry: [], dryRun: false, remoteCache: null, previous: [] });
const passed = [{ number: 1, state: "passed", detail: "", merge: "", checks: [] }];

/** A guest whose sweep writes files on demand, and a submitter directory outside it. */
async function sweeping(t: { after(fn: () => Promise<void>): void }, id = "s") {
  const base = await mkdtemp(join(tmpdir(), "pr-sweep-evidence-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const guest = join(base, "guest", "results", id);
  let finish!: Finish, begin!: () => void;
  const running = new Promise<void>(resolve => { begin = resolve; });
  let started = 0;
  const ci = controller({ root: join(base, "guest"), policy: "", runner: "", image: "", worker: "" }, undefined, (_input, _env, signal) => {
    started++;
    return new Promise((resolve, reject) => {
      finish = value => value instanceof Error ? reject(value) : resolve(value);
      signal.addEventListener("abort", () => reject(signal.reason));
      begin();
    });
  });
  async function record(name: string, ...states: Result[]) {
    await mkdir(join(guest, name), { recursive: true });
    const state = !states.length || (states.length === 1 && states[0] === "failed") ? "unknown" : states.at(-1)!;
    await save(join(guest, name, "result.json"), { identity: name, source: id, state,
      attempts: states.map(state => ({ state, exit: state === "passed" ? 0 : state === "failed" ? 1 : null, reason: "", milliseconds: 1 })) });
  }
  async function log(name: string, n: number, data: string | Buffer) {
    await mkdir(join(guest, name, String(n)), { recursive: true });
    await writeFile(join(guest, name, String(n), "log"), data);
  }
  return { ci, guest, saved: join(base, "submitter"), id, running, record, log,
    started: () => started, finish: (value: Verdict[] | Error) => finish(value) };
}

async function until(check: () => Promise<unknown>) {
  const deadline = Date.now() + 15_000;
  while (!await check().catch(() => false)) {
    if (Date.now() > deadline) throw Error("Condition was not reached");
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
const files = async (directory: string) => (await readdir(directory, { recursive: true, withFileTypes: true }))
  .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name).slice(directory.length + 1)).sort();

/** The typed client's surface over a controller, where a lost session fails every call as Fabric does. */
function client(s: Awaited<ReturnType<typeof sweeping>>) {
  const lost = new AbortController();
  const starts: string[] = [];
  async function* linked<T>(items: AsyncIterable<T>) {
    lost.signal.throwIfAborted();
    for await (const item of items) {
      lost.signal.throwIfAborted();
      yield item;
    }
  }
  return {
    starts, lose: () => lost.abort(Error("Guest application host ended: exit 137")),
    async startSweep(value: Parameters<typeof s.ci.startSweep>[0]) { starts.push(value.id); return s.ci.startSweep(value); },
    events: (value: { id: string; after: number }) => linked(s.ci.events(value)),
    evidence: (value: { id: string } & Cursor) => linked(s.ci.evidence(value)),
    async result(value: { id: string }) { lost.signal.throwIfAborted(); return s.ci.result(value); },
    async cancel(value: { id: string }) { lost.signal.throwIfAborted(); return s.ci.cancel(value); },
  };
}

function quiet(t: import("node:test").TestContext) {
  const code = process.exitCode;
  t.after(() => { process.exitCode = code; });
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "error", () => {});
}

test("settled evidence is on the submitter while the sweep still runs", async t => {
  const s = await sweeping(t);
  s.ci.startSweep(input(s.id));
  await s.running;
  const done = collect(s.saved, cursor => s.ci.evidence({ id: s.id, ...cursor }));
  await save(join(s.guest, "plan.json"), { planned: [] });
  await s.record("1-gates");
  await s.log("1-gates", 1, "partial");
  await until(async () => (await files(s.saved)).includes("1-gates/result.json"));
  // The first attempt is still writing, so its log is not sent.
  assert.deepEqual(await files(s.saved), ["1-gates/result.json", "plan.json"]);

  const first = randomBytes(100_000);
  await s.log("1-gates", 1, first);
  await s.record("1-gates", "failed");
  await until(async () => JSON.parse(await readFile(join(s.saved, "1-gates/result.json"), "utf8")).attempts.length === 1);
  assert.deepEqual(await readFile(join(s.saved, "1-gates/1/log")), first);

  await s.log("1-gates", 2, "");
  await s.record("1-gates", "failed", "passed");
  await until(async () => JSON.parse(await readFile(join(s.saved, "1-gates/result.json"), "utf8")).state === "passed");
  assert.equal(s.ci.result({ id: s.id }).state, "running");
  assert.equal(await readFile(join(s.saved, "1-gates/2/log"), "utf8"), "");

  await save(join(s.guest, "summary.json"), passed);
  await writeFile(join(s.guest, "unrelated"), "private");
  s.finish(passed);
  await done;
  assert.deepEqual(await files(s.saved), ["1-gates/1/log", "1-gates/2/log", "1-gates/result.json", "plan.json", "summary.json"]);
});

test("a dropped stream continues at its offset without losing or repeating bytes", async t => {
  const s = await sweeping(t);
  const log = randomBytes(5 * 16384 + 7);
  s.ci.startSweep(input(s.id));
  await s.running;
  await save(join(s.guest, "plan.json"), {});
  await s.log("1-gates", 1, log);
  await s.record("1-gates", "passed");
  s.finish(passed);
  const cursors: Cursor[] = [];
  const received: string[] = [];
  await collect(s.saved, async function* (cursor) {
    cursors.push(cursor);
    let count = 0;
    for await (const piece of s.ci.evidence({ id: s.id, ...cursor })) {
      // Each connection delivers two pieces, then loses the reply to its next pull.
      if (++count > 2) throw new DOMException("Application host request timed out", "TimeoutError");
      received.push(piece.path + "@" + piece.offset);
      yield piece;
    }
  }, 1);
  assert.ok(cursors.length > 3);
  assert.ok(cursors.some(cursor => cursor.offset > 0));
  assert.equal(new Set(received).size, received.length);
  assert.deepEqual(await readFile(join(s.saved, "1-gates/1/log")), log);
  assert.equal(s.started(), 1);
});

test("losing the session keeps settled evidence, rejects, and leaves a resumable sweep", { timeout: 60_000 }, async t => {
  quiet(t);
  const s = await sweeping(t);
  const ci = client(s);
  process.exitCode = undefined;
  const shown = display(ci, input(s.id), join(s.saved, s.id));
  const rejected = assert.rejects(shown, /exit 137/);
  await s.running;
  await save(join(s.guest, "plan.json"), {});
  await s.log("1-gates", 1, "gates output");
  await s.record("1-gates", "passed");
  await s.record("2-gates");
  await until(async () => (await files(join(s.saved, s.id))).length === 4);
  ci.lose();
  await rejected;
  assert.notEqual(process.exitCode, 0);
  assert.deepEqual(ci.starts, [s.id]);
  assert.equal(await readFile(join(s.saved, s.id, "1-gates/1/log"), "utf8"), "gates output");
  assert.deepEqual((await prior(s.saved, s.id)).map(r => [r.name, r.state, r.attempts.length]).sort(),
    [["1-gates", "passed", 1], ["2-gates", "unknown", 0]]);
  s.finish(passed);
});

test("a passing sweep is not reported when its evidence cannot be read", { timeout: 60_000 }, async t => {
  quiet(t);
  const s = await sweeping(t);
  process.exitCode = undefined;
  const ci = { ...client(s), async *evidence(): AsyncGenerator<Piece> { throw Error("Application stream is unavailable in this session"); } };
  const rejected = assert.rejects(display(ci, input(s.id), join(s.saved, s.id)), /unavailable in this session/);
  await rejected;
  assert.equal(process.exitCode, undefined);
  assert.equal(s.ci.result({ id: s.id }).state, "cancelled");
});

test("a dropped event stream and result call do not restart the sweep", { timeout: 60_000 }, async t => {
  quiet(t);
  const s = await sweeping(t);
  const base = client(s);
  let events = 0, results = 0;
  const cursors: number[] = [];
  const ci = { ...base,
    async *events(value: { id: string; after: number }) {
      cursors.push(value.after);
      if (events++ === 1) throw Error("timed out");
      for await (const event of base.events(value)) {
        yield event;
        if (events === 1) throw Error("timed out");
      }
    },
    async result(value: { id: string }) {
      if (!results++) throw Error("timed out");
      return base.result(value);
    },
  };
  const shown = display(ci, input(s.id), join(s.saved, s.id));
  await s.running;
  s.finish(passed);
  assert.equal((await shown).state, "passed");
  assert.equal(process.exitCode, 0);
  assert.deepEqual(cursors, [0, 1, 1]);
  assert.deepEqual(base.starts, [s.id]);
  // A saved sweep is never overwritten.
  await assert.rejects(display(base, input(s.id), join(s.saved, s.id)), { code: "EEXIST" });
  assert.deepEqual(base.starts, [s.id]);
});

test("cancellation still delivers the evidence written while stopping", async t => {
  const s = await sweeping(t);
  s.ci.startSweep(input(s.id));
  await s.running;
  await save(join(s.guest, "plan.json"), {});
  await s.log("1-gates", 1, "stopped here");
  await s.record("1-gates", "cancelled");
  // This attempt ended without a record.
  await s.log("2-gates", 1, "no record");
  s.ci.cancel({ id: s.id });
  await collect(s.saved, cursor => s.ci.evidence({ id: s.id, ...cursor }));
  assert.equal(s.ci.result({ id: s.id }).state, "cancelled");
  assert.deepEqual(await files(s.saved), ["1-gates/1/log", "1-gates/result.json", "2-gates/1/log", "plan.json", "summary.json"]);
  assert.deepEqual(JSON.parse(await readFile(join(s.saved, "summary.json"), "utf8")), []);
  // A log without a record has no outcome, but it must not block resuming the rest.
  assert.deepEqual((await prior(join(s.saved, ".."), "submitter")).map(r => r.name), ["1-gates"]);
});

for (const [ending, state] of [["passes", "passed"], ["fails", "incomplete"], ["is cancelled", "cancelled"]] as const)
  test(`evidence that ends early between files is refused when a sweep ${ending}`, { timeout: 60_000 }, async t => {
    quiet(t);
    const s = await sweeping(t);
    const base = client(s);
    // The stream ends without an error after the first settled files.
    const short = (files: number) => ({ ...base, async *evidence(value: { id: string } & Cursor) {
      for await (const piece of base.evidence(value)) {
        if (piece.path && piece.file >= files) return;
        yield piece;
      }
    } });
    process.exitCode = undefined;
    const shown = display(short(2), input(s.id), join(s.saved, s.id));
    const refused = assert.rejects(shown, /Evidence ended before the summary/);
    await s.running;
    await save(join(s.guest, "plan.json"), {});
    await s.log("1-gates", 1, "output");
    await s.record("1-gates", "passed");
    if (ending === "passes") s.finish(passed);
    else if (ending === "fails") s.finish(Error("Freshness unavailable"));
    else s.ci.cancel({ id: s.id });
    await refused;
    assert.equal(process.exitCode, undefined);
    assert.equal(s.ci.result({ id: s.id }).state, state);

    // The whole stream of the same ending is accepted.
    await collect(join(s.saved, "whole"), cursor => base.evidence({ id: s.id, ...cursor }));
    assert.equal((await files(join(s.saved, "whole"))).at(-1), "summary.json");
  });

test("an interrupted file never takes its final name", async t => {
  const s = await sweeping(t);
  const part = { file: 0, path: "1-gates/1/log", data: Buffer.from("half").toString("base64"), last: false };
  await assert.rejects(collect(s.saved, async function* ({ offset }) {
    if (!offset) yield { ...part, offset };
    throw Error("session lost");
  }, 1), /session lost/);
  assert.deepEqual(await files(s.saved), ["1-gates/1/log.part"]);
  assert.equal(await readFile(join(s.saved, "1-gates/1/log.part"), "utf8"), "half");
  await assert.rejects(collect(join(s.saved, "short"), async function* () { yield { ...part, offset: 0 }; }), /ended inside/);
});

test("evidence that is out of order or outside the sweep is refused without a retry", async t => {
  const s = await sweeping(t);
  const good: Piece = { file: 0, offset: 0, path: "1-gates/1/log", data: "eA==", last: false };
  const cases: Piece[][] = [
    [{ ...good, path: "../plan.json" }],
    [{ ...good, path: "1-gates/3/log" }],
    [{ ...good, file: 1 }],
    [{ ...good, offset: 4 }],
    [good, good],
    [good, { ...good, offset: 1, path: "1-gates/2/log" }],
  ];
  for (const [n, pieces] of cases.entries()) {
    let opened = 0, returned = false;
    await assert.rejects(collect(join(s.saved, String(n)), async function* () {
      opened++;
      try { yield* pieces; } finally { returned = true; }
    }, 1), /Invalid evidence stream/);
    assert.equal(opened, 1);
    assert.ok(returned);
  }
});

test("the guest refuses an evidence cursor it never issued", async t => {
  const s = await sweeping(t);
  s.ci.startSweep(input(s.id));
  await s.running;
  await save(join(s.guest, "plan.json"), {});
  s.finish(passed);
  await collect(s.saved, cursor => s.ci.evidence({ id: s.id, ...cursor }));
  for (const cursor of [{ file: 3, offset: 0 }, { file: -1, offset: 0 }, { file: 0, offset: 0.5 }, { file: 0, offset: 99 }])
    await assert.rejects(s.ci.evidence({ id: s.id, ...cursor }).next(), /Invalid evidence cursor/);
  assert.equal((await s.ci.evidence({ id: s.id, file: 2, offset: 0 }).next()).done, true);
  await assert.rejects(s.ci.evidence({ id: "missing", file: 0, offset: 0 }).next(), /Unknown sweep/);
});

test("long failure reasons do not outgrow the message that resumes a sweep", async t => {
  const s = await sweeping(t);
  const root = join(s.saved, "large");
  await mkdir(root, { recursive: true });
  await writeFile(join(root, "plan.json"), "{}");
  // 100 pull requests with 7 checks each, all interrupted by an error that quotes a command's whole output.
  await Promise.all(Array.from({ length: 700 }, async (_, n) => {
    await mkdir(join(root, `${n + 1}-gates`));
    await save(join(root, `${n + 1}-gates`, "result.json"), { identity: "a".repeat(64), source: "b".repeat(36), state: "unknown",
      attempts: [{ state: "failed", exit: 1, reason: "", milliseconds: 1 }, { state: "unknown", exit: null, reason: "x".repeat(5000), milliseconds: 1 }] });
  }));
  const records = await prior(s.saved, "large");
  assert.equal(records.length, 700);
  assert.ok(records.every(record => record.attempts[1].reason === "x".repeat(256)));
  assert.ok(Buffer.byteLength(JSON.stringify(records)) < 1 << 20);
});

test("only consecutive failures exhaust a stream", async () => {
  let opened = 0;
  await assert.rejects(follow(async function* () { opened++; throw Error("dead"); }, () => {}, 1), /dead/);
  assert.equal(opened, 5);
  let after = 0;
  await follow(async function* () {
    if (after === 12) return;
    yield after + 1;
    throw Error("dropped");
  }, value => { after = value; }, 1);
  assert.equal(after, 12);
});
