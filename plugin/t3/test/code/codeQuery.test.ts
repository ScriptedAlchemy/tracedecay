import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from '@rstest/core';
import { ProjectCodeQueryResult } from '@t3tools/contracts/projectCode';
import { FeatureServiceInvocation, FeatureServiceError } from '@t3tools/plugin-api/feature-services';
import { FeatureEvidence } from '@t3tools/plugin-api/feature-evidence';
import { FeatureInvocation } from '@t3tools/plugin-api/feature-server';
import { FeatureProjectWorkerError } from '@t3tools/plugin-api/feature-project-workers';
import { EnvironmentId, ProjectId, ThreadId, PluginOperationJson } from '@t3tools/contracts';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { createWorker } from '../../engine.ts';
import { frame } from './replies.ts';
import { codeQuery, codeSource, codeRepositories, readCode, readRepositories } from '../../src/codeQuery.ts';
import { expandDelegation, readDelegation } from '../../src/delegation/expand.ts';
import { nativeAddon } from '../engineResources.mjs';
import type { ProjectCodeAnswer } from '../nativeFixture.ts';


// A test double supplies only the members the operation under test reads.
const double = <Service>(members: Partial<Service>) => members as Service;
type Invocation = typeof FeatureInvocation.Service;
type Evidence = typeof FeatureEvidence.Service;
type Worker = NonNullable<Invocation['queryProjectWorker']>;
type Workspace = Effect.Success<Evidence['readWorkspace']>;
type Repository = NonNullable<Workspace['repositories']>[number];
type Json = typeof PluginOperationJson.Type;
const scope = { environmentId: EnvironmentId.make('local'), projectId: ProjectId.make('test'), threadId: ThreadId.make('thread') };
const symbol = { name: 'load', filePath: 'file.ts' };
const decode = Schema.decodeUnknownSync(readCode.input);

test('the code operation bounds selectors, traversal and ranges before dispatch', () => {
  const range = { start: 1, end: 2 };
  for (const query of [
    { operation: 'status', workspaceRoot: '/other' },
    { operation: 'freshness', projectId: 'other' },
    { operation: 'refresh' },
    { operation: 'status', worktreeId: '/private' },
    { operation: 'status', worktreeId: 'topic' },
    { operation: 'status', worktreeId: ['a'.repeat(64), 'b'.repeat(64)].join('.') },
    { operation: 'status', worktreeId: Array(3).fill('a'.repeat(64)).join('.'), repository: 'folder' },
    { operation: 'symbols' },
    { operation: 'symbols', filePath: '界'.repeat(121) },
    { operation: 'search', text: 'x'.repeat(2049) },
    { operation: 'search', text: 'a', limit: 201 },
    { operation: 'callers', symbol: { ...symbol, worktreePath: '/other' } },
    { operation: 'references', symbol: { name: 'x'.repeat(513) } },
    { operation: 'tests', symbol, depth: 5 },
    { operation: 'dependencies', direction: 'both', filePath: 'file.ts' },
    { operation: 'path', from: symbol, to: symbol, depth: 9 },
    { operation: 'affected', filePath: 'file.ts', lineRanges: [{ start: 3, end: 2 }] },
    { operation: 'affected', filePath: 'file.ts', lineRanges: Array(201).fill(range) },
  ]) assert.throws(() => decode(query), Schema.isSchemaError);
  for (const filePath of ['/other.ts', '../file.ts', 'a\\b.ts', '.Git/config', 'a//b', 'path\0.ts']) {
    assert.throws(() => decode({ operation: 'symbols', filePath }), Schema.isSchemaError);
    assert.throws(() => decode({ operation: 'path', from: symbol, to: { ...symbol, filePath } }), Schema.isSchemaError);
  }
  const query = { operation: 'affected', filePath: 'file.ts', lineRanges: Array(200).fill(range), limit: 200 };
  assert.deepEqual(decode(query), query);
});

