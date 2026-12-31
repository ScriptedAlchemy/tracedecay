import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { chmod, cp, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from '@rstest/core';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Schema from 'effect/Schema';
import * as Scope from 'effect/Scope';
import { landCoast, type LandClaim } from '../../../../dashboard/src/workspaces/agents/squad/village/landClaims.ts';
import { gateLot, sharedRegions } from '../../../../dashboard/src/workspaces/agents/squad/village/worldPlan.ts';
import { createWorker } from '../../engine.ts';
import { dashboardLand } from '../../src/core/dashboardLand.ts';
import { dashboardProjectMethods, type DashboardReader as SessionReader } from '../../src/core/dashboardProjectData.ts';
import { openDashboardProjects } from '../../src/core/dashboardProjects.ts';
import { memberKey } from '../../src/core/repositoryMark.ts';
import { readFolders, seekCheckout } from '../../src/core/seekCheckout.ts';
import { hostReader } from '../../src/core/hostFiles.ts';
import { makeReadPolicy } from '../../src/core/readPolicy.ts';
import { checkoutMembers, folderCensus, maxMembers, proveMember, withheldCheckouts } from '../../src/core/memberCheckouts.ts';
import { listMembers } from '../../src/projectMembers.ts';
import { ProjectCodeQueryResult } from '../../src/core/projectCode.ts';
import { QueryFailure } from '../../src/core/queryFailure.ts';
import { MemberIdentity, Members, Places, RepositoryGraph, type StandaloneSurvey, Survey } from '../../src/core/survey.ts';
import { WorkerResult } from '../../src/lineage/definition.ts';
import { checkoutSessions as openSessions } from '../../standalone.ts';
import { nativeAddon } from '../engineResources.mjs';
import { hostReadFrames } from '../hostGitFixture.mjs';

type Target = { repositoryRoot?: string; submodule?: string[] };
type Page = typeof Survey.Type;
const isSurvey = Schema.is(Survey);
const isPlaces = Schema.is(Places);
const isMember = Schema.is(MemberIdentity);
const isCode = Schema.is(Schema.Union([ProjectCodeQueryResult, QueryFailure]));
const readState = Schema.decodeUnknownSync(Schema.Struct({ state: Schema.optionalKey(Schema.String) }));
type Address = { projectId: string; checkoutId: string };
type Checkout = {
  root: string; checkoutId: string; git: boolean; projectFolder?: string; mapId?: string;
};
type Listing = Address & { label: string; path?: string; within?: string; git: boolean };
type DashboardQueries = {
  projects(input: unknown): Promise<Listing[]>;
  directory(input: unknown): Promise<Page>;
  file(input: unknown): Promise<{ state: string; text: string }>;
  places(input: unknown): Promise<typeof Places.Type>;
  routes(input: unknown): Promise<unknown>;
  land(input: unknown): Promise<LandClaim & Address>;
};
type UseReader = <A, E>(checkout: Checkout, read: (reader: SessionReader) => Effect.Effect<A, E>) => Effect.Effect<A, unknown>;
const checkoutSessions = openSessions as unknown as (
  projects: { checkouts: readonly Checkout[] },
  saved: Pick<ReturnType<typeof dashboardLand>, 'lots'> | undefined,
  budget: number,
) => Effect.Effect<UseReader, unknown, Scope.Scope>;

function required<A>(value: A | undefined, message?: string): A {
  assert.ok(value !== undefined, message);
  return value;
}

const environmentId = 'fixture';
const api = createRequire(import.meta.url)(nativeAddon);
const env = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid',
  '-c', 'protocol.file.allow=always', ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] }).toString();

async function scratch(t: TestContext) {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'td-members-')));
  t.onTestFinished(() => rm(temp, { recursive: true, force: true }));
  return temp;
}
async function write(root: string, files: Record<string, string | Uint8Array>) {
  for (const [path, body] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), body);
  }
}
/** Every repository has the same two paths, and says its own name inside them. */
async function repository(root: string, name: string, more: Record<string, string | Uint8Array> = {}) {
  await mkdir(root, { recursive: true });
  git(root, 'init', '-q', '-b', 'main');
  await write(root, { 'src/app.ts': `export function run() { return '${name}'; }\n`, 'README.md': name, ...more });
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', name);
  return root;
}
const none = () => false;
function open(t: TestContext, workspaceRoot: string, cache?: Parameters<typeof createWorker>[2]) {
  const worker = createWorker({ workspaceRoot, projectId: 'fixture' }, api, cache);
  t.onTestFinished(() => worker.close());
  const surveyReply = (query: object = {}, at: Target = {}) => worker.query({ repositoryRoot: at.repositoryRoot, input: {
    survey: { environmentId, directory: '', offset: 0, branches: false, ...query }, ...(at.submodule && { submodule: at.submodule }) } });
  const survey = async (query?: object, at?: Target) => {
    const reply = await surveyReply(query, at);
    assert.ok(isSurvey(reply), JSON.stringify(reply));
    return reply;
  };
  const surveyState = async (query?: object, at?: Target) => readState(await surveyReply(query, at)).state;
  const members = (at: Target = {}) => worker.query({ repositoryRoot: at.repositoryRoot, input: {
    members: { environmentId }, ...(at.submodule && { submodule: at.submodule }) } }).then(Schema.decodeUnknownSync(Members));
  /** Every file and closed entrance that can be reached on foot from this checkout. */
  async function walk(at: Target = {}, label = '') {
    const found = { files: new Map<string, [string, number | undefined]>(), closed: new Map<string, string>() };
    const listed = await members(at), directories = [''];
    for (const directory of directories) for (let offset = 0, total = 1; offset < total; offset += 12) {
      const page = await survey({ directory, offset }, at);
      assert.equal(page.checkoutId, listed.checkoutId, JSON.stringify([label, directory, page]));
      total = page.total;
      for (const entry of page.entries) {
        // A folder is a neighbourhood with a gate. A file and another repository's entrance each have a lot.
        assert.ok(Number.isSafeInteger(entry.folder && !entry.repository ? entry.entrance?.row : entry.parcel), 'Every door has a permanent place');
        if (!entry.repository) {
          if (entry.folder) directories.push(entry.path);
          else found.files.set(label + entry.path, [page.checkoutId, entry.parcel]);
          continue;
        }
        if (entry.closed) {
          found.closed.set(label + entry.path, entry.closed);
          continue;
        }
        const member = required(listed.members.find(row => row.path === entry.path), entry.path);
        assert.equal(member.checkoutId, entry.checkoutId);
        const inner = await walk(member.kind === 'submodule' ? { ...at, submodule: [...at.submodule ?? [], entry.path] }
          : { repositoryRoot: join(at.repositoryRoot ?? workspaceRoot, entry.path) }, label + entry.path + '/');
        for (const [path, value] of inner.files) found.files.set(path, value);
        for (const [path, value] of inner.closed) found.closed.set(path, value);
      }
    }
    return found;
  }
  const memberReply = (at: Target = {}) => worker.query({ repositoryRoot: at.repositoryRoot, input: {
    member: { environmentId }, ...(at.submodule && { submodule: at.submodule }) } });
  const member = async (at?: Target) => {
    const reply = await memberReply(at);
    assert.ok(isMember(reply), JSON.stringify(reply));
    return reply;
  };
  const memberState = async (at?: Target) => Schema.decodeUnknownSync(QueryFailure)(await memberReply(at)).state;
  return { worker, survey, surveyState, members, member, memberState, walk };
}

