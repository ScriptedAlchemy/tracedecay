import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from '@rstest/core';
import { createReader } from '../../engine.mjs';
import { nativeAddon } from '../engineResources.mjs';
import { directoryFor, programSchema } from '../../../../dashboard/src/workspaces/agents/squad/village/program.ts';

const digest = (text: string | Uint8Array) => createHash('sha256').update(text).digest('hex');

// The engine stands behind an adapter that refuses the syntax of every file.
test('native rooms keep only same-file static call evidence and reject a changed source', async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'td-call-rooms-')));
  t.onTestFinished(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'checkout');
  await mkdir(root);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd: root, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
  git('init', '-q', '-b', 'main');
  const path = 'routes.py';
  const code = 'def greet():\n    return 1\n\ndef run():\n    return greet() + greet()\n';
  await writeFile(join(root, path), code);
  git('add', path);
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
  const adapter = join(base, 'refused.cjs');
  await writeFile(adapter, `
    const engine = require(${JSON.stringify(nativeAddon)});
    exports.catalog = engine.catalog;
    exports.WordIndex = engine.WordIndex;
    exports.CodeEngine = class extends engine.CodeEngine {
      async syntax() { return { state: 'timed-out', names: [], nodes: new Uint32Array() }; }
    };
  `);
  const reader = createReader({ projectId: 'test-native', workspaceRoot: root }, adapter);
  t.onTestFinished(() => reader.close());
  const environmentId = 'native-room-fixture';
  const { checkoutId, head } = await reader.query(null, { survey: { directory: '', offset: 0, branches: false, environmentId } });
  const worldPlaces = { environmentId, checkoutId, head, path, digest: digest(code) };
  const page = await reader.query(null, { worldPlaces });
  assert.equal(page.state, 'page');
  const bytes = Buffer.from(page.data, 'base64');
  assert.equal(digest(bytes), page.generation);
  const file = directoryFor(programSchema.parse(JSON.parse(bytes.toString()))).files.get(path);
  assert.ok(file);
  assert.equal(file.status, 'partial');
  // A syntax read the engine refuses keeps the signs and links, and says why.
  assert.deepEqual(file.definitions.map(d => d.blocks), [[], []]);
  assert.match(file.limitations.join(' '), /could not be analyzed in time/);
  const [greet, run] = file.definitions.map(({ id }) => id);
  assert.deepEqual(file.nativeCalls, [{ source: run, target: greet, authority: 'syntax_exact', line: 5 }]);
  await writeFile(join(root, path), code.replace('return greet()', 'return 2'));
  assert.equal((await reader.query(null, { worldPlaces })).state, 'stale');
});