test('worktree discovery pages host IDs and a withdrawn selection never reaches the default worker', async () => {
  const worktrees = Array.from({ length: 512 }, (_, i) => ({
    id: [i.toString(16).padStart(64, '0'), 'b'.repeat(64), 'c'.repeat(64)].join('.'),
    repositoryId: 'a'.repeat(129), name: '界'.repeat(256), branch: 'topic/' + i, head: null,
  }));
  const workspace = double<Workspace>({ scope, workspaceRoot: '/root', cwd: '/root', worktreePath: null });
  const asked: string[] = [];
  const run = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.runPromise(effect.pipe(
    Effect.provideService(FeatureInvocation, double<Invocation>({
      scope, queryProjectWorker: () => assert.fail('fell back to the thread'),
    })),
    Effect.provideService(FeatureEvidence, double<Evidence>({ readWorkspace: Effect.succeed(workspace) })),
    Effect.provideService(FeatureServiceInvocation, double<typeof FeatureServiceInvocation.Service>({
      readProjectWorktrees: Effect.succeed({ worktrees, partial: true, truncated: false, observedAt: '' }),
      queryProjectWorktree: (_worker, _resource, input, id) => {
        asked.push(id);
        assert.deepEqual(input, { projectCode: { operation: 'freshness' } });
        return Effect.fail(new FeatureServiceError({ reason: 'unavailable' }));
      },
    })),
  ) as Effect.Effect<A, E>);
  const ids: string[] = [];
  for (let offset = 0; offset < 512; offset += 32) {
    const page = await run(codeRepositories.handle({ worktrees: true, offset }));
    assert.ok(Buffer.byteLength(JSON.stringify(page)) < 65536);
    const listed = Schema.decodeUnknownSync(readRepositories.output)(page);
    assert.equal(listed.partial, true);
    // Registered folders are listed by `{}`. An empty list here would claim the checkout has none.
    assert.equal('repositories' in listed, false);
    assert.equal(listed.nextOffset, offset === 480 ? null : offset + 32);
    ids.push(...listed.worktrees!.map(row => row.id));
  }
  assert.deepEqual(ids, worktrees.map(row => row.id));
  await assert.rejects(run(codeQuery.handle(decode({ operation: 'freshness', worktreeId: ids[0] }))),
    { _tag: 'FeatureDomainReadError', reason: 'unavailable' });
  assert.deepEqual(asked, [ids[0]]);
});

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tracedecay-code-query-')));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', '--template=', root], {
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
  await writeFile(join(root, symbol.filePath), 'export function load() {}\nexport function run() { load(); }\n');
  await writeFile(join(root, 'other.ts'), 'export function load() {}\n');
  const reader = createWorker({ projectId: scope.projectId, workspaceRoot: root }, createRequire(import.meta.url)(nativeAddon));
  t.onTestFinished(() => reader.close());
  const workspace = double<Workspace>({ scope, workspaceRoot: root, cwd: root, worktreePath: null,
    threadArchived: false, threadDeleted: false, projectArchived: false, projectDeleted: false });
  const invoke = (input: unknown, queryProjectWorker?: Worker, readWorkspace: Evidence['readWorkspace'] = Effect.succeed(workspace)) =>
    Effect.runPromise(codeQuery.handle(decode(input)).pipe(
      Effect.provideService(FeatureInvocation, double<Invocation>({ scope, ...(queryProjectWorker && { queryProjectWorker }) })),
      Effect.provideService(FeatureEvidence, double<Evidence>({ readWorkspace, readWorkspaceWithRepositories: readWorkspace })),
    // The handler's optional host services are not under test.
    ) as Effect.Effect<ProjectCodeAnswer, unknown>);
  const read = (input: unknown) => invoke(input, (worker, resource, request) => {
    assert.deepEqual([worker, resource, request], ['project', 'engine', { projectCode: input }]);
    return Effect.promise((): Promise<Json> => reader.query({ input: request }).then(frame));
  });
  return { workspace, invoke, read };
}

test('an explicit worktree uses its own caller graph and reports its head and index', async t => {
  const { workspace, read } = await fixture(t);
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=test', '-c',
    'user.email=test@example.invalid', ...args], { cwd, encoding: 'utf8',
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).trim();
  git(workspace.cwd, 'add', '.');
  git(workspace.cwd, 'commit', '-qm', 'main');
  const path = await realpath(await mkdtemp(join(tmpdir(), 'graph-topic-')));
  t.onTestFinished(() => rm(path, { recursive: true, force: true }));
  git(workspace.cwd, 'worktree', 'add', '-qb', 'topic', path);
  await writeFile(join(path, 'file.ts'), 'export function load() {}\nexport function topic() { load(); }\n');
  git(path, 'commit', '-qam', 'topic');
  const head = git(path, 'rev-parse', 'HEAD');
  const worker = createWorker({ projectId: scope.projectId, workspaceRoot: path }, createRequire(import.meta.url)(nativeAddon));
  t.onTestFinished(() => worker.close());
  const worktreeId = Array(3).fill('a'.repeat(64)).join('.');
  const query = { operation: 'callers', symbol };
  const home = await read(query);
  assert.ok(home.nodes.some(row => row.name === 'run'));
  const result = await Effect.runPromise(codeQuery.handle(decode({ ...query, worktreeId })).pipe(
    Effect.provideService(FeatureInvocation, double<Invocation>({ scope, queryProjectWorker: () => assert.fail('default read') })),
    Effect.provideService(FeatureEvidence, double<Evidence>({ readWorkspace: Effect.succeed(workspace) })),
    Effect.provideService(FeatureServiceInvocation, double<typeof FeatureServiceInvocation.Service>({
      queryProjectWorktree: (id, resource, input, selected) => {
        assert.deepEqual([id, resource, input, selected], ['project', 'engine', { projectCode: query }, worktreeId]);
        return Effect.promise((): Promise<Json> => worker.query({ input }).then(frame));
      },
    })),
  ) as Effect.Effect<ProjectCodeAnswer, unknown>);
  assert.deepEqual([result.checkoutPath, result.index.headCommit, result.index.indexedCommit], [path, head, head]);
  assert.ok(result.nodes.some(row => row.name === 'topic'));
  assert.ok(!result.nodes.some(row => row.name === 'run'));
});

