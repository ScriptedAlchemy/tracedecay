import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from '@rstest/core';
import { rstestArgs } from '../rstestProcess.ts';
import { promisify } from 'node:util';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as Schedule from 'effect/Schedule';
import { sharedRegions } from '../../../../dashboard/src/workspaces/agents/squad/village/worldPlan.ts';
import { identity, type ProjectMember } from '../../src/schema.ts';
import { fixtureHost } from '../fixtureHost.mjs';

import type { LandClaim } from '../../../../dashboard/src/workspaces/agents/squad/village/landClaims.ts';
type Member = typeof ProjectMember.Type;
type Host = Awaited<ReturnType<typeof fixtureHost>>;

const env = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid',
  '-c', 'protocol.file.allow=always', ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
async function repository(root: string, name: string) {
  await mkdir(join(root, 'src'), { recursive: true });
  git(root, 'init', '-q', '-b', 'main');
  await writeFile(join(root, 'src/app.ts'), `export function ${name}() { return 1; }\n`);
  git(root, 'add', 'src');
  git(root, 'commit', '-qm', name);
  return root;
}

/** Another repository. With the same file paths it would count as the old one with its history restarted. */
async function stranger(root: string) {
  await repository(root, 'stranger');
  for (let i = 0; i < 4; i++) await writeFile(join(root, 'other' + i + '.md'), '');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'others');
}

const top = { directory: '', offset: 0, branches: false };
const select = ({ repository, submodule }: Member) => ({ ...(repository && { repository }), ...(submodule && { submodule }) });
function client(host: Host) {
  let requests = 0;
  const invoke = (operationId: string, input = {}, operationVersion = '1') => Effect.gen(function* () {
    const runtime = yield* host.Runtime.FeatureRuntime;
    const result = yield* runtime.invoke({ ...identity, generation: runtime.catalog[0].generation, operationId, operationVersion,
      requestId: 'members-' + ++requests, deadlineMs: 30000,
      scope: { type: 'project', environmentId: host.environmentId, projectId: 'alpha' }, input }, host.principal)
      .pipe(Effect.mapError(({ code }) => new Error(operationId + ' ' + JSON.stringify(input) + ': ' + code + ' ' + JSON.stringify({ available: runtime.catalog[0]?.available, generation: runtime.catalog[0]?.generation, reason: runtime.catalog[0]?.reason ?? runtime.catalog[0]?.error }))));
    return result.value;
  });
  const patient = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.gen(function* () {
    for (let attempt = 0; ; attempt++) {
      const result = yield* Effect.result(effect);
      if (result._tag === 'Success') return result.success;
      if (attempt === 40) return yield* Effect.fail(result.failure);
      yield* Effect.sleep('250 millis');
    }
  });
  // The first listing can come before the folder's own reader has started. It says so, and is asked for again.
  const listing = patient(invoke('project-members').pipe(Effect.filterOrFail(({ partial, checkoutId }) => !partial && checkoutId)));
  return { invoke, patient, listing };
}

const restarted = 'saved land is restored by a T3 that never settled it, and a repository swapped meanwhile gets its own';

