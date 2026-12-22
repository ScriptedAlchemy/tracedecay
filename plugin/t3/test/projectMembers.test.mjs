import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Scope from 'effect/Scope';
import { landCoast } from '../../../dashboard/src/workspaces/agents/squad/village/landClaims.ts';
import { gateLot, sharedRegions } from '../../../dashboard/src/workspaces/agents/squad/village/worldPlan.ts';
import { createWorker } from '../engine.mjs';
import { dashboardLand } from '../src/core/dashboardLand.ts';
import { dashboardProjectMethods } from '../src/core/dashboardProjectData.mjs';
import { openDashboardProjects } from '../src/core/dashboardProjects.ts';
import { memberKey, proveMember } from '../src/core/memberCheckouts.mjs';
import { listMembers } from '../src/projectMembers.ts';
import { checkoutSessions } from '../standalone.mjs';
import { nativeAddon } from './engineResources.mjs';

const environmentId = 'fixture';
const api = createRequire(import.meta.url)(nativeAddon);
const env = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid',
  '-c', 'protocol.file.allow=always', ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] }).toString();

async function scratch(t) {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'td-members-')));
  t.after(() => rm(temp, { recursive: true, force: true }));
  return temp;
}
async function write(root, files) {
  for (const [path, body] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), body);
  }
}
/** Every repository has the same two paths, and says its own name inside them. */
async function repository(root, name, more = {}) {
  await mkdir(root, { recursive: true });
  git(root, 'init', '-q', '-b', 'main');
  await write(root, { 'src/app.ts': `export function run() { return '${name}'; }\n`, 'README.md': name, ...more });
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', name);
  return root;
}
function open(t, workspaceRoot) {
  const worker = createWorker({ workspaceRoot, projectId: 'fixture' }, api);
  t.after(() => worker.close());
  const survey = (query = {}, at = {}) => worker.query({ repositoryRoot: at.repositoryRoot, input: {
    survey: { environmentId, directory: '', offset: 0, branches: false, ...query }, ...(at.submodule && { submodule: at.submodule }) } });
  const members = (at = {}) => worker.query({ repositoryRoot: at.repositoryRoot, input: {
    members: { environmentId }, ...(at.submodule && { submodule: at.submodule }) } });
  /** Every file and closed entrance that can be reached on foot from this checkout. */
  async function walk(at = {}, label = '') {
    const found = { files: new Map(), closed: new Map() };
    const listed = await members(at), directories = [''];
    for (const directory of directories) for (let offset = 0, total = 1; offset < total; offset += 12) {
      const page = await survey({ directory, offset }, at);
      assert.equal(page.checkoutId, listed.checkoutId, JSON.stringify([label, directory, page]));
      total = page.total;
      for (const entry of page.entries) {
        assert.ok(Number.isSafeInteger(entry.parcel), 'Every door has a permanent lot');
        if (!entry.repository) {
          if (entry.folder) directories.push(entry.path);
          else found.files.set(label + entry.path, [page.checkoutId, entry.parcel]);
          continue;
        }
        if (entry.closed) {
          found.closed.set(label + entry.path, entry.closed);
          continue;
        }
        const member = listed.members.find(row => row.path === entry.path);
        assert.equal(member.checkoutId, entry.checkoutId);
        const inner = await walk(member.kind === 'submodule' ? { ...at, submodule: [...at.submodule ?? [], entry.path] }
          : { repositoryRoot: join(at.repositoryRoot ?? workspaceRoot, entry.path) }, label + entry.path + '/');
        for (const kind of ['files', 'closed']) for (const [path, value] of inner[kind]) found[kind].set(path, value);
      }
    }
    return found;
  }
  const member = (at = {}, holds) => worker.query({ repositoryRoot: at.repositoryRoot, input: {
    member: { environmentId, ...(holds && { holds }) }, ...(at.submodule && { submodule: at.submodule }) } });
  return { worker, survey, members, member, walk };
}

