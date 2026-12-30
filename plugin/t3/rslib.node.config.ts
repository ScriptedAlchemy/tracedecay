import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import { defineConfig } from "@rslib/core";
import { featureNodeShareKeys } from "@t3tools/plugin-api/feature-sharing";

import { producerShares, remoteOptimization } from "./federation.shared.config.ts";

export default defineConfig({
  source: { entry: {} },
  // build.mjs embeds the skills. Keep the source reader's absolute import.meta.url
  // out of the remote even before minification.
  resolve: { alias: { "./skillMarkdown.ts$": false } },
  lib: [
    {
      format: "mf",
      dts: false,
      output: {
        target: "node",
        assetPrefix: "auto",
        distPath: { root: "./dist/node" },
        autoExternal: false,
        minify: true,
      },
      tools: { rspack: { externalsType: "commonjs", optimization: remoteOptimization } },
    },
  ],
  plugins: [
    pluginModuleFederation(
      {
        name: "tracedecay_node",
        filename: "remoteEntry.js",
        exposes: { "./feature": "./src/server.ts" },
        dts: false,
        shared: producerShares(featureNodeShareKeys),
      },
      { target: "node" },
    ),
  ],
});
