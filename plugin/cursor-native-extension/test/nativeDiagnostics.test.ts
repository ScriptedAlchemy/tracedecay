import assert from "node:assert/strict";
import test from "node:test";
import { admitNativeWorkspace, resolveInstalledTraceDecayBinary } from "../src/nativeDiagnostics.js";

test("rejects untrusted workspaces before starting a server", () => {
  assert.equal(admitNativeWorkspace(false, ["file:///one"]).state, "unavailable");
  assert.deepEqual(admitNativeWorkspace(true, ["file:///one"]), { state: "supported", root: "file:///one" });
});

test("returns typed unavailable state for multi-root workspaces", () => {
  assert.deepEqual(admitNativeWorkspace(true, ["file:///one", "file:///two"]), {
    state: "unavailable",
    reason: "workspace_root_count",
    expectedRootCount: 1,
    actualRootCount: 2,
  });
});

test("prefers configured and packaged TraceDecay binaries", () => {
  assert.equal(
    resolveInstalledTraceDecayBinary(
      "/configured/tracedecay",
      "/environment/tracedecay",
      "/packaged/tracedecay",
    ),
    "/configured/tracedecay",
  );
  assert.equal(
    resolveInstalledTraceDecayBinary(
      "",
      "/environment/tracedecay",
      "/packaged/tracedecay",
    ),
    "/environment/tracedecay",
  );
  assert.equal(
    resolveInstalledTraceDecayBinary("", "", "/packaged/tracedecay"),
    "/packaged/tracedecay",
  );
});
