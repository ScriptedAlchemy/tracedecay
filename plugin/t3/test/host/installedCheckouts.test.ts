import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { ProjectCodeQuery, ProjectCodeQueryResult } from '../../src/core/projectCode.ts';
import { engineResourceDirectory } from '../engineResources.mjs';
import { installedHostCode, symbol } from '../hostCodeFixture.mjs';
import { installedTest } from '../installedRestart.mjs';

const test = installedTest(import.meta.filename);
function decodeResult(value: unknown): typeof ProjectCodeQueryResult.Type {
  assert.ok(Schema.is(ProjectCodeQueryResult)(value));
  return value;
}
type Scope = { environmentId: string; projectId: string; threadId: string };
const Sample = Schema.Struct({
  label: Schema.String, threadId: Schema.String, operation: Schema.String,
  ms: Schema.Number, generation: Schema.Number, state: Schema.String, filesIndexed: Schema.Number,
  saveToResponseMs: Schema.optionalKey(Schema.Number),
});
const Observation = Schema.Struct({
  head: Schema.String, original: Schema.String, generation: Schema.String, samples: Schema.Array(Sample),
});
const Resource = Schema.Struct({
  localId: Schema.String, sha256: Schema.String, gzip: Schema.optionalKey(Schema.Struct({ size: Schema.Number })),
});
type Reader = {
  close(): void;
  ready: Promise<unknown>;
  query(path: string | null, input: { projectCode: typeof ProjectCodeQuery.Type }): Promise<unknown>;
};
type CreateReader = (project: { projectId: string; workspaceRoot: string }, addon: string) => Reader;

const store = process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE;

test('installed queries isolate three physical checkouts through eviction, offline edits and restart', {
  skip: (!store || !process.env.T3_ROOT) && 'Requires an installed TraceDecay distribution and T3_ROOT.',
  phases: 2, timeout: 90_000,
}, async (t, { root, phase, previous }) => {
  const { host, workspaceRoot, scratch, git, scope, query, createThread, head, workerRunning } =
    await installedHostCode(t, { root, phase });
  const measure = process.env.TD_PARITY_BENCH === '1';
  const observed = previous == null ? undefined : Schema.decodeUnknownSync(Observation)(previous);
  const samples = [...(observed?.samples ?? [])];
  let direct: Reader | undefined;
  if (phase && measure) {
    const directory = engineResourceDirectory();
    assert.ok(directory);
    const engine = join(directory, 'engine.mjs');
    const archive = join(directory, 'engine.node.gz');
    const resources = Schema.decodeUnknownSync(Schema.Array(Resource))(host.resources);
    const resource = (id: string) => {
      const found = resources.find(row => row.localId === id);
      assert.ok(found, `Missing installed resource ${id}`);
      return found;
    };
    const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
    assert.equal(hash(await readFile(engine)), resource('engine').sha256);
    const compressed = await readFile(archive);
    assert.equal(hash(compressed), resource('addon').sha256);
    const module: unknown = await import(pathToFileURL(engine).href);
    assert.ok(module && typeof module === 'object' && 'createReader' in module && typeof module.createReader === 'function');
    const createReader = module.createReader as CreateReader;
    const addon = join(scratch, 'engine.node');
    const { gzip } = resource('addon');
    assert.ok(gzip);
    await writeFile(addon, gunzipSync(compressed, { maxOutputLength: gzip.size }),
      { flag: 'wx', mode: 0o400 });
    const reader = createReader({ projectId: scope.projectId, workspaceRoot }, addon);
    t.onTestFinished(() => reader.close());
    await reader.ready;
    direct = reader;
  }
  const read = (label: string, owner: Scope, input: typeof ProjectCodeQuery.Type, savedAt?: number) => Effect.gen(function* () {
    const start = performance.now();
    const value = decodeResult(yield* query(input, { scope: owner }));
    const completed = performance.now();
    if (measure) samples.push({ label, threadId: owner.threadId, operation: input.operation,
      ms: completed - start, generation: value.index.generation, state: value.index.state,
      filesIndexed: value.coverage.filesIndexed,
      ...(savedAt === undefined ? {} : { saveToResponseMs: completed - savedAt }) });
    return value;
  });
  const outline = (label: string, owner: Scope, savedAt?: number) =>
    read(label, owner, { operation: 'symbols', filePath: symbol.filePath }, savedAt);
  const freshness = (label: string, owner: Scope, savedAt?: number) => read(label, owner, { operation: 'freshness' }, savedAt);
  const write = (directory: string, name: string) => writeFile(join(directory, symbol.filePath), 'export function ' + name + '() {}\n');
  const save = (directory: string, name: string) => Effect.promise(async () => {
    await write(directory, name);
    return performance.now();
  });
  const check = (value: typeof ProjectCodeQueryResult.Type, directory: string, names: readonly string[]) => Effect.gen(function* () {
    assert.equal(value.checkoutPath, directory);
    assert.equal(value.index.headCommit, head);
    assert.deepEqual(value.nodes.map(node => node.name), names);
    const bytes = yield* Effect.promise(() => readFile(join(directory, symbol.filePath)));
    const digest = createHash('sha256').update(bytes).digest('hex');
    assert.deepEqual(value.sourceDigests.find(row => row.path === symbol.filePath),
      { path: symbol.filePath, digest, verified: true });
    return digest;
  });
  async function checkout(name: string) {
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
  assert.ok(observed);
  assert.equal(head, observed.head);
  await write(workspaceRoot, 'afterRestart');
  await host.run(Effect.gen(function* () {
    assert.notEqual(yield* check(yield* outline('restart', scope), workspaceRoot, ['afterRestart']), observed.original);
    assert.notEqual((yield* workerRunning).generation, observed.generation);
    yield* check(yield* outline('restart-checkout', left.owner), left.directory, ['west']);
    yield* check(yield* outline('restart-checkout', right.owner), right.directory, ['north']);
    if (measure) {
      for (let trial = 0; trial < 5; trial++) {
        for (const [directory, owner, names] of [[workspaceRoot, scope, ['afterRestart']],
          [left.directory, left.owner, ['west']], [right.directory, right.owner, ['north']]] as const) {
          const rotate = Effect.gen(function* () {
            assert.equal((yield* freshness('rotation-freshness', owner)).index.state, 'unindexed');
            return yield* outline('rotation', owner);
          });
          const native = direct;
          if (!native) {
            yield* check(yield* rotate, directory, names);
            continue;
          }
          const path = directory === workspaceRoot ? null : directory;
          const baseline = Effect.promise(async () => {
            const state = decodeResult(await native.query(path, { projectCode: { operation: 'freshness' } }));
            assert.equal(state.index.state, 'unindexed');
            const start = performance.now();
            const value = decodeResult(await native.query(path, { projectCode: { operation: 'symbols', filePath: symbol.filePath } }));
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
  if (measure) console.log('checkout timings ' + JSON.stringify({ head, samples }));
});