test('a folder of repositories reaches every file, each in its own checkout, and nothing outside', async t => {
  const temp = await scratch(t), root = join(temp, 'project');
  await repository(join(root, 'api'), 'api');
  await repository(join(root, 'group/web'), 'web');
  const outside = await repository(join(temp, 'outside'), 'outside');
  await symlink(outside, join(root, 'escape'));
  // This `.git` file names a repository that knows nothing of the folder.
  await write(root, { 'notes/plan.md': 'plan', 'borrowed/.git': 'gitdir: ' + join(outside, '.git') + '\n', 'borrowed/secret.ts': '' });
  const { walk, survey, surveyState } = open(t, root);
  const { files, closed } = await walk();
  assert.deepEqual([...files.keys()].sort(), ['api/README.md', 'api/src/app.ts', 'group/web/README.md', 'group/web/src/app.ts', 'notes/plan.md']);
  assert.deepEqual([...closed], [['borrowed', 'unproven']]);
  assert.notEqual(required(files.get('api/src/app.ts'))[0], required(files.get('group/web/src/app.ts'))[0]);
  const page = await survey();
  assert.deepEqual([page.source, page.head, page.partial, page.count], ['workspace', null, true, 1]);
  // A page of files alone has no entrance on it.
  assert.deepEqual((await survey({ filesOnly: true })).entries.map(entry => entry.path), ['notes/plan.md']);
  assert.ok(!JSON.stringify(page).includes(temp));
  assert.equal((await survey({}, { repositoryRoot: join(root, 'api') })).head, git(join(root, 'api'), 'rev-parse', 'HEAD').trim());
  assert.equal(await surveyState({ directory: 'escape' }), 'unavailable');
});

test('submodules are walked through the checkout that records them, or say why not', async t => {
  const temp = await scratch(t);
  const leaf = await repository(join(temp, 'leaf'), 'leaf'), library = await repository(join(temp, 'library'), 'library');
  git(library, 'submodule', '--quiet', 'add', leaf, 'deep/leaf');
  git(library, 'commit', '-qm', 'leaf');
  const root = await repository(join(temp, 'host'), 'host');
  git(root, 'submodule', '--quiet', 'add', library, 'vendor/library');
  git(root, 'commit', '-qm', 'library');
  const { walk, survey, surveyState } = open(t, root);
  const before = await walk();
  assert.ok(before.files.has('vendor/library/src/app.ts'));
  assert.deepEqual([...before.closed], [['vendor/library/deep/leaf', 'not-initialised']]);
  git(root, 'submodule', '--quiet', 'update', '--init', '--recursive');
  assert.ok((await walk()).files.has('vendor/library/deep/leaf/src/app.ts'));

  // Only a path that the index records is a submodule. A folder, a file or a sibling is not.
  await repository(join(root, 'loose'), 'loose');
  for (const submodule of [['src'], ['README.md'], ['loose'], ['deep/leaf'], ['vendor/library', 'src']])
    assert.equal(await surveyState({}, { submodule }), 'unavailable', submodule.join());
  // Dropping the record withdraws the submodule even though its folder is still there.
  git(root, 'rm', '-q', '--cached', 'vendor/library');
  assert.equal(await surveyState({}, { submodule: ['vendor/library'] }), 'unavailable');
});

test('a submodule is the current checkout of its own repository, also beside a linked worktree', async t => {
  const temp = await scratch(t), library = await repository(join(temp, 'library'), 'library');
  const root = await repository(join(temp, 'host'), 'host');
  git(root, 'submodule', '--quiet', 'add', library, 'vendor/library');
  const { survey } = open(t, root), at = { submodule: ['vendor/library'] };
  const tips = (page: Page) => page.tips.map(({ name, checkoutId, worktree, current }) => ({ name, checkoutId, worktree, current }));
  const alone = await survey({}, at), own = { name: 'main', checkoutId: alone.checkoutId, worktree: 'library' };
  assert.deepEqual(tips(alone), [{ ...own, current: true }]);

  const linked = join(temp, 'linked');
  git(join(root, 'vendor/library'), 'worktree', 'add', '-q', '-b', 'other', linked);
  const beside = await survey({}, { repositoryRoot: linked }), other = { name: 'other', checkoutId: beside.checkoutId, worktree: 'linked' };
  assert.notEqual(other.checkoutId, own.checkoutId);
  assert.deepEqual(tips(await survey({}, at)), [{ ...own, current: true }, { ...other, current: false }]);
  assert.deepEqual(tips(beside), [{ ...other, current: true }, { ...own, current: false }]);
});

test('an answer read through T3 says that a submodule was not searched, and that a refused file could not be read', async t => {
  const temp = await scratch(t), library = await repository(join(temp, 'library'), 'library');
  const root = await repository(join(temp, 'host'), 'host', { 'refused.txt': 'run\n' });
  git(root, 'submodule', '--quiet', 'add', library, 'vendor/library');
  const { worker } = open(t, root);
  // T3 refuses a folder and a file it withholds in the same way.
  const refuse = (file: { path: string }) => file.path === 'refused.txt' ? { ...file, path: 'src' } : file;
  const host = hostReader(({ id, read }) => Effect.sync(() => {
    const query = read.checkoutBytes ? { checkoutBytes: { ...read.checkoutBytes, files: read.checkoutBytes.files.map(refuse) } } : read;
    for (const reply of hostReadFrames(query, root, env)) host.receive({ id, read: reply });
  }));
  const projectCode = { operation: 'callers', symbol: { name: 'run', filePath: 'src/app.ts' } };
  const answer = await Effect.runPromise(host.during(1, root,
    worker.read({ worktreePath: null, input: { projectCode } }) as Effect.Effect<any, unknown>, 1));
  assert.equal(answer.coverage.limitations.find((row: string) => row.startsWith('Not searched')),
    'Not searched: all files that Git ignores; submodules and other repositories: vendor/library; files that could not be read: refused.txt.');
});

test('a checkout keeps its key when the project moves or records it, and another repository there is noticed', async t => {
  const temp = await scratch(t), root = await repository(join(temp, 'project'), 'project');
  const library = await repository(join(temp, 'library'), 'library'), inner = await repository(join(root, 'inner'), 'inner');
  git(root, 'submodule', '--quiet', 'add', library, 'vendor/library');
  const keys = async (folder: string, at: Target = {}) => {
    const { members } = open(t, folder);
    const listing = await members(at);
    return [listing.key, Object.fromEntries(listing.members.map(({ path, key, kind }) => [path, [key, kind] as const]))] as const;
  };
  const [own, before] = await keys(root);
  assert.equal(own, '');
  assert.match(required(before.inner)[0], /^[a-f0-9]{64}$/);
  assert.notEqual(required(before.inner)[0], required(before['vendor/library'])[0]);
  // The checkout itself, read either way, answers with the key its entrance has.
  const first = await open(t, root).member({ repositoryRoot: inner });
  assert.equal(first.key, required(before.inner)[0]);
  assert.equal((await open(t, root).member({ submodule: ['vendor/library'] })).key, required(before['vendor/library'])[0]);
  git(root, 'add', 'inner');
  assert.deepEqual((await keys(root))[1], { ...before, inner: [required(before.inner)[0], 'submodule'] });

  const moved = join(temp, 'moved');
  await rename(root, moved);
  assert.deepEqual((await keys(moved))[1], { ...before, inner: [required(before.inner)[0], 'submodule'] });
  const at = { repositoryRoot: join(moved, 'inner') };
  assert.deepEqual((await open(t, moved).member(at)).checkout, first.checkout);
  await symlink(moved, join(temp, 'alias'));
  assert.equal((await open(t, join(temp, 'alias')).member(at)).key, first.key);

  // Another repository in the same place has the same key and another Git folder.
  await rename(at.repositoryRoot, join(temp, 'gone'));
  await repository(at.repositoryRoot, 'stranger');
  const stranger = await open(t, moved).member(at);
  assert.equal(stranger.key, first.key);
  assert.notEqual(required(stranger.checkout).id, required(first.checkout).id);
  assert.ok(!JSON.stringify([first, stranger]).includes(temp));
  git(at.repositoryRoot, 'worktree', 'add', '-q', join(moved, 'beside'));
  const beside = await open(t, moved).member({ repositoryRoot: join(moved, 'beside') });
  assert.equal(required(beside.checkout).linked, true);
  assert.notEqual(required(beside.checkout).id, required(stranger.checkout).id);
});