test('a folder of repositories reaches every file, each in its own checkout, and nothing outside', async t => {
  const temp = await scratch(t), root = join(temp, 'project');
  await repository(join(root, 'api'), 'api');
  await repository(join(root, 'group/web'), 'web');
  const outside = await repository(join(temp, 'outside'), 'outside');
  await symlink(outside, join(root, 'escape'));
  // This `.git` file names a repository that knows nothing of the folder.
  await write(root, { 'notes/plan.md': 'plan', 'borrowed/.git': 'gitdir: ' + join(outside, '.git') + '\n', 'borrowed/secret.ts': '' });
  const { walk, survey } = open(t, root);
  const { files, closed } = await walk();
  assert.deepEqual([...files.keys()].sort(), ['api/README.md', 'api/src/app.ts', 'group/web/README.md', 'group/web/src/app.ts', 'notes/plan.md']);
  assert.deepEqual([...closed], [['borrowed', 'unproven']]);
  assert.notEqual(files.get('api/src/app.ts')[0], files.get('group/web/src/app.ts')[0]);
  const page = await survey();
  assert.deepEqual([page.source, page.head, page.partial, page.count], ['workspace', null, true, 1]);
  assert.ok(!JSON.stringify(page).includes(temp));
  assert.equal((await survey({}, { repositoryRoot: join(root, 'api') })).head, git(join(root, 'api'), 'rev-parse', 'HEAD').trim());
  assert.equal((await survey({ directory: 'escape' })).state, 'unavailable');
});

test('submodules are walked through the checkout that records them, or say why not', async t => {
  const temp = await scratch(t);
  const leaf = await repository(join(temp, 'leaf'), 'leaf'), library = await repository(join(temp, 'library'), 'library');
  git(library, 'submodule', '--quiet', 'add', leaf, 'deep/leaf');
  git(library, 'commit', '-qm', 'leaf');
  const root = await repository(join(temp, 'host'), 'host');
  git(root, 'submodule', '--quiet', 'add', library, 'vendor/library');
  git(root, 'commit', '-qm', 'library');
  const { walk, survey } = open(t, root);
  const before = await walk();
  assert.ok(before.files.has('vendor/library/src/app.ts'));
  assert.deepEqual([...before.closed], [['vendor/library/deep/leaf', 'not-initialised']]);
  git(root, 'submodule', '--quiet', 'update', '--init', '--recursive');
  assert.ok((await walk()).files.has('vendor/library/deep/leaf/src/app.ts'));

  // Only a path that the index records is a submodule. A folder, a file or a sibling is not.
  await repository(join(root, 'loose'), 'loose');
  for (const submodule of [['src'], ['README.md'], ['loose'], ['deep/leaf'], ['vendor/library', 'src']])
    assert.equal((await survey({}, { submodule })).state, 'unavailable', submodule.join());
  // Dropping the record withdraws the submodule even though its folder is still there.
  git(root, 'rm', '-q', '--cached', 'vendor/library');
  assert.equal((await survey({}, { submodule: ['vendor/library'] })).state, 'unavailable');
});