test('the read preserves uncertain selection, limits, and unresolved path endpoints from the engine', async t => {
  const { read } = await fixture(t);
  const fresh = await read({ operation: 'freshness' });
  assert.equal(fresh.coverage.state, 'unavailable');
  assert.equal(fresh.index.state, 'unindexed');
  const callers = await read({ operation: 'callers', symbol: { name: 'load' }, limit: 1 });
  assert.equal(callers.selection.state, 'ambiguous');
  assert.equal(callers.selection.candidates.length, 1);
  assert.equal(callers.coverage.resultLimitReached, true);
  assert.deepEqual(callers.edges, []);
  const route = await read({ operation: 'path', from: { name: 'run' }, to: { name: 'missing' }, depth: 8 });
  assert.equal(route.selection.state, 'not-found');
  assert.equal(route.pathSearch?.unresolvedEndpoint, 'to');
  assert.equal(route.pathSearch?.found, false);
  assert.equal(route.pathSearch?.maxDepth, 8);
  assert.equal(route.coverage.relationSemantics, 'static-candidates');
});

test('hosted answers hold only fields that T3 publishes, so strict clients can read them', async t => {
  const { read } = await fixture(t);
  const strict = Schema.decodeUnknownSync(ProjectCodeQueryResult, { onExcessProperty: 'error' });
  const found = strict(await read({ operation: 'search', text: 'load' }));
  assert.ok(found.matches.length > 0);
  const listed = strict(await read({ operation: 'symbols', filePath: symbol.filePath }));
  assert.ok(listed.nodes.length > 0);
  const callers = strict(await read({ operation: 'callers', symbol: { name: 'load' } }));
  assert.equal(callers.selection.candidates.length, 2);
});

test('a worker cannot return evidence from another checkout, operation or invalid frame', async t => {
  const { invoke, read } = await fixture(t);
  const query = { operation: 'symbols', filePath: symbol.filePath };
  const result = await read(query);
  assert.deepEqual(result.nodes.map(row => row.name), ['load', 'run']);
  const denied = { _tag: 'FeatureDomainReadError', reason: 'unavailable' };
  await assert.rejects(invoke(query), denied);
  await assert.rejects(read({ operation: 'symbols', filePath: 'absent.ts' }),
    { state: 'unavailable', cause: 'missing', retryable: false });
  const changed = { state: 'unavailable', cause: 'stale', retryable: true };
  await assert.rejects(invoke(query, () => Effect.succeed(changed)), changed);
  for (const reply of [
    { state: 'unavailable' },
    { ...changed, cause: '/private/file' },
    { ...changed, message: 'private source' },
    { ...changed, retryable: false },
    { ...result, checkoutPath: '/private' },
    { ...result, operation: 'search' },
    { ...result, nodes: [{ ...result.nodes[0]!, path: '../private.ts' }] },
    { ...result, files: [{ path: '/private.ts' }] },
    { ...result, sourceDigests: [{ ...result.sourceDigests[0]!, digest: 'invalid' }] },
    { ...result, coverage: { ...result.coverage, state: 'complete', resultLimitReached: true } },
    { ...result, coverage: { ...result.coverage, state: 'stale' } },
    { ...result, nodes: Array(200).fill({ ...result.nodes[0]!, signature: 'a'.repeat(512) }) },
  ]) await assert.rejects(invoke(query, () => Effect.succeed(reply as Json)), denied);
});

test('a refused worker query does not distinguish an existing checkout from a missing one', async t => {
  const { workspace, invoke } = await fixture(t);
  const refused: Worker = () => Effect.fail(new FeatureProjectWorkerError({ reason: 'unavailable' }));
  for (const cwd of [workspace.cwd, join(workspace.cwd, 'gone')]) {
    const snapshot = Effect.succeed({ ...workspace, cwd, worktreePath: cwd });
    await assert.rejects(invoke({ operation: 'status' }, refused, snapshot),
      { _tag: 'FeatureDomainReadError', reason: 'unavailable' });
  }
});

test('a thread must still own the same live checkout when the worker returns', async t => {
  const { workspace, read, invoke } = await fixture(t);
  const query = { operation: 'status' };
  const result = await read(query);
  for (const change of [
    { projectArchived: true }, { threadDeleted: true }, { scope: { ...scope, threadId: ThreadId.make('other') } },
    { worktreePath: '/other', cwd: '/other' },
  ]) {
    let latest = workspace;
    const readWorkspace = Effect.sync(() => latest);
    const move = () => Effect.sync(() => {
      latest = { ...workspace, ...change };
      return result as Json;
    });
    await assert.rejects(invoke(query, move, readWorkspace), { _tag: 'FeatureEvidenceError', reason: 'stale' });
  }
  await assert.rejects(invoke(query, () => assert.fail('archived project reached the worker'),
    Effect.succeed({ ...workspace, projectArchived: true })), { _tag: 'FeatureEvidenceError', reason: 'invalid-scope' });
});

