import { defineConfig } from '@rsbuild/core';
import { pluginPreparedDashboardAssets } from './prepare-assets.ts';

export default defineConfig({
  plugins: [pluginPreparedDashboardAssets()],
  source: { entry: { index: './src/standalone.js' } },
  html: { template: './src/standalone.html' },
  output: {
    distPath: { root: process.env['TRACEDECAY_DASHBOARD_DIST_PATH'] ?? 'app-dist', js: '' },
    filename: { js: 'standalone.js' },
    cleanDistPath: true,
    manifest: { filename: 'asset-manifest.json', prefix: false, filter: () => true },
    assetPrefix: '/',
  },
});
