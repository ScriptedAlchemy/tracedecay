import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Bazel exposes declared source inputs as symlinks within the test runfiles.
  resolve: { preserveSymlinks: true },
  test: {
    // Tests that build whole streets take several seconds on a busy machine.
    testTimeout: 30_000,
    // Emit Bazel's report with the tests instead of queueing a second remote
    // action to synthesize one from the console log.
    ...(process.env.XML_OUTPUT_FILE
      ? {
          reporters: ['default', 'junit'] as const,
          outputFile: { junit: process.env.XML_OUTPUT_FILE },
        }
      : {}),
    projects: [
      {
        extends: true,
        test: {
          name: 'node',
          environment: 'node',
          include: ['src/**/*.test.ts'],
          exclude: ['**/node_modules/**', '**/*.dom.test.{ts,tsx}'],
        },
      },
      {
        extends: true,
        test: {
          name: 'dom',
          environment: 'jsdom',
          include: ['src/**/*.dom.test.{ts,tsx}'],
          // Keep the setup entry inside Bazel runfiles before Vite resolves it.
          setupFiles: [resolve('vitest.setup.dom.ts')],
        },
      },
    ],
  },
});
