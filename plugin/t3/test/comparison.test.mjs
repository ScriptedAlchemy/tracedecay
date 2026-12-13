import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import * as Effect from 'effect/Effect';
import { createReader } from '../engine.mjs';
import { hostCode, symbol } from './hostCodeFixture.mjs';

const addon = resolve(import.meta.dirname, '../../../bazel-bin/crates/tracedecay-engine-node/tracedecay_engine_node.node');

test('selected host and direct reader agree on changed declarations, callers and reaching tests across a saved edit',
  { skip: !process.env.T3_ROOT && 'Set T3_ROOT to run the T3 host fixture.', timeout: 120000 }, async t => {
    const { projectId, host, workspaceRoot, head, edit, query, workerRunning } = await hostCode(t);
    const reader = createReader({ projectId, workspaceRoot }, addon);
    t.after(() => reader.close());
    const path = symbol.filePath;
    const affected = { operation: 'affected', filePath: path, lineRanges: [{ start: 2, end: 2 }] };
    const direct = input => Effect.promise(() => reader.query(null, input));

    await host.run(Effect.gen(function* () {
      const compare = Effect.fn('compareProjectQueries')(function* (projectCode) {
        const result = yield* query(projectCode);
        const local = yield* direct({ projectCode });
        for (const answer of [result, local]) {
          assert.equal(answer.operation, projectCode.operation);
          assert.equal(answer.checkoutPath, workspaceRoot);
          assert.equal(answer.index.indexedCommit, head);
          assert.equal(answer.index.headCommit, head);
        }
        assert.equal(result.index.generation, local.index.generation);
        assert.deepEqual(result.index.changedPaths, local.index.changedPaths);
        assert.deepEqual(result.coverage, local.coverage);
        assert.deepEqual(result.sourceDigests, local.sourceDigests);
        assert.deepEqual(result.nodes, local.nodes);
        assert.deepEqual(result.edges, local.edges);
        assert.deepEqual(result.symbolGroups, local.symbolGroups);
        return result;
      });
      const probe = Effect.gen(function* () {
        const result = yield* compare(affected);
        const impact = yield* direct({ path, symbol: symbol.name });
        assert.equal(impact.state, 'ready');
        assert.equal(impact.head, head);
        assert.equal(impact.selection, 'symbol');
        assert.equal(impact.reused, true);
        const bytes = yield* Effect.promise(() => readFile(join(workspaceRoot, path)));
        const digest = createHash('sha256').update(bytes).digest('hex');
        assert.equal(impact.digest, digest);
        assert.deepEqual(result.sourceDigests.find(row => row.path === path), { path, digest, verified: true });
        assert.equal(result.coverage.state, 'partial');
        const entry = id => {
          const { name, path, startLine: line } = result.nodes.find(node => node.id === id);
          return { name, path, line };
        };
        assert.equal(result.symbolGroups.length, 1);
        const [group] = result.symbolGroups;
        assert.deepEqual(entry(group.symbol), { path, name: 'greet', line: 1 });
        assert.deepEqual(group.callers.map(entry), [{ path: 'src/use.ts', name: 'caller', line: 2 }]);
        assert.deepEqual(group.tests.map(entry), [{ path: 'src/reach.test.ts', name: 'reaches', line: 2 }]);
        assert.deepEqual(impact.callers, group.callers.map(entry));
        assert.deepEqual(impact.tests, group.tests.map(entry));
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
