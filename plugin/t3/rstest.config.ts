import { defineConfig } from '@rstest/core';

export default defineConfig({
  include: ['test/*.test.ts'],
  reporters: ['default', {
    onTestRunEnd({ summary: { tests } }) {
      if (process.env.CI && (tests.total === 0 || tests.skipped || tests.todo)) {
        throw new Error('CI must run every plugin test.');
      }
    },
  }],
});
