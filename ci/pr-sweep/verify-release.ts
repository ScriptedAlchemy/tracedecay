import assert from "node:assert/strict";
import { collect, prior } from "./evidence.ts";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInstance } from "@module-federation/runtime";
import { fabricRemotes } from "@fabric/client";
import { createApplicationFabric, createApplicationLoader, createLocalApplicationHost } from "@fabric/application";
import { CI } from "./contract.ts";

if (process.platform !== "linux" || process.cwd() !== "/workspace") throw Error("Use a disposable Linux guest");

const cache = await mkdtemp(join(tmpdir(), "verify-ci-"));
try {
  const { ci } = JSON.parse(await readFile(join(import.meta.dirname, "release.json"), "utf8"));
  const gate = fabricRemotes({ cache, pins: [ci] });
  createInstance({ name: "verify_sweep", remotes: [], plugins: [gate] });
  await gate.adopt(join(import.meta.dirname, "dist"));
  const host = createLocalApplicationHost({ id: "linux", resources: { workspace: process.cwd() }, load: createApplicationLoader(gate) });
  const app = createApplicationFabric({ hosts: [host] });
  try {
    const client = await app.create({ name: "sweep", contract: CI, release: ci.artifactManifest, placement: { host: "linux" }, resources: { workspace: "workspace" } });
    const { display, selection } = await import("./cli.ts");
    const input = { ...selection(), previous: [] };
    const first = await display(client, input);
    await collect(join(cache, input.id), client.evidence({ id: input.id }));
    if (first.state === "passed" && !input.resume) {
      const previous = await prior(cache, input.id);
      const next = { ...selection(), resume: input.id, previous };
      const again = await display(client, next);
      assert.deepEqual(again, first);
      await collect(join(cache, next.id), client.evidence({ id: next.id }));
      const records = await prior(cache, next.id);
      assert.ok(records.length && records.every(record => record.source === input.id));
    }
  } finally {
    await app.dispose();
    await host.dispose();
  }
} finally { await rm(cache, { recursive: true, force: true }); }
