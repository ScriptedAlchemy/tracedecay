import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Pull } from "./repository.ts";
import type { Attempt, RemoteCache } from "./run-check.ts";
import type { Recipe } from "./workflow.ts";

export interface CheckJob { root: string; pull: Pull; merge: string; recipe: Recipe; dir: string; cache?: RemoteCache | null }

// The workspace is served by the submitter and far too slow for a build, so a check works on its member's own disk.
// Checks start together, so each one waits until it can claim its share of the disk. The claim is a
// directory whose lock the check's process holds. It is removed when that process ends, however it ends.
// Span keeps an exec that names /span-local on the current member, so only this script may name it.
// A 20 GiB work disk holds slightly less than 20 GiB, so ask for less than that.
const share = 18432;
const starter = `#!/bin/sh
unset FABRIC_SPAN_COST
export FABRIC_SPAN=local
base=/span-local
[ -d "$base" ] || base=/var/tmp
share=\${SWEEP_CHECK_MIB:-${share}}
size=$(stat -f -c '%b * %S' "$base") && size=$(($size >> 20)) || exit 126
[ "$size" -ge "$share" ] || { echo "This member's disk has $size MiB and a check needs $share MiB" >&2; exit 126; }
while :; do
  claim=$(
    flock 8 || exit
    set -- "$base"/sweep-check.*
    [ -d "$1" ] || shift
    [ "$size" -ge $((($# + 1) * share)) ] && mktemp -d "$base/sweep-check.XXXXXX"
  ) 8>"$base/sweep-claims.lock"
  [ -z "$claim" ] || break
  sleep 1
done
command exec 9<"$claim" && flock -n 9 || exit 126
setsid flock "$claim" rm -rf "$claim" </dev/null >/dev/null 2>&1 9<&- &
exec "$@" "$claim"
`;

/**
 * Runs one attempt of a check as a single process. Span chooses a member when a process starts, and a check's later
 * steps need the files of its earlier ones on the same local disk. Span therefore places the whole check, and
 * everything the check starts stays with it. The hint makes Span spread checks by count instead of by current load.
 * With `reserved`, no check runs on the member that this application uses. A member that Span loses ends its checks
 * without a result, which is unknown.
 */
export async function placeCheck(worker: string, job: CheckJob, signal: AbortSignal, reserved = false, grace = 90_000): Promise<Attempt> {
  const start = Date.now();
  const lost = (reason: string): Attempt =>
    ({ exit: null, state: signal.aborted ? "cancelled" : "unknown", reason, milliseconds: Date.now() - start });
  if (signal.aborted) return lost(String(signal.reason));
  const script = join(job.dir, "start.sh");
  await writeFile(script, starter);
  const child = spawn("/bin/sh", [script, process.execPath, worker, JSON.stringify(job)], {
    cwd: job.root, detached: true, env: { ...process.env, FABRIC_SPAN_COST: "cpu:10m", ...(reserved && { FABRIC_SPAN: "remote" }) }, stdio: ["ignore", "pipe", "pipe"],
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
