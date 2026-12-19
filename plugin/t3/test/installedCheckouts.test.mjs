import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import * as Effect from 'effect/Effect';
import { engineResourceDirectory } from './engineResources.mjs';
import { installedHostCode, symbol } from './hostCodeFixture.mjs';
import { installedTest } from './installedRestart.mjs';

const test = installedTest(import.meta.filename);
const store = process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE;

test('installed queries isolate three physical checkouts through eviction, offline edits and restart', {
  skip: (!store || !process.env.T3_ROOT) && 'Requires an installed TraceDecay distribution and T3_ROOT.',
  phases: 2, timeout: 90_000,
}, async (t, { root, phase, previous }) => {
  const { host, workspaceRoot, scratch, git, scope, query, createThread, head, workerRunning } =
    await installedHostCode(t, { root, phase });
  const measure = process.env.TD_PARITY_BENCH === '1';
  const samples = previous?.samples ?? [];
  let direct;
  if (phase && measure) {
    const directory = engineResourceDirectory();
    const engine = join(directory, 'engine.mjs');
    const archive = join(directory, 'engine.node.gz');
    const resource = id => host.resources.find(row => row.localId === id);
    const hash = bytes => createHash('sha256').update(bytes).digest('hex');
    assert.equal(hash(await readFile(engine)), resource('engine').sha256);
    const compressed = await readFile(archive);
    assert.equal(hash(compressed), resource('addon').sha256);
    const { createReader } = await import(pathToFileURL(engine));
    const addon = join(scratch, 'engine.node');
    await writeFile(addon, gunzipSync(compressed, { maxOutputLength: resource('addon').gzip.size }),
      { flag: 'wx', mode: 0o400 });
    direct = createReader({ projectId: scope.projectId, workspaceRoot }, addon);
    t.after(() => direct.close());
    await direct.ready;
  }
  const read = (label, owner, input, savedAt) => Effect.gen(function* () {
    const start = performance.now();
    const value = yield* query(input, { scope: owner });
    const completed = performance.now();
    if (measure) samples.push({ label, threadId: owner.threadId, operation: input.operation,
      ms: completed - start, generation: value.index.generation, state: value.index.state,
      filesIndexed: value.coverage.filesIndexed,
      ...(savedAt === undefined ? {} : { saveToResponseMs: completed - savedAt }) });
    return value;
  });
  const outline = (label, owner, savedAt) =>
    read(label, owner, { operation: 'symbols', filePath: symbol.filePath }, savedAt);
  const freshness = (label, owner, savedAt) => read(label, owner, { operation: 'freshness' }, savedAt);
  const write = (directory, name) => writeFile(join(directory, symbol.filePath), 'export function ' + name + '() {}\n');
  const save = (directory, name) => Effect.promise(async () => {
    await write(directory, name);
    return performance.now();
  });
  const check = (value, directory, names) => Effect.gen(function* () {
    assert.equal(value.checkoutPath, directory);
    assert.equal(value.index.headCommit, head);
    assert.deepEqual(value.nodes.map(node => node.name), names);
    const bytes = yield* Effect.promise(() => readFile(join(directory, symbol.filePath)));
    const digest = createHash('sha256').update(bytes).digest('hex');
    assert.deepEqual(value.sourceDigests.find(row => row.path === symbol.filePath),
      { path: symbol.filePath, digest, verified: true });
    return digest;
  });
  async function checkout(name) {
    const directory = join(scratch, name);
    const owner = { ...scope, threadId: name };
    if (phase) return { directory, owner };
    git(workspaceRoot, 'worktree', 'add', '--quiet', '-b', name, directory);
    await write(directory, name);
    await host.run(createThread(owner, { worktreePath: directory, branch: name }), host.infrastructure);
    return { directory, owner };
  }
  const left = await checkout('left');
  const right = await checkout('right');
  if (phase === 0) {
    const published = await host.run(Effect.gen(function* () {
      const main = yield* outline('cold', scope);
      const original = yield* check(main, workspaceRoot, ['greet', 'separate']);
      const leftDigest = yield* check(yield* outline('cold', left.owner), left.directory, ['left']);
      assert.equal((yield* outline('retained', scope)).index.generation, main.index.generation);
      const rightDigest = yield* check(yield* outline('cold', right.owner), right.directory, ['right']);
      assert.equal(new Set([original, leftDigest, rightDigest]).size, 3);
      assert.equal((yield* freshness('evicted-freshness', left.owner)).index.state, 'unindexed');
      const leftSaved = yield* save(left.directory, 'west');
      const rebuilt = yield* outline('evicted-post-edit', left.owner, leftSaved);
      assert.notEqual(yield* check(rebuilt, left.directory, ['west']), leftDigest);
      const rightSaved = yield* save(right.directory, 'north');
      const stale = yield* freshness('retained-post-edit-freshness', right.owner, rightSaved);
      assert.equal(stale.index.state, 'stale');
      assert.deepEqual(stale.index.changedPaths, [symbol.filePath]);
      const refreshed = yield* outline('retained-post-edit', right.owner, rightSaved);
      assert.ok(refreshed.index.generation > stale.index.generation);
      assert.notEqual(yield* check(refreshed, right.directory, ['north']), rightDigest);
      assert.equal(yield* check(yield* outline('return-to-main', scope), workspaceRoot, ['greet', 'separate']), original);
      return { original, worker: yield* workerRunning };
    }));
    return { head, original: published.original, generation: published.worker.generation, samples };
  }
  assert.equal(head, previous.head);
  await write(workspaceRoot, 'afterRestart');
  await host.run(Effect.gen(function* () {
    assert.notEqual(yield* check(yield* outline('restart', scope), workspaceRoot, ['afterRestart']), previous.original);
    assert.notEqual((yield* workerRunning).generation, previous.generation);
    yield* check(yield* outline('restart-checkout', left.owner), left.directory, ['west']);
    yield* check(yield* outline('restart-checkout', right.owner), right.directory, ['north']);
    if (measure) {
      for (let trial = 0; trial < 5; trial++) {
        for (const [directory, owner, names] of [[workspaceRoot, scope, ['afterRestart']],
          [left.directory, left.owner, ['west']], [right.directory, right.owner, ['north']]]) {
          const rotate = Effect.gen(function* () {
            assert.equal((yield* freshness('rotation-freshness', owner)).index.state, 'unindexed');
            return yield* outline('rotation', owner);
          });
          if (!direct) {
            yield* check(yield* rotate, directory, names);
            continue;
          }
          const path = directory === workspaceRoot ? null : directory;
          const baseline = Effect.promise(async () => {
            const state = await direct.query(path, { projectCode: { operation: 'freshness' } });
            assert.equal(state.index.state, 'unindexed');
            const start = performance.now();
            const value = await direct.query(path, { projectCode: { operation: 'symbols', filePath: symbol.filePath } });
            samples.push({ label: 'direct-rotation', threadId: owner.threadId, operation: value.operation,
              ms: performance.now() - start, generation: value.index.generation, state: value.index.state,
              filesIndexed: value.coverage.filesIndexed });
            return value;
          });
          const directFirst = trial % 2 === 1;
          const local = directFirst ? (yield* baseline) : undefined;
          const hosted = yield* rotate;
          const reader = local ?? (yield* baseline);
          assert.deepEqual(reader.coverage, hosted.coverage);
          assert.equal(yield* check(reader, directory, names), yield* check(hosted, directory, names));
        }
      }
    }
  }));
  if (measure) t.diagnostic('checkout timings ' + JSON.stringify({ head, samples }));
});
