import { join } from "node:path";
import type { CheckJob } from "./place-check.ts";
import { repository } from "./repository.ts";
import { runCheck } from "./run-check.ts";

/** Runs one attempt of a check in the process that placeCheck() started, and prints its outcome. */
async function main() {
  const { root, pull, merge, recipe, dir, cache }: CheckJob = JSON.parse(process.argv[2]);
  const stop = new AbortController();
  process.once("SIGTERM", () => stop.abort(Error("Sweep cancelled")));
  const db = repository(join(root, "repository.git"), stop.signal);
  const attempt = await runCheck(db, pull, merge, recipe, dir, root, stop.signal, { cache, scratch: process.argv[3] });
  process.stdout.write(JSON.stringify(attempt) + "\n");
}
void main();
