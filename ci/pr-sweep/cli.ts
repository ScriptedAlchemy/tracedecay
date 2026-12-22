import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import type { TypedServiceHandle } from "@fabric/application";
import type { CI } from "./contract.ts";
import { collect, follow } from "./evidence.ts";

type Client = TypedServiceHandle<typeof CI>;
type Input = Parameters<Client["startSweep"]>[0];

/** Reads the optional Bazel remote cache. Its private address stays in the submitter's environment. */
export function remoteCache(env: NodeJS.ProcessEnv): Input["remoteCache"] {
  const { TRACEDECAY_CI_REMOTE_CACHE: url, TRACEDECAY_CI_REMOTE_CACHE_UPLOAD: upload } = env;
  if (!url) return null;
  const [, address, instance] = /^(grpcs?:\/\/[\w.-]+:\d+)(?:\/([\w-]*))?$/.exec(url) ?? [];
  if (!address) throw Error("TRACEDECAY_CI_REMOTE_CACHE must be grpc://HOST:PORT/INSTANCE");
  if (upload && upload !== "1") throw Error("TRACEDECAY_CI_REMOTE_CACHE_UPLOAD must be 1 or unset");
  return { address, instance: instance ?? "", upload: upload === "1" };
}

export function selection(): Omit<Input, "previous"> {
  const { values } = parseArgs({ options: {
    pr: { type: "string", multiple: true }, check: { type: "string", multiple: true },
    "dry-run": { type: "boolean" }, resume: { type: "string" }, retry: { type: "string", multiple: true },
  } });
  return { id: randomUUID(), prs: (values.pr ?? []).map(Number), checks: values.check ?? [],
    dryRun: !!values["dry-run"], resume: values.resume ?? null, retry: values.retry ?? [], remoteCache: remoteCache(process.env) };
}

/** Runs a sweep, saving its evidence to a new directory as checks settle. It throws unless all evidence arrived. */
export async function display(ci: Pick<Client, "startSweep" | "events" | "result" | "evidence" | "cancel">, input: Input, directory: string) {
  await mkdir(dirname(directory), { recursive: true });
  await mkdir(directory);
  const ref = await ci.startSweep(input);
  console.log("Sweep", ref.id);
  const cancel = () => { void ci.cancel(ref).catch(console.error); };
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  try {
    const started = performance.now();
    let reported = started;
    let after = 0;
    const events = follow(() => ci.events({ ...ref, after }), event => {
      const now = performance.now();
      after = event.sequence;
      if (event.heartbeat) {
        if (now - reported < 60_000) return;
        console.log(`Sweep ${ref.id} still responding after ${Math.floor((now - started) / 1000)}s, last event ${event.sequence}`);
      } else {
        console.log(event.sequence, event.message);
      }
      reported = now;
    });
    // Checks whose evidence cannot be saved are wasted work.
    const evidence = collect(directory, cursor => ci.evidence({ ...ref, ...cursor })).catch(error => { cancel(); throw error; });
    // Losing one stream must not abandon the evidence still arriving on the other.
    for (const stream of await Promise.allSettled([evidence, events])) if (stream.status === "rejected") throw stream.reason;
    let result!: Awaited<ReturnType<Client["result"]>>;
    await follow(async function* () { yield await ci.result(ref); }, value => { result = value; });
    for (const pr of result.summary) console.log("#" + pr.number, pr.state, pr.detail);
    process.exitCode = result.state === (input.dryRun ? "planned" : "passed") ? 0 : 1;
    return result;
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
}
