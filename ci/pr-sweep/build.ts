import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createRsbuild } from "@rsbuild/core";
import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import { RELEASE_NAME_PLACEHOLDER as name } from "@fabric/client/release/bytes";
import { sealRelease } from "@fabric/client/release/seal";
import { CI } from "./contract.ts";

// One release serves every architecture, so a check's identity changes only with its own image.
const images = Object.fromEntries(process.argv.slice(2).map(argument => {
  const [, platform, image] = /^(linux\/(?:arm64|amd64))=(sha256:[0-9a-f]{64})$/.exec(argument) ?? [];
  if (!platform) throw Error("Supply each prepared image as linux/arm64=DIGEST or linux/amd64=DIGEST");
  return [platform, image];
}));
if (!Object.keys(images).length) throw Error("Supply a prepared image digest");
const root = import.meta.dirname;
const directory = join(root, "dist");
const hash = createHash("sha256");
const policy = await readFile(join(root, "../../scripts/ci-change-scope.py"), "utf8");
hash.update(policy);
for (const file of ["build.ts", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "contract.ts", "index.ts", "evidence.ts", "repository.ts", "workflow.ts", "results.ts", "sweep.ts", "run-check.ts", "verdict.ts",
  "place-check.ts", "check-worker.ts"]) {
  hash.update(await readFile(join(root, file)));
}
// Checks run in processes of their own, so the application carries their program as text.
const bundled = join(root, "node_modules/.check-worker");
const worker = await createRsbuild({ cwd: root, rsbuildConfig: {
  source: { entry: { worker: "./check-worker.ts" } },
  output: { target: "node", module: false, cleanDistPath: true, distPath: { root: bundled }, filename: { js: "[name].cjs" } },
} });
await worker.build();
const build = await createRsbuild({ cwd: root, rsbuildConfig: {
  source: { entry: {}, define: { __POLICY__: JSON.stringify(policy), __WORKER__: JSON.stringify(await readFile(join(bundled, "worker.cjs"), "utf8")), __RUNNER__: JSON.stringify(hash.digest("hex")), __IMAGES__: JSON.stringify(images) } },
  output: { cleanDistPath: true },
  environments: { node: {
    plugins: [pluginModuleFederation({
      name, filename: "remoteEntry.js", manifest: true, dts: false, exposes: { "./ci": "./index.ts" },
    }, { environment: "node", target: "node" })],
    output: { target: "node", module: false, distPath: { root: directory } },
  } },
} });
await build.build();
const publisher = "SHA256:" + createHash("sha256").update("ScriptedAlchemy/tracedecay/pr-sweep").digest("hex");
const { digest: artifactManifest } = await sealRelease(directory, { publisher, kernels: [],
  capabilities: { [CI.id]: { expose: "./ci", contract: CI.version, descriptor: CI.descriptor } } });
await writeFile(join(root, "release.json"), JSON.stringify({ images, ci: { publisher, artifactManifest } }) + "\n");
