import { defineConfig } from '@rsbuild/core';
import { pluginReact } from '@rsbuild/plugin-react';

// Fixtures for the React story audit use their own output directory.
export default defineConfig({
  plugins: [pluginReact()],
  // Resolve fonts and instrument finishes relative to the emitted CSS file.
  tools: {
    cssExtract: { loaderOptions: { publicPath: 'auto' } },
    // The package server reserves .gz for negotiated HTTP representations.
    // Bramblewick decodes these packed models itself after checking the bytes.
    rspack: {
      module: {
        rules: [{
          test: /\.glb\.gz$/,
          type: 'asset/resource',
          generator: { filename: 'static/assets/[name].[contenthash:10].bin' },
        }],
      },
    },
  },
  source: {
    entry: { index: './src/app/main.tsx' },
  },
  html: {
    title: 'TraceDecay',
    // axe: html-has-lang. The root element must declare its language, which
    // requires an explicit template; rsbuild's default omits `lang`.
    template: './src/app/index.html',
  },
  output: {
    distPath: { root: process.env['TRACEDECAY_DASHBOARD_DIST_PATH'] ?? '.axe-audit/bundle' },
    cleanDistPath: true,
    assetPrefix: '/',
  },
});
