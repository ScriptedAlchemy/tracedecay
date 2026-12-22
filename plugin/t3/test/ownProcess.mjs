import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { promisify } from 'node:util';

/**
 * Registers a case that runs in its own Node process, because T3 admits one
 * plugin host per process and pins its container to one artifact URL. Cases
 * of one file share the caller's build and installation, so they can run
 * side by side. The time limit applies to the case itself.
 */
export function ownProcessTest(file, name, { skip, timeout }, run) {
  const chosen = process.env.TD_TEST_CASE;
  if (chosen) {
    if (chosen === name) test(name, { timeout }, run);
    return;
  }
  test(name, { skip }, async t => {
    const { NODE_TEST_CONTEXT: _runner, ...env } = process.env;
    const { stdout } = await promisify(execFile)(process.execPath, ['--test', '--test-reporter=tap', file],
      { env: { ...env, TD_TEST_CASE: name }, signal: t.signal, maxBuffer: 1 << 28 })
      .catch(error => assert.fail(`${error.stdout}\n${error.stderr}`));
    assert.match(stdout, /^# pass 1$/m);
    t.diagnostic(stdout);
  });
}
