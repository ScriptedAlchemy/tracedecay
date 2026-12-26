import assert from 'node:assert/strict';
import type { Actor } from '../../../../dashboard/src/workspaces/agents/squad/model.ts';
import { test } from '@rstest/core';
import { activityCursor, cyclicParentage, observationTime, projectThreads } from '../../src/loom/project.ts';
import { threadScene } from '../../src/loom/scene.ts';
import { squadForProject } from '../../src/projection.ts';

test('only canonical worker timestamps reach the time axis, preserving milliseconds', () => {
  for (const ms of [0, 1, 999, 1_782_698_304_567]) {
    assert.equal(observationTime(new Date(ms).toISOString()), ms / 1000);
  }
  for (const value of [null, '', 'yesterday', '2026-02-30T09:00:00.000Z', '2026-01-01', '2026-01-01T00:00:00']) {
    assert.equal(observationTime(value), null);
  }
});

test('pinned observation identity survives reordering and expiry never selects a replacement', () => {
  const before = [{ id: 'a' }, { id: 'b' }];
  const after = [{ id: 'c' }, ...before, { id: 'd' }];
  assert.equal(activityCursor(before, 'b'), 1);
  assert.equal(activityCursor(after, 'b'), 2);
  assert.equal(activityCursor(after.filter(item => item.id !== 'b'), 'b'), -1);
  assert.equal(activityCursor(before, null), 1);
  assert.equal(activityCursor(after, null), 3);
  assert.equal(activityCursor([], null), -1);
});

test('a truncated or empty project never produces a thread, time extent or replay target', () => {
  for (const partial of [false, true]) {
    const squad = squadForProject('scope', [], partial);
    const result = projectThreads({ squad, threads: [] });
    assert.equal(result.projection.extent, null);
    assert.deepEqual(result.weave, []);
    assert.deepEqual(result.stops, []);
    assert.deepEqual(result.projection.relations, []);
    for (const width of [320, 1280]) {
      const model = threadScene(result.projection, width, null, null);
      assert.equal(model.cursor, null);
      assert.deepEqual(model.nodes, []);
      assert.deepEqual(model.lanes, []);
    }
  }
});

test('delegation links reject self-edges and longer cycles without crossing missing parents', () => {
  const graph = new Map<string, Pick<Actor, 'link' | 'parentId'>>([
    ['a', { link: 'linked', parentId: 'b' }],
    ['b', { link: 'linked', parentId: 'c' }],
  ]);
  assert.equal(cyclicParentage('a', graph), false);
  graph.set('c', { link: 'linked', parentId: 'c' });
  assert.equal(cyclicParentage('c', graph), true);
  graph.set('c', { link: 'linked', parentId: 'a' });
  assert.equal(cyclicParentage('a', graph), true);
  graph.set('c', { link: 'missing_parent', parentId: 'a' });
  assert.equal(cyclicParentage('a', graph), false);
});