test('a checkout keeps its key when the project moves or records it, and another repository there is noticed', async t => {
  const temp = await scratch(t), root = await repository(join(temp, 'project'), 'project');
  const library = await repository(join(temp, 'library'), 'library'), inner = await repository(join(root, 'inner'), 'inner');
  git(root, 'submodule', '--quiet', 'add', library, 'vendor/library');
  const keys = async (folder, at = {}) => {
    const { members } = open(t, folder);
    const listing = await members(at);
    return [listing.key, Object.fromEntries(listing.members.map(({ path, key, kind }) => [path, [key, kind]]))];
  };
  const [own, before] = await keys(root);
  assert.equal(own, '');
  assert.match(before.inner[0], /^[a-f0-9]{64}$/);
  assert.notEqual(before.inner[0], before['vendor/library'][0]);
  // The checkout itself, read either way, answers with the key its entrance has.
  const first = await open(t, root).member({ repositoryRoot: inner });
  assert.equal(first.key, before.inner[0]);
  assert.equal((await open(t, root).member({ submodule: ['vendor/library'] })).key, before['vendor/library'][0]);
  git(root, 'add', 'inner');
  assert.deepEqual((await keys(root))[1], { ...before, inner: [before.inner[0], 'submodule'] });

  const moved = join(temp, 'moved');
  await rename(root, moved);
  assert.deepEqual((await keys(moved))[1], { ...before, inner: [before.inner[0], 'submodule'] });
  const at = { repositoryRoot: join(moved, 'inner') };
  assert.deepEqual((await open(t, moved).member(at)).checkout, first.checkout);
  await symlink(moved, join(temp, 'alias'));
  assert.equal((await open(t, join(temp, 'alias')).member(at)).key, first.key);

  // A copy has a new Git folder but holds the same history. A stranger holds neither.
  await cp(at.repositoryRoot, join(temp, 'copy'), { recursive: true });
  await rename(at.repositoryRoot, join(temp, 'gone'));
  await rename(join(temp, 'copy'), at.repositoryRoot);
  const copy = await open(t, moved).member(at, first.checkout.commit);
  assert.notEqual(copy.checkout.id, first.checkout.id);
  assert.deepEqual([copy.key, copy.holds], [first.key, true]);
  await rename(at.repositoryRoot, join(temp, 'copy'));
  await repository(at.repositoryRoot, 'stranger');
  const stranger = await open(t, moved).member(at, first.checkout.commit);
  assert.notEqual(stranger.checkout.id, first.checkout.id);
  assert.deepEqual([stranger.key, stranger.holds], [first.key, false]);
  assert.ok(!JSON.stringify([first, stranger]).includes(temp));
});

test('a repository outside the project folder is known by its full path', async t => {
  const temp = await scratch(t), root = await repository(join(temp, 'a/project'), 'project');
  const outside = await repository(join(temp, 'outside'), 'outside');
  const key = async (folder, repositoryRoot) => (await open(t, folder).member({ repositoryRoot })).key;
  const before = await key(root, outside);
  assert.match(before, /^[a-f0-9]{64}$/);
  // The same relative path means another folder once the project has moved.
  const moved = join(temp, 'b/c/project');
  await mkdir(dirname(moved), { recursive: true });
  await rename(root, moved);
  assert.equal(await key(moved, outside), before);
  assert.notEqual(memberKey(moved, join(moved, 'outside')), before);
  assert.notEqual(memberKey(moved, moved + '-two'), memberKey(moved, join(moved, '-two')));
  assert.notEqual(memberKey('/p', '/p/..name'), memberKey('/p', '/..name'));
});

test('nested and ignored repositories are entrances, and a linked worktree is not a second copy', async t => {
  const temp = await scratch(t);
  const root = await repository(join(temp, 'outer'), 'outer', { '.gitignore': 'ignored/\n' });
  await repository(join(root, 'tools/inner'), 'inner');
  await repository(join(root, 'ignored'), 'ignored');
  git(root, 'worktree', 'add', '-q', join(root, 'linked'), '-b', 'linked');
  const { files, closed } = await open(t, root).walk();
  assert.ok(files.has('tools/inner/src/app.ts') && files.has('ignored/src/app.ts'));
  assert.deepEqual([...closed], []);
  assert.ok(![...files.keys()].some(path => path.startsWith('linked/')));
  assert.deepEqual(await Effect.runPromise(proveMember(root, 'linked')), { closed: 'worktree' });
});

