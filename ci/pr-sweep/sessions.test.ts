import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { prior } from "./evidence.ts";
import { controller } from "./results.ts";
import { members, patiently, run } from "./sessions.ts";
import type { Open, Platform } from "./sessions.ts";
import { save } from "./sweep.ts";
import type { Input } from "./sweep.ts";
import { combine, describe, judge } from "./verdict.ts";
import type { Check, Verdict } from "./verdict.ts";

const both: Platform[] = ["linux/arm64", "linux/amd64"];
const merge = "m".repeat(40);
const input = (extra: Partial<Input> = {}) =>
  ({ id: "s", prs: [], checks: [], resume: null, retry: [], dryRun: false, remoteCache: null, previous: [], ...extra });
const verdict = (number: number, checks: Check[], extra: Partial<Verdict> = {}): Verdict =>
  ({ number, state: judge(checks), detail: describe(checks), merge, checks, ...extra });
const gates = (state: string) => ({ name: "gates", state });
const shipped = (state: string) => ({ name: "shipped-cli", state });

/**
 * Two sessions over real controllers. PR 1 needs gates and the shipped CLI, PR 2 only gates. `outcome` decides what a
 * check's execution reports, and each session records every check it executes.
 */
async function sessions(t: TestContext, outcome: (platform: Platform, key: string) => string = () => "passed", change: { amd64Merge?: string; refuse?: Error } = {}) {
  const base = await mkdtemp(join(tmpdir(), "pr-sweep-sessions-"));
  const code = process.exitCode;
  t.after(async () => { process.exitCode = code; await rm(base, { recursive: true, force: true }); });
  t.mock.method(console, "log", () => {});
  const errors: string[] = [];
  t.mock.method(console, "error", (...args: unknown[]) => { errors.push(args.join(" ")); });
  const opened: Platform[] = [], closed: Platform[] = [], executed: string[] = [];
  const inputs: Partial<Record<Platform, Input>> = {};
  const signals: AbortSignal[] = [];
  let sweeps = 0;
  const open: Open = async (platform, signal, use) => {
    opened.push(platform);
    signals.push(signal);
    if (platform === "linux/amd64" && change.refuse) throw change.refuse;
    const root = join(base, String(sweeps++));
    const ci = controller({ root, policy: "", runner: "", image: platform, worker: "" }, undefined, async (input, _env, signal) => {
      inputs[platform] = input;
      const dir = join(root, "results", input.id);
      const all = [{ number: 1, names: ["gates", "shipped-cli"] }, { number: 2, names: ["gates"] }]
        .filter(p => !input.prs.length || input.prs.includes(p.number))
        .map(p => ({ ...p, names: p.names.filter(n => !input.checks.length || input.checks.includes(n)) }));
      await save(join(dir, "plan.json"), { planned: all.map(p => ({ pull: { number: p.number },
        recipes: p.names.map(name => ({ name, ...(name === "shipped-cli" && { arch: "x64" }) })) })) });
      const summary: Verdict[] = [];
      for (const { number, names } of all) {
        const checks: Check[] = [];
        for (const name of names) {
          const key = number + "-" + name;
          if (input.dryRun) { checks.push({ name, state: "planned" }); continue; }
          if (name === "shipped-cli" && platform === "linux/arm64") { checks.push({ name, state: "not-run" }); continue; }
          executed.push(platform + " " + key);
          const state = outcome(platform, key);
          if (state === "wait") await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
          const exit = state === "passed" ? 0 : 1, attempt = { state, exit, reason: "", milliseconds: 1 };
          await mkdir(join(dir, key, "1"), { recursive: true });
          await writeFile(join(dir, key, "1/log"), platform);
          await save(join(dir, key, "result.json"), { identity: platform + key, source: input.id, state, attempts: state === "failed" ? [attempt, attempt] : [attempt] });
          checks.push({ name, state });
        }
        summary.push(verdict(number, checks, { ...(platform === "linux/amd64" && change.amd64Merge && { merge: change.amd64Merge }),
          ...(input.dryRun && { state: "planned" }), ...(!checks.length && { state: "skipped" }) }));
      }
      return summary;
    });
    const client = { startSweep: async (value: Parameters<typeof ci.startSweep>[0]) => ci.startSweep(value), events: ci.events, evidence: ci.evidence,
      result: async (value: { id: string }) => ci.result(value), cancel: async (value: { id: string }) => ci.cancel(value) };
    try { return await use(client as Parameters<typeof use>[0]); }
    finally { closed.push(platform); await ci.close(); }
  };
  const directory = join(base, "saved", "s");
  return { base, open, opened, closed, executed, inputs, errors, signals, directory,
    summary: async () => JSON.parse(await readFile(join(directory, "summary.json"), "utf8")) as Verdict[] };
}
const states = (summary: readonly Verdict[]) => summary.map(v => [v.number, v.state]);