test('a source read survives new records of the calling thread and refuses only a changed checkout', async () => {
  const repository: Repository = { id: 'folder-1', name: 'Secondary', root: '/project/secondary' };
  const workspace = double<Workspace>({ scope, workspaceRoot: '/project', cwd: '/project', worktreePath: null, repositories: [repository],
    threadArchived: false, threadDeleted: false, projectArchived: false, projectDeleted: false, revision: 'core:1' });
  const range = { path: 'file.ts', startLine: 1, endLine: 1 };
  const answer = { ...range, state: 'range', checkoutPath: repository.root, totalLines: 1, nextLine: null, text: 'a\n',
    truncated: false, digest: 'a'.repeat(64) };
  const read = (change: Partial<Workspace>) => {
    let latest = workspace;
    return Effect.runPromise(codeSource.handle({ ...range, repository: repository.id }).pipe(
      Effect.provideService(FeatureInvocation, double<Invocation>({ scope, checkout: { workspaceRoot: '/project', worktreePath: null },
        queryProjectWorker: () => Effect.sync(() => {
          latest = { ...workspace, ...change };
          return answer as Json;
        }) })),
      Effect.provideService(FeatureEvidence, double<Evidence>({ readWorkspaceWithRepositories: Effect.sync(() => latest) })),
    ) as Effect.Effect<unknown, unknown>);
  };
  // An agent that calls two tools at once writes to its thread while each of them reads.
  assert.deepEqual(await read({ revision: 'core:2' }), answer);
  for (const change of [{ projectArchived: true }, { threadDeleted: true }, { worktreePath: '/other', cwd: '/other' },
    { repositories: [] }, { repositories: [{ ...repository, root: '/project/moved' }] }]) {
    await assert.rejects(read(change), { _tag: 'FeatureEvidenceError', reason: 'stale' }, JSON.stringify(change));
  }
});

test('direct and delegated reads list every authorized repository within the host response limit', async () => {
  const child = { ...scope, threadId: ThreadId.make('child') };
  const folders = Array.from({ length: 129 }, (_, i) => ({
    id: i.toString(16).padStart(64, '0') + '.' + 'f'.repeat(64), root: '/private/' + i,
    name: i === 0 ? '/private/root' : i === 1 ? '\u0000'.repeat(256) : '界'.repeat(256),
  }));
  const workspace = double<Workspace>({ scope: child, cwd: '/private', workspaceRoot: '/private', worktreePath: null,
    repositories: folders });
  const direct = await Effect.runPromise(codeRepositories.handle({}).pipe(
    Effect.provideService(FeatureInvocation, double<Invocation>({ scope: child })),
    Effect.provideService(FeatureEvidence, double<Evidence>({ readWorkspaceWithRepositories: Effect.succeed(workspace) })),
  ) as Effect.Effect<unknown, unknown>);
  const listed = Schema.decodeUnknownSync(readRepositories.output)(direct, { onExcessProperty: 'error' });
  assert.equal(listed.partial, false);
  assert.ok(listed.repositories, "a registered-folder listing includes repositories");
  assert.deepEqual(listed.repositories.map(row => row.id), folders.map(row => row.id));
  assert.doesNotMatch(JSON.stringify(listed), /private/);
  const reply = Schema.decodeUnknownSync(PluginOperationJson)(listed);
  const delegated = await Effect.runPromise(expandDelegation.handle({
    threadId: child.threadId, read: 'repositories', input: {},
  }).pipe(Effect.provideService(FeatureInvocation, double<Invocation>({
    scope, readDescendantTool: request => {
      assert.deepEqual(request, { threadId: child.threadId, toolId: 'code-repositories', input: {} });
      return Effect.succeed(reply);
    },
  }))) as Effect.Effect<unknown, unknown>);
  assert.deepEqual(Schema.decodeUnknownSync(readDelegation.output)(delegated), listed);

  const repository = listed.repositories.at(-1)!.id;
  let current = workspace;
  let calls = 0;
  const query = () => Effect.runPromise(codeQuery.handle(decode({ operation: 'status', repository })).pipe(
    Effect.provideService(FeatureInvocation, double<Invocation>({
      scope: child, queryProjectWorker: (_worker, _resource, _input, id) => {
        assert.equal(id, folders.at(-1)!.id);
        calls++;
        current = { ...workspace, repositories: folders.slice(0, -1) };
        return Effect.succeed(null);
      },
    })),
    Effect.provideService(FeatureEvidence, double<Evidence>({ readWorkspaceWithRepositories: Effect.sync(() => current) })),
  ) as Effect.Effect<unknown, unknown>);
  await assert.rejects(query(), { _tag: 'FeatureEvidenceError', reason: 'stale' });
  await assert.rejects(query(), { _tag: 'FeatureDomainReadError', reason: 'unavailable' });
  assert.equal(calls, 1);
});

test('a read without an ID finds the thread repository through a symlink and never guesses among several', async t => {
  const real = await realpath(await mkdtemp(join(tmpdir(), 'td-routed-checkout-')));
  const linked = real + '-link';
  await symlink(real, linked);
  t.onTestFinished(async () => { await rm(linked, { force: true }); await rm(real, { recursive: true, force: true }); });
  const plain = join(real, 'plain'), unregistered = join(real, 'unregistered');
  await mkdir(plain);
  await mkdir(join(unregistered, '.git'), { recursive: true });
  // T3 registers Git's resolved root, while the thread may name its folder through a symlink.
  const own = { id: 'own', name: 'own', root: real };
  const api = { id: 'api', name: 'api', root: join(real, 'api') }, web = { id: 'web', name: 'web', root: join(real, 'web') };
  const asked: (string | undefined)[] = [];
  const query = (cwd: string, repositories: Repository[], repository?: string) => {
    asked.length = 0;
    return Effect.runPromise(Effect.result(codeQuery.handle(decode({ operation: 'status', ...(repository && { repository }) })).pipe(
      Effect.provideService(FeatureInvocation, double<Invocation>({ scope, queryProjectWorker: (_worker, _resource, _input, id) => {
        asked.push(id);
        return Effect.succeed(null);
      } })),
      Effect.provideService(FeatureEvidence, double<Evidence>({ readWorkspaceWithRepositories: Effect.succeed(double<Workspace>({
        scope, cwd, workspaceRoot: cwd, worktreePath: null, repositories,
      })) })),
    ) as Effect.Effect<unknown, unknown>)).then(() => [...asked]);
  };
  assert.deepEqual(await query(linked, [own, api]), ['own']);
  assert.deepEqual(await query(real, [api, own]), ['own']);
  assert.deepEqual(await query(plain, [api]), ['api']);
  assert.deepEqual(await query(plain, [api, web]), []);
  assert.deepEqual(await query(plain, [api, web], 'web'), ['web']);
  assert.deepEqual(await query(plain, [api, web], 'withdrawn'), []);
  assert.deepEqual(await query(unregistered, [api]), [undefined]);
});

