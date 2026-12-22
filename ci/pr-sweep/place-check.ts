import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Pull } from "./repository.ts";
import type { Attempt, RemoteCache } from "./run-check.ts";
import type { Recipe } from "./workflow.ts";

export interface CheckJob { root: string; pull: Pull; merge: string; recipe: Recipe; dir: string; cache?: RemoteCache | null }

// Shared storage is slow for many small files, so a check works on its member's own disk when that has room for it.
// Checks start together, so each one claims its share of the disk instead of looking at what is free. The claim is a
// directory whose lock the check's process holds. It is removed when that process ends, however it ends.
// Span keeps an exec that names /span-local on the current member, so only this script may name it.
// A 20 GiB work disk holds slightly less than 20 GiB, so ask for less than that.
const share = 18432;
const starter = `#!/bin/sh
unset FABRIC_SPAN_COST
export FABRIC_SPAN=local
base=/span-local
[ -d "$base" ] || base=/var/tmp
scratch=$1
shift
claim=$(
  flock 8 || exit
  set -- "$base"/sweep-check.*
  [ -d "$1" ] || shift
  size=$(stat -f -c '%b * %S' "$base") && [ $(($size >> 20)) -ge $((($# + 1) * \${SWEEP_CHECK_MIB:-${share}})) ] &&
    mktemp -d "$base/sweep-check.XXXXXX"
) 8>"$base/sweep-claims.lock"
if [ -n "$claim" ]; then
  command exec 9<"$claim" && flock -n 9 || exit 126
  setsid flock "$claim" rm -rf "$claim" </dev/null >/dev/null 2>&1 9<&- &
  scratch=$claim
fi
exec "$@" "$scratch"
`;

/**
 * Runs one attempt of a check as a single process. Span chooses a member when a process starts, and a check's later
 * steps need the files of its earlier ones on the same local disk. Span therefore places the whole check, and
 * everything the check starts stays with it. The hint makes Span spread checks by count instead of by current load.
 */
export async function placeCheck(worker: string, job: CheckJob, signal: AbortSignal, grace = 90_000): Promise<Attempt> {
  const start = Date.now();
  const lost = (reason: string): Attempt =>
    ({ exit: null, state: signal.aborted ? "cancelled" : "unknown", reason, milliseconds: Date.now() - start });
  if (signal.aborted) return lost(String(signal.reason));
  const script = join(job.dir, "start.sh");
  await writeFile(script, starter);
  const child = spawn("/bin/sh", [script, job.root, process.execPath, worker, JSON.stringify(job)], {
    cwd: job.root, detached: true, env: { ...process.env, FABRIC_SPAN_COST: "cpu:10m" }, stdio: ["ignore", "pipe", "pipe"],
  });
  const kill = (name: NodeJS.Signals) => {
    try { if (child.pid) process.kill(-child.pid, name); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
  };
  // The worker stops its steps, saves the log and removes its files before it reports the cancellation.
  let deadline: NodeJS.Timeout | undefined;
  const stop = () => { kill("SIGTERM"); deadline = setTimeout(() => kill("SIGKILL"), grace); };
  signal.addEventListener("abort", stop, { once: true });
  let output = "", errors = "";
  child.stdout.setEncoding("utf8").on("data", (text: string) => { output += text; });
  child.stderr.setEncoding("utf8").on("data", (text: string) => { errors = (errors + text).slice(-2000); });
  try {
    const exit = await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", (code, name) => resolve(name ?? code)); });
    try { return JSON.parse(output) as Attempt; }
    catch { return lost(`Check process ended without a result (${exit}). ${errors}`.trim()); }
  } catch (error) {
    return lost(String(error));
  } finally {
    clearTimeout(deadline);
    signal.removeEventListener("abort", stop);
  }
}
