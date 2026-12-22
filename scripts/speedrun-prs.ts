#!/usr/bin/env node
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createFabric } from "@fabric/cli/sdk";
import { CI } from "../ci/pr-sweep/contract.ts";
import { directory, imageOptions, platforms, release } from "../ci/pr-sweep/release-lock.ts";
import { selection } from "../ci/pr-sweep/cli.ts";
import { prior } from "../ci/pr-sweep/evidence.ts";
import { members, need, patiently, run } from "../ci/pr-sweep/sessions.ts";

const input = selection();
const root = join(homedir(), ".local/share/tracedecay/ci/results");
const previous = await prior(root, input.resume);
const digest = release.ci.artifactManifest;
await using fabric = createFabric({
  releases: { pins: [release.ci], directories: { [digest]: directory } },
});
const output = join(root, input.id);
try {
  await run(async (platform, signal, use) => {
    // A session's signal ends it with everything running, which would lose partial logs. Cancel only its opening.
    const opening = new AbortController();
    const abort = () => opening.abort(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    const image = await imageOptions(platform);
    // Checks run on servers, never on the submitting workstation.
    const size = { ...need, ...image, platform, network: "direct", requires: ["host=linux"], project: false, checkProviders: true, signal: opening.signal } as const;
    const open = async () => {
      const plan = await fabric.plan("true", [], size);
      const { reserved, ...selected } = members(plan.eligibility ?? [], (await fabric.status()).machines, platform);
      const span = await fabric.session({ resources: "available", ...image, ...selected, platform, network: "direct", signal: opening.signal,
        // Names a lost member as soon as Fabric does. Its checks end without a result, which the sweep reports as unknown.
        // A log names its machine by boot ID, because every guest has the same host name.
        onDiagnostic: (provider, text) => { if (/boot-id=|member was lost/.test(text)) console.error(platform, provider.name, text.trim()); },
      });
      return { span, reserved };
    };
    const { span, reserved } = await patiently(open, opening.signal, why => console.log(platform, "waits.", why))
      .finally(() => signal.removeEventListener("abort", abort));
    try {
      console.log(platform, "runs on", span.members.map(m => `${m.member} (${m.cpus} CPUs)`).join(", "));
      return await use(await span.import(CI, { release: digest, configuration: { reserved } }));
    } finally {
      // Every command can succeed although a member was lost, so the report is the only complete account.
      const report = await span.close();
      for (const member of report.members) if (member.warning) console.error(platform, member.provider.name, member.warning);
      if (report.error) console.error(platform, "session ended with", report.error);
    }
  }, platforms, { ...input, previous }, output);
} catch (error) {
  // Closing a lost session can fail too, so report the first cause here.
  console.error("Sweep interrupted:", error);
  if (existsSync(join(output, "plan.json"))) console.error("Continue with --resume", input.id);
  throw error;
} finally {
  if (existsSync(output)) console.log("Results", output);
}