if (!process.env.TD_MEMBERS_RESTART) test.skipIf(!process.env.T3_ROOT)('T3 reads every checkout in a project folder, keeps their land and refuses one that left',
  { timeout: 340000 }, async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'td-members-host-')));
    t.onTestFinished(() => rm(root, { recursive: true, force: true }));
    const host = await fixtureHost(t, 'alpha', undefined, join(root, 'host'));
    const folder = host.workspaceRoot;
    await mkdir(folder, { recursive: true });
    const library = await repository(join(root, 'library'), 'library');
    const api = await repository(join(folder, 'api'), 'api');
    await repository(join(folder, 'web'), 'web');
    await repository(join(folder, 'swapped'), 'swapped');
    git(api, 'submodule', '--quiet', 'add', library, 'vendor/library');
    git(api, 'commit', '-qm', 'library');
    // T3 looks two folders deep. This one is further down.
    await repository(join(folder, 'a/b/c'), 'deep');
    await repository(folder, 'town');
    // T3 leaves out an ignored repository it finds, but does not look at submodules.
    await repository(join(folder, 'private'), 'private');
    git(folder, 'add', 'private');
    await writeFile(join(folder, 't3.json'), '{ "ignoreRepositories": ["private"] }');

    const { invoke, patient, listing } = client(host);

    await host.run(host.createProject, host.infrastructure);
    const before = await host.run(Effect.gen(function* () {
      const { members, checkoutId } = yield* listing;
      const by = (path: string) => members.find((row: Member) => row.path === path);
      assert.deepEqual(members.map((row: Member) => row.path).sort(), ['a/b/c', 'api', 'private', 'swapped', 'vendor/library', 'web']);
      assert.deepEqual([by('private').closed, by('private').checkoutId, by('private').submodule], ['not-listed', undefined, undefined]);
      for (const operation of ['project-map', 'project-land'])
        assert.equal((yield* Effect.result(invoke(operation, { ...(operation === 'project-map' && top), submodule: ['private'] })))._tag, 'Failure', operation);
      assert.equal(by('a/b/c').closed, 'not-listed');
      assert.equal(by('vendor/library').within, by('api').key);
      assert.ok(!JSON.stringify(members).includes(root));

      const home = yield* patient(invoke('project-map', top));
      assert.equal(home.checkoutId, checkoutId);
      assert.ok(home.entries.every((entry: { folder?: boolean; repository?: string; entrance: { row: number }; parcel: number }) => Number.isSafeInteger(entry.folder && !entry.repository ? entry.entrance.row : entry.parcel)));
      assert.equal(home.entries.find((entry: { path: string }) => entry.path === 'private').checkoutId, undefined);
      const land: Record<string, LandClaim> = { alpha: yield* patient(invoke('project-land')) };
      const seen = new Set([checkoutId]);
      for (const [path, name] of [['api', 'api'], ['web', 'web'], ['swapped', 'swapped'], ['vendor/library', 'library']] as const) {
        const at = select(by(path));
        const map = yield* patient(invoke('project-map', { ...top, directory: 'src', ...at }));
        assert.equal(map.checkoutId, by(path).checkoutId);
        assert.ok(map.head);
        seen.add(map.checkoutId);
        // The same path names a different file, with different code, in each checkout.
        const found = yield* patient(invoke('project-places', { checkoutId: map.checkoutId, head: map.head, search: name, ...at }, '2'));
        assert.deepEqual(found.hits.map((hit: { path: string; name: string }) => [hit.path, hit.name]), [['src/app.ts', name]]);
        const graph = yield* patient(invoke('project-graph', { checkoutId: map.checkoutId, head: map.head, paths: ['src/app.ts'], ...at }));
        assert.equal(graph.checkoutId, map.checkoutId);
        assert.equal(graph.state, 'partial');
        // One checkout's address never opens another.
        const crossed = yield* invoke('project-graph', { checkoutId, head: map.head, paths: ['src/app.ts'], ...at });
        assert.equal(crossed.state, 'unavailable');
        land[path] = yield* patient(invoke('project-land', at));
      }
      assert.equal(seen.size, 5);
      assert.equal(sharedRegions(Object.entries(land)).land.size, 5);
      return { land, web: by('web') };
    }));

    await repository(join(folder, 'aaa'), 'aaa');
    await rename(join(folder, 'web'), join(root, 'web'));
    await rename(join(folder, 'swapped'), join(root, 'swapped'));
    await stranger(join(folder, 'swapped'));
    // The land registry lives as long as its process, so only another process has to read what was saved.
      await promisify(execFile)(process.execPath,
      rstestArgs(import.meta.filename),
      { env: { ...process.env, TD_TEST_CASE: restarted, TD_MEMBERS_RESTART: JSON.stringify({ root, before }) }, signal: t.signal, maxBuffer: 1 << 26 })
      .catch(error => assert.fail(`${error.stdout}\n${error.stderr}`));
  });

