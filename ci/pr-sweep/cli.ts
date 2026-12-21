import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import type { TypedServiceHandle } from "@fabric/application";
import type { CI } from "./contract.ts";

type Client = TypedServiceHandle<typeof CI>;
type Input = Parameters<Client["startSweep"]>[0];

export function selection(): Omit<Input, "previous"> {
  const { values } = parseArgs({ options: {
    pr: { type: "string", multiple: true }, check: { type: "string", multiple: true },
    "dry-run": { type: "boolean" }, resume: { type: "string" }, retry: { type: "string", multiple: true },
  } });
  return { id: randomUUID(), prs: (values.pr ?? []).map(Number), checks: values.check ?? [],
    dryRun: !!values["dry-run"], resume: values.resume ?? null, retry: values.retry ?? [] };
}

export async function display(ci: Pick<Client, "startSweep" | "events" | "result" | "cancel">, input: Input) {
  const ref = await ci.startSweep(input);
  console.log("Sweep", ref.id);
  const cancel = () => { void ci.cancel(ref).catch(console.error); };
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  try {
    const started = performance.now();
    let reported = started;
    for await (const event of ci.events({ ...ref, after: 0 })) {
      const now = performance.now();
      if (event.heartbeat) {
        if (now - reported < 60_000) continue;
        console.log(`Sweep ${ref.id} still responding after ${Math.floor((now - started) / 1000)}s, last event ${event.sequence}`);
      } else {
        console.log(event.sequence, event.message);
      }
      reported = now;
    }
    const result = await ci.result(ref);
    for (const pr of result.summary) console.log("#" + pr.number, pr.state, pr.detail);
    process.exitCode = result.state === (input.dryRun ? "planned" : "passed") ? 0 : 1;
    return result;
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
}
