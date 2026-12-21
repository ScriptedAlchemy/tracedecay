import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createRsbuild } from "@rsbuild/core";
import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import { RELEASE_NAME_PLACEHOLDER as name } from "@fabric/client/release/bytes";
import { sealRelease } from "@fabric/client/release/seal";
import { CI } from "./contract.ts";

const image = process.argv[2];
if (!/^sha256:[0-9a-f]{64}$/.test(image)) throw Error("Supply the prepared image digest");
const root = import.meta.dirname;
const directory = join(root, "dist");
const hash = createHash("sha256");
const policy = await readFile(join(root, "../../scripts/ci-change-scope.py"), "utf8");
hash.update(policy);
for (const file of ["build.ts", "package.json", "pnpm-lock.yaml", "contract.ts", "index.ts", "evidence.ts", "repository.ts", "workflow.ts", "results.ts", "sweep.ts", "run-check.ts"]) {
  hash.update(await readFile(join(root, file)));
}
const build = await createRsbuild({ cwd: root, rsbuildConfig: {
  source: { entry: {}, define: { __POLICY__: JSON.stringify(policy), __RUNNER__: JSON.stringify(hash.digest("hex")), __IMAGE__: JSON.stringify(image) } },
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
await writeFile(join(root, "release.json"), JSON.stringify({ image, ci: { publisher, artifactManifest } }) + "\n");
