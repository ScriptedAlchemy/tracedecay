import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import * as Effect from 'effect/Effect';
import { sharedRegions } from '../../../dashboard/src/workspaces/agents/squad/village/worldPlan.ts';
import { dashboardProjectMethods } from '../src/core/dashboardProjectData.mjs';
import { openDashboardProjects } from '../src/core/dashboardProjects.ts';

test('a standalone listener gives every tab one map, whichever checkout it opens first', async t => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'td-standalone-land-')));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const roots = ['one', 'two', 'three'].map(name => join(temp, name));
  for (const root of roots) {
    await mkdir(root);
    const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', ...args],
      { cwd: root, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
    git('init', '-q', '-b', 'main');
    await writeFile(join(root, 'a.txt'), root);
    git('add', '.');
    git('commit', '-qm', 'start');
  }
  const registry = join(temp, 'projects.json');
  await writeFile(registry, JSON.stringify(roots.slice(1).map(root => ({ root, state: 'active' }))));
  const projects = await Effect.runPromise(openDashboardProjects(roots[0], registry));
  const invalid = () => Object.assign(new Error('invalid'), { reason: 'invalid-input' });
  // Only the census is supplied here. Checkout identity and grants are the real ones.
  const files = new Map(roots.map((root, i) => [root, [4, 900, 60][i]]));
  const listener = () => dashboardProjectMethods(projects, (root, use) => use({ survey: () => Effect.succeed({ count: files.get(root) }) }),
    operation => input => Effect.runPromise(operation(input)), invalid);
  const rows = (await listener().projects({})).map(({ projectId, checkoutId }) => ({ projectId, checkoutId }));
  assert.equal(rows.length, 3);
  const read = async order => {
    const { land } = listener();
    const claims = new Map();
    for (const row of order) {
      const { gate, land: estate, settled, ...address } = await land(row);
      assert.deepEqual(address, row);
      claims.set(row.checkoutId, { gate, land: estate, settled });
    }
    return claims;
  };
  const first = await read(rows), second = await read([...rows].reverse());
  for (const [id, claim] of first) assert.deepEqual(second.get(id), claim);
  assert.equal(sharedRegions(first).land.size, 3);
  const { land } = listener();
  await assert.rejects(land({ ...rows[0], checkoutId: 'f'.repeat(64) }), error => error.reason === 'denied');
  await assert.rejects(land({ ...rows[0], more: 'yes' }), error => error.reason === 'invalid-input');
});
