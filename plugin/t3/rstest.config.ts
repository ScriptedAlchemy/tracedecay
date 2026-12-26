import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { defineConfig } from '@rstest/core';

export default defineConfig({
  output: {
    externals: [({ context, request }, callback) => {
      if (request?.startsWith('@t3tools/') || request?.startsWith('effect/')) {
        return callback(null, 'module ' + import.meta.resolve(request));
      }
      if (context && request?.startsWith('../')) {
        return callback(null, 'module ' + pathToFileURL(resolve(context, request)).href);
      }
      callback();
    }],
  },
  // Rstest stops a test after 5 seconds by default. Tests that start processes take longer on a busy CI machine.
  testTimeout: 120_000,
  hookTimeout: 120_000,
  include: ['test/*.test.ts'],
  reporters: ['default', {
    onTestRunEnd({ summary: { tests } }) {
      if (process.env.CI && (tests.total === 0 || tests.skipped || tests.todo)) {
        throw new Error('CI must run every plugin test.');
      }
    },
  }],
});