test('an original is found wherever it stands in the project, and one that may be hidden is not called gone', async t => {
  const temp = await scratch(t), root = await repository(join(temp, 'project'), 'project', { '.gitignore': 'build/\n' });
  const library = await repository(join(temp, 'library'), 'library');
  git(root, 'submodule', '--quiet', 'add', library, 'sub');
  const { member } = open(t, root), first = await repository(join(root, 'first'), 'first');
  const original = (await member({ repositoryRoot: first })).checkout, submodule = (await member({ submodule: ['sub'] })).checkout;
  const copy = join(root, 'copy');
  await cp(first, copy, { recursive: true });
  const ask = ({ id }: { id: string }) => Effect.runPromise(seekCheckout(root, id));
  await write(root, { 't3.json': '{ "ignoreRepositories": ["hidden", "sub"] }' });
  // Closed, ignored by Git, deeper than entrances go, and inside another repository.
  for (const place of ['hidden', 'build/a/b/c/d', '.cache/one', 'copy/inside']) {
    await mkdir(dirname(join(root, place)), { recursive: true });
    await rename(first, join(root, place));
    assert.equal(await ask(required(original)), 'here', place);
    await rename(join(root, place), first);
  }
  // A submodule's folder only points at its Git folder.
  git(copy, 'fetch', '-q', library, 'main');
  assert.equal(await ask(required(submodule)), 'here');
  await rename(first, join(temp, 'gone'));
  assert.equal(await ask(required(original)), 'gone');
  if (process.getuid?.() !== 0 && process.platform !== 'win32') {
    await mkdir(join(root, 'locked'));
    await chmod(join(root, 'locked'), 0);
    assert.equal(await ask(required(original)), 'unsure');
    await chmod(join(root, 'locked'), 0o700);
  }
});

test('a repository outside the project folder is known by its full path', async t => {
  const temp = await scratch(t), root = await repository(join(temp, 'a/project'), 'project');
  const outside = await repository(join(temp, 'outside'), 'outside');
  const key = async (folder: string, repositoryRoot: string) => (await open(t, folder).member({ repositoryRoot })).key;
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
  const { worker, survey, surveyState } = open(t, root);
  const at = { submodule: ['library'] };
  assert.equal((await survey({}, at)).total, 2);
  // The search runs in the engine. The folder goes away while it does.
  const { checkoutId, head } = await survey({}, at);
  const reading = worker.query({ worktreePath: null, input: { ...at, worldGraph: { environmentId, checkoutId, head, paths: ['src/app.ts'] } } });
  await rename(join(root, 'library'), join(temp, 'moved'));
  const answer = Schema.decodeUnknownSync(Schema.Union([RepositoryGraph, QueryFailure]))(await reading);
  assert.ok(answer.state === 'unavailable' || answer.state === 'stale', JSON.stringify(answer));
  assert.equal(await surveyState({}, at), 'unavailable');
});

test('a link or a pointer to another repository proves nothing', async t => {
  const temp = await scratch(t), root = join(temp, 'project');
  const outside = await repository(join(temp, 'outside'), 'outside');
  // Git would accept both folders as checkouts of a repository that is not theirs.
  for (const name of ['linked', 'pointing']) await write(root, { [name + '/notes.md']: 'mine' });
  await cp(join(outside, '.git'), join(temp, 'elsewhere'), { recursive: true });
  git(temp, '--git-dir', join(temp, 'elsewhere'), 'config', 'core.worktree', join(root, 'linked'));
  await symlink(join(temp, 'elsewhere'), join(root, 'linked/.git'));
  await write(root, { 'pointing/.git/HEAD': 'ref: refs/heads/main\n', 'pointing/.git/commondir': join(outside, '.git') + '\n' });
  for (const name of ['linked', 'pointing']) {
    assert.equal(git(join(root, name), 'rev-parse', '--show-toplevel').trim(), join(root, name));
    assert.deepEqual(await Effect.runPromise(proveMember(root, name)), { closed: 'unproven' }, name);
  }
});

test('a link in place of a repository, or on the way to it, is said to lead outside', async t => {
  const temp = await scratch(t), library = await repository(join(temp, 'library'), 'library');
  const root = await repository(join(temp, 'host'), 'host');
  git(root, 'submodule', '--quiet', 'add', library, 'own');
  git(root, 'submodule', '--quiet', 'add', library, 'group/own');
  const { members, surveyState } = open(t, root);
  assert.deepEqual((await members()).members.map(row => [row.path, row.closed]), [['group/own', undefined], ['own', undefined]]);
  for (const name of ['own', 'group']) {
    await rename(join(root, name), join(temp, 'moved-' + name));
    await symlink(join(temp, 'moved-' + name), join(root, name));
  }
  await symlink(join(temp, 'nowhere'), join(root, 'dangling'));
  assert.deepEqual(await Effect.runPromise(proveMember(root, 'dangling')), { closed: 'outside' });
  for (const path of ['own', 'group/own']) {
    assert.deepEqual(await Effect.runPromise(proveMember(root, path)), { closed: 'outside' }, path);
    assert.equal(await surveyState({}, { submodule: [path] }), 'unavailable', path);
  }
});

test('a submodule that is dropped while it is read gives no answer', async t => {
  const temp = await scratch(t), library = await repository(join(temp, 'library'), 'library');
  const root = await repository(join(temp, 'host'), 'host');
  git(root, 'submodule', '--quiet', 'add', library, 'library');
  let drop = () => {};
  // The survey asks for its earlier lots halfway through.
  const lots = { previous: async () => { drop(); return undefined; }, save: async () => true };
  const { survey } = open(t, root, { lots, map: 'fixture' });
  assert.equal((await survey({}, { submodule: ['library'] })).total, 2);
  await write(join(root, 'library'), { 'new.ts': '' });
  let dropped = false;
  drop = () => { git(root, 'update-index', '--force-remove', 'library'); dropped = true; };
  const again = open(t, root, { lots, map: 'fixture' });
  assert.equal(await again.surveyState({}, { submodule: ['library'] }), 'unavailable');
  assert.ok(dropped);
});

test('limits leave out whole folders and count what they refuse', async t => {
  const temp = await scratch(t), root = join(temp, 'project');
  await write(root, Object.fromEntries(Array.from({ length: 40 }, (_, i) => ['big/' + i + '.md', ''])));
  await write(root, { 'top.md': '' });
  const { files, limited } = await Effect.runPromise(folderCensus(root, none, { files: 100, entries: 20 }));
  // A `.git` among the names that were not read would make every other name another checkout's.
  assert.deepEqual([files, limited], [['top.md'], true]);
  assert.equal((await Effect.runPromise(folderCensus(root, none, { files: 5, entries: 100 }))).files.length, 5);

  const many = join(temp, 'many');
  for (let i = 0; i < maxMembers + 2; i++) {
    await mkdir(join(many, 'r' + String(i).padStart(3, '0')), { recursive: true });
    await symlink(temp, join(many, 'r' + String(i).padStart(3, '0'), '.git'));
  }
  const { rows } = await Effect.runPromise(folderCensus(many, none));
  assert.deepEqual(rows.filter(row => row.closed === 'limit').map(row => row.path), ['r128', 'r129']);
});

