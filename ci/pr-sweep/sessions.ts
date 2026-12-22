import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { display } from "./cli.ts";
import { snapshot } from "./repository.ts";
import type { Pull } from "./repository.ts";
import { save } from "./sweep.ts";
import { combine, overall, refresh, table } from "./verdict.ts";
import type { Verdict } from "./verdict.ts";
import { needs } from "./workflow.ts";
import type { Check, Recipe } from "./workflow.ts";

export type Platform = "linux/arm64" | "linux/amd64";
type Client = Parameters<typeof display>[0];
type Input = Parameters<typeof display>[1];
interface Plan { planned: { pull: Pull; recipes: Recipe[]; problem?: string }[] }
/** Runs `use` in a session of one platform and closes the session afterwards. The signal cancels only the opening. */
export type Open = <T>(platform: Platform, signal: AbortSignal, use: (ci: Client) => Promise<T>) => Promise<T>;

/** What a check needs from its machine. A guest gets this much or more. */
export const need = { cpus: 4, memoryMiB: 16384 };
interface Candidate { id: string; name: string; verdict: string; why?: string }
interface Machine { id: string; state: string; platform?: string; architecture?: string; maxGuestMemoryMiB?: number }

class Full extends Error {}
/**
 * Opens a session, waiting while the machines are full. Fabric refuses a session that does not fit with a `UsageError`
 * before it starts any guest, so trying again repeats no work.
 */
export async function patiently<T>(open: () => Promise<T>, signal: AbortSignal, report: (why: string) => void, wait = 20_000) {
  let last = "";
  while (true) {
    try { return await open(); }
    catch (error) {
      if (signal.aborted || !(error instanceof Full || (error as Error).constructor.name === "UsageError" && /free|disk space|has room/.test((error as Error).message))) throw error;
      const why = (error as Error).message;
      if (why !== last) report(last = why);
      await sleep(wait, undefined, { signal });
    }
  }
}

/**
 * Chooses the providers of one session. Checks run where Fabric can admit a guest of the size in `need` now. A provider
 * too small for any check runs the application, so losing a machine that runs checks does not end the sweep.
 */
export function members(candidates: readonly Candidate[], machines: readonly Machine[], platform: Platform) {
  const workers = candidates.filter(c => c.verdict === "available").map(c => c.id);
  if (!workers.length) throw new Full(`No ${platform} machine has room for a check. ` + candidates.filter(c => c.verdict !== "incompatible").map(c => `${c.name}: ${c.why ?? c.verdict}`).join(". "));
  const small = machines.find(m => m.state === "ready" && m.platform === "linux" && "linux/" + m.architecture === platform &&
    m.maxGuestMemoryMiB! < need.memoryMiB);
  return { providers: small ? [...workers, small.id] : workers, origin: small?.id ?? workers[0], reserved: !!small };
}

/** Selects the checks that an ARM64 session planned but cannot run. */
function remaining({ planned }: Plan, input: Input): Input | undefined {
  const items = planned.flatMap(({ pull, recipes, problem }) => problem ? [] :
    recipes.filter(r => r.arch === "x64").map(r => ({ pr: pull.number, check: r.name, key: pull.number + "-" + r.name })));
  if (!items.length) return;
  const mine = (key: string) => items.some(item => item.key === key);
  return { ...input, prs: [...new Set(items.map(i => i.pr))], checks: [...new Set(items.map(i => i.check))],
    retry: input.retry.filter(mine), previous: input.previous?.filter(record => mine(record.name)) ?? null };
}

/**
 * Runs a sweep in one session per architecture that has work and saves one verdict. The first session plans every
 * check. Checks it cannot run start in an AMD64 session as soon as its plan is saved. Their evidence goes to a
 * subdirectory that a resume also reads. Without that session they stay `not-run`. The first session looked at GitHub
 * long before the other one ends, so `look` checks every pull request again before the joined verdicts are saved.
 */
export async function run(open: Open, platforms: readonly Platform[], input: Input, directory: string, look: typeof snapshot = snapshot) {
  const only = input.checks.length > 0 && input.checks.every(name => needs[name as Check] === "x64");
  const first = platforms.includes("linux/amd64") && (only || !platforms.includes("linux/arm64")) ? "linux/amd64" : "linux/arm64";
  const stop = new AbortController();
  // display() cancels a running sweep. This stops a session that is still opening.
  const cancel = () => stop.abort(Error("Sweep cancelled"));
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  const client = (ci: Client, changes: Partial<Client> = {}): Client => ({
    async startSweep(value) {
      stop.signal.throwIfAborted();
      const ref = await ci.startSweep(value);
      if (stop.signal.aborted) await ci.cancel(ref);
      return ref;
    },
    events: value => ci.events(value), evidence: value => ci.evidence(value),
    result: value => ci.result(value), cancel: value => ci.cancel(value), ...changes,
  });
  const amd64: { verdicts?: Promise<readonly Verdict[]> } = {};

  async function delegate() {
    const rest = remaining(JSON.parse(await readFile(join(directory, "plan.json"), "utf8")), input);
    if (!rest || input.dryRun) return;
    amd64.verdicts = (async () => {
      if (!platforms.includes("linux/amd64")) throw Error("This release has no linux/amd64 image");
      return open("linux/amd64", stop.signal, async ci => {
        const labelled = client(ci, { async *events(value) {
          for await (const event of ci.events(value)) yield { ...event, message: "amd64 " + event.message };
        } });
        return (await display(labelled, rest, join(directory, "amd64"))).summary;
      });
    })().catch(error => {
      console.error("Checks that need linux/amd64 did not finish:", error);
      return [];
    });
  }

  try {
    const result = await open(first, stop.signal, async ci => {
      if (first === "linux/amd64") return display(client(ci), input, directory);
      const watched = client(ci, { async *evidence(value) {
        for await (const piece of ci.evidence(value)) {
          yield piece;
          // The reader asks for the next piece only after it has saved this one.
          if (piece.path === "plan.json" && piece.last) await delegate();
        }
      } });
      return display(watched, input, directory);
    }).catch(async error => {
      if (amd64.verdicts) console.error("The first session ended early. Waiting for linux/amd64 to save its evidence:", error);
      await amd64.verdicts;
      throw error;
    });
    if (!amd64.verdicts) return result;
    const joined = combine(result.summary, await amd64.verdicts);
    const { planned }: Plan = JSON.parse(await readFile(join(directory, "plan.json"), "utf8"));
    const pulls = new Map(planned.map(({ pull }) => [pull.number, pull]));
    const fresh = result.state === "cancelled" ? undefined : await look([...pulls.values()], AbortSignal.timeout(120_000))
      .catch(error => { console.error("Freshness unavailable", error); });
    const summary = refresh(joined, number => fresh?.(pulls.get(number)!));
    await save(join(directory, "summary.json"), summary);
    const state = result.state === "cancelled" ? result.state : overall(summary, input.dryRun);
    console.log("Combined result", state);
    for (const line of table(summary)) console.log(line);
    process.exitCode = state === "passed" ? 0 : 1;
    return { state, summary };
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
}
