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
  include: ['test/*.test.ts'],
  reporters: ['default', {
    onTestRunEnd({ summary: { tests } }) {
      if (process.env.CI && (tests.total === 0 || tests.skipped || tests.todo)) {
        throw new Error('CI must run every plugin test.');
      }
    },
  }],
});