if (process.env.TD_MEMBERS_RESTART) test(restarted, { timeout: 170000 }, async t => {
  const { root, before } = JSON.parse(process.env.TD_MEMBERS_RESTART!);
  const host = await fixtureHost(t, 'alpha', undefined, join(root, 'host'));
  const folder = host.workspaceRoot;
  const { invoke, patient, listing } = client(host);
  await host.run(Effect.gen(function* () {
    const { members } = yield* listing;
    const by = (path: string) => members.find((row: Member) => row.path === path);
    assert.equal(by('web'), undefined);
    assert.equal((yield* Effect.result(invoke('project-map', { ...top, ...select(before.web) })))._tag, 'Failure');
    const added = yield* patient(invoke('project-land', select(by('aaa'))));
    // The new repository is asked for first. It still takes free land, and nothing moves.
    const again: Record<string, LandClaim> = { alpha: yield* patient(invoke('project-land')) };
    for (const path of ['api', 'vendor/library']) again[path] = yield* patient(invoke('project-land', select(by(path))));
    for (const path of Object.keys(again)) assert.deepEqual(again[path], before.land[path], path);
    const swapped = yield* patient(invoke('project-land', select(by('swapped'))));
    assert.equal(sharedRegions([...Object.entries(before.land), ['aaa', added], ['swapped now', swapped]]).land.size, 7);
    yield* Effect.promise(() => rename(join(root, 'web'), join(folder, 'web')));
    const web = (yield* listing).members.find((row: Member) => row.path === 'web');
    assert.equal(web.key, before.web.key);
    assert.deepEqual(yield* patient(invoke('project-land', select(web))), before.land.web);
  }));
});

