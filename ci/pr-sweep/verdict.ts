// The rules that turn attempts into verdicts. This file imports nothing, so another runner can take it as it is.

export interface Attempt {
  state: "passed" | "failed" | "unknown" | "cancelled";
  exit: number | null;
  reason: string;
  milliseconds: number;
}
export interface Evidence { identity: string; attempts: readonly Attempt[]; state: Attempt["state"]; source: string }
export type State = "running" | "passed" | "partial" | "planned" | "failed" | "cancelled" | "incomplete";
/** Besides an outcome, a check that applies can be `not-selected` by the caller or `not-run` on this architecture. */
export interface Check { name: string; state: string }
/** `merge` is empty when the test merge failed. A `partial` pull request passed what ran, but an applicable check did not run. */
export interface Verdict {
  number: number; state: string; detail: string; merge: string; checks: readonly Check[];
  /** Statuses that GitHub requires and a sweep cannot run, or null when GitHub lists none, so they are unknown. */
  uncovered: readonly string[] | null;
}

/** A failure is confirmed by a second failing attempt. Until then it is unknown. */
export async function attemptCheck(evidence: Evidence, saveAttempt: () => Promise<void>, execute: (n: number) => Promise<Attempt>) {
  for (let n = 1; n <= 2; n++) {
    const attempt = await execute(n);
    evidence.attempts = [...evidence.attempts, attempt];
    evidence.state = attempt.state === "failed" && n === 1 ? "unknown" : attempt.state;
    await saveAttempt();
    if (attempt.state !== "failed") break;
  }
}

export function validRecord(record: Evidence) {
  const { state, attempts } = record;
  if (attempts.length > 2 || (attempts.length === 2 && attempts[0].state !== "failed")) return false;
  for (const attempt of attempts) {
    if (attempt.state === "passed" ? attempt.exit !== 0 : attempt.state === "failed" ?
        !(attempt.exit !== null && attempt.exit > 0 && attempt.exit < 126) : attempt.exit !== null) return false;
  }
  const last = attempts.at(-1);
  if (!last || (last.state === "failed" && attempts.length === 1)) return state === "unknown";
  return state === last.state;
}

/** A pass on the second attempt still counts, but every report must show the failure before it. */
export const outcome = (record: Evidence) =>
  record.state === "passed" && record.attempts.length > 1 ? "passed-after-failure" : record.state;

export const describe = (checks: readonly Check[]) => checks.map(c => c.name + "=" + c.state).join(" ").slice(0, 2048);

/** Judges a pull request by all checks that apply to it. It passes only when every one of them ran and passed. */
export function judge(checks: readonly Check[]) {
  const states = checks.map(c => c.state === "passed-after-failure" ? "passed" : c.state);
  return !states.length ? "skipped" : states.includes("failed") ? "failed" : states.every(s => s === "passed") ? "passed" :
    states.every(s => ["passed", "not-run", "not-selected"].includes(s)) ? "partial" : "incomplete";
}

/** `fresh` is undefined when GitHub could not be read. A result for commits that are no longer current is not a verdict. */
export function conclude({ fresh, problem, dryRun, checks }:
  { fresh: boolean | undefined; problem?: string; dryRun: boolean; checks: readonly Check[] }) {
  return fresh === undefined ? "incomplete" : !fresh ? "stale" : problem ? "blocked" :
    dryRun && checks.length ? "planned" : judge(checks);
}

/** Applies a later look at GitHub to finished verdicts. */
export const refresh = (summary: readonly Verdict[], fresh: (number: number) => boolean | undefined): Verdict[] =>
  summary.map(verdict => {
    const current = fresh(verdict.number);
    return current ? verdict : { ...verdict, state: current === undefined ? "incomplete" : "stale" };
  });

export function overall(summary: readonly Verdict[], dryRun: boolean): State {
  const success = dryRun ? "planned" : "passed";
  const states = summary.map(v => v.state).filter(s => s !== "skipped");
  return states.includes("failed") ? "failed" : !states.length ? "incomplete" : states.every(s => s === success) ? success :
    !dryRun && states.every(s => s === "passed" || s === "partial") ? "partial" : "incomplete";
}

/** Fills the checks that `primary` could not run from the other session's verdicts. A check absent there stays `not-run`. */
export function combine(primary: readonly Verdict[], other: readonly Verdict[]): Verdict[] {
  return primary.map(verdict => {
    const found = other.find(v => v.number === verdict.number);
    if (!found || !verdict.checks.some(c => c.state === "not-run") || !["partial", "failed", "incomplete"].includes(verdict.state)) return verdict;
    // Each session reads GitHub itself, so results can be joined only when both tested the same merge.
    if (found.merge !== verdict.merge || found.state === "stale") return { ...verdict, state: "stale" };
    if (found.state === "blocked") return { ...verdict, state: "blocked", detail: found.detail };
    const checks = verdict.checks.map(c => c.state === "not-run" ? found.checks.find(f => f.name === c.name && f.state !== "not-selected") ?? c : c);
    const states = [verdict.state, found.state], state = judge(checks);
    // A session can be incomplete although its checks passed, when it could not read GitHub at its end.
    return { ...verdict, checks, detail: describe(checks), state: state !== "failed" && states.includes("incomplete") ? "incomplete" : state };
  });
}

/** The sweep check behind each status that GitHub can require. "Shipped CLI build" also needs ARM64 and Windows packages. */
const covered: Record<string, string> = {
  "Benchmark harness self-tests": "benchmark-harness", "Repository gates": "gates", "Feature gates": "gates",
  Dashboard: "dashboard", "Test Linux": "linux-test", Clippy: "clippy",
};
export const uncovered = (required: readonly string[]) =>
  required.length ? required.filter(name => !Object.hasOwn(covered, name)) : null;

/** One line for each pull request. It also says what GitHub must still decide, because no verdict here can. */
export const table = (summary: readonly Verdict[]) => summary.map(({ number, state, detail, uncovered }) =>
  `#${number} ${state}, ` + (!uncovered ? "GitHub's required checks are unknown; " :
    uncovered.length ? `GitHub must still pass: ${uncovered.join(", ")}; ` : "") + detail);
