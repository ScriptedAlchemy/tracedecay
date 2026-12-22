import { join } from "node:path";
import { storage } from "./place-check.ts";
import type { CheckJob } from "./place-check.ts";
import { repository } from "./repository.ts";
import { runCheck } from "./run-check.ts";

/** Runs one attempt of a check in the process that placeCheck() started, and prints its outcome. */
async function main() {
  const { root, pull, merge, recipe, dir }: CheckJob = JSON.parse(process.argv[2]);
  const stop = new AbortController();
  process.once("SIGTERM", () => stop.abort(Error("Sweep cancelled")));
  const directory = join(storage(root), "repository.git");
  // Fetching is not part of the check, so it has a limit of its own.
  await repository(directory, AbortSignal.any([stop.signal, AbortSignal.timeout(20 * 60_000)])).adopt(pull, merge);
  const db = repository(directory, stop.signal);
  const attempt = await runCheck(db, pull, merge, recipe, dir, root, stop.signal, process.argv[3]);
  process.stdout.write(JSON.stringify(attempt) + "\n");
}
void main();
