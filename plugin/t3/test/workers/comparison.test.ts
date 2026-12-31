import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from '@rstest/core';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { createReader } from '../../engine.ts';
import { Analysis } from '../../src/core/impact.ts';
import { ProjectCodeQueryResult } from '../../src/core/projectCode.ts';
import { hostCode, installedRelease, symbol } from '../hostCodeFixture.mjs';
import { nativeAddon } from '../engineResources.mjs';
import { withHostSearchNote } from '../hostSearchNote.ts';

type Node = { id: string; name: string; path: string; startLine: number; identity?: unknown };
type Source = { path: string };

test.skipIf(!process.env.T3_ROOT)('selected host and direct reader agree on changed declarations, callers and reaching tests across a saved edit',
  { timeout: 120000 }, async t => {
    const store = process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE;
    const release = store ? await installedRelease(store) : undefined;
    const { projectId, host, workspaceRoot, head, edit, query, workerRunning } = await hostCode(t, undefined, false, release);
    assert.ok(edit, 'Expected a writable fixture checkout');
    const reader = createReader({ projectId, workspaceRoot }, nativeAddon);
    t.onTestFinished(() => reader.close());
    const path = symbol.filePath;
    const affected = { operation: 'affected', filePath: path, lineRanges: [{ start: 2, end: 2 }] };
    const direct = (input: object) => Effect.promise(() => reader.query(null, input));
    const isCodeResult = Schema.is(ProjectCodeQueryResult);
    const isImpact = Schema.is(Analysis);

    await host.run(Effect.gen(function* () {
      const compare = Effect.fn('compareProjectQueries')(function* (projectCode) {
        const result = yield* query(projectCode);
        const local = yield* direct({ projectCode });
        assert.ok(isCodeResult(local));
        for (const answer of [result, local]) {
          assert.equal(answer.operation, projectCode.operation);
          assert.equal(answer.checkoutPath, workspaceRoot);
          assert.equal(answer.index.indexedCommit, head);
          assert.equal(answer.index.headCommit, head);
        }
        assert.equal(result.index.generation, local.index.generation);
        assert.deepEqual(result.index.changedPaths, local.index.changedPaths);
        assert.deepEqual(result.coverage, withHostSearchNote(local.coverage));
        assert.deepEqual(result.sourceDigests, local.sourceDigests);
        // T3's result has no field for the logical identity that the engine adds.
        assert.deepEqual(result.nodes, local.nodes.map(({ identity: _identity, ...node }) => node));
        assert.deepEqual(result.edges, local.edges);
        assert.deepEqual(result.symbolGroups, local.symbolGroups);
        return result;
      });
      const probe = Effect.gen(function* () {
        const result = yield* compare(affected);
        const impact = yield* direct({ path, symbol: symbol.name });
        assert.ok(isImpact(impact));
        assert.equal(impact.state, 'ready');
        assert.equal(impact.head, head);
        assert.equal(impact.selection, 'symbol');
        assert.equal(impact.reused, true);
        const bytes = yield* Effect.promise(() => readFile(join(workspaceRoot, path)));
        const digest = createHash('sha256').update(bytes).digest('hex');
        assert.equal(impact.digest, digest);
        assert.deepEqual(result.sourceDigests.find((row: Source) => row.path === path), { path, digest, verified: true });
        assert.equal(result.coverage.state, 'partial');
        const entry = (id: string) => {
          const { name, path, startLine: line } = result.nodes.find((node: Node) => node.id === id);
          return { name, path, line };
        };
        assert.equal(result.symbolGroups.length, 1);
        const [group] = result.symbolGroups;
        assert.deepEqual(entry(group.symbol), { path, name: 'greet', line: 1 });
        assert.deepEqual(group.callers.map(entry), [{ path: 'src/use.ts', name: 'caller', line: 2 }]);
        assert.deepEqual(group.tests.map(entry), [{ path: 'src/reach.test.ts', name: 'reaches', line: 2 }]);
        for (const kind of ['callers', 'tests'] as const) {
          const expected = yield* Effect.promise(() => Promise.all(group[kind].map(async (id: string) => {
            const site = entry(id);
            const bytes = await readFile(join(workspaceRoot, site.path));
            const sha256 = createHash('sha256').update(bytes).digest('hex');
            assert.deepEqual(result.sourceDigests.find((row: Source) => row.path === site.path),
              { path: site.path, digest: sha256, verified: true });
            return { ...site, sha256 };
          })));
          assert.deepEqual(impact[kind], expected);
        }
        return { digest, generation: result.index.generation, native: impact.generation };
      });
      const before = yield* probe;
      assert.equal((yield* workerRunning).workerId, 'project');
      yield* Effect.promise(() => edit('goodbye'));
      const stale = yield* compare({ operation: 'freshness' });
      assert.equal(stale.index.state, 'stale');
      assert.equal(stale.index.generation, before.generation);
      assert.deepEqual(stale.index.changedPaths, [path]);
      const after = yield* probe;
      assert.notEqual(after.digest, before.digest);
      assert.equal(after.generation, before.generation + 1);
      assert.notEqual(after.native, before.native);
    }));
  });
