import { defineConfig } from '@rsbuild/core';
import { pluginReact } from '@rsbuild/plugin-react';
import { pluginPreparedDashboardAssets } from './prepare-assets.ts';

export default defineConfig({
  plugins: [pluginReact(), pluginPreparedDashboardAssets()],
  source: { entry: { index: './src/standalone.js' } },
  html: { template: './src/standalone.html' },
  tools: {
    rspack(config) {
      config.output!.chunkFilename = 'world-[id].js';
      config.module!.rules!.push({
        test: /\.glb\.gz$/, type: 'asset/resource', generator: { filename: '[name].pack' },
      });
    },
  },
  performance: { chunkSplit: { strategy: 'all-in-one' } },
  output: {
    distPath: { root: process.env['TRACEDECAY_DASHBOARD_DIST_PATH'] ?? 'app-dist', js: '' },
    filename: { js: 'standalone.js' },
    cleanDistPath: true,
    manifest: { filename: 'asset-manifest.json', prefix: false, filter: () => true },
    assetPrefix: '/',
  },
});