if (!process.env.TD_MEMBERS_RESTART) test.skipIf(!process.env.T3_ROOT)('host exclusions follow aliases, submodule chains and linked worktrees',
  { timeout: 60000 }, async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'td-members-exclusions-')));
    t.onTestFinished(() => rm(root, { recursive: true, force: true }));
    const host = await fixtureHost(t, 'alpha', undefined, join(root, 'host'));
    const folder = host.workspaceRoot, linked = join(root, 'linked');
    const deepest = await repository(join(root, 'leaf'), 'leaf');
    const library = await repository(join(root, 'library'), 'library');
    git(library, 'submodule', '--quiet', 'add', deepest, 'internal/leaf');
    git(library, 'commit', '-qm', 'leaf');
    await repository(folder, 'town');
    await repository(join(folder, 'manual'), 'manual');
    git(folder, 'submodule', '--quiet', 'add', library, 'vendor/library');
    git(folder, 'submodule', '--quiet', 'update', '--init', '--recursive');
    git(folder, 'init', '-q', '--bare', 'fixture.git');
    await writeFile(join(folder, 'fixture.git/hooks/example.ts'), 'export const bareFixture = true;\n');
    git(folder, 'add', 'fixture.git');
    git(folder, 'commit', '-qm', 'library and tracked fixture');
    git(folder, 'worktree', 'add', '-qb', 'linked', linked);
    git(linked, 'submodule', '--quiet', 'update', '--init', '--recursive');
    await symlink(join(folder, 'vendor/library/internal'), join(folder, 'alias'), 'junction');
    const configuration = join(folder, 't3.json');
    await writeFile(configuration, '{ // aliases and ancestors\n "ignoreRepositories": ["alias", "manual", "fixture.git",], }');
    await host.run(host.createProjectAt('alpha', folder, [{ path: join(folder, 'manual'), name: 'Manual' }]), host.infrastructure);

    const { invoke, patient, listing } = client(host);
    await host.run(Effect.gen(function* () {
      const member = (members: Member[], path: string) => {
        const row = members.find(row => row.path === path);
        assert.ok(row, path);
        return row;
      };
      const { members } = yield* listing;
      assert.equal(member(members, 'internal/leaf').closed, 'not-listed');
      assert.equal(member(members, 'fixture.git').closed, 'not-listed');
      assert.ok(member(members, 'manual').repository, 'An explicit registration is included');
      const home = yield* patient(invoke('project-map', top));
      const bareSource = { checkoutId: home.checkoutId, head: home.head, path: 'fixture.git/hooks/example.ts' };
      assert.equal((yield* invoke('project-places', bareSource, '2')).state, 'unavailable');
      const selection = { submodule: ['vendor/library', 'internal/leaf'] };
      assert.equal((yield* Effect.result(invoke('project-map', { ...top, ...selection })))._tag, 'Failure');
      const linkedWorktree = ({ name }: { name: string }) => name === 'linked';
      const { worktrees } = yield* patient(invoke('project-worktrees').pipe(
        Effect.filterOrFail(value => value.state === 'listed' && !value.incomplete && value.worktrees.some(linkedWorktree))));
      const worktree = worktrees.find(linkedWorktree).id;
      const libraryEntrance = ({ path }: { path: string }) => path === 'vendor/library';
      const map = yield* patient(invoke('project-map', { ...top, worktree, directory: 'vendor' }));
      assert.ok(map.entries.find(libraryEntrance)?.checkoutId);
      assert.equal(map.repository, home.repository);
      const beside = yield* patient(invoke('project-worktrees', { repository: home.repository }).pipe(
        Effect.filterOrFail(value => !value.incomplete && value.worktrees.every((row: { checkoutId?: string }) => row.checkoutId))));
      assert.deepEqual(beside.worktrees, [{ id: worktree, name: 'linked', branch: 'linked', checkoutId: map.checkoutId }]);

      // A new ignore rule applies to the linked checkout and the old nested listing is discarded.
      yield* Effect.promise(() => writeFile(configuration, '{"ignoreRepositories":["vendor"]}'));
      const changed = yield* patient(invoke('project-map', { ...top, worktree, directory: 'vendor' }));
      assert.equal(changed.entries.find(libraryEntrance)?.closed, 'not-listed');
      assert.equal(member((yield* listing).members, 'vendor/library').closed, 'not-listed');

      yield* Effect.promise(() => writeFile(configuration, '{"ignoreRepositories":[]}'));
      const current = yield* listing;
      assert.ok(member(current.members, 'internal/leaf').checkoutId);
      assert.ok(!current.members.some(({ path }: Member) => path === 'fixture.git'));
      assert.equal((yield* invoke('project-places', bareSource, '2')).state, 'page');
      const opened = yield* patient(invoke('project-map', { ...top, directory: 'src', ...selection }));
      assert.deepEqual(opened.entries.map(({ path }: { path: string }) => path), ['src/app.ts']);

      // T3 withholds a worktree that is registered as another project. The complete list no longer has it.
      yield* host.createProjectAt('claimed', linked);
      const claimed = yield* patient(invoke('project-worktrees', { repository: home.repository }).pipe(
        Effect.filterOrFail(value => !value.incomplete && !value.worktrees.some(linkedWorktree))));
      assert.deepEqual(claimed.worktrees, []);
      assert.equal((yield* Effect.result(invoke('project-map', { ...top, worktree })))._tag, 'Failure');
    }));
  });

