import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as Schedule from 'effect/Schedule';
import { sharedRegions } from '../../../dashboard/src/workspaces/agents/squad/village/worldPlan.ts';
import { identity } from '../src/schema.ts';
import { fixtureHost } from './fixtureHost.mjs';

const env = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid',
  '-c', 'protocol.file.allow=always', ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
async function repository(root, name) {
  await mkdir(join(root, 'src'), { recursive: true });
  git(root, 'init', '-q', '-b', 'main');
  await writeFile(join(root, 'src/app.ts'), `export function ${name}() { return 1; }\n`);
  git(root, 'add', 'src');
  git(root, 'commit', '-qm', name);
  return root;
}

const top = { directory: '', offset: 0, branches: false };
const select = ({ repository, submodule }) => ({ ...(repository && { repository }), ...(submodule && { submodule }) });
function client(host) {
  let requests = 0;
  const invoke = (operationId, input = {}, operationVersion = '1') => Effect.gen(function* () {
    const runtime = yield* host.Runtime.FeatureRuntime;
    const result = yield* runtime.invoke({ ...identity, generation: runtime.catalog[0].generation, operationId, operationVersion,
      requestId: 'members-' + ++requests, deadlineMs: 30000,
      scope: { type: 'project', environmentId: host.environmentId, projectId: 'alpha' }, input }, host.principal)
      .pipe(Effect.mapError(({ code }) => new Error(operationId + ' ' + JSON.stringify(input) + ': ' + code + ' ' + JSON.stringify({ available: runtime.catalog[0]?.available, generation: runtime.catalog[0]?.generation, reason: runtime.catalog[0]?.reason ?? runtime.catalog[0]?.error }))));
    return result.value;
  });
  const patient = effect => Effect.gen(function* () {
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

test('T3 reads every checkout in a project folder, keeps their land and refuses one that left',
  { skip: !process.env.T3_ROOT, timeout: 340000 }, async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'td-members-host-')));
    t.after(() => rm(root, { recursive: true, force: true }));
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
      const by = path => members.find(row => row.path === path);
      assert.deepEqual(members.map(row => row.path).sort(), ['a/b/c', 'api', 'private', 'swapped', 'vendor/library', 'web']);
      assert.deepEqual([by('private').closed, by('private').checkoutId, by('private').submodule], ['not-listed', undefined, undefined]);
      for (const operation of ['project-map', 'project-land'])
        assert.equal((yield* Effect.result(invoke(operation, { ...(operation === 'project-map' && top), submodule: ['private'] })))._tag, 'Failure', operation);
      assert.equal(by('a/b/c').closed, 'not-listed');
      assert.equal(by('vendor/library').within, by('api').key);
      assert.ok(!JSON.stringify(members).includes(root));

      const home = yield* patient(invoke('project-map', top));
      assert.equal(home.checkoutId, checkoutId);
      assert.ok(home.entries.every(entry => Number.isSafeInteger(entry.parcel)));
      assert.equal(home.entries.find(entry => entry.path === 'private').checkoutId, undefined);
      const land = { alpha: yield* patient(invoke('project-land')) };
      const seen = new Set([checkoutId]);
      for (const [path, name] of [['api', 'api'], ['web', 'web'], ['swapped', 'swapped'], ['vendor/library', 'library']]) {
        const at = select(by(path));
        const map = yield* patient(invoke('project-map', { ...top, directory: 'src', ...at }));
        assert.equal(map.checkoutId, by(path).checkoutId);
        assert.ok(map.head);
        seen.add(map.checkoutId);
        // The same path names a different file, with different code, in each checkout.
        const found = yield* patient(invoke('project-places', { checkoutId: map.checkoutId, head: map.head, search: name, ...at }, '2'));
        assert.deepEqual(found.hits.map(hit => [hit.path, hit.name]), [['src/app.ts', name]]);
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
    await repository(join(folder, 'swapped'), 'stranger');
    // The land registry lives as long as its process, so only another process has to read what was saved.
    const { NODE_TEST_CONTEXT: _runner, ...inherited } = process.env;
    const { stdout } = await promisify(execFile)(process.execPath,
      ['--test', '--test-reporter=tap', '--test-name-pattern=' + restarted, fileURLToPath(import.meta.url)],
      { env: { ...inherited, TD_MEMBERS_RESTART: JSON.stringify({ root, before }) }, signal: t.signal, maxBuffer: 1 << 26 })
      .catch(error => assert.fail(`${error.stdout}\n${error.stderr}`));
    assert.match(stdout, /^# pass 1$/m);
  });

if (process.env.TD_MEMBERS_RESTART) test(restarted, { timeout: 170000 }, async t => {
  const { root, before } = JSON.parse(process.env.TD_MEMBERS_RESTART);
  const host = await fixtureHost(t, 'alpha', undefined, join(root, 'host'));
  const folder = host.workspaceRoot;
  const { invoke, patient, listing } = client(host);
  await host.run(Effect.gen(function* () {
    const { members } = yield* listing;
    const by = path => members.find(row => row.path === path);
    assert.equal(by('web'), undefined);
    assert.equal((yield* Effect.result(invoke('project-map', { ...top, ...select(before.web) })))._tag, 'Failure');
    const added = yield* patient(invoke('project-land', select(by('aaa'))));
    // The new repository is asked for first. It still takes free land, and nothing moves.
    const again = { alpha: yield* patient(invoke('project-land')) };
    for (const path of ['api', 'vendor/library']) again[path] = yield* patient(invoke('project-land', select(by(path))));
    for (const path of Object.keys(again)) assert.deepEqual(again[path], before.land[path], path);
    const stranger = yield* patient(invoke('project-land', select(by('swapped'))));
    assert.equal(sharedRegions([...Object.entries(before.land), ['aaa', added], ['stranger', stranger]]).land.size, 7);
    yield* Effect.promise(() => rename(join(root, 'web'), join(folder, 'web')));
    const web = (yield* listing).members.find(row => row.path === 'web');
    assert.equal(web.key, before.web.key);
    assert.deepEqual(yield* patient(invoke('project-land', select(web))), before.land.web);
  }));
});

test('T3 opens the repositories of a project folder that is not a checkout itself',
  { skip: !process.env.T3_ROOT, timeout: 170000 }, async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'td-members-folder-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    const host = await fixtureHost(t, 'alpha', undefined, join(root, 'host'));
    for (const name of ['api', 'web']) await repository(join(host.workspaceRoot, name), name);
    let requests = 0;
    const invoke = (operationId, input) => Effect.gen(function* () {
      const runtime = yield* host.Runtime.FeatureRuntime;
      return (yield* runtime.invoke({ ...identity, generation: runtime.catalog[0].generation, operationId, operationVersion: '1',
        requestId: 'folder-' + ++requests, deadlineMs: 30000,
        scope: { type: 'project', environmentId: host.environmentId, projectId: 'alpha' }, input }, host.principal)).value;
    }).pipe(Effect.retry({ times: 40, schedule: Schedule.spaced('250 millis') }));
    await host.run(host.createProject, host.infrastructure);
    await host.run(Effect.gen(function* () {
      const { members } = yield* invoke('project-members', {});
      assert.deepEqual(members.map(row => row.name).sort(), ['api', 'web']);
      const claims = [];
      for (const { repository, checkoutId } of members) {
        const map = yield* invoke('project-map', { directory: 'src', offset: 0, branches: false, repository });
        assert.equal(map.checkoutId, checkoutId);
        assert.deepEqual(map.entries.map(entry => entry.path), ['src/app.ts']);
        claims.push([checkoutId, yield* invoke('project-land', { repository })]);
      }
      assert.equal(sharedRegions(claims).land.size, 2);
    }));
  });