test("each architecture with work gets one session and one combined verdict", { timeout: 60_000 }, async t => {
  const s = await sessions(t);
  const result = await run(s.open, both, input(), s.directory);
  assert.deepEqual(s.opened, both);
  assert.deepEqual([...s.closed].sort(), [...both].sort());
  assert.deepEqual([...s.executed].sort(), ["linux/amd64 1-shipped-cli", "linux/arm64 1-gates", "linux/arm64 2-gates"]);
  assert.deepEqual([s.inputs["linux/amd64"]!.prs, s.inputs["linux/amd64"]!.checks], [[1], ["shipped-cli"]]);
  assert.equal(result.state, "passed");
  assert.equal(process.exitCode, 0);
  assert.deepEqual(states(await s.summary()), [[1, "passed"], [2, "passed"]]);
  assert.equal((await s.summary())[0].detail, "gates=passed shipped-cli=passed");
  // One resume reads both sessions' records.
  assert.deepEqual((await prior(join(s.base, "saved"), "s")).map(r => [r.name, r.identity]).sort(),
    [["1-gates", "linux/arm641-gates"], ["1-shipped-cli", "linux/amd641-shipped-cli"], ["2-gates", "linux/arm642-gates"]]);
});

test("a failure on either architecture fails the sweep", { timeout: 60_000 }, async t => {
  for (const failing of ["1-shipped-cli", "1-gates"]) await t.test(failing, async t => {
    const s = await sessions(t, (_platform, key) => key === failing ? "failed" : "passed");
    assert.equal((await run(s.open, both, input(), s.directory)).state, "failed");
    assert.equal(process.exitCode, 1);
    assert.deepEqual(states(await s.summary()), [[1, "failed"], [2, "passed"]]);
  });
});

test("checks without an AMD64 image or session are not run and never pass", { timeout: 60_000 }, async t => {
  for (const [what, platforms, refuse, reason] of [
    ["no image", ["linux/arm64"], undefined, /no linux\/amd64 image/],
    ["no provider", both, Error("No provider fits"), /No provider fits/],
  ] as const) await t.test(what, async t => {
    const s = await sessions(t, undefined, { refuse });
    const result = await run(s.open, platforms, input(), s.directory);
    assert.equal(result.state, "incomplete");
    assert.equal(process.exitCode, 1);
    assert.deepEqual(states(await s.summary()), [[1, "incomplete"], [2, "passed"]]);
    assert.equal((await s.summary())[0].detail, "gates=passed shipped-cli=not-run");
    assert.match(s.errors.join("\n"), reason);
    assert.ok(!s.executed.some(e => e.includes("shipped-cli")));
  });
});

test("only the sessions a selection needs are opened", { timeout: 60_000 }, async t => {
  for (const [checks, platforms, expected] of [
    [["gates"], both, ["linux/arm64"]],
    [["shipped-cli"], both, ["linux/amd64"]],
    [["shipped-cli"], ["linux/arm64"], ["linux/arm64"]],
    [[], ["linux/amd64"], ["linux/amd64"]],
  ] as [string[], Platform[], Platform[]][]) await t.test(checks + " with " + platforms, async t => {
    const s = await sessions(t);
    await run(s.open, platforms, input({ checks }), s.directory);
    assert.deepEqual(s.opened, expected);
  });
  await t.test("dry run", async t => {
    const s = await sessions(t);
    assert.equal((await run(s.open, both, input({ dryRun: true }), s.directory)).state, "planned");
    assert.deepEqual(s.opened, ["linux/arm64"]);
  });
});

test("a resume sends each session its own records and retries", { timeout: 60_000 }, async t => {
  const s = await sessions(t);
  const record = (name: string) => ({ name, identity: "i", source: "old", state: "failed" as const, attempts: [] });
  const retry = ["1-gates", "1-shipped-cli"];
  await run(s.open, both, input({ resume: "old", retry, previous: [record("1-gates"), record("1-shipped-cli")] }), s.directory);
  assert.deepEqual(s.inputs["linux/arm64"]!.retry, retry);
  assert.deepEqual(s.inputs["linux/amd64"]!.retry, ["1-shipped-cli"]);
  assert.deepEqual(s.inputs["linux/amd64"]!.previous!.map(r => r.name), ["1-shipped-cli"]);
});

test("results of different test merges are not joined", { timeout: 60_000 }, async t => {
  const s = await sessions(t, undefined, { amd64Merge: "n".repeat(40) });
  assert.equal((await run(s.open, both, input(), s.directory)).state, "incomplete");
  assert.deepEqual(states(await s.summary()), [[1, "stale"], [2, "passed"]]);
});

