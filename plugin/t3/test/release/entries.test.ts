import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import { traceDecayRelease } from '../../src/release.ts';

// T3 lists every panel, page, settings page and placed screen by its title. Each of them would be another name for the world.
test('Bramblewick is the only entry that a user can open the world by', () => {
  const release = traceDecayRelease('node', 'web');
  assert.ok('screens' in release && release.screens);
  const named = release.contributions?.filter(entry => 'title' in entry) ?? [];
  assert.deepEqual(named, [], 'no panel, page or settings page');
  const views = release.screens.filter(screen => screen.view);
  assert.deepEqual(views.map(({ localId, title, placements }) => ({ localId, title, placements })),
    [{ localId: 'bramblewick', title: 'Bramblewick', placements: ['sidebar'] }]);
  const names = release.screens.map(screen => screen.title);
  assert.equal(new Set(names).size, names.length);
});
