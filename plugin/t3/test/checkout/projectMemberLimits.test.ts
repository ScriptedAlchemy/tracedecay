import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from '@rstest/core';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { createWorker } from '../../engine.ts';
import { openDashboardProjects } from '../../src/core/dashboardProjects.ts';
import { maxMembers } from '../../src/core/memberCheckouts.ts';
import { Members } from '../../src/core/survey.ts';
import { nativeAddon } from '../engineResources.mjs';

const api = createRequire(import.meta.url)(nativeAddon);

async function project(t: TestContext, group: string, ignored: boolean) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'td-member-limits-')));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  for (const path of [
    ...Array.from({ length: maxMembers }, (_, i) => join(group, 'r' + String(i).padStart(3, '0'))),
    'web',
  ]) {
    const folder = join(root, path);
    await mkdir(folder, { recursive: true });
    execFileSync('git', ['init', '-q', '--template=', folder], { env });
  }
  if (ignored) await writeFile(join(root, 't3.json'), JSON.stringify({ ignoreRepositories: [group] }));
  return root;
}

function dashboard(root: string) {
  return Effect.runPromise(Effect.flatMap(openDashboardProjects(root), projects => projects.list()));
}

async function workerMembers(t: TestContext, root: string): Promise<typeof Members.Type> {
  const worker = createWorker({ workspaceRoot: root, projectId: 'fixture' }, api);
  t.onTestFinished(() => worker.close());
  return Schema.decodeUnknownSync(Members)(await worker.query({ input: { members: { environmentId: 'fixture' } } }));
}

test('ignored repositories leave room for an included checkout in the dashboard', async t => {
  const root = await project(t, 'archive', true);
  const checkouts = await dashboard(root);
  assert.deepEqual(checkouts.filter(row => row.git).map(row => row.path), ['web']);
});

test('the bounded member reply leaves room for an included checkout', async t => {
  const root = await project(t, 'archive', true);
  const { partial, members } = await workerMembers(t, root);
  const web = members.find(member => member.path === 'web');
  assert.ok(web?.checkoutId, 'the included checkout must have an open entrance in the reply');
  assert.equal(members.length, maxMembers);
  assert.equal(members.filter(row => row.closed === 'not-listed').length, maxMembers - 1);
  assert.equal(partial, true);
});

test('a nearer checkout takes a place before deeper checkouts', async t => {
  const root = await project(t, 'archive/old', false);
  const checkouts = await dashboard(root);
  const paths = new Set(checkouts.filter(row => row.git).map(row => row.path));
  assert.ok(paths.has('web'), 'the checkout nearest the top must be admitted');
  assert.equal(paths.size, maxMembers);
  assert.ok(paths.has('archive/old/r126'));
  assert.ok(!paths.has('archive/old/r127'));
  const { partial, members } = await workerMembers(t, root);
  assert.ok(members.find(member => member.path === 'web')?.checkoutId);
  assert.equal(members.length, maxMembers);
  assert.equal(partial, true);
});
