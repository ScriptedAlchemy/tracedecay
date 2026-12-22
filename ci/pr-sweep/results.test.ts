import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { display } from "./cli.ts";
import { collect, prior } from "./evidence.ts";
import { controller } from "./results.ts";
import { attemptCheck, identity, save } from "./sweep.ts";
import type { Environment, Input } from "./sweep.ts";
import type { Verdict } from "./verdict.ts";
import type { Attempt } from "./run-check.ts";
import type { Recipe } from "./workflow.ts";

type Execute = (input: Input, env: Environment, signal: AbortSignal, emit: (text: string) => void) => Promise<Verdict[]>;
const input = (id: string, extra: Partial<Input> = {}): Input =>
  ({ id, prs: [], checks: [], resume: null, retry: [], dryRun: false, ...extra });
const verdict = (number: number, state: string): Verdict => ({ number, state, detail: "", merge: "", checks: [] });

async function environment(t: { after(fn: () => Promise<void>): void }): Promise<Environment> {
  const root = await mkdtemp(join(tmpdir(), "pr-sweep-results-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, policy: join(root, "policy.py"), runner: "runner-1", image: "image@sha256:1", worker: "" };
}

async function drain(events: AsyncIterable<{ sequence: number; heartbeat: boolean; message: string }>) {
  const seen = [];
  for await (const event of events) seen.push(event);
  return seen;
}

/** Waits for the run to settle so replaying its events never sits in the controller's idle poll. */
async function finished(ci: ReturnType<typeof controller>, id: string) {
  while (ci.result({ id }).state === "running") await new Promise(resolve => setTimeout(resolve, 2));
  return drain(ci.events({ id, after: 0 }));
}

/** Gives the test a handle on each started execution so it can finish it on demand. */
function gated() {
  const started: { input: Input; signal: AbortSignal; emit: (text: string) => void; finish: (v: Verdict[] | Error) => void }[] = [];
  const execute: Execute = (input, _env, signal, emit) => new Promise((resolve, reject) => {
    started.push({ input, signal, emit, finish: v => v instanceof Error ? reject(v) : resolve(v) });
  });
  const next = async () => {
    while (!started.length) await new Promise(resolve => setImmediate(resolve));
    return started.shift()!;
  };
  return { execute, next };
}

test("the run state is derived from every verdict", async t => {
  const env = await environment(t);
  const cases: [Partial<Input>, string[], string][] = [
    [{}, ["passed", "passed"], "passed"],
    [{}, ["passed", "skipped"], "passed"],
    [{}, ["skipped"], "incomplete"],
    [{}, ["passed", "failed", "stale"], "failed"],
    [{}, ["passed", "stale"], "incomplete"],
    [{}, ["passed", "blocked"], "incomplete"],
    [{}, ["passed", "unknown"], "incomplete"],
    [{}, ["planned"], "incomplete"],
    [{}, [], "incomplete"],
    [{ dryRun: true }, ["planned", "skipped"], "planned"],
    [{ dryRun: true }, ["passed"], "incomplete"],
    [{ dryRun: true }, ["planned", "blocked"], "incomplete"],
  ];
  for (const [i, [extra, states, expected]] of cases.entries()) {
    const ci = controller(env, undefined, async () => states.map((s, n) => verdict(n, s)));
    ci.startSweep(input("case" + i, extra));
    const events = await finished(ci, "case" + i);
    assert.equal(ci.result({ id: "case" + i }).state, expected, `${JSON.stringify(extra)} ${states}`);
    assert.equal(events.at(-1)?.message, expected);
    assert.deepEqual(ci.result({ id: "case" + i }).summary.map(v => v.state), states);
  }
});

test("startSweep validates ids, refuses duplicates and allows one active sweep", async t => {
  const env = await environment(t);
  const { execute, next } = gated();
  const ci = controller(env, undefined, execute);
  for (const id of ["", "a/b", "..", "x".repeat(81), "a b"])
    assert.throws(() => ci.startSweep(input(id)), /Invalid sweep/, id);
  assert.throws(() => ci.startSweep(input("ok", { resume: "../x" })), /Invalid sweep/);
  assert.deepEqual(ci.startSweep(input("first")), { id: "first" });
  assert.throws(() => ci.startSweep(input("second")), /Duplicate or active sweep/);
  (await next()).finish([verdict(1, "passed")]);
  await finished(ci, "first");
  assert.throws(() => ci.startSweep(input("first")), /Duplicate or active sweep/);
  assert.throws(() => ci.result({ id: "missing" }), /Unknown sweep/);
  assert.throws(() => ci.cancel({ id: "missing" }), /Unknown sweep/);
  await assert.rejects(drain(ci.events({ id: "missing", after: 0 })), /Unknown sweep/);

  // A results directory left by an earlier controller is never reused.
  await mkdir(join(env.root, "results", "reused"), { recursive: true });
  ci.startSweep(input("reused"));
  await finished(ci, "reused");
  assert.equal(ci.result({ id: "reused" }).state, "incomplete");
});

test("resume needs the earlier sweep's plan", async t => {
  const env = await environment(t);
  let calls = 0;
  const ci = controller(env, undefined, async () => { calls++; return [verdict(1, "passed")]; });
  ci.startSweep(input("late", { resume: "never" }));
  const events = await finished(ci, "late");
  assert.equal(ci.result({ id: "late" }).state, "incomplete");
  assert.match(events[0].message, /ENOENT/);
  assert.equal(calls, 0);

  await writeFile(join(env.root, "results", "late", "plan.json"), "{}");
  ci.startSweep(input("again", { resume: "late" }));
  await finished(ci, "again");
  assert.equal(ci.result({ id: "again" }).state, "passed");
  assert.equal(calls, 1);
});

test("a sweep without check records resumes in another session", async t => {
  const first = await environment(t);
  const dry = controller(first, undefined, async input => {
    await writeFile(join(first.root, "results", input.id, "plan.json"), "{}");
    return [verdict(1, "planned")];
  });
  const cache = await environment(t);
  const second = await environment(t);
  dry.startSweep(input("planned", { dryRun: true }));
  await collect(join(cache.root, "planned"), cursor => dry.evidence({ id: "planned", ...cursor }));
  const previous = await prior(cache.root, "planned");
  assert.deepEqual(previous, []);

  const seen: Input[] = [];
  const ci = controller(second, undefined, async input => { seen.push(input); return [verdict(1, "passed")]; });
  ci.startSweep(input("next", { resume: "planned", previous }));
  await finished(ci, "next");
  assert.equal(ci.result({ id: "next" }).state, "passed");
  assert.deepEqual(seen.map(i => [i.resume, i.previous]), [["planned", []]]);

  // Without supplied records the session must hold the earlier sweep itself.
  ci.startSweep({ ...input("absent", { resume: "planned" }), previous: null });
  const events = await finished(ci, "absent");
  assert.equal(ci.result({ id: "absent" }).state, "incomplete");
  assert.match(events[0].message, /ENOENT/);
  assert.equal(seen.length, 1);
});

test("resume in the same session reads its records and supplied records win", async t => {
  const env = await environment(t);
  const record = { identity: "i", source: "old", state: "passed" as const,
    attempts: [{ state: "passed" as const, exit: 0, reason: "", milliseconds: 1 }] };
  const folder = join(env.root, "results", "old", "1-gates");
  await mkdir(folder, { recursive: true });
  await writeFile(join(env.root, "results", "old", "plan.json"), "{}");
  await save(join(folder, "result.json"), record);
  const seen: Input["previous"][] = [];
  const ci = controller(env, undefined, async input => { seen.push(input.previous); return [verdict(1, "passed")]; });
  const supplied = [{ name: "2-gates", ...record }];
  for (const [id, previous] of [["local", null], ["given", supplied], ["empty", []]] as const) {
    ci.startSweep({ ...input(id, { resume: "old" }), previous });
    await finished(ci, id);
    assert.equal(ci.result({ id }).state, "passed");
  }
  assert.deepEqual(seen, [[{ name: "1-gates", ...record }], supplied, []]);
});

test("the local command reports a quiet sweep without printing every heartbeat", async t => {
  const env = await environment(t);
  const previous = process.exitCode;
  t.after(() => { process.exitCode = previous; });
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const messages: unknown[][] = [];
  t.mock.method(console, "log", (...args: unknown[]) => messages.push(args));
  const client = {
    async startSweep() { return { id: "quiet" }; },
    async *events() {
      yield { sequence: 1, message: "Fetching", heartbeat: false };
      for (now of [1000, 60_000, 61_000]) yield { sequence: 1, message: "", heartbeat: true };
    },
    async result() { return { state: "passed" as const, summary: [] }; },
    async *evidence() { yield { file: 0, offset: 0, path: "summary.json", data: "W10=", last: true }; },
    async cancel() { return null; },
  };
  await display(client, { ...input("quiet"), remoteCache: null, previous: [] }, join(env.root, "quiet"));
  assert.deepEqual(messages, [["Sweep", "quiet"], [1, "Fetching"],
    ["Sweep quiet still responding after 60s, last event 1"]]);
});

test("events replay from a cursor, heartbeat while idle and end with the state", async t => {
  const env = await environment(t);
  const { execute, next } = gated();
  const ci = controller(env, undefined, execute);
  ci.startSweep(input("s"));
  const run = await next();
  run.emit("one");
  run.emit("x".repeat(5000));
  await assert.rejects(ci.events({ id: "s", after: 3 }).next(), /Invalid event cursor/);
  await assert.rejects(ci.events({ id: "s", after: -1 }).next(), /Invalid event cursor/);
  await assert.rejects(ci.events({ id: "s", after: 0.5 }).next(), /Invalid event cursor/);

  const stream = ci.events({ id: "s", after: 1 });
  const second = await stream.next();
  assert.deepEqual(second.value, { sequence: 2, message: "x".repeat(2048), heartbeat: false });
  const heartbeat = await stream.next();
  assert.deepEqual(heartbeat.value, { sequence: 2, message: "", heartbeat: true });
  run.emit("three");
  run.finish([verdict(1, "passed")]);
  assert.deepEqual((await drain(stream)).map(e => [e.sequence, e.message]), [[3, "three"], [4, "passed"]]);
  assert.deepEqual((await finished(ci, "s")).map(e => e.sequence), [1, 2, 3, 4]);
  assert.deepEqual(await drain(ci.events({ id: "s", after: 4 })), []);
});

test("an aborted event subscriber stops without cancelling the sweep", async t => {
  const env = await environment(t);
  const { execute, next } = gated();
  const ci = controller(env, undefined, execute);
  ci.startSweep(input("s"));
  const run = await next();
  const reader = new AbortController();
  const pending = drain(ci.events({ id: "s", after: 0 }, { signal: reader.signal }));
  reader.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(run.signal.aborted, false);
  assert.equal(ci.result({ id: "s" }).state, "running");
  run.finish([verdict(1, "passed")]);
  await finished(ci, "s");
  assert.equal(ci.result({ id: "s" }).state, "passed");
});

test("cancel aborts the sweep and wins over a late verdict", async t => {
  const env = await environment(t);
  const { execute, next } = gated();
  const ci = controller(env, undefined, execute);
  ci.startSweep(input("s"));
  const run = await next();
  assert.equal(ci.cancel({ id: "s" }), null);
  assert.equal(run.signal.aborted, true);
  // The executor ignores cancellation and still reports a pass.
  run.finish([verdict(1, "passed")]);
  const events = await finished(ci, "s");
  assert.equal(ci.result({ id: "s" }).state, "cancelled");
  assert.equal(events.at(-1)?.message, "cancelled");

  ci.startSweep(input("t"));
  const failing = await next();
  ci.cancel({ id: "t" });
  failing.finish(Error("interrupted"));
  await finished(ci, "t");
  assert.equal(ci.result({ id: "t" }).state, "cancelled");
  assert.equal(ci.cancel({ id: "t" }), null);
});

test("an executor error leaves the sweep incomplete with its reason", async t => {
  const env = await environment(t);
  const ci = controller(env, undefined, async () => { throw Error("Selection includes a closed or missing PR"); });
  ci.startSweep(input("s"));
  const events = await finished(ci, "s");
  assert.deepEqual(events.map(e => e.message), ["Error: Selection includes a closed or missing PR", "incomplete"]);
  assert.deepEqual(ci.result({ id: "s" }), { state: "incomplete", summary: [] });
});

test("the parent signal and close cancel running sweeps and refuse new ones", async t => {
  const env = await environment(t);
  const parent = new AbortController();
  const { execute, next } = gated();
  const ci = controller(env, parent.signal, execute);
  ci.startSweep(input("s"));
  const run = await next();
  parent.abort();
  assert.equal(run.signal.aborted, true);
  run.finish(Error("stopped"));
  await finished(ci, "s");
  assert.equal(ci.result({ id: "s" }).state, "cancelled");
  assert.throws(() => ci.startSweep(input("u")), { name: "AbortError" });

  const other = gated();
  const closing = controller(env, undefined, other.execute);
  closing.startSweep(input("v"));
  const active = await other.next();
  const closed = closing.close();
  assert.equal(active.signal.aborted, true);
  active.finish([verdict(1, "passed")]);
  await closed;
  assert.equal(closing.result({ id: "v" }).state, "cancelled");
  assert.throws(() => closing.startSweep(input("w")), /Invalid sweep/);
});

const recipe: Recipe = { name: "gates", minutes: 30, steps: [{ name: "Gates", executable: "make", args: ["gates"], directory: "." }] };

test("evidence identity binds merge, recipe, runner, image and architecture", async t => {
  const env = await environment(t);
  const merge = "a".repeat(40);
  const base = identity(merge, recipe, env);
  assert.match(base, /^[0-9a-f]{64}$/);
  assert.equal(identity(merge, structuredClone(recipe), { ...env, root: "/elsewhere", policy: "/other.py" }), base);
  const variants = [
    identity("b".repeat(40), recipe, env),
    identity(merge, { ...recipe, minutes: 31 }, env),
    identity(merge, { ...recipe, name: "clippy" }, env),
    identity(merge, { ...recipe, arch: "x64" }, env),
    identity(merge, { ...recipe, steps: [{ ...recipe.steps[0], args: ["gates", "--all"] }] }, env),
    identity(merge, { ...recipe, steps: [{ ...recipe.steps[0], directory: "sub" }] }, env),
    identity(merge, { ...recipe, steps: [{ ...recipe.steps[0], prepare: "cargo" }] }, env),
    identity(merge, recipe, { ...env, runner: "runner-2" }),
    identity(merge, recipe, { ...env, image: "image@sha256:2" }),
  ];
  assert.equal(new Set([base, ...variants]).size, variants.length + 1);
  t.mock.property(process, "arch", process.arch === "x64" ? "arm64" : "x64");
  assert.ok(![base, ...variants].includes(identity(merge, recipe, env)));
});

test("save replaces a file atomically with formatted JSON", async t => {
  const env = await environment(t);
  const file = join(env.root, "result.json");
  await save(file, { state: "unknown" });
  await save(file, { state: "passed", attempts: [1] });
  assert.equal(await readFile(file, "utf8"), JSON.stringify({ state: "passed", attempts: [1] }, null, 2) + "\n");
  await assert.rejects(readFile(file + ".tmp"), { code: "ENOENT" });
});

const attempt = (state: Attempt["state"]): Attempt => ({ state, exit: state === "passed" ? 0 : state === "failed" ? 1 : null, reason: "", milliseconds: 1 });

test("a failure is confirmed only by a second failing attempt", async () => {
  const cases: [Attempt["state"][], Attempt["state"], Attempt["state"][]][] = [
    [["passed"], "passed", ["passed"]],
    [["failed", "failed", "passed"], "failed", ["unknown", "failed"]],
    [["failed", "passed"], "passed", ["unknown", "passed"]],
    [["failed", "unknown"], "unknown", ["unknown", "unknown"]],
    [["failed", "cancelled"], "cancelled", ["unknown", "cancelled"]],
    [["unknown", "passed"], "unknown", ["unknown"]],
    [["cancelled", "passed"], "cancelled", ["cancelled"]],
  ];
  for (const [script, expected, saved] of cases) {
    const evidence = { identity: "i", source: "s", attempts: [] as Attempt[], state: "unknown" as Attempt["state"] };
    const persisted: Attempt["state"][] = [];
    const numbers: number[] = [];
    await attemptCheck(evidence, async () => { persisted.push(evidence.state); }, async n => {
      numbers.push(n);
      return attempt(script[n - 1]);
    });
    assert.equal(evidence.state, expected, script.join(","));
    assert.deepEqual(persisted, saved, script.join(","));
    assert.deepEqual(evidence.attempts.map(a => a.state), script.slice(0, saved.length));
    assert.deepEqual(numbers, saved.map((_, i) => i + 1));
  }
});

test("an attempt is persisted before the next one starts", async () => {
  const evidence = { identity: "i", source: "s", attempts: [] as Attempt[], state: "unknown" as Attempt["state"] };
  const log: string[] = [];
  await attemptCheck(evidence, async () => { log.push("save " + evidence.attempts.length); }, async n => {
    log.push("run " + n);
    return attempt("failed");
  });
  assert.deepEqual(log, ["run 1", "save 1", "run 2", "save 2"]);
  await assert.rejects(attemptCheck(evidence, async () => { throw Error("disk full"); }, async () => attempt("failed")), /disk full/);
  assert.equal(evidence.attempts.length, 3);
});
