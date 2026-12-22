import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import type { Pull } from "./repository.ts";
import type { Attempt } from "./verdict.ts";
import type { Recipe } from "./workflow.ts";

/**
 * Where this machine keeps its repository and Bazel outputs. A session workspace is served by the submitter, and each
 * small write there waits for the network. Span keeps any exec that names /span-local on the current member.
 */
export const storage = (root: string) => existsSync("/span-local") ? "/span-local/pr-sweep" : root;

export interface CheckJob { root: string; pull: Pull; merge: string; recipe: Recipe; dir: string }

// The workspace is served by the submitter and far too slow for a build, so a check works on its member's own disk.
// Tests have time limits that hold on a GitHub runner, so each check gets at least that much for itself: 4 CPUs of its
// own and 16 GiB. A check that starts while its member is full waits. The lock on a room is held until the check's
// process has ended, however it ends, and its files are gone.
// Span keeps an exec that names its private disk on the current member. This text is an argument, so it spells the name
// in two parts.
// A 20 GiB work disk holds slightly less than 20 GiB, so ask for less than that.
const starter = `unset FABRIC_SPAN_COST
export FABRIC_SPAN=local
base=/span; base=$base-local
[ -d "$base" ] || base=/var/tmp
share=\${SWEEP_CHECK_MIB:-18432}
disk=$(stat -f -c '%b * %S' "$base") && disk=$(($disk >> 20)) || exit 126
[ "$disk" -ge "$share" ] || { echo "This member's disk has $disk MiB and a check needs $share MiB" >&2; exit 126; }
cpus=$(nproc)
# The kernel keeps some of a guest's memory for itself.
memory=$(awk '/^MemTotal:/ { print int($2 / 1024) + 1024 }' /proc/meminfo)
rooms=$((disk / share))
[ "$rooms" -le $((cpus / 4)) ] || rooms=$((cpus / 4))
[ "$rooms" -le $((memory / 16384)) ] || rooms=$((memory / 16384))
[ "$rooms" -ge 1 ] || rooms=1
rooms=\${SWEEP_ROOMS:-$rooms}
room=0
while command exec 9>"$base/sweep-room.$room" || exit 126; ! flock -n 9; do
  room=$(((room + 1) % rooms))
  [ "$room" != 0 ] || sleep 1
done
scratch=$(mktemp -d "$base/sweep-check.XXXXXX") && command exec 8<"$scratch" && flock -n 8 || exit 126
setsid flock "$scratch" rm -rf "$scratch" </dev/null >/dev/null 2>&1 8<&- &
own=$((cpus / rooms))
[ "$own" -ge 1 ] || own=1
first=$((room * own % cpus))
exec taskset -c "$first-$((first + own - 1))" "$1" - "$2" "$scratch"
`;

/**
 * Runs one attempt of a check as a single process. Span chooses a member when a process starts, and a check's later
 * steps need the files of its earlier ones on the same local disk. Span therefore places the whole check, and
 * everything the check starts stays with it. The hint makes Span spread checks by count instead of by current load.
 * With `reserved`, no check runs on the member that this application uses. A member that Span loses ends its checks
 * without a result, which is unknown. `worker` is the program's text.
 */
export async function placeCheck(worker: string, job: CheckJob, signal: AbortSignal, reserved = false, grace = 90_000): Promise<Attempt> {
  const start = Date.now();
  const lost = (reason: string): Attempt =>
    ({ exit: null, state: signal.aborted ? "cancelled" : "unknown", reason, milliseconds: Date.now() - start });
  if (signal.aborted) return lost(String(signal.reason));
  // Checks can write to the workspace, and this one may wait there for a long time. So nothing it runs comes from a file:
  // the script is an argument, and Node reads the program from its input.
  const child = spawn("/bin/sh", ["-c", starter, "start-check", process.execPath, JSON.stringify(job)], {
    cwd: job.root, detached: true, env: { ...process.env, FABRIC_SPAN_COST: "cpu:10m", ...(reserved && { FABRIC_SPAN: "remote" }) }, stdio: ["pipe", "pipe", "pipe"],
  });
  // A check that ends before it has read its program has no result, which is reported below.
  child.stdin.on("error", () => {}).end(worker);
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
