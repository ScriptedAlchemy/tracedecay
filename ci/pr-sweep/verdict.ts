export type State = "running" | "passed" | "planned" | "failed" | "cancelled" | "incomplete";
export interface Check { name: string; state: string }
/** `merge` is empty when the test merge failed. A `partial` pull request passed here, but has a `not-run` check. */
export interface Verdict { number: number; state: string; detail: string; merge: string; checks: readonly Check[] }

export const describe = (checks: readonly Check[]) => checks.map(c => c.name + "=" + c.state).join(" ").slice(0, 2048);

/** Judges a pull request by its checks alone. A pass after a failure still counts as a pass. */
export function judge(checks: readonly Check[]) {
  const states = checks.map(c => c.state === "passed-after-failure" ? "passed" : c.state);
  return states.includes("failed") ? "failed" : states.every(s => s === "passed") ? "passed" :
    states.every(s => s === "passed" || s === "not-run") ? "partial" : "incomplete";
}

export function overall(summary: readonly Verdict[], dryRun: boolean): State {
  const success = dryRun ? "planned" : "passed";
  const states = summary.map(v => v.state);
  return states.includes("failed") ? "failed" :
    states.includes(success) && states.every(s => s === success || s === "skipped") ? success : "incomplete";
}

/** Fills the checks that `primary` could not run from the other session's verdicts. A check absent there stays `not-run`. */
export function combine(primary: readonly Verdict[], other: readonly Verdict[]): Verdict[] {
  return primary.map(verdict => {
    const missing = verdict.checks.filter(c => c.state === "not-run");
    if (!missing.length || !["partial", "failed", "incomplete"].includes(verdict.state)) return verdict;
    const found = other.find(v => v.number === verdict.number);
    if (!found) return { ...verdict, state: verdict.state === "partial" ? "incomplete" : verdict.state };
    // Each session reads GitHub itself, so results can be joined only when both tested the same merge.
    if (found.merge !== verdict.merge || found.state === "stale" || found.state === "skipped") return { ...verdict, state: "stale" };
    if (found.state === "blocked") return { ...verdict, state: "blocked", detail: found.detail };
    const checks = verdict.checks.map(c => c.state === "not-run" ? found.checks.find(f => f.name === c.name) ?? c : c);
    const states = [verdict.state, found.state];
    return { ...verdict, checks, detail: describe(checks), state: states.includes("failed") ? "failed" :
      verdict.state === "partial" && found.state === "passed" && judge(checks) === "passed" ? "passed" : "incomplete" };
  });
}