test("one Ctrl-C cancels both sessions and keeps their sessions open for the evidence", { timeout: 60_000 }, async t => {
  const s = await sessions(t, () => "wait");
  const running = run(s.open, both, input(), s.directory);
  while (s.executed.length < 2) await new Promise(resolve => setTimeout(resolve, 10));
  process.emit("SIGINT");
  assert.deepEqual(s.closed, []);
  assert.equal((await running).state, "cancelled");
  assert.equal(process.exitCode, 1);
  // Both sessions and the combined result end with a summary, even when it is empty.
  for (const file of ["summary.json", "amd64/summary.json"]) assert.deepEqual(JSON.parse(await readFile(join(s.directory, file), "utf8")), []);
  assert.deepEqual([...s.closed].sort(), [...both].sort());
  assert.equal(process.listenerCount("SIGINT"), 0);
});

test("a combined verdict passes only when every check passed on the same merge", () => {
  const partial = verdict(1, [gates("passed"), shipped("not-run")]);
  assert.equal(partial.state, "partial");
  const cases: [Verdict, Verdict[], string][] = [
    [partial, [verdict(1, [shipped("passed")])], "passed"],
    [partial, [verdict(1, [shipped("failed")])], "failed"],
    [partial, [verdict(1, [shipped("passed-after-failure")])], "passed"],
    [partial, [verdict(1, [shipped("unknown")])], "incomplete"],
    [partial, [], "incomplete"],
    [partial, [verdict(2, [shipped("passed")])], "incomplete"],
    // A pass without the check's own outcome is not evidence for it.
    [partial, [verdict(1, [], { state: "passed" })], "incomplete"],
    [partial, [verdict(1, [shipped("passed")], { state: "stale" })], "stale"],
    [partial, [verdict(1, [shipped("passed")], { state: "incomplete" })], "incomplete"],
    [partial, [verdict(1, [], { state: "skipped" })], "stale"],
    [partial, [verdict(1, [], { state: "blocked", detail: "conflict" })], "blocked"],
    [{ ...partial, state: "stale" }, [verdict(1, [shipped("passed")])], "stale"],
    [{ ...partial, state: "incomplete" }, [verdict(1, [shipped("passed")])], "incomplete"],
    [verdict(1, [gates("failed"), shipped("not-run")]), [], "failed"],
    [verdict(1, [gates("unknown"), shipped("not-run")]), [verdict(1, [shipped("passed")])], "incomplete"],
    [verdict(1, [gates("passed")]), [], "passed"],
  ];
  for (const [first, other, expected] of cases)
    assert.equal(combine([first], other)[0].state, expected, JSON.stringify([first, other]));
});

test("checks run where Fabric has room, and a small provider only runs the application", () => {
  const candidates = [{ id: "a", name: "a", verdict: "available" }, { id: "full", name: "full", verdict: "waiting", why: "no disk" },
    { id: "tiny", name: "tiny", verdict: "incompatible" }, { id: "b", name: "b", verdict: "available" }];
  const machine = (id: string, maxGuestMemoryMiB: number, extra = {}) => ({ id, state: "ready", platform: "linux", architecture: "arm64", maxGuestMemoryMiB, ...extra });
  const machines = [machine("a", 82000), machine("x", 5120, { architecture: "amd64" }), machine("gone", 5120, { state: "unreachable" }),
    machine("mac", 5120, { platform: "darwin" }), machine("tiny", 5120), machine("b", 82000)];
  assert.deepEqual(members(candidates, machines, "linux/arm64"), { providers: ["a", "b", "tiny"], origin: "tiny", reserved: true });
  assert.deepEqual(members(candidates, [machines[0]], "linux/arm64"), { providers: ["a", "b"], origin: "a", reserved: false });
  assert.throws(() => members([candidates[1]], machines, "linux/arm64"), /No linux\/arm64 machine has room for a check. full: no disk/);
});

test("opening waits while machines are full and gives up on other errors", async () => {
  const never = new AbortController().signal, reports: string[] = [];
  // Like Fabric's own class, which leaves `name` as "Error".
  class UsageError extends Error {}
  const refused = (message: string) => new UsageError(message);
  const outcomes = [() => members([], [], "linux/arm64"), () => { throw refused("Provider a has no free guest slot"); },
    () => { throw refused("Provider a has no free guest slot"); }, () => "opened"];
  assert.equal(await patiently(async () => outcomes.shift()!(), never, why => { reports.push(why); }, 1), "opened");
  assert.deepEqual(reports.map(why => why.split(" ")[0]), ["No", "Provider"]);
  await assert.rejects(patiently(async () => { throw refused("Wrong platform"); }, never, () => {}, 1), /Wrong platform/);
  await assert.rejects(patiently(async () => { throw Error("Boot failed"); }, never, () => {}, 1), /Boot failed/);
  await assert.rejects(patiently(async () => { throw refused("no free guest slot"); }, AbortSignal.timeout(50), () => {}, 5), { name: "AbortError" });
});
