import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { attemptCheck, combine, conclude, describe, judge, overall, refresh, table, uncovered, validRecord } from "./verdict.ts";
import type { Attempt, Check, Verdict } from "./verdict.ts";

const attempt = (state: Attempt["state"]): Attempt =>
  ({ state, exit: state === "passed" ? 0 : state === "failed" ? 1 : null, reason: "", milliseconds: 1 });
const verdict = (number: number, checks: Check[], extra: Partial<Verdict> = {}): Verdict =>
  ({ number, state: judge(checks), detail: describe(checks), merge: "m".repeat(40), checks, uncovered: [], ...extra });
const gates = (state: string) => ({ name: "gates", state });
const shipped = (state: string) => ({ name: "shipped-cli", state });

test("the rules stand alone, so another runner can take them", async () => {
  assert.doesNotMatch(await readFile(new URL("verdict.ts", import.meta.url), "utf8"), /^import |import\(/m);
});

test("a pull request passes only when every check that applies ran and passed", () => {
  const cases: [string[], string][] = [
    [["passed", "passed"], "passed"],
    [["passed", "passed-after-failure"], "passed"],
    [["passed", "not-selected"], "partial"],
    [["passed", "not-run"], "partial"],
    [["not-selected"], "partial"],
    [["passed", "failed", "not-selected", "unknown"], "failed"],
    [["passed", "unknown", "not-selected"], "incomplete"],
    [["passed", "cancelled"], "incomplete"],
    [["passed", "something new"], "incomplete"],
    [[], "skipped"],
  ];
  for (const [states, expected] of cases) assert.equal(judge(states.map(gates)), expected, states.join());
  assert.equal(describe([gates("not-selected"), shipped("passed")]), "gates=not-selected shipped-cli=passed");
});

test("a verdict needs current commits, a working merge and finished checks, in that order", () => {
  const passed = { fresh: true, dryRun: false, checks: [gates("passed")] };
  assert.equal(conclude(passed), "passed");
  assert.equal(conclude({ ...passed, fresh: false }), "stale");
  assert.equal(conclude({ ...passed, fresh: false, checks: [gates("failed")] }), "stale");
  assert.equal(conclude({ ...passed, fresh: undefined }), "incomplete");
  assert.equal(conclude({ ...passed, problem: "Merge conflict" }), "blocked");
  assert.equal(conclude({ ...passed, checks: [], problem: "Merge conflict" }), "blocked");
  assert.equal(conclude({ ...passed, dryRun: true, checks: [gates("planned")] }), "planned");
});

test("a later look at GitHub replaces a verdict for commits that moved or cannot be checked", () => {
  const summary = [1, 2, 3].map(number => verdict(number, [gates("passed")]));
  const states = refresh(summary, number => [true, false, undefined][number - 1]).map(v => v.state);
  assert.deepEqual(states, ["passed", "stale", "incomplete"]);
});

test("the sweep passes only with every pull request", () => {
  const cases: [string[], boolean, string][] = [
    [["passed", "skipped"], false, "passed"], [["passed", "partial"], false, "partial"], [["partial"], false, "partial"],
    [["partial", "failed"], false, "failed"], [["partial", "stale"], false, "incomplete"], [["passed", "blocked"], false, "incomplete"],
    [["skipped"], false, "incomplete"], [[], false, "incomplete"], [["planned"], true, "planned"], [["partial"], true, "incomplete"],
  ];
  for (const [states, dryRun, expected] of cases)
    assert.equal(overall(states.map((state, i) => verdict(i, [], { state })), dryRun), expected, states.join());
});

test("every line of the table names missing checks and what GitHub must still pass", () => {
  const left = uncovered(["Repository gates", "Feature gates", "Benchmark harness self-tests", "Clippy", "Dashboard", "Test Linux",
    "Build debug CLI", "Test macOS", "Shipped CLI build (x86_64-linux)", "Something new"]);
  assert.deepEqual(left, ["Build debug CLI", "Test macOS", "Shipped CLI build (x86_64-linux)", "Something new"]);
  const line = (state: string, names: string[] | null) => table([verdict(1, [gates(state)], { uncovered: names })])[0];
  assert.equal(line("passed", ["Build debug CLI"]), "#1 passed, GitHub must still pass: Build debug CLI; gates=passed");
  assert.equal(line("not-selected", left), "#1 partial, GitHub must still pass: " + left!.join(", ") + "; gates=not-selected");
  assert.equal(line("passed", []), "#1 passed, gates=passed");
  assert.equal(line("passed", uncovered([])), "#1 passed, GitHub's required checks are unknown; gates=passed");
});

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

test("resume requires evidence for the reported outcome",  () => {
  const record = { state: "passed" as const, identity: "hash", source: "id", attempts: [] };
  const fail = { state: "failed" as const, exit: 1, reason: "", milliseconds: 1 };
  const pass = { ...fail, state: "passed" as const, exit: 0 };
  assert.equal(validRecord(record), false);
  assert.equal(validRecord({ ...record, attempts: [fail, pass] }), true);
  assert.equal(validRecord({ ...record, state: "failed", attempts: [fail] }), false);
  assert.equal(validRecord({ ...record, state: "failed", attempts: [fail, fail] }), true);
  assert.equal(validRecord({ ...record, attempts: [{ ...pass, exit: null }] }), false);
});

test("a combined verdict passes only when every check passed on the same merge", () => {
  const partial = verdict(1, [gates("passed"), shipped("not-run")]);
  assert.equal(partial.state, "partial");
  const cases: [Verdict, Verdict[], string][] = [
    [partial, [verdict(1, [shipped("passed")])], "passed"],
    [partial, [verdict(1, [shipped("failed")])], "failed"],
    [partial, [verdict(1, [shipped("passed-after-failure")])], "passed"],
    [partial, [verdict(1, [shipped("unknown")])], "incomplete"],
    [partial, [], "partial"],
    [partial, [verdict(2, [shipped("passed")])], "partial"],
    // A pass without the check's own outcome is not evidence for it.
    [partial, [verdict(1, [], { state: "passed" })], "partial"],
    [partial, [verdict(1, [shipped("passed")], { state: "stale" })], "stale"],
    [partial, [verdict(1, [shipped("passed")], { state: "incomplete" })], "incomplete"],
    [partial, [verdict(1, [shipped("not-selected")])], "partial"],
    [partial, [verdict(1, [gates("not-selected"), shipped("passed")])], "passed"],
    [partial, [verdict(1, [shipped("passed")], { merge: "n".repeat(40) })], "stale"],
    [partial, [verdict(1, [], { state: "blocked", detail: "conflict" })], "blocked"],
    [{ ...partial, state: "stale" }, [verdict(1, [shipped("passed")])], "stale"],
    [{ ...partial, state: "incomplete" }, [verdict(1, [shipped("passed")])], "incomplete"],
    [verdict(1, [gates("failed"), shipped("not-run")]), [], "failed"],
    [verdict(1, [gates("unknown"), shipped("not-run")]), [verdict(1, [shipped("passed")])], "incomplete"],
    [verdict(1, [gates("not-selected"), shipped("not-run")]), [verdict(1, [shipped("passed")])], "partial"],
    [verdict(1, [gates("passed")]), [], "passed"],
  ];
  for (const [first, other, expected] of cases)
    assert.equal(combine([first], other)[0].state, expected, JSON.stringify([first, other]));
});

test("a check that the other session did not select stays reported as not run", () => {
  const [joined] = combine([verdict(1, [gates("passed"), shipped("not-run")])], [verdict(1, [shipped("not-selected")])]);
  assert.deepEqual([joined.state, joined.detail], ["partial", "gates=passed shipped-cli=not-run"]);
});