test('a member keeps its land when the project moves or records it, and a stranger gets its own',
  { skip: !process.env.T3_ROOT, timeout: 170000 }, async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'td-members-key-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    const host = await fixtureHost(t, 'alpha', undefined, join(root, 'host'));
    const folder = host.workspaceRoot, moved = join(root, 'elsewhere');
    await repository(folder, 'town');
    await repository(join(folder, 'inner'), 'inner');
    await repository(join(folder, 'steady'), 'steady');
    let requests = 0;
    const invoke = (operationId, input) => Effect.gen(function* () {
      const runtime = yield* host.Runtime.FeatureRuntime;
      return (yield* runtime.invoke({ ...identity, generation: runtime.catalog[0].generation, operationId, operationVersion: '1',
        requestId: 'key-' + ++requests, deadlineMs: 30000,
        scope: { type: 'project', environmentId: host.environmentId, projectId: 'alpha' }, input }, host.principal)).value;
    }).pipe(Effect.filterOrFail(value => !value.members || (!value.partial && value.checkoutId)),
      Effect.retry({ times: 40, schedule: Schedule.spaced('250 millis') }));
    const look = Effect.gen(function* () {
      const { members } = yield* invoke('project-members', {});
      const seen = { alpha: yield* invoke('project-land', {}) };
      for (const { key, path, repository, submodule } of members) {
        assert.equal(seen[path], undefined, 'One checkout is listed once');
        seen[path] = { key, land: yield* invoke('project-land', { ...(repository && { repository }), ...(submodule && { submodule }) }) };
      }
      return seen;
    });
    await host.run(host.createProject, host.infrastructure);
    const before = await host.run(Effect.gen(function* () {
      const seen = yield* look;
      assert.deepEqual(Object.keys(seen).sort(), ['alpha', 'inner', 'steady']);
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
        await repository(join(moved, 'steady'), 'stranger');
      });
      const after = yield* look;
      assert.equal(after.steady.key, before.steady.key);
      assert.deepEqual([after.alpha, after.inner], [before.alpha, before.inner]);
      const claims = [['old', before.steady.land], ['alpha', after.alpha], ['inner', after.inner.land], ['new', after.steady.land]];
      assert.equal(sharedRegions(claims).land.size, 4, 'The stranger stands on free land');
      assert.deepEqual(yield* look, after);
      // It moves aside, and a copy at its old place is read before it is.
      yield* Effect.promise(async () => {
        await rename(join(moved, 'steady'), join(moved, 'zz'));
        await cp(join(moved, 'zz'), join(moved, 'steady'), { recursive: true });
      });
      const both = yield* look;
      assert.deepEqual(both.zz.land, after.steady.land, 'The original keeps its land');
      assert.equal(sharedRegions([...claims, ['copy', both.steady.land]]).land.size, 5);
      assert.deepEqual(yield* look, both);
    }));
  });

test('a copy takes no land from an original that stands in a folder added from outside the project',
  { skip: !process.env.T3_ROOT, timeout: 170000 }, async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'td-members-outside-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    const host = await fixtureHost(t, 'alpha', undefined, join(root, 'host'));
    const folder = host.workspaceRoot, outside = join(root, 'outside');
    await repository(folder, 'town');
    await repository(join(folder, 'steady'), 'steady');
    const { invoke, patient, listing } = client(host);
    await host.run(host.createProjectAt('alpha', folder, [{ path: outside, name: 'Beside' }]), host.infrastructure);
    await host.run(Effect.gen(function* () {
      const land = find => Effect.gen(function* () {
        return yield* patient(invoke('project-land', select((yield* listing).members.find(find))));
      });
      const steady = row => row.path === 'steady', beside = row => row.name === 'Beside';
      const town = yield* patient(invoke('project-land')), before = yield* land(steady);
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
