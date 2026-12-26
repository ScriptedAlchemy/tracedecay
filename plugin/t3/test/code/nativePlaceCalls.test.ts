import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from '@rstest/core';
import { createReader } from '../../engine.mjs';
import { directoryFor, programSchema } from '../../../../dashboard/src/workspaces/agents/squad/village/program.ts';

const digest = (text: string | Uint8Array) => createHash('sha256').update(text).digest('hex');

// Exercise real reader capture and revalidation with an adapter for native
// facts. No native binary or code execution in the sampled checkout is needed.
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
  const code = 'def greet():\n    return 1\n\ndef run():\n    return greet()\n';
  await writeFile(join(root, path), code);
  git('add', path);
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
  const adapter = join(base, 'facts.cjs');
  await writeFile(adapter, `
    exports.catalog = () => ({ revision: 'fixture', languages: [
      { name: 'typescript', extensions: ['ts'] }, { name: 'python', extensions: ['py'] },
    ] });
    exports.CodeEngine = class {
      async index() { return { coverage: { filesIndexed: 1, notRead: [] } }; }
      async facts() { return exports.sample; }
      async syntax() { return { state: 'timed-out', names: [], nodes: new Uint32Array() }; }
      declarationNames() { throw Error('not a native code query'); }
      selectProjectCodeV1() { throw Error('not a native code query'); }
      indexRetained() { throw Error('not a retained sample'); }
      cancel() {}
      close() {}
    };
  `);
  const symbol = (name: string, startLine: number, endLine: number) => ({
    id: name, path, name, kind: 'function', qualifiedName: path + '::' + name,
    startByte: code.indexOf('def ' + name), endByte: code.indexOf('\n', code.indexOf('return', code.indexOf('def ' + name))),
    startLine, endLine,
  });
  const startByte = code.lastIndexOf('greet');
  const call = { source: 'run', target: 'greet', kind: 'calls', authority: 'name_resolved',
    startByte, endByte: startByte + 5 };
  createRequire(import.meta.url)(adapter).sample = {
    files: [{ path, language: 'python', digest: 'sha256:' + digest(code) }],
    symbols: [symbol('greet', 1, 2), symbol('run', 4, 5)],
    relations: [call, call, { ...call, kind: 'references' }, { ...call, target: 'other' },
      { ...call, authority: 'heuristic_candidate' }, { ...call, authority: 'dynamic_observed' },
      { ...call, authority: 'unknown' }, { ...call, source: 'greet' }, { ...call, startByte: -1 },
      { ...call, endByte: code.length + 1 }],
    unresolved: [], imports: [],
  };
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
  assert.deepEqual(file.nativeCalls, [{ source: 'run', target: 'greet', authority: 'name_resolved', line: 5 }]);
  await writeFile(join(root, path), code.replace('return greet()', 'return 2'));
  assert.equal((await reader.query(null, { worldPlaces })).state, 'stale');
});
