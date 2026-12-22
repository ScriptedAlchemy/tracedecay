import { createHash } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fresh, listOpen, repository, storage } from "./repository.ts";
import type { Pull } from "./repository.ts";
import { placeCheck } from "./place-check.ts";
import type { Attempt, RemoteCache } from "./run-check.ts";
import { checks, plan } from "./workflow.ts";
import type { Recipe } from "./workflow.ts";
import { describe, judge } from "./verdict.ts";
import type { Verdict } from "./verdict.ts";

export interface Input {
  id: string;
  prs: readonly number[];
  checks: readonly string[];
  resume: string | null;
  retry: readonly string[];
  dryRun: boolean;
  remoteCache?: RemoteCache | null;
  previous?: readonly (Evidence & { name: string })[];
}
export interface Environment { root: string; policy: string; runner: string; image: string; worker: string;
  /** The member that runs this application is too small for checks, so Span must place them on the others. */
  reserved?: boolean }
interface Planned { pull: Pull; merge: string; recipes: Recipe[]; problem?: string }
interface Evidence { identity: string; attempts: readonly Attempt[]; state: Attempt["state"]; source: string }
/** A pass on the second attempt still counts, but every report must show the failure before it. */
const outcome = (record: Evidence) =>
  record.state === "passed" && record.attempts.length > 1 ? "passed-after-failure" : record.state;
export async function save(file: string, data: unknown) {
  await writeFile(file + ".tmp", JSON.stringify(data, null, 2) + "\n");
  await rename(file + ".tmp", file);
}

export function identity(merge: string, recipe: Recipe, env: Environment) {
  return createHash("sha256").update(JSON.stringify([merge, recipe, env.runner, env.image,
    process.platform, process.arch, process.version])).digest("hex");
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

export async function attemptCheck(evidence: Evidence, saveAttempt: () => Promise<void>, execute: (n: number) => Promise<Attempt>) {
  for (let n = 1; n <= 2; n++) {
    const attempt = await execute(n);
    evidence.attempts = [...evidence.attempts, attempt];
    evidence.state = attempt.state === "failed" && n === 1 ? "unknown" : attempt.state;
    await saveAttempt();
    if (attempt.state !== "failed") break;
  }
}

export async function sweep(input: Input, env: Environment, signal: AbortSignal, emit: (text: string) => void) {
  const results = join(env.root, "results");
  const dir = join(results, input.id);
  const selected = input.checks.length ? input.checks : checks;
  if (selected.some(name => !checks.some(c => c === name))) throw Error("Unknown check");
  const live = await listOpen(signal);
  if (input.prs.some(n => !live.has(n))) throw Error("Selection includes a closed or missing PR");
  const pulls = [...live.values()].filter(p => !input.prs.length || input.prs.includes(p.number));
  if (!pulls.length) throw Error("No open PRs");
  const db = repository(join(storage(env.root), "repository.git"), signal);
  emit("Fetching " + pulls.length + " heads and their targets");
  await db.fetch(pulls);
  const planned: Planned[] = [];
  for (const pull of pulls) {
    signal.throwIfAborted();
    const item: Planned = { pull, merge: "", recipes: [] };
    try {
      item.merge = await db.merge(pull);
      const scope = await db.scope(pull, env.policy);
      item.recipes = await plan(pull, scope, file => db.read(item.merge, file), selected);
      if (pull.fork && !input.dryRun) item.problem = "Fork requires isolated execution";
    } catch (error) { item.problem = String(error); }
    emit(`#${pull.number} -> ${pull.base} ${item.merge} ${item.problem ?? item.recipes.map(r => r.name).join(" ")}`);
    planned.push(item);
  }
  // The saved plan says how the cache was used, not where it is.
  const cache = input.remoteCache && (input.remoteCache.upload ? "read-write" : "read-only");
  await save(join(dir, "plan.json"), { input: { ...input, remoteCache: cache }, env, platform: process.platform, arch: process.arch, planned });
  const applicable = planned.flatMap(item => item.problem || input.dryRun ? [] :
    item.recipes.map(recipe => ({ ...item, recipe, key: item.pull.number + "-" + recipe.name })));
  if (input.retry.some(key => !input.resume || !applicable.some(c => c.key === key))) throw Error("Invalid retry selection");
  const states = new Map<string, string>();
  // The submitter runs the rest in a session of their own architecture.
  const pending = applicable.filter(({ recipe, key }) => {
    if (!recipe.arch || recipe.arch === process.arch) return true;
    states.set(key, "not-run");
    emit(`${key} not run, needs ${recipe.arch}`);
  });
  const settled = await Promise.allSettled(pending.map(async ({ pull, merge, recipe, key }) => {
    const folder = join(dir, key);
    const file = join(folder, "result.json");
    const evidence: Evidence = { identity: identity(merge, recipe, env), source: input.id, attempts: [], state: "unknown" };
    const old = input.resume ? input.previous?.find(record => record.name === key) : undefined;
    const retry = input.retry.includes(key);
    if (old && !validRecord(old)) throw Error("Inconsistent prior attempts");
    const match = old?.identity === evidence.identity ? old : undefined;
    if (retry && match?.state !== "failed") throw Error("Retry needs a matching confirmed failure");
    await mkdir(folder);
    if (match && !retry) {
      // Only a pass or a twice-seen failure is a result. The earlier sweep keeps its inconclusive evidence.
      if (match.state === "passed" || match.state === "failed") {
        await save(file, { identity: match.identity, source: match.source, state: match.state, attempts: match.attempts });
        states.set(key, outcome(match));
        emit(key + " retained " + outcome(match));
        return;
      }
      emit(key + " rerunning " + match.state);
    }
    await save(file, evidence);
    await attemptCheck(evidence, () => save(file, evidence), async n => {
      const attempt = join(folder, String(n));
      await mkdir(attempt);
      emit(key + " attempt " + n);
      // A failure is confirmed without the remote cache, so a broken or wrong cache cannot confirm one.
      const result = await placeCheck(env.worker, { root: env.root, pull, merge, recipe, dir: attempt, cache: n === 1 ? input.remoteCache : null }, signal, env.reserved);
      emit(key + " " + result.state + " " + result.milliseconds + "ms " + result.reason);
      return result;
    });
    states.set(key, outcome(evidence));
    if (outcome(evidence) !== evidence.state) emit(key + " " + outcome(evidence));
  }));
  settled.forEach((r, i) => { if (r.status === "rejected") emit(pending[i].key + " incomplete " + r.reason); });
  signal.throwIfAborted();
  const current = await Promise.all([listOpen(signal), db.tips(pulls)]).catch(error => { emit("Freshness unavailable " + error); });
  const summary = planned.map(({ pull, merge, recipes, problem }): Verdict => {
    const outcomes = recipes.map(r => ({ name: r.name, state: input.dryRun ? "planned" : states.get(pull.number + "-" + r.name) ?? "unknown" }));
    const state = !current ? "incomplete" : !fresh(pull, current[0].get(pull.number), current[1]) ? "stale" :
      problem ? "blocked" : !recipes.length ? "skipped" : input.dryRun ? "planned" :
      judge(outcomes);
    const detail = input.dryRun ? recipes.map(r => r.name + (r.arch ? ` (${r.arch})` : "")).join(" ").slice(0, 2048) : describe(outcomes);
    return { number: pull.number, state, detail: problem?.slice(0, 2048) ?? detail, merge, checks: outcomes };
  });
  return summary;
}
