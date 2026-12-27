import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from '@rstest/core';
import * as Effect from 'effect/Effect';
import { sharedRegions } from '../../../../dashboard/src/workspaces/agents/squad/village/worldPlan.ts';
import { identity } from '../../src/schema.ts';
import { fixtureHost } from '../fixtureHost.mjs';
import type { LandClaim } from '../../../../dashboard/src/workspaces/agents/squad/village/landClaims.ts';

async function checkout(root: string, files: number) {
  await mkdir(join(root, 'src'), { recursive: true });
  await Promise.all(Array.from({ length: files }, (_, i) => writeFile(join(root, 'src', i + '.txt'), 'file ' + i)));
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', ...args],
    { cwd: root, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('commit', '-qm', 'start');
}

test.skipIf(!process.env.T3_ROOT)('two devices settle one map, which survives a restart and admits a project added later',
  { timeout: 90000 }, async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'td-land-')));
    t.onTestFinished(() => rm(root, { recursive: true, force: true }));
    const host = await fixtureHost(t, 'alpha', undefined, join(root, 'host'));
    const sizes = { alpha: 3, beta: 400, gamma: 40 };
    type Project = keyof typeof sizes;
    const roots = { alpha: host.workspaceRoot, beta: join(root, 'beta'), gamma: join(root, 'gamma') };
    for (const id of ['alpha', 'beta', 'gamma'] as const) await checkout(roots[id], sizes[id]);

    let requests = 0;
    const land = (projectId: Project, input: { more?: boolean } = {}, principal: { sessionId: string; scopes: unknown[] } = host.principal) => Effect.gen(function* () {
      const runtime = yield* host.Runtime.FeatureRuntime;
      const result = yield* runtime.invoke({ ...identity, generation: runtime.catalog[0].generation,
        operationId: 'project-land', operationVersion: '1', requestId: 'land-' + ++requests, deadlineMs: 30000,
        scope: { type: 'project', environmentId: host.environmentId, projectId }, input }, principal);
      return result.value as LandClaim;
    });
    const patient = (projectId: Project) => Effect.gen(function* () {
      // An unavailable census still gives the project a permanent gate.
      let entrance: LandClaim | undefined;
      for (let attempt = 0; ; attempt++) {
        const result = yield* Effect.result(land(projectId));
        if (result._tag === 'Success') {
          const claim = result.success;
          entrance ??= claim;
          assert.equal(claim.gate, entrance.gate);
          assert.equal(claim.settled, entrance.settled);
          if (claim.land.length) return claim;
          assert.ok(attempt < 40, `No census for ${projectId}`);
        } else if (attempt === 40) return yield* Effect.fail(result.failure);
        yield* Effect.sleep('250 millis');
      }
    });
    const device = (order: Project[]) => Effect.forEach(order, id => patient(id).pipe(Effect.map(claim => [id, claim] as const)), { concurrency: 'unbounded' });

    await host.run(Effect.gen(function* () {
      yield* host.createProject;
      yield* host.createProjectAt('beta', roots.beta);
    }), host.infrastructure);
    const before = await host.run(Effect.gen(function* () {
      // Both devices open at once, asking in opposite orders.
      const [one, two] = yield* Effect.all([device(['alpha', 'beta']), device(['beta', 'alpha'])], { concurrency: 'unbounded' });
      const claims = Object.fromEntries(one);
      assert.deepEqual(Object.fromEntries(two), claims);
      assert.equal(sharedRegions(one).land.size, 2);
      // The answer holds places only, and says nothing of any other project.
      for (const claim of Object.values(claims)) assert.deepEqual(Object.keys(claim).sort(), ['gate', 'land', 'settled']);
      return claims;
    }));

    // A project arrives while no device is open and the server is down.
    await host.run(host.createProjectAt('gamma', roots.gamma), host.infrastructure);
    await host.run(Effect.gen(function* () {
      // The newcomer asks first, before anyone reads the places it must respect.
      const gamma = yield* patient('gamma');
      const again = Object.fromEntries(yield* device(['beta', 'alpha']));
      assert.deepEqual(again, before);
      const world = sharedRegions([...Object.entries(again), ['gamma', gamma]]);
      assert.equal(world.land.size, 3, 'The newcomer took land that was already settled');
      const annex = yield* land('alpha', { more: true });
      assert.ok(before.alpha);
      assert.equal(annex.gate, before.alpha.gate);
      assert.deepEqual(annex.land.slice(0, before.alpha.land.length), before.alpha.land);
      assert.ok(annex.land.length > before.alpha.land.length);
      assert.ok(again.beta);
      assert.equal(sharedRegions([['alpha', annex], ['beta', again.beta], ['gamma', gamma]]).land.size, 3);
      const stranger = yield* Effect.result(land('alpha', {}, { sessionId: 'stranger', scopes: [] }));
      assert.equal(stranger._tag, 'Failure');
    }));
  });
