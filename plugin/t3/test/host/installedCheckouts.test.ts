import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { ProjectCodeQuery, ProjectCodeQueryResult } from '../../src/core/projectCode.ts';
import { installedHostCode, symbol } from '../hostCodeFixture.mjs';
import { installedTest } from '../installedRestart.mjs';

const test = installedTest(import.meta.filename);
function decodeResult(value: unknown): typeof ProjectCodeQueryResult.Type {
  assert.ok(Schema.is(ProjectCodeQueryResult)(value));
  return value;
}
type Scope = { environmentId: string; projectId: string; threadId: string };
const Observation = Schema.Struct({
  head: Schema.String, original: Schema.String, generation: Schema.String,
});
const store = process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE;

test('installed queries isolate three physical checkouts through eviction, offline edits and restart', {
  skip: (!store || !process.env.T3_ROOT) && 'Requires an installed TraceDecay distribution and T3_ROOT.',
  phases: 2, timeout: 90_000,
}, async (t, { root, phase, previous }) => {
  const { host, workspaceRoot, scratch, git, scope, query, createThread, head, workerRunning } =
    await installedHostCode(t, { root, phase });
  const observed = previous == null ? undefined : Schema.decodeUnknownSync(Observation)(previous);
  const read = (owner: Scope, input: typeof ProjectCodeQuery.Type) =>
    query(input, { scope: owner }).pipe(Effect.map(decodeResult));
  const outline = (owner: Scope) => read(owner, { operation: 'symbols', filePath: symbol.filePath });
  const freshness = (owner: Scope) => read(owner, { operation: 'freshness' });
  const write = (directory: string, name: string) => writeFile(join(directory, symbol.filePath), 'export function ' + name + '() {}\n');
  const save = (directory: string, name: string) => Effect.promise(() => write(directory, name));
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
      const main = yield* outline(scope);
      const original = yield* check(main, workspaceRoot, ['greet', 'separate']);
      const leftDigest = yield* check(yield* outline(left.owner), left.directory, ['left']);
      assert.equal((yield* outline(scope)).index.generation, main.index.generation);
      const rightDigest = yield* check(yield* outline(right.owner), right.directory, ['right']);
      assert.equal(new Set([original, leftDigest, rightDigest]).size, 3);
      assert.equal((yield* freshness(left.owner)).index.state, 'unindexed');
      yield* save(left.directory, 'west');
      const rebuilt = yield* outline(left.owner);
      assert.notEqual(yield* check(rebuilt, left.directory, ['west']), leftDigest);
      yield* save(right.directory, 'north');
      const stale = yield* freshness(right.owner);
      assert.equal(stale.index.state, 'stale');
      assert.deepEqual(stale.index.changedPaths, [symbol.filePath]);
      const refreshed = yield* outline(right.owner);
      assert.ok(refreshed.index.generation > stale.index.generation);
      assert.notEqual(yield* check(refreshed, right.directory, ['north']), rightDigest);
      assert.equal(yield* check(yield* outline(scope), workspaceRoot, ['greet', 'separate']), original);
      return { original, worker: yield* workerRunning };
    }));
    return { head, original: published.original, generation: published.worker.generation };
  }
  assert.ok(observed);
  assert.equal(head, observed.head);
  await write(workspaceRoot, 'afterRestart');
  await host.run(Effect.gen(function* () {
    assert.notEqual(yield* check(yield* outline(scope), workspaceRoot, ['afterRestart']), observed.original);
    assert.notEqual((yield* workerRunning).generation, observed.generation);
    yield* check(yield* outline(left.owner), left.directory, ['west']);
    yield* check(yield* outline(right.owner), right.directory, ['north']);
  }));
});
