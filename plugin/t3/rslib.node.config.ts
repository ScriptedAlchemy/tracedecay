import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import { defineConfig } from "@rslib/core";
import { featureNodeShareKeys } from "@t3tools/plugin-api/feature-sharing";

import { producerShares, remoteOptimization } from "./federation.shared.config.ts";

export default defineConfig({
  source: { entry: {} },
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
      tools: {
        rspack: {
          externalsType: "commonjs",
          optimization: remoteOptimization,
          // build.mjs embeds the skills. The source loader would bake its file URL into the remote.
          resolve: { alias: { "./skillMarkdown.ts$": false } },
        },
      },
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