test('broken markers and linked worktrees leave room for a deeper repository', async t => {
  const temp = await scratch(t), root = join(temp, 'many');
  const web = await repository(join(root, 'deep/web'), 'web');
  git(web, 'worktree', 'add', '-q', '--detach', join(root, 'linked'));
  for (let i = 0; i < maxMembers - 1; i++) {
    const folder = join(root, 'r' + i);
    await mkdir(folder, { recursive: true });
    if (i % 2) await symlink(temp, join(folder, '.git'));
    else await mkdir(join(folder, '.git'));
  }
  const { rows } = await Effect.runPromise(folderCensus(root, none));
  assert.ok(rows.find(row => row.path === 'deep/web')?.checkout);
});

test('a repository that t3.json ignores stays closed however it is found', async t => {
  const temp = await scratch(t), library = await repository(join(temp, 'library'), 'library');
  const inner = await repository(join(temp, 'inner'), 'inner');
  git(inner, 'submodule', '--quiet', 'add', library, 'deep');
  git(inner, 'commit', '-qm', 'deep');
  const root = await repository(join(temp, 'project'), 'project', { 'was/a.ts': 'export function wasted() { return 1; }\n', 'odd/b.ts': 'export const b = 1;\n', 'plain/c.ts': 'export function plainly() { return 1; }\n' });
  git(root, 'submodule', '--quiet', 'add', library, 'private/module');
  git(root, 'submodule', '--quiet', 'add', inner, 'inner');
  git(root, 'submodule', '--quiet', 'update', '--init', '--recursive');
  for (const name of ['embedded', 'loose', 'was', 'open']) await repository(join(root, name), name);
  git(root, 'add', 'embedded');
  // T3 allows comments and trailing commas here. `private` covers everything below it.
  await write(root, { 't3.json': '{ // kept apart\n "ignoreRepositories": ["private", "embedded/", "./loose", "was", "inner/deep", "odd", "plain",], }',
    'odd/.git': 'gitdir: /nowhere\n' });
  const { survey, surveyState, members, memberState, worker } = open(t, root);
  const rows = (await members()).members;
  assert.deepEqual(rows.filter(row => row.closed).map(row => row.path).sort(), ['embedded', 'loose', 'odd', 'private/module', 'was']);
  for (const row of rows.filter(row => row.closed))
    assert.deepEqual([row.closed, row.checkoutId, row.generation], ['not-listed', undefined, undefined], row.path);
  assert.deepEqual((await members({ submodule: ['inner'] })).members.map(row => [row.path, row.closed]), [['deep', 'not-listed']]);
  const page = await survey();
  for (const path of ['embedded', 'loose', 'was']) {
    const entry = required(page.entries.find(entry => entry.path === path), path);
    assert.deepEqual([entry.closed, entry.checkoutId, entry.files], ['not-listed', undefined, 0], path);
  }
  assert.ok(page.entries.find(entry => entry.path === 'open')?.checkoutId);
  for (const submodule of [['private/module'], ['embedded'], ['inner', 'deep']]) {
    assert.equal(await surveyState({}, { submodule }), 'unavailable', submodule.join());
    assert.equal(await memberState({ submodule }), 'unavailable', submodule.join());
  }
  // Nor through the files the project's index still names, or a linked worktree of the project.
  assert.deepEqual((await survey({ search: 'a.ts' })).entries.map(entry => entry.path), []);
  const places = async (request: object) => {
    const reply = await worker.query({ worktreePath: null, input: {
      worldPlaces: { environmentId, checkoutId: page.checkoutId, head: page.head, ...request },
    } });
    assert.ok(isPlaces(reply), JSON.stringify(reply));
    return reply;
  };
  for (const path of ['was/a.ts', 'odd/b.ts']) assert.equal((await places({ path })).state, 'unavailable', path);
  const code = async (projectCode: unknown) => JSON.stringify(await worker.query({ worktreePath: null, input: { projectCode } }));
  assert.ok((await code({ operation: 'search', text: 'plainly', limit: 10 })).includes('plain/c.ts'));
  assert.ok(!(await code({ operation: 'search', text: 'wasted', limit: 10 })).includes('was/a.ts'));
  assert.equal(JSON.parse(await code({ operation: 'symbols', filePath: 'was/a.ts', limit: 10 })).state, 'unavailable');
  const lineage = (filePath: string) => worker.query({ worktreePath: null, input: { codeLineage: { filePath, postimages: [] } } })
    .then(Schema.decodeUnknownSync(Schema.Union([WorkerResult, QueryFailure])));
  assert.notEqual((await lineage('plain/c.ts')).state, (await lineage('was/a.ts')).state);
  const span = async (path: string, text: string) => (await places({
    path, source: true, startLine: 1, endLine: 1, digest: createHash('sha256').update(text).digest('hex'),
  })).state;
  assert.equal(await span('plain/c.ts', 'export function plainly() { return 1; }\n'), 'source');
  assert.equal(await span('was/a.ts', 'export function wasted() { return 1; }\n'), 'unavailable');
  // A plain folder is no repository, so naming it leaves nothing out.
  assert.equal((await places({ path: 'plain/c.ts' })).state, 'page');
  assert.ok(!JSON.stringify(await places({ search: 'wasted' })).includes('was/a.ts'));
  const linked = join(await scratch(t), 'linked');
  git(root, 'worktree', 'add', '-q', linked, '-b', 'linked');
  for (const name of ['loose', 'extra']) await repository(join(linked, name), name);
  const linkedSurvey = () => worker.query({ worktreePath: linked, input: {
    survey: { environmentId, directory: '', offset: 0, branches: false },
  } }).then(Schema.decodeUnknownSync(Survey));
  const there = await linkedSurvey();
  const loose = required(there.entries.find(entry => entry.path === 'loose'));
  assert.deepEqual([loose.closed, loose.checkoutId], ['not-listed', undefined]);

  await write(root, { 't3.json': '{ "ignoreRepositories": [".."] }' });
  assert.ok((await members()).members.every(row => row.closed === 'not-listed'));
  const all = await linkedSurvey();
  assert.deepEqual(all.entries.filter(entry => entry.repository && !entry.closed), []);
  await write(root, { 't3.json': '{ "ignoreRepositories": ["../project-two", "innermost"] }' });
  assert.ok((await survey({}, { submodule: ['inner'] })).total);
  const withheld = await Effect.runPromise(withheldCheckouts(root));
  assert.deepEqual((await Effect.runPromise(checkoutMembers(root, withheld))).rows.filter(row => row.closed), []);
});

test('an ignored submodule stays closed however its path is spelled', async t => {
  const temp = await scratch(t), library = await repository(join(temp, 'library'), 'library');
  const root = await repository(join(temp, 'project'), 'project');
  for (const path of ['vendor/plain', 'vendor/Priv\u00e9']) git(root, 'submodule', '--quiet', 'add', library, path);
  await symlink('vendor', join(root, 'alias'));
  await symlink(root, join(temp, 'linked'));
  // Another case or Unicode form is the same folder only where the disk says so.
  const same = async (path: string) => await realpath(join(root, path)).then(() => true, () => false);
  const spellings: [string, string][] = [['vendor/plain', 'alias/plain'], ['vendor/plain', join(temp, 'linked/vendor/plain')]];
  if (await same('vendor/PLAIN')) spellings.push(['vendor/plain', 'Vendor/PLAIN']);
  if (await same('vendor/Prive\u0301')) spellings.push(['vendor/Priv\u00e9', 'vendor/Prive\u0301']);
  for (const project of [root, join(temp, 'linked')]) for (const [path, spelled] of spellings) {
    await write(root, { 't3.json': JSON.stringify({ ignoreRepositories: [spelled] }) });
    const { surveyState, members } = open(t, project);
    assert.deepEqual((await members()).members.map(row => [row.path, row.closed]).filter(([, closed]) => closed), [[path, 'not-listed']], spelled);
    assert.equal(await surveyState({}, { submodule: [path] }), 'unavailable', spelled);
  }
});

