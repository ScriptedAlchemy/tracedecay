import assert from "node:assert/strict";
import { prior } from "./evidence.ts";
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
    const input = { ...selection(), resume: null, previous: null };
    const first = await display(client, input, join(cache, input.id));
    // This tests the module, not the pull requests: another check or a merge conflict may keep a sweep from passing.
    const previous = await prior(cache, input.id);
    assert.ok(previous.length && previous.every(record => record.state === "passed"), "a selected check did not pass");
    const next = { ...selection(), resume: input.id, previous };
    const again = await display(client, next, join(cache, next.id));
    assert.deepEqual(again, first);
    const records = await prior(cache, next.id);
    assert.ok(records.length && records.every(record => record.source === input.id));
    console.log("Verified the module, and that a resume keeps its", records.length, "results");
    process.exitCode = 0;
  } finally {
    await app.dispose();
    await host.dispose();
  }
} finally { await rm(cache, { recursive: true, force: true }); }
