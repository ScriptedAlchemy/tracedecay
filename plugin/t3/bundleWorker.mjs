import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

// `resources` receives the absolute path of every bundled module.
export async function bundleWorker({ externalEffect = false, resources, contractEntry } = {}) {
  const packageRoot = import.meta.dirname;
  const dashboard = path.resolve(packageRoot, "../../dashboard");
  const { rspack } = createRequire(path.join(dashboard, "package.json"))("@rsbuild/core");
  const output = await mkdtemp(path.join(tmpdir(), "tracedecay-worker-"));
  try {
    await new Promise((done, fail) => {
      rspack.rspack({
        context: packageRoot,
        entry: "./engine.mjs",
        mode: "none",
        target: "node",
        devtool: false,
        ...(externalEffect && { externalsType: "module", externals: ["effect", /^effect\//] }),
        // rspack writes modules in path order. Following links would sort Effect by
        // where the T3 packages were unpacked, and give each platform another worker.
        resolve: {
          symlinks: false,
          // T3's packages link their own Effect. Without this the worker holds a second copy of it.
          modules: [path.join(packageRoot, "node_modules"), "node_modules"],
          ...(contractEntry && { alias: { '@t3tools/contracts/projectCode$': contractEntry } }),
        },
        experiments: { outputModule: true },
        module: {
          parser: { javascript: { importMeta: false, url: false, dynamicImportMode: "eager" } },
          rules: [{
            test: /\.ts$/,
            loader: "builtin:swc-loader",
            options: { jsc: { parser: { syntax: "typescript" }, target: "es2024" } },
          }],
        },
        output: { path: output, filename: "engine.mjs", module: true, library: { type: "module" } },
      }, (error, stats) => {
        if (error) fail(error);
        else if (stats.hasErrors()) fail(new Error(stats.toString({ all: false, errors: true })));
        else {
          resources?.push(...stats.toJson({ all: false, modules: true }).modules
            .map(module => module.nameForCondition).filter(Boolean));
          done();
        }
      });
    });
    return await readFile(path.join(output, "engine.mjs"));
  } finally {
    await rm(output, { recursive: true, force: true });
  }
}