test('only an advertised repository ID reaches the host envelope and it must remain bound', async t => {
  const { workspace, invoke, read } = await fixture(t);
  const projectCode = { operation: 'symbols', filePath: symbol.filePath };
  const good = await read(projectCode);
  const repository: Repository = { id: 'folder-1', name: 'Secondary', root: '/secondary' };
  const input = { ...projectCode, repository: repository.id };
  let current: Workspace = { ...workspace, repositories: [repository] };
  const binding = Effect.sync(() => current);
  let calls = 0;
  const query: Worker = (worker, resource, payload, id) => Effect.sync(() => {
    assert.deepEqual([worker, resource, payload, id], ['project', 'engine', { projectCode }, repository.id]);
    if (++calls === 2) current = workspace;
    return { ...good, checkoutPath: repository.root } as Json;
  });
  await assert.rejects(invoke({ ...input, repository: '/secondary' }, query, binding),
    { _tag: 'FeatureDomainReadError', reason: 'unavailable' });
  await assert.rejects(invoke(input, query, Effect.succeed({ ...workspace, repositories: [repository, repository] })),
    { _tag: 'FeatureDomainReadError', reason: 'unavailable' });
  assert.equal((await invoke(input, query, binding)).checkoutPath, repository.root);
  await assert.rejects(invoke(input, query, binding), { _tag: 'FeatureEvidenceError', reason: 'stale' });
  assert.equal(calls, 2);
});

test('dead-code checks mentions outside the graph sample and drops hints after a saved edit', async t => {
  const { read, workspace } = await fixture(t);
  const put = (path: string, text: string) => writeFile(join(workspace.cwd, path), text);
  const filePath = 'file.ts';
  await put(filePath, [
    'function unused() {}', 'function external() {}', 'function callback() {}',
    '[1].map(callback);', 'function main() {}', 'export function api() {}',
  ].join('\n'));
  for (let i = 0; i < 70; i++) await put('pad' + i + '.ts', 'export function f' + i + '() {}');
  await put('z.txt', 'external');
  const query = { operation: 'dead-code', filePath };
  const hints = await read(query);
  assert.deepEqual(hints.nodes.map(row => row.name), ['unused']);
  assert.deepEqual(hints.sourceDigests.map(row => [row.path, row.verified]), [[filePath, true]]);
  assert.equal(hints.coverage.state, 'partial');
  assert.match(hints.coverage.limitations.join(' '), /Dynamic entrypoints/);
  await put('z.txt', 'external unused');
  assert.deepEqual((await read(query)).nodes, []);
  for (const filePath of ['', '../file.ts']) assert.throws(() => decode({ operation: 'dead-code', filePath }), Schema.isSchemaError);
});

test('dead-code answers when one of its functions is named like a common word', async t => {
  const { read, workspace } = await fixture(t);
  const put = (path: string, text: string) => writeFile(join(workspace.cwd, path), text);
  const filePath = 'file.ts', spare = Array.from({ length: 29 }, (_, i) => 'spare' + i);
  await put(filePath, ['run', ...spare].map(name => `function ${name}() {}`).join('\n'));
  // With a separate Git pattern for each name, this file alone takes longer than a query may.
  await put('history.txt', 'run this line and nothing else in the file\n'.repeat(40_000));
  const hints = await read({ operation: 'dead-code', filePath });
  assert.deepEqual(hints.nodes.map(row => row.name), spare);
});

test('dead-code counts whole words, whatever stands beside them', async t => {
  const { read, workspace } = await fixture(t);
  const put = (path: string, text: string | Buffer) => writeFile(join(workspace.cwd, path), text);
  const filePath = 'file.ts';
  const used = ['take', 'take_all', 'take_all_now', 'accented', 'quoted', 'latin'], spare = ['spare', 'spare_all'];
  await put(filePath, [...used, ...spare].map(name => `function ${name}() {}`).join('\n'));
  await put('used.txt', 'take take_all\r\ntake_all_now\n\u00e9accented $quoted\nxspare spare_ spare_all2 Spare');
  await put('latin.txt', Buffer.from('\xe9latin\n', 'latin1'));
  const hints = await read({ operation: 'dead-code', filePath });
  assert.deepEqual(hints.nodes.map(row => row.name), spare);
});