test('a repository that leaves or is replaced during a read gives no answer', async t => {
  const temp = await scratch(t);
  const library = await repository(join(temp, 'library'), 'library');
  const root = await repository(join(temp, 'host'), 'host');
  git(root, 'submodule', '--quiet', 'add', library, 'library');
  git(root, 'commit', '-qm', 'library');
  const { worker, survey } = open(t, root);
  const at = { submodule: ['library'] };
  assert.equal((await survey({}, at)).total, 2);
  // The search runs in the engine. The folder goes away while it does.
  const { checkoutId, head } = await survey({}, at);
  const reading = worker.query({ input: { ...at, worldGraph: { environmentId, checkoutId, head, paths: ['src/app.ts'] } } });
  await rename(join(root, 'library'), join(temp, 'moved'));
  const answer = await reading;
  assert.ok(answer.state === 'unavailable' || answer.state === 'stale', JSON.stringify(answer));
  assert.equal((await survey({}, at)).state, 'unavailable');
});

test('adding or removing a repository moves no door that already stands', async t => {
  const temp = await scratch(t), root = join(temp, 'project');
  await repository(join(root, 'm'), 'm');
  await write(root, Object.fromEntries(Array.from({ length: 30 }, (_, i) => ['notes/' + i + '.md', ''])));
  const { walk } = open(t, root);
  const before = await walk();
  await repository(join(root, 'a'), 'a');
  const added = await walk();
  for (const [path, door] of before.files) assert.deepEqual(added.files.get(path), door, path);
  await rename(join(root, 'm'), join(temp, 'away'));
  const removed = await walk();
  assert.ok(!removed.files.has('m/README.md'));
  for (const [path, door] of removed.files) assert.deepEqual(door, added.files.get(path), path);
  await rename(join(temp, 'away'), join(root, 'm'));
  assert.deepEqual([...(await walk()).files].sort(), [...added.files].sort());
});

test('a member claims land of its own without taking a gate on the quay', () => {
  const coast = landCoast();
  const settle = (id, files, inner) => {
    coast.adopt(id, coast.propose(id, files, 0, false, inner));
    return coast.get(id);
  };
  const claims = [['one', settle('one', 40)], ['one/api', settle('one/api', 300, true)], ['one/web', settle('one/web', 9, true)], ['two', settle('two', 40)]];
  assert.deepEqual([claims[0][1].gate, claims[3][1].gate], [0, 1]);
  const table = sharedRegions(claims);
  assert.equal(table.land.size, 4);
  for (const id of ['one/api', 'one/web']) {
    // Its entrance is the free lot on its own first shore.
    assert.equal(gateLot(table, id).parcel, 0);
    assert.equal(new Set(claims.map(([other]) => gateLot(table, other).lane + ':' + gateLot(table, other).parcel)).size, 4);
  }
});

test('T3 decides which repositories belong, and equal names never join', async t => {
  const temp = await scratch(t), root = join(temp, 'project');
  const one = await repository(join(root, 'one/app'), 'one'), two = await repository(join(root, 'two/app'), 'two');
  await repository(join(root, 'left-out'), 'left-out');
  const extra = await repository(join(temp, 'extra'), 'extra');
  const { worker, members } = open(t, root);
  const id = n => String(n).repeat(64) + '.' + 'a'.repeat(64);
  const offered = new Map([[id(1), two], [id(2), one], [id(3), extra]]);
  const list = project => Effect.runPromise(listMembers({ environmentId, projectId: project },
    [...offered.keys()].map(id => ({ id, name: 'app' })), ({ repository, submodule }, input) => {
      const repositoryRoot = repository && offered.get(repository);
      return repository && !repositoryRoot ? Effect.fail('withdrawn')
        : Effect.promise(() => worker.query({ repositoryRoot, input: { ...input, ...(submodule && { submodule }) } }));
    }));
  const listing = await list('first');
  assert.equal(listing.checkoutId, (await members()).checkoutId);
  const by = path => listing.members.find(row => row.path === path);
  assert.deepEqual([by('one/app').repository, by('two/app').repository], [id(2), id(1)]);
  assert.equal(by('left-out').closed, 'not-listed');
  assert.equal(by('left-out').repository, undefined);
  assert.equal(listing.members.find(row => row.repository === id(3)).path, undefined);
  assert.ok(!JSON.stringify(listing).includes(temp));
  // T3 also lists a nested repository that the index records without .gitmodules. It is one checkout.
  const nested = await repository(join(two, 'nested'), 'nested');
  offered.set(id(4), nested);
  const twice = async project => (await list(project)).members.filter(row => row.checkoutId && row.path === 'nested');
  const [loose] = await twice('third');
  git(two, 'add', 'nested');
  assert.deepEqual(await twice('fourth'), [loose]);
  assert.equal(loose.repository, id(4));
  offered.delete(id(1));
  assert.equal((await list('second')).members.find(row => row.path === 'two/app').closed, 'not-listed');
});

