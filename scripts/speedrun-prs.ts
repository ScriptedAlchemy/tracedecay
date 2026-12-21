#!/usr/bin/env node
import { homedir } from "node:os";
import { join } from "node:path";
import { createFabric } from "@fabric/cli/sdk";
import { CI } from "../ci/pr-sweep/contract.ts";
import { directory, imageOptions, release } from "../ci/pr-sweep/release-lock.ts";
import { display, selection } from "../ci/pr-sweep/cli.ts";
import { collect, prior } from "../ci/pr-sweep/evidence.ts";

const input = selection();
const root = join(homedir(), ".local/share/tracedecay/ci/results");
const previous = await prior(root, input.resume);
const digest = release.ci.artifactManifest;
await using fabric = createFabric({
  releases: { pins: [release.ci], directories: { [digest]: directory } },
});
await using span = await fabric.session({ resources: "available", ...await imageOptions(), platform: "linux/arm64", network: "direct" });
const ci = await span.import(CI, { release: digest });
try {
  await display(ci, { ...input, previous });
  const output = join(root, input.id);
  await collect(output, ci.evidence({ id: input.id }));
  console.log("Results", output);
} finally {
  await ci.close();
}