if (!process.env.TD_MEMBERS_RESTART) test.skipIf(!process.env.T3_ROOT)('T3 opens the repositories of a project folder that is not a checkout itself',
  { timeout: 170000 }, async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'td-members-folder-')));
    t.onTestFinished(() => rm(root, { recursive: true, force: true }));
    const host = await fixtureHost(t, 'alpha', undefined, join(root, 'host'));
    for (const name of ['api', 'web']) await repository(join(host.workspaceRoot, name), name);
    let requests = 0;
    const invoke = (operationId: string, input: object) => Effect.gen(function* () {
      const runtime = yield* host.Runtime.FeatureRuntime;
      return (yield* runtime.invoke({ ...identity, generation: runtime.catalog[0].generation, operationId, operationVersion: '1',
        requestId: 'folder-' + ++requests, deadlineMs: 30000,
        scope: { type: 'project', environmentId: host.environmentId, projectId: 'alpha' }, input }, host.principal)).value;
    }).pipe(Effect.retry({ times: 40, schedule: Schedule.spaced('250 millis') }));
    await host.run(host.createProject, host.infrastructure);
    await host.run(Effect.gen(function* () {
      const { members } = yield* invoke('project-members', {});
      assert.deepEqual(members.map((row: Member) => [row.name, row.path]).sort(), [['api', 'api'], ['web', 'web']]);
      const claims: [string, LandClaim][] = [];
      for (const { repository, checkoutId } of members) {
        const map = yield* invoke('project-map', { directory: 'src', offset: 0, branches: false, repository });
        assert.equal(map.checkoutId, checkoutId);
        assert.deepEqual(map.entries.map((entry: { path: string }) => entry.path), ['src/app.ts']);
        claims.push([checkoutId, yield* invoke('project-land', { repository })]);
      }
      assert.equal(sharedRegions(claims).land.size, 2);
    }));
  });

if (!process.env.TD_MEMBERS_RESTART) test.skipIf(!process.env.T3_ROOT)('a member keeps its land when the project moves or records it, and a stranger gets its own',
  { timeout: 170000 }, async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'td-members-key-')));
    t.onTestFinished(() => rm(root, { recursive: true, force: true }));
    const host = await fixtureHost(t, 'alpha', undefined, join(root, 'host'));
    const folder = host.workspaceRoot, moved = join(root, 'elsewhere');
    await repository(folder, 'town');
    await repository(join(folder, 'inner'), 'inner');
    await repository(join(folder, 'steady'), 'steady');
    let requests = 0;
    const invoke = (operationId: string, input: object) => Effect.gen(function* () {
      const runtime = yield* host.Runtime.FeatureRuntime;
      return (yield* runtime.invoke({ ...identity, generation: runtime.catalog[0].generation, operationId, operationVersion: '1',
        requestId: 'key-' + ++requests, deadlineMs: 30000,
        scope: { type: 'project', environmentId: host.environmentId, projectId: 'alpha' }, input }, host.principal)).value;
    }).pipe(Effect.filterOrFail(value => !value.members || (!value.partial && value.checkoutId)),
      Effect.retry({ times: 40, schedule: Schedule.spaced('250 millis') }));
    const look = Effect.gen(function* () {
      const { members } = yield* invoke('project-members', {});
      const alpha: LandClaim = yield* invoke('project-land', {});
      const seen: Record<string, { key: string; land: LandClaim }> = {};
      for (const { key, path, repository, submodule } of members) {
        assert.equal(seen[path], undefined, 'One checkout is listed once');
        seen[path] = { key, land: yield* invoke('project-land', { ...(repository && { repository }), ...(submodule && { submodule }) }) };
      }
      return { alpha, members: seen };
    });
    await host.run(host.createProject, host.infrastructure);
    const before = await host.run(Effect.gen(function* () {
      const seen = yield* look;
      assert.deepEqual(Object.keys(seen.members).sort(), ['inner', 'steady']);
      git(folder, 'add', 'inner');
      git(folder, 'commit', '-qm', 'embedded');
      assert.deepEqual(yield* look, seen);
      return seen;
    }));
    await writeFile(join(folder, '.gitmodules'), '[submodule "inner"]\n\tpath = inner\n\turl = ./inner\n');

    // A copy that replaces its original is what a move to another disk leaves behind.
    await cp(join(folder, 'steady'), join(root, 'copy'), { recursive: true });
    await rm(join(folder, 'steady'), { recursive: true });
    await rename(join(root, 'copy'), join(folder, 'steady'));
    await rename(folder, moved);
    await host.run(Effect.gen(function* () {
      const sink = yield* host.Sink.EventSinkV2, at = DateTime.makeUnsafe('2026-12-02T00:00:00Z');
      yield* sink.commitProjectCommand({ commandId: 'move', projectId: 'alpha', commandType: 'project.meta.update', acceptedAt: at,
        event: { eventId: 'moved', aggregateKind: 'project', aggregateId: 'alpha', commandId: 'move', causationEventId: null, correlationId: null,
          metadata: {}, occurredAt: DateTime.formatIso(at), type: 'project.meta-updated',
          payload: { projectId: 'alpha', workspaceRoot: moved, updatedAt: DateTime.formatIso(at) } } });
    }), host.infrastructure);
    await host.run(Effect.gen(function* () {
      assert.deepEqual(yield* look, before);
      yield* Effect.promise(async () => {
        await rename(join(moved, 'steady'), join(root, 'gone'));
        await stranger(join(moved, 'steady'));
      });
      const after = yield* look;
      assert.ok(before.members.steady && before.members.inner && after.members.steady && after.members.inner);
      assert.equal(after.members.steady.key, before.members.steady.key);
      assert.deepEqual([after.alpha, after.members.inner], [before.alpha, before.members.inner]);
      const claims: [string, LandClaim][] = [['old', before.members.steady.land], ['alpha', after.alpha], ['inner', after.members.inner.land], ['new', after.members.steady.land]];
      assert.equal(sharedRegions(claims).land.size, 4, 'The stranger stands on free land');
      assert.deepEqual(yield* look, after);
      // It moves aside, and a copy at its old place is read before it is.
      yield* Effect.promise(async () => {
        await rename(join(moved, 'steady'), join(moved, 'zz'));
        await cp(join(moved, 'zz'), join(moved, 'steady'), { recursive: true });
      });
      const both = yield* look;
      assert.ok(both.members.zz && both.members.steady);
      assert.deepEqual(both.members.zz.land, after.members.steady.land, 'The original keeps its land');
      assert.equal(sharedRegions([...claims, ['copy', both.members.steady.land]]).land.size, 5);
      assert.deepEqual(yield* look, both);
    }));
  });