/** The standalone dashboard's own methods over real readers. */
async function dashboard(t, root, temp, registry) {
  const projects = await Effect.runPromise(openDashboardProjects(root, registry));
  const store = dashboardLand({ map: join(temp, 'map.sqlite') }, projects.checkouts, reason => assert.fail(reason));
  const scope = await Effect.runPromise(Scope.make());
  t.after(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  const useReader = await Effect.runPromise(Scope.provide(checkoutSessions(projects, store, 20_000), scope));
  const invalid = () => Object.assign(new Error('invalid'), { reason: 'invalid-input' });
  return dashboardProjectMethods(projects, useReader, operation => input => Effect.runPromise(operation(input)), invalid, store);
}

test('the standalone dashboard opens a folder of repositories and withdraws them with it', async t => {
  const temp = await scratch(t), root = join(temp, 'project');
  await repository(join(root, 'api'), 'api');
  await repository(join(root, 'web'), 'web');
  await write(root, { 'todo.txt': 'one' });
  const home = await repository(join(temp, 'home'), 'home');
  const registry = join(temp, 'projects.json');
  await writeFile(registry, JSON.stringify([{ root, state: 'active' }]));
  const methods = await dashboard(t, home, temp, registry);
  const row = async label => (await methods.projects({})).find(row => row.label === label);
  const address = ({ projectId, checkoutId }) => ({ projectId, checkoutId });
  const top = { directory: '', offset: 0, branches: false };

  const folder = await row('project'), apiRow = await row('api'), web = await row('web');
  assert.deepEqual([folder.git, apiRow.within, apiRow.path], [false, folder.checkoutId, 'api']);
  const page = await methods.directory({ ...address(folder), ...top });
  assert.deepEqual(page.entries.map(entry => [entry.path, !!entry.repository]), [['api', true], ['web', true], ['todo.txt', false]]);
  // The same path in two repositories is two files.
  const text = async project => {
    const { head } = await methods.directory({ ...address(project), ...top });
    return (await methods.file({ ...address(project), path: 'src/app.ts', head, startLine: 1, endLine: 1 })).text;
  };
  assert.match(await text(apiRow), /'api'/);
  assert.match(await text(web), /'web'/);
  await assert.rejects(methods.file({ ...address(folder), path: 'todo.txt', head: null, startLine: 1, endLine: 1 }), { reason: 'unavailable' });

  const places = {};
  for (const project of [folder, apiRow, web]) places[project.label] = await methods.land(address(project));
  await repository(join(root, 'aaa'), 'aaa');
  const added = await methods.land(address(await row('aaa')));
  for (const project of [folder, apiRow, web]) assert.deepEqual(await methods.land(address(project)), places[project.label]);
  assert.equal(sharedRegions([...Object.entries(places), ['aaa', added]]).land.size, 4);

  await rename(join(root, 'web'), join(temp, 'web'));
  await symlink(join(temp, 'web'), join(root, 'web'));
  await assert.rejects(methods.directory({ ...address(web), ...top }), { reason: 'denied' });
  assert.equal(await row('web'), undefined);
  await writeFile(registry, JSON.stringify([{ root, state: 'archived' }]));
  await assert.rejects(methods.directory({ ...address(apiRow), ...top }), { reason: 'denied' });
  assert.deepEqual((await methods.projects({})).map(row => row.label), ['home']);
});
