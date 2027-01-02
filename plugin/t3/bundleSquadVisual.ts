import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { rsbuild as Rsbuild } from "@rslib/core";

const name = "bramblewick.visual.js";
const maxBytes = 12 * 1024 * 1024;

// Native clients inline this script into an isolated page, so it can load nothing else.
export async function bundleSquadVisual() {
  const packageRoot = import.meta.dirname;
  const dashboard = path.resolve(packageRoot, "../../dashboard");
  const fromDashboard = createRequire(path.join(dashboard, "package.json"));
  const { createRsbuild }: typeof Rsbuild = await import(pathToFileURL(fromDashboard.resolve("@rsbuild/core")).href);
  const output = await mkdtemp(path.join(tmpdir(), "tracedecay-visual-"));
  try {
    const rsbuild = await createRsbuild({
      cwd: packageRoot,
      config: {
        mode: "production",
        logLevel: "warn",
        source: {
          entry: { bramblewick: { import: "./src/squadVisual.tsx", html: false } },
          // A worker needs its own file. Without one, the scene paints on the page.
          define: { "typeof Worker": JSON.stringify("undefined") },
        },
        resolve: {
          // The plugin links the host's React. React DOM must share the dashboard's copy.
          alias: Object.fromEntries(["react", "react-dom"].map(key =>
            [key, path.dirname(fromDashboard.resolve(`${key}/package.json`))])),
        },
        splitChunks: false,
        output: {
          target: "web",
          distPath: { root: output, js: "" },
          cleanDistPath: false,
          filename: { js: name },
          assetPrefix: "",
          injectStyles: true,
          dataUriLimit: Number.MAX_SAFE_INTEGER,
          legalComments: "inline",
          sourceMap: false,
        },
        tools: {
          swc: { jsc: { transform: { react: { runtime: "automatic" } } } },
          rspack: {
            module: { rules: [{ test: /\.glb\.gz$/, type: "asset/inline" }] },
            optimization: { moduleIds: "natural", chunkIds: "natural" },
            output: { asyncChunks: false },
          },
        },
      },
    });
    await (await rsbuild.build()).close();
    const files = await readdir(output, { recursive: true });
    if (files.join() !== name) throw new Error(`The Squad visual must be one file, but the build wrote: ${files.join(", ")}.`);
    const bytes = await readFile(path.join(output, name));
    if (bytes.length > maxBytes) throw new Error(`The Squad visual is ${bytes.length} bytes, over its ${maxBytes} byte limit.`);
    // Either sequence changes how an HTML parser reads an inline script.
    if (/<\/script|<!--/i.test(bytes.toString("utf8"))) throw new Error("The Squad visual cannot be inlined in an HTML script.");
    return bytes;
  } finally {
    await rm(output, { recursive: true, force: true });
  }
}
