import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

// The installed node server gets a private URL per start. Federation pins the
// container to that URL for the lifetime of the process. Keep the profile and
// database across restarts, but never reuse that process or its module cache.
export const installedTest = filename => (name, { phases = 1, timeout, priorStore, ...options }, run) => {
  const child = JSON.parse(process.env.TD_INSTALLED_PHASE ?? 'null');
  const installed = !!process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE;
  test(name, { ...options, timeout: child ? timeout : phases * timeout }, async t => {
    if (child) {
      assert.equal(name, child.name);
      const file = join(child.root, 'observations.json');
      const previous = child.phase ? JSON.parse(await readFile(file, 'utf8')) : undefined;
      const result = await run(t, { ...child, previous });
      await writeFile(file, JSON.stringify(result ?? null));
      return;
    }
    if (priorStore) {
      assert.ok(installed && process.env.TD_PREVIOUS_SHA256, 'A downgrade needs both pinned distributions.');
    }
    const root = await mkdtemp(join(tmpdir(), 'installed-host-'));
    // Windows can hold a closed process's files for a moment.
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10 }));
    let previous;
    for (let phase = 0; phase < phases; phase++) {
      if (!installed) {
        previous = await run(t, { root, phase, previous });
        continue;
      }
      const { NODE_TEST_CONTEXT: _runner, ...env } = process.env;
      if (phase === 1 && priorStore) {
        env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE = priorStore;
        env.TD_QUALIFY_SHA256 = env.TD_PREVIOUS_SHA256;
      }
      const result = await promisify(execFile)(process.execPath, [
        '--test', '--test-concurrency=1', '--test-reporter=tap', '--test-name-pattern=^' + RegExp.escape(name) + '$',
        filename,
      ], { signal: t.signal, env: { ...env, TD_INSTALLED_PHASE: JSON.stringify({ name, root, phase }) } })
        .catch(error => assert.fail(`${name}, phase ${phase}\n${error.stdout}${error.stderr}`));
      assert.match(result.stdout, /^# pass 1$/m);
      for (const line of result.stdout.split('\n')) {
        if (line.startsWith('# ') && process.env.TD_PARITY_BENCH === '1' && line.includes('timings ')) {
          t.diagnostic(line.slice(2));
        }
      }
    }
  });
};