if (!process.env.TD_MEMBERS_RESTART) test.skipIf(!process.env.T3_ROOT)('a copy takes no land from an original that stands in a folder added from outside the project',
  { timeout: 170000 }, async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'td-members-outside-')));
    t.onTestFinished(() => rm(root, { recursive: true, force: true }));
    const host = await fixtureHost(t, 'alpha', undefined, join(root, 'host'));
    const folder = host.workspaceRoot, outside = join(root, 'outside');
    await repository(folder, 'town');
    await repository(join(folder, 'steady'), 'steady');
    const { invoke, patient, listing } = client(host);
    await host.run(host.createProjectAt('alpha', folder, [{ path: outside, name: 'Beside' }]), host.infrastructure);
    await host.run(Effect.gen(function* () {
      const land = (find: (row: Member) => boolean) => Effect.gen(function* () {
        return yield* patient(invoke('project-land', select((yield* listing).members.find(find))));
      });
      const steady = (row: Member) => row.path === 'steady', beside = (row: Member) => row.name === 'Beside';
      const town = yield* patient(invoke('project-land'));
      // T3 reports incomplete membership until the registered outside folder exists.
      const initial = yield* patient(invoke('project-members').pipe(Effect.filterOrFail(
        ({ checkoutId, members }) => checkoutId && members.find(steady)?.repository,
      )));
      assert.equal(initial.partial, true);
      assert.equal(initial.members.some(beside), false);
      const before = yield* patient(invoke('project-land', select(initial.members.find(steady))));
      // The original leaves the project's folder for the added one, and its copy is read first.
      yield* Effect.promise(async () => {
        await rename(join(folder, 'steady'), outside);
        await cp(outside, join(folder, 'steady'), { recursive: true });
      });
      const copy = yield* land(steady);
      assert.equal(sharedRegions([['town', town], ['original', before], ['copy', copy]]).land.size, 3);
      assert.deepEqual(yield* land(beside), before, 'The original keeps its land');
    }));
  });

