import { resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { defineConfig } from '@rstest/core';

const fixtures = resolve(import.meta.dirname, 'test') + sep;

export default defineConfig({
  // The host and installed journeys set their own deadlines.
  testTimeout: 0,
  hookTimeout: 0,
  restoreMocks: true,
  // Load production and host modules once through Node so Effect services and SDK classes keep their identity.
  output: {
    externals: [({ context, request }, callback) => {
      if (request?.startsWith('@t3tools/') || request?.startsWith('effect/')) {
        return callback(null, 'module ' + import.meta.resolve(request));
      }
      if (!context || !request?.startsWith('.')) return callback();
      const path = resolve(context, request);
      if (!path.startsWith(fixtures) || /\/(fixtureHost|evidenceHost|openPanel|portableParityRuntime)\.mjs$/.test(request)) {
        return callback(null, 'module ' + pathToFileURL(path).href);
      }
      callback();
    }],
  },
  include: ['test/*/*.test.ts'],
  reporters: ['default', {
    onTestRunEnd({ summary: { tests } }) {
      // A failed test already fails the run. A second error here would bury its message.
      if (process.env.TD_TEST_CASE && !tests.failed && (tests.total !== 1 || tests.passed !== 1)) {
        throw new Error('Expected one passing test in the isolated host process.');
      }
      if (process.env.CI && (tests.total === 0 || tests.skipped || tests.todo)) {
        throw new Error('CI must run every plugin test.');
      }
    },
  }],
});