test('dead-code reviews arrow functions like any other function', async t => {
  const { read, workspace } = await fixture(t);
  const filePath = 'file.ts';
  await writeFile(join(workspace.cwd, filePath), [
    'const spare = () => 1;', 'const called = () => 2;', 'const passed = async (value: number) => value;',
    'export const shared = () => [called(), [3].map(passed)];', 'const table = { entry: () => 4 };', 'export default table;',
  ].join('\n'));
  assert.deepEqual((await read({ operation: 'dead-code', filePath })).nodes.map(row => row.name), ['spare']);
});

test('framework pages stay discoverable while unused helpers in the same module are flagged', async t => {
  const { read, workspace } = await fixture(t);
  const pages: [dir: string, page: string, component: string, hook: string, helper: string][] = [
    ['vite/app', 'routes/home.tsx', 'Home', 'loader', 'unusedHome'],
    ['rsbuild/src', 'routes/item.tsx', 'Item', 'clientLoader', 'unusedItem'],
    ['next/app/product', '[handle]/page.tsx', 'Product', 'generateMetadata', 'unusedProduct'],
  ];
  for (const [dir, page, component, hook, helper] of pages) {
    const filePath = dir + '/' + page;
    await mkdir(dirname(join(workspace.cwd, filePath)), { recursive: true });
    if (page.startsWith('routes/')) {
      await writeFile(join(workspace.cwd, dir, 'routes.ts'),
        `import { index } from '@react-router/dev/routes'; export default [index('${page}')];`);
    }
    await writeFile(join(workspace.cwd, filePath), [
      `export default function ${component}() { return <main />; }`,
      `export async function ${hook}() { return {}; }`,
      `function ${helper}() {}`,
    ].join('\n'));
    const symbols = await read({ operation: 'symbols', filePath });
    assert.deepEqual(symbols.nodes.map(row => row.name), [component, hook, helper]);
    const hints = await read({ operation: 'dead-code', filePath });
    assert.deepEqual(hints.nodes.map(row => row.name), [helper]);
  }
});

test('dead-code suggests a function that returns a credential like any other', async t => {
  const { read, workspace } = await fixture(t);
  const filePath = 'file.ts';
  await writeFile(join(workspace.cwd, filePath), [
    'function before() {}',
    'function key() { return "' + ['sk', '-test-', '1234567890abcdef'].join('') + '"; }',
    'function after() {}',
  ].join('\n'));
  const hints = await read({ operation: 'dead-code', filePath });
  assert.deepEqual(hints.nodes.map(row => [row.name, row.startLine]), [['before', 1], ['key', 2], ['after', 3]]);
});

test('a damaged neighbor cannot suppress a healthy file or supply its own dead-code hints', async t => {
  const { read, workspace } = await fixture(t);
  const broken = 'broken.rs';
  const filePath = 'file.ts';
  await writeFile(join(workspace.cwd, broken), 'fn broken(value: Value) { value.(known()); }\nfn known() {}');
  await writeFile(join(workspace.cwd, filePath), 'function orphan() {}');
  const withheld = await read({ operation: 'dead-code', filePath: broken });
  assert.deepEqual(withheld.nodes, []);
  assert.match(withheld.coverage.limitations.join(' '), /No hints were evaluated/);
  const working = await read({ operation: 'dead-code', filePath });
  assert.deepEqual(working.nodes.map(row => row.name), ['orphan']);
  assert.doesNotMatch(working.coverage.limitations.join(' '), /No hints were evaluated/);
  await writeFile(join(workspace.cwd, broken), 'fn repaired() {}');
  const repaired = await read({ operation: 'dead-code', filePath: broken });
  assert.deepEqual(repaired.nodes.map(row => row.name), ['repaired']);
  assert.doesNotMatch(repaired.coverage.limitations.join(' '), /No hints were evaluated/);
});

test('dead-code can exclude test roots without computing transitive test reachability', async t => {
  const { read, workspace } = await fixture(t);
  const dense = 'dense.test.ts';
  await writeFile(join(workspace.cwd, dense), Array.from({ length: 600 }, (_, i) =>
    'function testRoot' + i + '() { ' + (i < 599 ? 'testRoot' + (i + 1) + '();' : '') + ' }').join('\n'));
  const filePath = 'lib.rs';
  await writeFile(join(workspace.cwd, filePath), [
    '#[test]', 'fn registered() {}', 'fn orphan() {}', 'fn live() {}', 'pub fn run() { live(); }',
  ].join('\n'));
  const hints = await read({ operation: 'dead-code', filePath });
  assert.deepEqual(hints.nodes.map(row => row.name), ['orphan']);
  assert.deepEqual((await read({ operation: 'dead-code', filePath: dense })).nodes, []);
});

/** Writes files into the fixture's checkout and reads the names of a review, one text for each row. */
async function review(t: TestContext, files: Record<string, string>) {
  const { read, workspace } = await fixture(t);
  for (const path of ['file.ts', 'other.ts']) await rm(join(workspace.cwd, path));
  const put = async (files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) {
      await mkdir(dirname(join(workspace.cwd, path)), { recursive: true });
      await writeFile(join(workspace.cwd, path), text);
    }
  };
  await put(files);
  const ask = async (query: { filePath?: string; limit?: number } = {}) => {
    const answer = await read({ operation: 'dead-code', ...query });
    return { ...answer, rows: answer.nodes.map(row => `${row.path} ${row.name}`), notes: answer.coverage.limitations.join('\n') };
  };
  return { ask, put };
}