if (!process.env.TD_MEMBERS_RESTART) test.skipIf(!process.env.T3_ROOT)('map and land follow the same repository after a squash, a restarted history and a shallow clone',
  { timeout: 240000 }, async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'td-members-follow-')));
    t.onTestFinished(() => rm(root, { recursive: true, force: true }));
    const host = await fixtureHost(t, 'alpha', undefined, join(root, 'host'));
    const folder = host.workspaceRoot;
    await repository(folder, 'town');
    const names = ['squashed', 'restarted', 'shallow', 'stranger'];
    const fill = async (path: string, prefix = 'file') => {
      for (let i = 0; i < 6; i++) await writeFile(join(path, 'src', prefix + i + '.ts'), '');
      git(path, 'add', '-A');
      git(path, 'commit', '-qm', 'files');
    };
    // Each stands on a branch, so the commit checked out is not one that its remote keeps.
    for (const name of names) {
      const remote = await repository(join(root, name), name);
      await fill(remote);
      git(folder, 'clone', '-q', remote, name);
      git(join(folder, name), 'checkout', '-qb', 'feature');
      await writeFile(join(folder, name, 'src/feature.ts'), '');
      git(join(folder, name), 'add', '-A');
      git(join(folder, name), 'commit', '-qm', 'feature');
    }
    const { invoke, patient, listing } = client(host);
    const look = Effect.gen(function* () {
      const { members } = yield* listing, seen: Record<string, { land: LandClaim; doors: Record<string, number> }> = {};
      for (const name of names) {
        const at = select(members.find((row: Member) => row.path === name));
        const land = yield* patient(invoke('project-land', at));
        const page = yield* patient(invoke('project-map', { ...top, directory: 'src', ...at }));
        seen[name] = { land, doors: Object.fromEntries(page.entries.filter((entry: { path: string }) => !entry.path.includes('feature')).map((entry: { path: string; parcel: number }) => [entry.path, entry.parcel])) };
      }
      return seen;
    });
    await host.run(host.createProject, host.infrastructure);
    await host.run(Effect.gen(function* () {
      const before = yield* look;
      const claims = names.map(name => {
        const member = before[name];
        assert.ok(member);
        return [name, member.land] as const;
      });
      assert.equal(sharedRegions(claims).land.size, 4);
      yield* Effect.promise(async () => {
        for (const name of names) await rm(join(folder, name), { recursive: true });
        // The branch was squashed on the remote. A new clone never has the commit that was checked out.
        const squashed = join(root, 'squashed');
        await writeFile(join(squashed, 'src/feature.ts'), '');
        git(squashed, 'add', '-A');
        git(squashed, 'commit', '-qm', 'squashed feature');
        git(folder, 'clone', '-q', squashed, 'squashed');
        await repository(join(folder, 'restarted'), 'restarted');
        await fill(join(folder, 'restarted'));
        await fill(join(root, 'shallow'), 'later');
        git(folder, 'clone', '-q', '--depth', '1', 'file://' + join(root, 'shallow'), 'shallow');
        await repository(join(folder, 'stranger'), 'stranger');
        await fill(join(folder, 'stranger'), 'other');
      });
      const after = yield* look;
      for (const name of ['squashed', 'restarted', 'shallow']) {
        const prior = before[name], current = after[name];
        assert.ok(prior && current);
        assert.deepEqual(current.land, prior.land, name);
        for (const [path, lot] of Object.entries(prior.doors)) assert.equal(current.doors[path], lot, path);
      }
      assert.ok(after.stranger);
      assert.equal(sharedRegions([...claims, ['new', after.stranger.land]]).land.size, 5);
      assert.deepEqual(yield* look, after);
    }));
  });