test('a repository deep inside tracked folders keeps its names to itself', async t => {
  const temp = await scratch(t), deep = 'one/two/three/four';
  const root = await repository(join(temp, 'project'), 'project', { [deep + '/tracked.ts']: '', 'one/two/three/beside.ts': '' });
  await repository(join(root, deep), 'nested', { 'later.ts': '' });
  const { survey, surveyState, members } = open(t, root);
  for (const ignored of [[], [deep]]) {
    await write(root, { 't3.json': JSON.stringify({ ignoreRepositories: ignored }) });
    assert.deepEqual((await members()).members.map(row => [row.path, row.closed]), [[deep, ignored.length ? 'not-listed' : undefined]]);
    for (const search of ['tracked', 'later']) assert.deepEqual((await survey({ search })).entries, [], search);
    assert.equal(await surveyState({ directory: deep }), 'unavailable');
    assert.deepEqual((await survey({ search: 'beside' })).entries.map(entry => entry.path), ['one/two/three/beside.ts']);
  }
});

test('a tracked folder that becomes a repository belongs to that repository alone', async t => {
  const temp = await scratch(t);
  const root = await repository(join(temp, 'outer'), 'outer', { 'part/a.ts': 'export const partial = 1;\n', 'part/b/c.ts': '', 'z.ts': '', 'broken/kept.ts': '' });
  const { walk, survey, surveyState } = open(t, root);
  const before = await walk();
  assert.equal((await survey()).count, 6);
  git(join(root, 'part'), 'init', '-q', '-b', 'main');
  git(join(root, 'part'), 'add', '-A');
  git(join(root, 'part'), 'commit', '-qm', 'own');
  await write(root, { 'part/loose.ts': '', 'broken/.git': 'gitdir: /nowhere\n' });
  const { files, closed } = await walk();
  assert.deepEqual([...files.keys()].sort(), [...before.files.keys(), 'part/loose.ts'].sort());
  // An unusable `.git` hides nothing that this checkout tracks.
  assert.deepEqual([...closed], []);
  const page = await survey();
  assert.equal(page.count, 4);
  assert.ok(page.entries.find(entry => entry.path === 'part')?.checkoutId);
  assert.equal(await surveyState({ directory: 'part' }), 'unavailable');
  assert.deepEqual((await survey({ search: 'a.ts' })).entries, []);
  for (const [path, door] of files) if (!path.startsWith('part/')) assert.deepEqual(door, before.files.get(path), path);
});

test('a bare repository is one closed entrance', async t => {
  const temp = await scratch(t), folder = join(temp, 'folder'), source = await repository(join(folder, 'api'), 'api');
  const checkout = await repository(join(temp, 'checkout'), 'checkout');
  git(temp, 'clone', '-q', '--bare', source, join(folder, 'mirror.git'));
  git(temp, 'clone', '-q', '--bare', source, join(checkout, 'a/b/c/mirror.git'));
  // Tests keep bare repositories as ordinary tracked files.
  git(temp, 'clone', '-q', '--bare', source, join(checkout, 'fixture.git'));
  git(checkout, 'add', 'fixture.git');
  const plain = await open(t, folder).walk();
  assert.deepEqual([...plain.closed], [['mirror.git', 'bare']]);
  assert.deepEqual([...plain.files.keys()].sort(), ['api/README.md', 'api/src/app.ts']);
  const { files, closed } = await open(t, checkout).walk();
  assert.deepEqual([...closed], [['a/b/c/mirror.git', 'bare']]);
  assert.ok(files.has('fixture.git/HEAD'));
  assert.ok(![...files.keys()].some(path => path.startsWith('a/')));

  // Nor is code inside it found, or read by its path. What this checkout tracks is its own.
  const hook = (name: string) => `export function ${name}() { return 1; }\n`, bare = 'a/b/c/mirror.git/hooks/deploy.ts', own = 'fixture.git/hooks/deploy.ts';
  await write(checkout, { [bare]: hook('hidden'), [own]: hook('shown') });
  git(checkout, 'add', own);
  const { worker, survey } = open(t, checkout);
  const page = await survey();
  const places = async (request: object) => {
    const reply = await worker.query({ worktreePath: null, input: {
      worldPlaces: { environmentId, checkoutId: page.checkoutId, head: page.head, ...request },
    } });
    assert.ok(isPlaces(reply), JSON.stringify(reply));
    return reply;
  };
  const code = async (text: string) => {
    const answer = await worker.query({ worktreePath: null, input: { projectCode: { operation: 'search', text, limit: 10 } } });
    assert.ok(isCode(answer), JSON.stringify(answer));
    return JSON.stringify('nodes' in answer ? answer.nodes : []);
  };
  for (const [path, name, open] of [[bare, 'hidden', false], [own, 'shown', true]] as const) {
    assert.equal((await places({ path })).state === 'page', open, path);
    assert.equal(JSON.stringify(await places({ search: name })).includes(path), open, path);
    assert.equal((await code(name)).includes(path), open, path);
    const policy = await Effect.runPromise(makeReadPolicy(checkout));
    assert.equal(await Effect.runPromise(policy.classify(path)), open ? 'tracked' : 'outside');
  }
});