test('dead-code covers the whole project past the limit of one index', async t => {
  const pads = Object.fromEntries(Array.from({ length: 600 }, (_, i) => [`pad/f${i}.ts`, `import '../src/shared';\nfunction pad${i}() {}\npad${i}();\n`]));
  const { ask, put } = await review(t, {
    ...pads,
    'src/a.ts': 'function forgotten() {}\n',
    'src/shared.ts': 'export function used() {}\nexport function unusedExport() {}\nexport const local = 1;\nconsole.log(local);\n',
    'src/z.ts': "import { used } from './shared';\nused();\n",
    // Generated files are not reviewed.
    'src/made.ts': '// Code generated by a tool. DO NOT EDIT.\nfunction madeUp() {}\n',
  });
  const first = await ask();
  assert.deepEqual(first.nodes.map(row => [row.path, row.name, row.isExported]),
    [['src/a.ts', 'forgotten', false], ['src/shared.ts', 'unusedExport', true]]);
  assert.equal(first.coverage.resultLimitReached, false);
  assert.deepEqual(first.sourceDigests.map(row => [row.path, row.verified]), [['src/a.ts', true], ['src/shared.ts', true]]);
  assert.match(first.notes, /Reviewed 603 of 604 source files\. Skipped 1 generated file\./);
  const cut = await ask({ limit: 1 });
  assert.deepEqual([cut.rows, cut.coverage.resultLimitReached], [['src/a.ts forgotten'], true]);
  // What an edit adds counts in the next request.
  await put({ 'src/late.ts': "import { unusedExport } from './shared';\nunusedExport();\n" });
  assert.deepEqual((await ask()).rows, ['src/a.ts forgotten']);
});

test('dead-code reports an export that is only named where nothing leads to it', async t => {
  const { ask, put } = await review(t, {
    'src/main.ts': "import { one } from './m';\none();\n",
    'src/m.ts': 'export function one() {}\nexport function batch() {}\n',
    'lib/apart.ts': 'const batch = 1;\nconsole.log(batch);\n',
  });
  assert.deepEqual((await ask()).rows, ['src/m.ts batch']);
  assert.deepEqual((await ask({ filePath: 'src/m.ts' })).rows, ['src/m.ts batch']);
  // A page, a setting or code in another language can use it in a way that no import shows.
  for (const path of ['page.html', 'tools/run.py']) {
    await put({ [path]: 'batch\n' });
    assert.deepEqual((await ask()).rows, [], path);
    await put({ [path]: '\n' });
  }
  assert.deepEqual((await ask()).rows, ['src/m.ts batch']);
  // A source that is too large to read can use the whole module without a name.
  const large = '//'.padEnd(1024 * 1024, 'x');
  await put({ 'src/large.ts': large + "\nimport * as all from './m';\nObject.values(all);\n" });
  assert.deepEqual((await ask()).rows, []);
  assert.match((await ask()).notes, /spells the name or the module: batch \(src\/large\.ts\)\./);
  await put({ 'src/large.ts': large });
  assert.deepEqual((await ask()).rows, ['src/m.ts batch']);
});

test('dead-code withholds an export that a partly parsed file spells', async t => {
  const { ask, put } = await review(t, {
    'src/main.ts': "import { one } from './m';\none();\n",
    'src/m.ts': 'export function one() {}\nexport function batch() {}\n',
    'lib/broken.ts': 'const batch = ;\nfunction ( {\n',
  });
  for (const query of [{}, { filePath: 'src/m.ts' }]) assert.deepEqual((await ask(query)).rows, [], JSON.stringify(query));
  assert.match((await ask()).notes, /1 file was not read completely.*lib\/broken\.ts/);
  await put({ 'lib/broken.ts': 'const batch = 1;\nconsole.log(batch);\n' });
  assert.deepEqual((await ask()).rows, ['src/m.ts batch']);
});

test('dead-code names the files that nothing imports and keeps what a package gives away', async t => {
  const { ask } = await review(t, {
    'package.json': '{ "name": "shop" }\n',
    'src/index.ts': "export * from './public';\n",
    'src/public.ts': 'export function offered() {}\n',
    'src/inner.ts': 'export function used() {}\nexport function unusedInner() {}\n',
    'src/page.ts': "import { used } from './inner';\nexport function loader() { used(); }\nfunction helper() {}\n",
    'src/command.ts': 'export function command() {}\n',
    'src/job.ts': 'export function work() {}\n',
    'src/page.test.ts': "import { loader } from './page';\nloader();\nfunction idle() {}\n",
    'README.md': 'Run src/command.ts\n',
  });
  const { rows, notes } = await ask();
  assert.deepEqual(rows, ['src/inner.ts unusedInner', 'src/page.ts helper']);
  // A file that no other text names comes first. A test alone does not make a module of a page.
  assert.match(notes, /Nothing imports these 3 files, so their exports were not reviewed: src\/job\.ts, src\/command\.ts, src\/page\.ts\./);
  assert.deepEqual((await ask({ filePath: 'src/public.ts' })).rows, []);
  assert.match((await ask({ filePath: 'src/command.ts' })).notes, /Nothing imports this file, so its exports were not reviewed/);
});

