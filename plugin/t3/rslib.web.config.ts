import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import { defineConfig } from "@rslib/core";
import { featureClientShareKeys } from "@t3tools/plugin-api/feature-sharing";

import { producerShares, remoteOptimization } from "./federation.shared.config.ts";

export default defineConfig({
  source: { entry: {} },
  tools: { swc: { jsc: { transform: { react: { runtime: "automatic" } } } } },
  lib: [
    {
      format: "mf",
      dts: false,
      tools: { rspack: { optimization: remoteOptimization } },
      output: {
        target: "web",
        assetPrefix: "auto",
        distPath: { root: "./dist/web" },
        // Rspack's provisional chunk hashes include the checkout path. The minifier picks names by
        // letter frequency, so hashes listed in remoteEntry.js change its code. T3 serves each
        // release under its own SHA-256, so file names need no hash.
        filename: { js: "[name].js", css: "[name].css" },
        autoExternal: false,
        minify: true,
      },
    },
  ],
  plugins: [
    pluginModuleFederation({
      name: "tracedecay_web",
      filename: "remoteEntry.js",
      exposes: { "./ui": "./src/client.tsx" },
      dts: false,
      shared: producerShares(featureClientShareKeys),
    }),
  ],
});
