import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from '@rstest/core';
import { EnvironmentId, ProjectId, ThreadId } from '@t3tools/contracts';
import * as Schema from 'effect/Schema';
import { createReader } from '../../engine.ts';
import { RepositoryGraph, Survey } from '../../src/core/survey.ts';
import { threadCheckout } from '../../src/threadWork.ts';

test('a linked survey retains the registered project resident and keeps its own graph identity', async t => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'td-checkout-alias-')));
  t.onTestFinished(() => rm(temp, { recursive: true, force: true }));
  const root = join(temp, 'main');
  const linked = join(temp, 'linked');
  const workspaceRoot = join(temp, 'registered');
  const alias = join(temp, 'thread');
  const git = (...args: string[]) => execFileSync('git', args, {
    cwd: temp, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
  git('init', '-q', '-b', 'main', root);
  git('-C', root, '-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid',
    'commit', '--allow-empty', '-qm', 'seed');
  git('-C', root, 'worktree', 'add', '-q', '-b', 'feature', linked);
  await symlink(root, workspaceRoot, 'dir');
  await symlink(linked, alias, 'dir');

  const addon = join(temp, 'addon.cjs');
  await writeFile(addon, `
    exports.CodeEngine = class {
      declarationNames() {}
      selectProjectCodeV1() {}
      indexRetained() {}
      index() { return { coverage: {} }; }
      impact() { return { sourceDigest: 'fixture', symbols: [], callers: [], tests: [] }; }
      cancel() {}
      close() {}
    };
  `);
  const reader = createReader({ workspaceRoot, projectId: 'fixture' }, addon);
  t.onTestFinished(() => reader.close());
  const environmentId = 'fixture';
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  const digest = (path: string) => hash(JSON.stringify([environmentId, path]));
  const survey = async (path: string | null, from = reader) => Schema.decodeUnknownSync(Survey)(await from.query(path, {
    survey: { environmentId, directory: '', offset: 0, branches: true },
  }));
  const current = await survey(alias);
  assert.equal(current.branch, 'feature');
  assert.equal(current.checkoutId, digest(alias));
  assert.equal(current.tips.find(row => row.current)?.checkoutId, current.checkoutId);
  const graph = async (overrides: Partial<Record<'environmentId' | 'checkoutId', string>>) => Schema.decodeUnknownSync(RepositoryGraph)(await reader.query(alias, {
    worldGraph: { environmentId, checkoutId: current.checkoutId, paths: ['src'], head: null, ...overrides },
  }));
  assert.equal((await graph({})).state, 'stale');
  assert.equal((await graph({ checkoutId: digest(linked) })).state, 'unavailable');
  assert.equal((await graph({ environmentId: 'elsewhere' })).state, 'unavailable');

  const source = 'export const linked = true;\n';
  await writeFile(join(linked, 'linked.ts'), source);
  const impact = Schema.decodeUnknownSync(Schema.Struct({ state: Schema.String, worktree: Schema.String, digest: Schema.String }))(
    await reader.query(alias, { path: 'linked.ts' }));
  assert.equal(impact.state, 'ready');
  assert.equal(impact.worktree, hash(linked));
  assert.equal(impact.digest, hash(source));

  const project = await survey(null);
  assert.equal(project.checkoutId, digest(workspaceRoot));
  const direct = await survey(root);
  assert.equal(direct.tips.find(row => row.current)?.checkoutId, digest(root));
  const feature = project.tips.find(row => row.name === 'feature');
  assert.ok(feature);
  assert.equal(feature.checkoutId, digest(linked));
  assert.notEqual(feature.checkoutId, current.checkoutId);

  const resident = (environmentId: string) => {
    const checkout = threadCheckout({
      workspaceRoot, worktreePath: null, cwd: workspaceRoot, branch: 'main',
      revision: 'core:2:0', watermark: 0, projectTitle: 'fixture', threadTitle: 'fixture',
      projectDeleted: false, threadDeleted: false, projectArchived: false, threadArchived: false,
      scope: { environmentId: EnvironmentId.make(environmentId), projectId: ProjectId.make('fixture'), threadId: ThreadId.make('fixture') },
    });
    assert.ok(checkout);
    return checkout;
  };
  const owner = resident(environmentId);
  const tip = current.tips.find(row => row.name === owner.branch);
  assert.ok(tip);
  assert.equal(tip.current, false);
  assert.notEqual(tip.checkoutId, resident('elsewhere').id);
  assert.equal(tip.checkoutId, owner.id);

  const linkedProject = createReader({ workspaceRoot: alias, projectId: 'linked-project' }, addon);
  t.onTestFinished(() => linkedProject.close());
  const reverse = await survey(root, linkedProject);
  assert.equal(reverse.tips.find(row => row.name === 'feature')?.checkoutId, digest(alias));
});