test('dead-code keeps the note about unimported files in the room of one note', async t => {
  const { ask } = await review(t, Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`commands/${'long'.repeat(8)}${i}.ts`, `export function run${i}() {}\n`])));
  const { rows, coverage } = await ask();
  assert.deepEqual(rows, []);
  const [note] = coverage.limitations.filter(note => note.startsWith('Nothing imports'));
  assert.ok(note && note.length <= 2048 && /these 200 files/.test(note) && /, … and \d+ more\.$/.test(note), note);
});

test('the hosted reader admits native C++ extension variants', async t => {
  const { read, workspace } = await fixture(t);
  for (const extension of ['cc', 'cxx', 'hh', 'hxx']) {
    const filePath = 'source.' + extension;
    await writeFile(join(workspace.cwd, filePath), 'static void local_helper() {}\n');
    const result = await read({ operation: 'symbols', filePath, name: 'local_helper' });
    assert.deepEqual(result.nodes.map(row => row.language), ['cpp']);
  }
});

test('Java hints require explicit private access and exclude implicit hooks', async t => {
  const { read, workspace } = await fixture(t);
  const filePath = 'Helpers.java';
  await writeFile(join(workspace.cwd, filePath), [
    'class Helpers {',
    '  private static void orphan() {}',
    '  private static void live() {}',
    '  void packageVisible() { live(); }',
    '  protected void inherited() {}',
    '  public void api() {}',
    '  @PostConstruct private void configure() {}',
    '  private Object writeReplace() { return this; }',
    '  private void readObject(java.io.ObjectInputStream stream) {}',
    '  private native void platform();',
    '}',
    'interface Listener { default void onEvent() {} }',
  ].join('\n'));
  const hints = await read({ operation: 'dead-code', filePath });
  assert.deepEqual(hints.nodes.map(row => [row.name, row.kind]), [['orphan', 'method']]);
});

test('Rust references recheck the manifest selecting a nonstandard binary root', async t => {
  const { read, workspace } = await fixture(t);
  await mkdir(join(workspace.cwd, 'tools/app/flags'), { recursive: true });
  const put = (path: string, text: string) => writeFile(join(workspace.cwd, path), text);
  const manifest = '[package]\nname = "app"\n[[bin]]\nname = "app"\npath = "tools/app/main.rs"\n';
  await put('Cargo.toml', manifest);
  await put('tools/app/main.rs', 'mod flags;\nfn run() { flags::long_help(); }');
  await put('tools/app/flags/mod.rs', 'mod help;\npub(crate) use crate::flags::help::generate as long_help;');
  const filePath = 'tools/app/flags/help.rs';
  await put(filePath, 'pub(crate) fn generate() {}');
  const calls = async () => (await read({ operation: 'references', symbol: { filePath, name: 'generate' } }))
    .edges.filter(edge => edge.kind === 'calls').map(edge => edge.line);
  assert.deepEqual(await calls(), [2]);
  await put('Cargo.toml', manifest.replace('app/main.rs', 'alt/main.rs'));
  assert.deepEqual(await calls(), []);
});

test('Go package calls follow the nearest module and expire on an equal-length manifest edit', async t => {
  const { read, workspace } = await fixture(t);
  const put = (path: string, text: string) => writeFile(join(workspace.cwd, path), text);
  const filePath = 'nested/pkg/defs.go';
  const symbol = { name: 'Greet', filePath };
  const line = 'func Invoke() { _ = "😀"; pkg.Greet() }';
  await mkdir(join(workspace.cwd, 'nested/pkg'), { recursive: true });
  await put('go.mod', 'module example.com/other\n');
  await put('nested/go.mod', 'module example.com/m\n');
  await put(filePath, 'package pkg\nfunc Greet() {}\n');
  await put('nested/use.go', 'package app\nimport "example.com/m/pkg"\n' + line + '\n');
  for (const selector of [symbol, { name: symbol.name }]) {
    const calls = await read({ operation: 'callers', symbol: selector });
    assert.deepEqual(calls.nodes.map(row => row.name), ['Greet', 'Invoke']);
    assert.deepEqual(calls.edges.map(edge => [edge.line, edge.column, edge.evidenceGrade]),
      [[3, line.indexOf('pkg.Greet'), 'static-candidate']]);
  }
  const before = await read({ operation: 'references', symbol });
  assert.ok(before.edges.some(edge => edge.kind === 'calls'));
  await put('nested/go.mod', 'module example.com/n\n');
  const stale = await read({ operation: 'freshness' });
  assert.equal(stale.index.state, 'stale');
  assert.deepEqual(stale.index.changedPaths, ['nested/go.mod']);
  const refreshed = await read({ operation: 'callers', symbol });
  assert.ok(refreshed.index.generation > before.index.generation);
  assert.deepEqual(refreshed.edges, []);
  const callee = await read({ operation: 'callees', symbol: { name: 'Invoke', filePath: 'nested/use.go' } });
  assert.deepEqual(callee.unresolvedReferences.map(row => [row.name, row.line, row.column]),
    [['pkg.Greet', 3, line.indexOf('pkg.Greet')]]);
});