test('an ignored bare repository stays closed on every route, even where the project tracks it', async t => {
  const temp = await scratch(t), root = await repository(join(temp, 'home'), 'home');
  const bare = ['fixture.git', 'a/b/c/fixture.git'], hook = 'export function hooked() { return 1; }\n';
  for (const path of bare) {
    git(root, 'init', '-q', '--bare', path);
    await write(root, { [path + '/hooks/deploy.ts']: hook });
  }
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'fixtures');
  const methods = await dashboard(t, root, temp);
  const { projectId, checkoutId } = required((await methods.projects({}))[0]);
  const { survey, surveyState, members, worker } = open(t, root);
  for (const ignored of [false, true]) {
    await write(root, { 't3.json': JSON.stringify({ ignoreRepositories: ignored ? bare : [] }) });
    const page = await survey();
    assert.equal((await survey({ search: 'deploy' })).entries.length, ignored ? 0 : 2);
    assert.deepEqual((await members()).members.map(row => [row.path, row.closed]), ignored ? [...bare].sort().map(path => [path, 'not-listed']) : []);
    const answer = await worker.query({ worktreePath: null, input: { projectCode: { operation: 'search', text: 'hooked', limit: 10 } } });
    assert.ok(isCode(answer), JSON.stringify(answer));
    const code = JSON.stringify('nodes' in answer ? answer.nodes : []);
    const { head } = await methods.directory({ projectId, checkoutId, directory: '', offset: 0, branches: false });
    for (const path of bare) {
      const file = path + '/hooks/deploy.ts';
      assert.equal(code.includes(file), !ignored, file);
      const read = await methods.file({ projectId, checkoutId, path: file, head, startLine: 1, endLine: 1 });
      assert.equal(read.state, ignored ? 'boundary' : 'source', file);
      assert.equal((await methods.places({ projectId, checkoutId, head, path: file })).state, ignored ? 'unavailable' : 'page', file);
      const place = Schema.decodeUnknownSync(Places)(await worker.query({
        worktreePath: null, input: { worldPlaces: { environmentId, checkoutId: page.checkoutId, head: page.head, path: file } },
      }));
      assert.equal(place.state, ignored ? 'unavailable' : 'page', file);
      assert.equal(await surveyState({ directory: path }), ignored ? 'unavailable' : undefined, path);
    }
  }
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

test('a hosted worker trusts complete decisions only and isolates successive reads', async t => {
  const temp = await scratch(t), root = await repository(join(temp, 'project'), 'town');
  const library = await repository(join(temp, 'library'), 'library');
  git(root, 'submodule', '--quiet', 'add', library, 'vendor/library');
  // The host includes this path, despite what the local file would say.
  await write(root, { 't3.json': '{"ignoreRepositories":["vendor"]}' });
  const { readFile } = fs;
  let configurationReads = 0;
  fs.readFile = new Proxy(readFile, {
    apply(target, receiver, args) {
      if (args[0] === join(root, 't3.json')) configurationReads++;
      return Reflect.apply(target, receiver, args);
    },
  });
  syncBuiltinESMExports();
  t.onTestFinished(() => {
    fs.readFile = readFile;
    syncBuiltinESMExports();
  });
  const { worker } = open(t, root);
  let id = 0;
  let response: unknown;
  const sent: (readonly string[])[] = [];
  const host = hostReader(frame => Effect.sync(() => {
    assert.equal(frame.id, id);
    sent.push(frame.read.checkoutExclusions!.paths);
    host.receive({ id: id - 1, read: { state: 'ready', decisions: ['included'] } });
    host.receive({ id, read: response });
  }));
  const read = (reply: unknown) => {
    response = reply;
    id++;
    const query = worker.readWithin({ input: { members: { environmentId } } }) as Effect.Effect<typeof Members.Type, Error>;
    return Effect.runPromise(host.during(id, root, query).pipe(Effect.timeout('5 seconds')));
  };
  const included = await read({ state: 'ready', decisions: ['included'] });
  assert.deepEqual(included.members.map(({ path, closed }: { path: string; closed?: string }) => [path, closed]),
    [['vendor/library', undefined]]);
  for (const reply of [{ state: 'ready', decisions: [] }, { state: 'ready', decisions: ['unknown'] },
    { state: 'unavailable' }, null]) {
    await assert.rejects(read(reply), /checkout exclusions are unavailable/);
  }
  const excluded = await read({ state: 'ready', decisions: ['excluded'] });
  assert.deepEqual(excluded.members.map(({ path, closed }: { path: string; closed?: string }) => [path, closed]),
    [['vendor/library', 'not-listed']]);
  assert.deepEqual(sent, Array.from({ length: 6 }, () => ['vendor/library']));
  assert.equal(configurationReads, 0);
});

test('a member claims land of its own without taking a gate on the quay', () => {
  const coast = landCoast();
  const settle = (id: string, files: number, inner = false) => {
    coast.adopt(id, coast.propose(id, files, 0, false, inner));
    return required(coast.get(id));
  };
  const claims = [['one', settle('one', 40)], ['one/api', settle('one/api', 300, true)], ['one/web', settle('one/web', 9, true)], ['two', settle('two', 40)]] as const;
  assert.deepEqual([claims[0][1].gate, claims[3][1].gate], [0, 1]);
  const table = sharedRegions(claims);
  assert.equal(table.land.size, 4);
  for (const id of ['one/api', 'one/web']) {
    // Its entrance is the free lot on its own first shore.
    assert.equal(required(gateLot(table, id)).parcel, 0);
    assert.equal(new Set(claims.map(([other]) => required(gateLot(table, other)).lane + ':' + required(gateLot(table, other)).parcel)).size, 4);
  }
});

test('T3 decides which repositories belong, and equal names never join', async t => {
  const temp = await scratch(t), root = join(temp, 'project');
  const one = await repository(join(root, 'one/app'), 'one'), two = await repository(join(root, 'two/app'), 'two');
  await repository(join(root, 'left-out'), 'left-out');
  const extra = await repository(join(temp, 'extra'), 'extra');
  const { worker, members } = open(t, root);
  const id = (n: number) => String(n).repeat(64) + '.' + 'a'.repeat(64);
  const offered = new Map([[id(1), two], [id(2), one], [id(3), extra]]);
  const list = (project: string) => Effect.runPromise(listMembers({ environmentId, projectId: project },
    [...offered.keys()].map(id => ({ id, name: 'app' })), ({ repository, submodule }, input) => {
      const repositoryRoot = repository && offered.get(repository);
      return repository && !repositoryRoot ? Effect.fail('withdrawn')
        : Effect.promise(() => worker.query({ repositoryRoot, input: { ...input, ...(submodule && { submodule }) } }));
    }));
  const listing = await list('first');
  assert.equal(listing.checkoutId, (await members()).checkoutId);
  const by = (path: string) => required(listing.members.find(row => row.path === path), path);
  assert.deepEqual([by('one/app').repository, by('two/app').repository], [id(2), id(1)]);
  assert.equal(by('left-out').closed, 'not-listed');
  assert.equal(by('left-out').repository, undefined);
  assert.equal(required(listing.members.find(row => row.repository === id(3))).path, undefined);
  assert.ok(!JSON.stringify(listing).includes(temp));
  // T3 also lists a nested repository that the index records without .gitmodules. It is one checkout.
  const nested = await repository(join(two, 'nested'), 'nested');
  offered.set(id(4), nested);
  const twice = async (project: string) => (await list(project)).members.filter(row => row.checkoutId && row.path === 'nested');
  const [loose] = await twice('third');
  git(two, 'add', 'nested');
  assert.deepEqual(await twice('fourth'), [loose]);
  assert.equal(required(loose).repository, id(4));
  // A stale positive roster cannot override a more recent exclusion from the worker.
  await write(root, { 't3.json': '{ "ignoreRepositories": ["one/app", "left-out"] }' });
  const chosen = await list('fifth');
  assert.deepEqual(['one/app', 'left-out'].map(path => required(chosen.members.find(row => row.path === path), path).repository), [undefined, undefined]);
  assert.equal(required(chosen.members.find(row => row.path === 'one/app')).closed, 'not-listed');
  await rm(join(root, 't3.json'));
  offered.delete(id(1));
  assert.equal(required((await list('second')).members.find(row => row.path === 'two/app')).closed, 'not-listed');
});

/** The standalone dashboard's own methods over real readers. */
async function dashboard(t: TestContext, root: string, temp: string, registry?: string, listing = () => {}) {
  const opened = await Effect.runPromise(openDashboardProjects(root, registry));
  const projects = { ...opened, list: () => { listing(); return opened.list(); } };
  const store = dashboardLand({ map: join(temp, 'map.sqlite') }, projects.checkouts, reason => assert.fail(reason));
  const scope = await Effect.runPromise(Scope.make());
  t.onTestFinished(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  const useReader = await Effect.runPromise(Scope.provide(checkoutSessions(projects, store, 20_000), scope));
  const invalid = () => Object.assign(new Error('invalid'), { reason: 'invalid-input' });
  return dashboardProjectMethods(projects, useReader, <A, E>(operation: (input: unknown) => Effect.Effect<A, E>) =>
    (input: unknown) => Effect.runPromise(operation(input)), invalid, store) as DashboardQueries;
}

test('the standalone dashboard opens a folder of repositories and withdraws them with it', async t => {
  const temp = await scratch(t), root = join(temp, 'project');
  await repository(join(root, 'api'), 'api');
  await repository(join(root, 'web'), 'web');
  await write(root, { 'todo.txt': 'one' });
  git(temp, 'clone', '-q', '--bare', join(root, 'api'), join(root, 'mirror.git'));
  const home = await repository(join(temp, 'home'), 'home');
  const registry = join(temp, 'projects.json');
  await writeFile(registry, JSON.stringify([{ root, state: 'active' }]));
  const methods = await dashboard(t, home, temp, registry);
  const row = async (label: string) => (await methods.projects({})).find(row => row.label === label);
  const address = ({ projectId, checkoutId }: Address) => ({ projectId, checkoutId });
  const top = { directory: '', offset: 0, branches: false };

  const folder = required(await row('project')), apiRow = required(await row('api')), web = required(await row('web'));
  assert.deepEqual([folder.git, apiRow.within, apiRow.path], [false, folder.checkoutId, 'api']);
  const page = await methods.directory({ ...address(folder), ...top });
  assert.deepEqual(page.entries.map(entry => [entry.path, !!entry.repository]).sort(), [['api', true], ['mirror.git', true], ['todo.txt', false], ['web', true]]);
  // The same path in two repositories is two files.
  const text = async (project: Listing) => {
    const { head } = await methods.directory({ ...address(project), ...top });
    return (await methods.file({ ...address(project), path: 'src/app.ts', head, startLine: 1, endLine: 1 })).text;
  };
  assert.match(await text(apiRow), /'api'/);
  assert.match(await text(web), /'web'/);
  // Making the folder above a repository gives its files a revision, but not one of this folder.
  git(temp, 'init', '-q');
  git(temp, 'add', 'project/todo.txt');
  git(temp, 'commit', '-qm', 'above');
  const head = git(temp, 'rev-parse', 'HEAD').trim();
  for (const read of [
    () => methods.file({ ...address(folder), path: 'todo.txt', head, startLine: 1, endLine: 1 }),
    () => methods.places({ ...address(folder), head, path: 'todo.txt' }),
    () => methods.routes({ ...address(folder), head, paths: ['todo.txt'] }),
  ]) await assert.rejects(read, { reason: 'unavailable' });
  await rm(join(temp, '.git'), { recursive: true });

  const places: Record<string, LandClaim> = {};
  for (const project of [folder, apiRow, web]) places[project.label] = await methods.land(address(project));
  await repository(join(root, 'aaa'), 'aaa');
  const added = await methods.land(address(required(await row('aaa'))));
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

test('a folder cannot readmit a withdrawn or archived checkout through discovery', async t => {
  const temp = await scratch(t), root = join(temp, 'project');
  const direct = await repository(join(root, 'direct'), 'direct');
  const archived = await repository(join(root, 'archived'), 'archived');
  const member = await repository(join(root, 'member'), 'member');
  const registry = join(temp, 'projects.json');
  await writeFile(registry, JSON.stringify([{ root: direct, state: 'active' }, { root: archived, state: 'archived' }]));
  const methods = await dashboard(t, root, temp, registry);
  const labels = async () => (await methods.projects({})).map(row => row.label).sort();
  const address = ({ projectId, checkoutId }: Address) => ({ projectId, checkoutId });
  const initial = await methods.projects({});
  const selected = address(required(initial.find(row => row.label === 'direct')));
  const sibling = address(required(initial.find(row => row.label === 'member')));
  assert.deepEqual(await labels(), ['direct', 'member', 'project']);
  await writeFile(registry, '[]');
  assert.deepEqual(await labels(), ['member', 'project']);
  await assert.rejects(methods.land(selected), { reason: 'denied' });
  await methods.land(sibling);
  await writeFile(registry, JSON.stringify([{ root: member, state: 'archived' }]));
  await assert.rejects(methods.land(sibling), { reason: 'denied' });
  assert.deepEqual(await labels(), ['project']);
});

for (const [when, first, later] of [
  ['archived at launch', 'archived', 'archived'],
  ['archived at launch and then removed', 'archived', null],
  ['archived while the dashboard runs', 'active', 'archived'],
  ['removed while the dashboard runs', 'active', null],
] as const) test(`a plain folder ${when} closes the repositories in it to a wider grant`, async t => {
  const temp = await scratch(t), root = join(temp, 'project'), folder = join(root, 'team');
  await repository(join(folder, 'api'), 'api');
  await repository(join(folder, 'deep', 'web'), 'web');
  const kept = await repository(join(folder, 'kept'), 'kept');
  // Only the start of its name is the same.
  await repository(join(root, 'team-tools'), 'tools');
  const registry = join(temp, 'projects.json');
  const save = (state: string | null) => writeFile(registry, JSON.stringify([
    ...(state ? [{ root: folder, state }] : []), { root: kept, state: 'active' }]));
  await save(first);
  const methods = await dashboard(t, root, temp, registry);
  const address = ({ projectId, checkoutId }: Address) => ({ projectId, checkoutId });
  const labels = (rows: Listing[]) => rows.map(row => row.label).sort();
  const open = ['kept', 'project', 'team-tools'];
  const before = await methods.projects({});
  assert.deepEqual(labels(before), first === 'active' ? ['api', 'kept', 'project', 'team', 'team-tools', 'web'] : open);
  await save(later);
  // A page that is still open is refused before anything is listed again.
  for (const row of before.filter(row => !open.includes(row.label)))
    await assert.rejects(methods.land(address(row)), { reason: 'denied' }, row.label);
  for (const row of before.filter(row => open.includes(row.label))) await methods.land(address(row));
  assert.deepEqual(labels(await methods.projects({})), open);
});

test('a nested folder keeps its own repositories when a wider grant is withdrawn', async t => {
  const temp = await scratch(t), root = join(temp, 'project'), team = join(root, 'team');
  const kept = join(team, 'kept'), registry = join(temp, 'projects.json');
  await repository(join(kept, 'api'), 'api');
  const save = (state: string) => writeFile(registry, JSON.stringify([
    { root: team, state }, { root: kept, state: 'active' }]));
  await save('active');
  const methods = await dashboard(t, root, temp, registry);
  const rows = await methods.projects({});
  const api = rows.find(row => row.label === 'api');
  assert.ok(api);
  assert.equal(api.within, required(rows.find(row => row.label === 'kept')).checkoutId);
  const address = { projectId: api.projectId, checkoutId: api.checkoutId };
  await methods.land(address);
  await save('archived');
  // A refresh must not be needed to rediscover the same repository.
  await methods.land(address);
  assert.deepEqual((await methods.projects({})).map(row => row.label).sort(), ['api', 'kept', 'project']);
});

test('a plain folder that was never granted closes its repositories once it is archived', async t => {
  const temp = await scratch(t), root = join(temp, 'project'), folder = join(root, 'team');
  await repository(join(folder, 'api'), 'api');
  const registry = join(temp, 'projects.json');
  await writeFile(registry, '[]');
  const methods = await dashboard(t, root, temp, registry);
  const { projectId, checkoutId } = required((await methods.projects({})).find(row => row.label === 'api'));
  await writeFile(registry, JSON.stringify([{ root: folder, state: 'archived' }]));
  await assert.rejects(methods.land({ projectId, checkoutId }), { reason: 'denied' });
  assert.deepEqual((await methods.projects({})).map(row => row.label), ['project']);
});

test('land for a repository inside a project does not list the whole project again', async t => {
  const temp = await scratch(t), root = join(temp, 'project');
  for (const name of ['api', 'web']) await repository(join(root, name), name);
  let listings = 0;
  const methods = await dashboard(t, root, temp, undefined, () => { listings++; });
  const [project, ...inner] = await methods.projects({});
  const claims: [string, LandClaim][] = [];
  for (const { projectId, checkoutId } of [required(project), ...inner]) claims.push([checkoutId, await methods.land({ projectId, checkoutId })]);
  assert.equal(listings, 2, 'Once for the page and once for the project');
  assert.equal(sharedRegions(claims).land.size, 3);
  assert.deepEqual(claims.map(([, { gate }]) => gate >= 2 ** 20), [false, true, true]);
});

test('a failed checkout scan interrupts and drains sibling readers before returning', { timeout: 5000 }, async () => {
  const started = Promise.withResolvers<void>();
  let first = true, closed = false;
  const scan = readFolders(2, async (signal: AbortSignal) => {
    if (first) {
      first = false;
      await started.promise;
      throw new Error('directory read failed');
    }
    started.resolve();
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    await new Promise(resolve => setImmediate(resolve));
    closed = true;
  });
  await assert.rejects(Effect.runPromise(scan), /directory read failed/);
  assert.ok(closed);
});

test('a cancelled read leaves a folder without Git open for the next one', async t => {
  const temp = await scratch(t), root = join(temp, 'folder');
  await write(root, { 'notes.md': '' });
  const checkouts = [{ root, projectFolder: root, git: false, checkoutId: createHash('sha256').update(root).digest('hex') }];
  const scope = await Effect.runPromise(Scope.make());
  t.onTestFinished(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  const useReader = await Effect.runPromise(Scope.provide(checkoutSessions({ checkouts }, undefined, 20_000), scope));
  const count = () => Effect.runPromise(useReader(required(checkouts[0]), reader => Effect.map(reader.survey({ directory: '', offset: 0, branches: false }), page => page.count)));
  // Before the folder was ever opened, and while a read is under way.
  await assert.rejects(Effect.runPromise(useReader(required(checkouts[0]), () => Effect.never), { signal: AbortSignal.timeout(1) }));
  assert.equal(await count(), 1);
  const stop = new AbortController();
  await assert.rejects(Effect.runPromise(useReader(required(checkouts[0]), reader => Effect.suspend(() => {
    setImmediate(() => stop.abort());
    return Effect.andThen(reader.survey({ directory: '', offset: 0, branches: false }), Effect.never);
  })), { signal: stop.signal }));
  assert.equal(await count(), 1);
});

test('eight checkouts stay open, and the one read longest ago makes room unless it is in use', async t => {
  const temp = await scratch(t);
  const checkouts: Checkout[] = [];
  for (let i = 0; i < 10; i++) {
    const root = join(temp, 'folder' + i);
    await write(root, { 'notes.md': '' });
    checkouts.push({ root, projectFolder: root, git: false, checkoutId: createHash('sha256').update(root).digest('hex') });
  }
  const scope = await Effect.runPromise(Scope.make());
  t.onTestFinished(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  const useReader = await Effect.runPromise(Scope.provide(checkoutSessions({ checkouts }, undefined, 20_000), scope));
  const open = (i: number) => Effect.runPromise(useReader(required(checkouts[i]), Effect.succeed));
  const page = (reader: SessionReader) => Effect.runPromise(reader.survey({ directory: '', offset: 0, branches: false }));
  const first: SessionReader[] = [];
  await Effect.runPromise(useReader(required(checkouts[0]), busy => Effect.promise(async () => {
    first[0] = busy;
    for (let i = 1; i < 9; i++) first[i] = await open(i);
    // The ninth had to close one. The first was opened longest ago, but it is still being read.
    assert.equal((await page(busy)).count, 1);
  })));
  for (const i of [2, 3, 4, 5, 6, 7, 8, 0]) assert.equal(await open(i), first[i], 'Folder ' + i + ' stays open');
  await assert.rejects(page(required(first[1])), 'What was closed does not answer');
  assert.notEqual(await open(1), first[1], 'It opens again when it is asked for');
  await open(9);
  assert.equal(await open(0), first[0]);
  assert.notEqual(await open(2), first[2]);
});

test('a repository that returns to its place is read as itself, on its own map', async t => {
  const temp = await scratch(t), root = join(temp, 'project'), place = join(root, 'app');
  await write(root, { 'notes.md': '' });
  await repository(place, 'first');
  await repository(join(temp, 'second'), 'second', { 'more.txt': '' });
  const projects = await Effect.runPromise(openDashboardProjects(root));
  const maps: string[] = [];
  const saved = { lots: { previous: async (id: string) => { maps.push(id); return undefined; }, save: async () => true } };
  const scope = await Effect.runPromise(Scope.make());
  t.onTestFinished(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  const useReader = await Effect.runPromise(Scope.provide(checkoutSessions(projects, saved, 20_000), scope));
  const listed = async () => required((await Effect.runPromise(projects.list())).find(row => row.path === 'app'));
  const read = async (row: Address) => {
    const at = await Effect.runPromise(projects.authorize(row));
    const { count } = await Effect.runPromise(useReader(at, reader => reader.survey({ directory: '', offset: 0, branches: false })));
    return [count, maps.at(-1)];
  };
  const mapOf = (row: Address) => required(projects.checkouts.find(({ checkoutId }) => checkoutId === row.checkoutId)).mapId;
  const swap = async (out: string, back: string) => { await rename(place, join(temp, out)); await rename(join(temp, back), place); };

  const first = await listed();
  await swap('first', 'second');
  const second = await listed();
  // The second one was listed here last, but never opened.
  await swap('second', 'first');
  assert.deepEqual(await read(first), [2, mapOf(first)]);
  await swap('first', 'second');
  assert.deepEqual(await read(second), [3, mapOf(second)]);
  // A read that was authorized before the swap finds another repository, and leaves nothing bound to it.
  const early = { ...required(projects.checkouts.find(({ checkoutId }) => checkoutId === first.checkoutId)) };
  await assert.rejects(Effect.runPromise(useReader(early, Effect.succeed)), { reason: 'unavailable' });
  await swap('second', 'first');
  assert.deepEqual(await read(first), [2, mapOf(first)]);
});

test('the standalone dashboard closes a submodule once it is dropped or ignored', async t => {
  const temp = await scratch(t), library = await repository(join(temp, 'library'), 'library');
  const inner = await repository(join(temp, 'inner'), 'inner');
  git(inner, 'submodule', '--quiet', 'add', library, 'deep');
  git(inner, 'commit', '-qm', 'deep');
  const root = await repository(join(temp, 'home'), 'home', { 'part/a.ts': 'export const a = 1;\n' });
  for (const name of ['one', 'two']) git(root, 'submodule', '--quiet', 'add', inner, name);
  git(root, 'submodule', '--quiet', 'update', '--init', '--recursive');
  const methods = await dashboard(t, root, temp);
  const rows = await methods.projects({});
  const row = (path: string) => required(rows.find(row => row.path === path), path);
  const read = ({ projectId, checkoutId }: Address) => methods.directory({ projectId, checkoutId, directory: '', offset: 0, branches: false });
  assert.equal((await read(row('one'))).entries.length, 4);
  git(root, 'rm', '-q', '--cached', 'one');
  await assert.rejects(read(row('one')), { reason: 'denied' });
  const text = async (path: string) => {
    const first = required(rows[0]);
    const { projectId, checkoutId } = first, { head } = await read(first);
    return methods.file({ projectId, checkoutId, path, head, startLine: 1, endLine: 1 });
  };
  assert.match((await text('part/a.ts')).text, /const a/);
  await repository(join(root, 'part'), 'part');
  assert.equal((await text('part/a.ts')).state, 'boundary');
  // The granted folder's t3.json also covers what is found further in.
  await write(root, { 't3.json': '{ "ignoreRepositories": ["two/deep"] }' });
  const entrance = required((await read(row('two'))).entries.find(entry => entry.path === 'deep'));
  assert.deepEqual([entrance.closed, entrance.checkoutId], ['not-listed', undefined]);
  const deep = rows.find(other => other.within === row('two').checkoutId);
  if (deep) await assert.rejects(read(deep), { reason: 'denied' });
  assert.ok(!(await methods.projects({})).some(other => other.within === row('two').checkoutId));
});
