import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from '@rstest/core';
import { FeatureEvidence, type FeatureEvidenceWorkspace } from '@t3tools/plugin-api/feature-evidence';
import { FeatureDomainReadError, FeatureInvocation, validateFeatureOperationHandlers } from '@t3tools/plugin-api/feature-server';
import { EnvironmentId, PluginOperationJson, ProjectId, ThreadId } from '@t3tools/contracts';
import { type FeatureOpenPullRequests, FeatureServiceError, FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import { traceDecayRelease } from '../../src/release.ts';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { createReader } from '../../engine.ts';
import { addressWorktrees } from '../../src/projectWorktrees.ts';
import { createRepositorySelection, repositoryLabels } from '../../src/repositorySelection.ts';
import { projectGraph, projectPlaces, projectSurvey, threadGraph, threadPlaces, threadSurvey } from '../../src/schema.ts';
import { featurePlugin } from '../../src/server.ts';
import { nativeAddon } from '../engineResources.mjs';
import { mapHost, noRecords } from '../mapHost.mjs';
import { threadLinkedWork } from '../../src/threadWork.ts';

// A test double supplies only the members the operation under test reads.
const double = <Service>(members: Partial<Service>) => members as Service;
type Invocation = typeof FeatureInvocation.Service;
type Json = typeof PluginOperationJson.Type;
type Provide = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
// One shape for the replies of the map, places, graph and repository operations.
type Reply = {
  members: { path?: string }[]; partial: boolean;
  tips: { name: string; checkoutId: string }[]; incomplete?: boolean; pullRequests: { id: string }[];
  source?: string; head: string; branch: string; checkoutId: string; repository?: string; state: string;
  worktrees: { id: string; name: string; checkoutId?: string }[];
  entries: { path: string }[]; hits: { path: string; name: string }[]; nodes: { path: string }[];
  repositories: { id: string; name: string }[];
};
type Handler = {
  definition: { localId: string; input: Schema.Codec<unknown, unknown>; output: Schema.Codec<unknown, unknown> };
  handle(input: unknown): Effect.Effect<unknown, unknown, FeatureInvocation | FeatureServiceInvocation>;
};
const handler = (operations: readonly unknown[], localId: string) => {
  const found = (operations as readonly Handler[]).find(row => row.definition.localId === localId);
  assert.ok(found, localId);
  return found;
};


const scope = {
  environmentId: EnvironmentId.make('local'), projectId: ProjectId.make('project'), threadId: ThreadId.make('thread'),
};
const root = { directory: '', offset: 0, branches: false };
/** T3's storage and the plugin's own worker, which saves the maps that these pages stand on. */
async function maps(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'td-repository-maps-'));
  const host = mapHost(noRecords(), directory, scope);
  t.onTestFinished(async () => { await host.close(); await rm(directory, { recursive: true, force: true }); });
  return host.provide as Provide;
}
const repositoryId = (name: string) => (name.charCodeAt(0) % 16).toString(16).repeat(64) + '.' + 'f'.repeat(64);

async function repositories(t: TestContext) {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'td-repository-selection-')));
  t.onTestFinished(() => rm(temp, { recursive: true, force: true }));
  const workspace = join(temp, 'workspace');
  await mkdir(workspace);
  const env = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  async function repository(name: string, symbol: string) {
    const path = join(workspace, name);
    await mkdir(path);
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', ...args],
      { cwd: path, env }).toString().trim();
    git('init', '-q', '-b', 'main');
    await writeFile(join(path, 'app.ts'), `export function ${symbol}() {}\nexport function run() { ${symbol}(); }\n`);
    git('add', '.');
    git('commit', '-qm', 'start');
    return { id: repositoryId(name), name, path, head: git('rev-parse', 'HEAD') };
  }
  const api = await repository('api', 'load');
  const web = await repository('web', 'paint');

  // T3 owns this table. It resolves an ID it issued to the thread and refuses every other value.
  const registered = new Map([api, web].map(row => [row.id, row.path]));
  const readers = new Map<string, ReturnType<typeof createReader>>();
  t.onTestFinished(() => { for (const reader of readers.values()) reader.close(); });
  const asked: (string | undefined)[] = [];
  const queryProjectWorker = (worker: string, resource: string, input: Json, id?: string) => Effect.gen(function* () {
    assert.deepEqual([worker, resource], ['project', 'engine']);
    asked.push(id);
    const path = id === undefined ? workspace : registered.get(id);
    if (path === undefined) return yield* new FeatureDomainReadError({ reason: 'unavailable' });
    if (!readers.has(path)) readers.set(path, createReader({ projectId: scope.projectId, workspaceRoot: path }, nativeAddon));
    return yield* Effect.promise(async () => Schema.decodeUnknownSync(PluginOperationJson)(await readers.get(path)!.query(null, input)));
  // Thread and project reads declare different failures. A refusal here is a domain read error for both.
  }) as Effect.Effect<Json>;
  return { temp, api, web, registered, readers, asked, queryProjectWorker };
}

test('a thread reads a registered repository through its host ID and nothing else', async t => {
  const { temp, api, web, registered, readers, asked, queryProjectWorker } = await repositories(t);
  const operations = await Effect.runPromise(featurePlugin.activate), provide = await maps(t);
  const invoke = (localId: string, input: object) => {
    const { definition, handle } = handler(operations, localId);
    return Effect.runPromise(provide(handle(Schema.decodeUnknownSync(definition.input, { onExcessProperty: 'error' })(input))
      .pipe(Effect.provideService(FeatureInvocation,
        double<Invocation>({ scope, queryProjectWorker })))) as Effect.Effect<Reply, unknown>);
  };

  const folder = await invoke('checkout-map', root);
  assert.equal(folder.source, 'workspace');
  assert.deepEqual(folder.entries.map(row => row.path), ['api', 'web']);
  assert.deepEqual(asked, [undefined]);

  const surveys: Record<string, Reply> = {};
  for (const row of [api, web]) {
    const survey = surveys[row.name] = await invoke('checkout-map', { ...root, repository: row.id });
    assert.equal(survey.source, undefined);
    assert.deepEqual([survey.head, survey.branch], [row.head, 'main']);
    assert.deepEqual(survey.entries.map(entry => entry.path), ['app.ts']);
    assert.ok(!JSON.stringify(survey).includes(temp));
  }
  assert.equal(new Set([folder.checkoutId, surveys.api!.checkoutId, surveys.web!.checkoutId]).size, 3);
  assert.deepEqual(asked.slice(1), [api.id, web.id]);

  const address = { checkoutId: surveys.api!.checkoutId, head: api.head };
  const places = await invoke('checkout-places', { ...address, search: 'load', repository: api.id });
  assert.deepEqual([places.state, places.hits.map(hit => [hit.path, hit.name])], ['search', [['app.ts', 'load']]]);
  const graph = await invoke('checkout-graph', { ...address, paths: ['app.ts'], repository: api.id });
  assert.equal(graph.state, 'partial');
  assert.deepEqual([...new Set(graph.nodes.map(node => node.path))], ['app.ts']);

  // An address belongs to one repository. The folder and the other repository cannot answer for it.
  for (const repository of [undefined, web.id]) {
    const selected = repository === undefined ? {} : { repository };
    assert.deepEqual(await invoke('checkout-places', { ...address, search: 'load', ...selected }), { state: 'unavailable', cause: repository ? 'invalid-input' : 'missing', retryable: false });
    assert.equal((await invoke('checkout-graph', { ...address, paths: ['app.ts'], ...selected })).state, 'unavailable');
  }

  // A path is never an ID, and the operations take no other selector.
  for (const repository of [api.path, 'api', repositoryId('zeta')]) {
    await assert.rejects(invoke('checkout-map', { ...root, repository }), unavailable);
    assert.deepEqual(await invoke('checkout-places', { ...address, search: 'load', repository }), { state: 'unavailable', cause: 'internal', retryable: false });
    assert.equal((await invoke('checkout-graph', { ...address, paths: ['app.ts'], repository })).state, 'unavailable');
  }
  for (const selector of [{ repositoryRoot: api.path }, { worktreePath: api.path }, { repository: '' }, { repository: 'x'.repeat(513) }])
    assert.throws(() => invoke('checkout-map', { ...root, ...selector }), Schema.isSchemaError);

  // T3 withdraws the repository. Its ID stops working for every read.
  registered.delete(api.id);
  await assert.rejects(invoke('checkout-map', { ...root, repository: api.id }), unavailable);
  assert.deepEqual(await invoke('checkout-places', { ...address, search: 'load', repository: api.id }), { state: 'unavailable', cause: 'internal', retryable: false });
  assert.equal((await invoke('checkout-graph', { ...address, paths: ['app.ts'], repository: api.id })).state, 'unavailable');
  assert.equal((await invoke('checkout-map', { ...root, repository: web.id })).head, web.head);

  // A registered ID whose checkout lost its history must not come back as a folder page.
  await rm(join(web.path, '.git'), { recursive: true });
  readers.get(web.path)!.close();
  readers.delete(web.path);
  await assert.rejects(invoke('checkout-map', { ...root, repository: web.id }), unavailable);
  assert.equal((await invoke('checkout-map', root)).source, 'workspace');
});

const project = { type: 'project' as const, environmentId: scope.environmentId, projectId: scope.projectId };
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const token = (name: string, checkout = name) => digest(['project', project.environmentId, project.projectId, name]) + '.' + digest(checkout);
const unavailable = { _tag: 'FeatureProjectStorageError', reason: 'unavailable' };

type Repositories = Partial<typeof FeatureServiceInvocation.Service>;
type Root = NonNullable<Repositories['queryProjectRoot']>;
async function projectReads(invocation: Repositories, provide: Provide = effect => effect) {
  const operations = validateFeatureOperationHandlers(await Effect.runPromise(featurePlugin.activate),
    traceDecayRelease('node.js', 'web.js'));
  return async (localId: string, input: object) => {
    const { definition, handle } = handler(operations, localId);
    const decoded = Schema.decodeUnknownSync(definition.input, { onExcessProperty: 'error' })(input);
    const value = await Effect.runPromise(provide(handle(decoded).pipe(Effect.provideService(FeatureServiceInvocation, double<typeof FeatureServiceInvocation.Service>(invocation)))) as Effect.Effect<unknown, unknown>);
    return Schema.decodeUnknownSync(PluginOperationJson)(Schema.encodeSync(definition.output)(value)) as Reply;
  };
}

test('a hosted map passes a safe worker failure through to the caller', async t => {
  const failure = { state: 'unavailable', cause: 'stale', retryable: true };
  const invoke = await projectReads({ scope: project, queryProjectRoot: () => Effect.succeed(failure) }, await maps(t));
  await assert.rejects(invoke('project-map', root), failure);
});

test('a map says so when T3 withholds file reads, and reads nothing else', async () => {
  const invoke = await projectReads({ scope: project });
  await assert.rejects(invoke('project-map', root), { state: 'forbidden' });
  const { handle } = handler(await Effect.runPromise(featurePlugin.activate), 'checkout-map');
  await assert.rejects(Effect.runPromise(handle(root).pipe(
    Effect.provideService(FeatureInvocation, double<Invocation>({ scope }))) as Effect.Effect<unknown, unknown>), { state: 'forbidden' });
});

test('an opened project can survey a registered checkout and inspect its graph and places without a thread', async t => {
  const { temp, api, web, registered, readers, queryProjectWorker } = await repositories(t);
  const catalog = new Map([[token('api'), api], [token('web'), web]]);
  const invoke = await projectReads({
    scope: project,
    readProjectRepositories: Effect.sync(() => [...catalog].map(([id, row]) => ({ id, name: 'app', root: row.path }))),
    queryProjectRoot(...args: Parameters<Root>) {
      assert.equal(args.length, 3);
      return queryProjectWorker(...args);
    },
    queryProjectRepository(worker, resource, input, id) {
      const row = catalog.get(id);
      if (!row) return Effect.fail(new FeatureServiceError({ reason: 'unavailable' }));
      assert.ok(!JSON.stringify(input).includes(id));
      assert.equal((Object.values(input as Record<string, { environmentId?: string }>)[0])?.environmentId, project.environmentId);
      return queryProjectWorker(worker, resource, input, row.id);
    },
  }, await maps(t));
  assert.equal((await invoke('project-map', root)).source, 'workspace');
  const { repositories: choices } = await invoke('project-repositories', {});
  assert.deepEqual(choices, [{ id: token('api'), name: 'app' }, { id: token('web'), name: 'app' }]);
  const [primary, secondary] = choices;
  assert.ok(primary && secondary);
  const repository = primary.id;
  const map = await invoke('project-map', { ...root, repository });
  assert.equal(map.head, api.head);
  assert.ok(!JSON.stringify(map).includes(temp));
  const address = { checkoutId: map.checkoutId, head: api.head, repository };
  const places = await invoke('project-places', { ...address, search: 'load' });
  assert.deepEqual(places.hits.map(hit => [hit.path, hit.name]), [['app.ts', 'load']]);
  const graph = await invoke('project-graph', { ...address, paths: ['app.ts'] });
  assert.equal(graph.state, 'partial');
  assert.ok(graph.nodes.some(node => node.path === 'app.ts'));
  const second = await invoke('project-map', { ...root, repository: secondary.id });
  assert.equal(second.head, web.head);
  assert.notEqual(second.checkoutId, map.checkoutId);
  assert.equal((await invoke('project-map', { ...root, repository })).checkoutId, map.checkoutId);

  // The host scopes checkout IDs. A valid thread ID has the same wire format.
  await assert.rejects(invoke('project-map', { ...root, repository: api.id }), unavailable);
  catalog.delete(repository);
  const replacement = token('api', 'new checkout');
  catalog.set(replacement, api);
  assert.deepEqual((await invoke('project-repositories', {})).repositories.map(row => row.id), [secondary.id, replacement]);
  await assert.rejects(invoke('project-map', { ...root, repository }), unavailable);
  for (const id of [api.id, repository, secondary.id]) {
    assert.equal((await invoke('project-graph', { ...address, repository: id, paths: ['app.ts'] })).state, 'unavailable');
    assert.equal((await invoke('project-places', { ...address, repository: id, search: 'load' })).state, 'unavailable');
  }
  assert.equal((await invoke('project-map', { ...root, repository: replacement })).head, api.head);
  readers.get(web.path)!.close();
  readers.delete(web.path);
  registered.set(web.id, join(temp, 'workspace'));
  await assert.rejects(invoke('project-map', { ...root, repository: secondary.id }), unavailable);
});

test('a project requires both repository capabilities and never routes a selection through the root', async t => {
  const provide = await maps(t);
  const repository = token('api');
  const address = { checkoutId: 'a'.repeat(64), head: null, repository };
  const calls: Parameters<Root>[] = [];
  const readProjectRepositories = Effect.succeed([{ id: repository, name: 'api' }]);
  const queryProjectRepository = () => { throw new Error('Incomplete capability'); };
  const queryProjectRoot = (...args: Parameters<Root>) => {
    calls.push(args);
    return Effect.succeed(survey(address.checkoutId, 'workspace'));
  };
  for (const capabilities of [{}, { readProjectRepositories }, { queryProjectRepository },
    { scope: { type: 'thread' as const, ...scope }, queryProjectRepository, readProjectRepositories }]) {
    const invoke = await projectReads({ scope: project, queryProjectRoot, ...capabilities }, provide);
    await assert.rejects(invoke('project-repositories', {}), unavailable);
    await assert.rejects(invoke('project-map', { ...root, repository }), unavailable);
    assert.equal((await invoke('project-graph', { ...address, paths: ['app.ts'] })).state, 'unavailable');
    assert.equal((await invoke('project-places', { ...address, path: 'app.ts' })).state, 'unavailable');
    assert.deepEqual(calls, []);
    if (!capabilities.scope) {
      assert.equal((await invoke('project-map', root)).source, 'workspace');
      assert.deepEqual(calls.splice(0), [['project', 'engine', { survey: { ...root, environmentId: project.environmentId }, map: { revision: 0, member: 'project' } }]]);
    }
  }
});

test('T3 supplies folder entrances by ID and withholds unavailable checkouts', async () => {
  const ids = ['one', 'two', 'outside', 'unavailable'].map(label => token(label));
  const rows = ids.map((id, i) => ({ id, name: 'app', ...(i === 3 && { checkoutUnavailable: true as const }) }));
  const queried: string[] = [];
  const invoke = await projectReads({
    scope: project, readProjectRepositories: Effect.succeed(rows),
    readProjectFolder: Effect.succeed({
      observedAt: new Date().toISOString(), partial: false, truncated: false, files: [{ path: 'private.txt', size: 20 }],
      repositories: [{ path: 'right/app', repositoryId: ids[1]! }, { path: 'left/app', repositoryId: ids[0]! },
        { path: 'withdrawn', repositoryId: token('gone') }],
    }),
    queryProjectRoot: () => assert.fail('A T3 folder listing must not start a root worker'),
    queryProjectRepository: (_worker, _resource, _input, id) => {
      queried.push(id);
      return Effect.succeed({ key: digest(id), checkoutId: digest([id]), members: [], partial: false });
    },
  });
  const choices = await invoke('project-repositories', {});
  assert.deepEqual(choices, { repositories: rows.slice(0, 3), partial: true });
  const result = await invoke('project-members', {});
  assert.deepEqual(queried, ids.slice(0, 3));
  assert.deepEqual(result.members.map(row => row.path), ['left/app', 'right/app', undefined]);
  assert.equal(result.partial, true);
  assert.doesNotMatch(JSON.stringify(result), /withdrawn|private.txt/);
});

test('the full project catalog fits a plugin reply without exposing host paths', async () => {
  const rows = Array.from({ length: 129 }, (_, i) => ({
    id: token(String(i)), name: ['/private/repository', 'C:\\private\\repo'][i] ?? '界'.repeat(256), root: '/private/checkout',
  }));
  const invoke = await projectReads({ scope: project, readProjectRepositories: Effect.succeed(rows),
    queryProjectRepository: () => { throw new Error('Listing must not read a checkout'); } });
  const choices = await invoke('project-repositories', {});
  assert.deepEqual(choices.repositories.map(row => row.id), rows.map(row => row.id));
  assert.deepEqual(choices.repositories.slice(0, 2).map(row => row.name), ['Repository', 'Repository']);
  assert.ok(!JSON.stringify(choices).includes('private'));
  assert.ok(traceDecayRelease('node.js', 'web.js').operations.some(row =>
    row.localId === 'project-repositories' && row.scope === 'project' && row.access === 'read'));
});

test('hosted surveys retain the same locate constraints when a repository is selected', () => {
  for (const [operation, repository] of [[projectSurvey, token('api')], [threadSurvey, repositoryId('api')]] as const) {
    const decode = Schema.decodeUnknownSync(operation.input, { onExcessProperty: 'error' });
    const locate = { ...root, locate: 'src/api.ts', repository };
    assert.deepEqual(decode(locate), locate);
    for (const change of [{ offset: 12 }, { branches: true }, { filesOnly: true }, { search: 'api' }])
      assert.throws(() => decode({ ...locate, ...change }), Schema.isSchemaError);
  }
});

test('project selectors accept digest pairs and reject paths and malformed IDs', () => {
  const strict = { onExcessProperty: 'error' } as const;
  const address = { checkoutId: 'a'.repeat(64), head: null };
  const repository = repositoryId('api');
  for (const [thread, project, input] of [
    [threadSurvey, projectSurvey, root],
    [threadGraph, projectGraph, { ...address, paths: ['src'] }],
    [threadPlaces, projectPlaces, { ...address, search: 'run' }],
    [threadPlaces, projectPlaces, { ...address, path: 'src/app.ts' }],
  ] as const) {
    assert.deepEqual(Schema.decodeUnknownSync(thread.input, strict)(input), input);
    assert.deepEqual(Schema.decodeUnknownSync(thread.input, strict)({ ...input, repository }), { ...input, repository });
    assert.deepEqual(Schema.decodeUnknownSync(project.input, strict)(input), input);
    const decode = Schema.decodeUnknownSync(project.input, strict);
    const chosen = { ...input, repository: token('api') };
    assert.deepEqual(decode(chosen), chosen);
    for (const id of ['prj.' + repository, repository.replace('.', '/'), repository.replace('.', '\\'),
      repository.replace('.', '-'), 'x'.repeat(129), 'api', '', '/private/checkout', repository.slice(1)])
      assert.throws(() => decode({ ...input, repository: id }), Schema.isSchemaError);
  }
});

const survey = (checkoutId: string, source?: string) => ({ ...(source && { source }), checkoutId, branch: null, head: null, baseline: null,
  shallow: false, count: 0, total: 0, partial: true, observedAt: 1, tips: [], largest: [], changes: [], entries: [] });
const api = { id: repositoryId('api'), name: 'api' };
const web = { id: repositoryId('web'), name: 'web' };

type Read = PromiseWithResolvers<unknown> & { operation: string; input: { repository?: string }; signal: AbortSignal };
type Listing = { current: (() => object) | undefined };
// A T3 client double. Each read waits until the test answers it.
function host(listing: Listing, chosenBefore?: Parameters<typeof createRepositorySelection>[3]) {
  const reads: Read[] = [];
  let now = 0;
  const client = {
    invoke(_plugin: unknown, operation: { localId: string }, input: { repository?: string }, { signal }: { signal: AbortSignal }) {
      const read = { operation: operation.localId, input, signal, ...Promise.withResolvers<unknown>() };
      reads.push(read);
      if (read.operation === 'code-repositories' && listing.current) read.resolve(listing.current());
      return read.promise;
    },
  };
  const selection = createRepositorySelection(
    // The selection only invokes reads.
    client as Parameters<typeof createRepositorySelection>[0], scope, () => now, chosenBefore);
  const listings = () => reads.filter(read => read.operation === 'code-repositories').length;
  const last = () => reads.at(-1)!;
  const signal = new AbortController().signal;
  return { selection, reads, listings, last, signal, advance: (ms: number) => { now += ms; } };
}
const offered = (...repositories: { id: string; name: string }[]) => () => ({ ok: true, value: { repositories, partial: false } });
const settled = () => new Promise(resolve => setImmediate(resolve));

test('an incomplete listing cannot revoke a selected repository', async () => {
  const listing: Listing = { current: offered(api) };
  const { selection } = host(listing);
  selection.refresh();
  await settled();
  selection.choose(api.id);
  listing.current = () => ({ ok: true, value: { repositories: [], partial: true } });
  selection.refresh();
  await settled();
  assert.equal(selection.getSnapshot().selected, api.id);
  listing.current = offered();
  selection.refresh();
  await settled();
  assert.equal(selection.getSnapshot().withdrawn, 'repository');
});

test('a choice made for one thread stands for the next until T3 stops offering it', async () => {
  const listing: Listing = { current: offered(api, web) };
  const first = host(listing).selection;
  first.refresh();
  await settled();
  first.choose(web.id);
  const second = host(listing, first.getSnapshot());
  assert.equal(second.selection.getSnapshot().selected, web.id);
  const readers = second.selection.readers(web.id);
  assert.equal(second.selection.isCurrent(readers), true);
  void readers.readMap(root, second.signal).catch(() => {});
  assert.equal(second.last().input.repository, web.id, 'the next thread reads the same repository for itself');
  listing.current = offered(api);
  second.selection.refresh();
  await settled();
  assert.equal(second.selection.getSnapshot().withdrawn, 'repository');
  assert.equal(second.selection.isCurrent(readers), false);
});

test('direct and delegated repository lists reach the last authorized checkout', async () => {
  const operations = await Effect.runPromise(featurePlugin.activate);
  const child = { ...scope, threadId: ThreadId.make('child') };
  const list = handler(operations, 'code-repositories');
  const expand = handler(operations, 'expand-delegation');
  for (const count of [65, 128, 129]) {
    const rows = Array.from({ length: count }, (_, i) => ({
      id: token(String(i), 'child'), name: '界'.repeat(256), root: '/private/' + i,
    }));
    const evidence = double<typeof FeatureEvidence.Service>({
      readWorkspaceWithRepositories: Effect.sync(() => double<FeatureEvidenceWorkspace>({
        scope: child, workspaceRoot: '/workspace', cwd: '/workspace', worktreePath: null, repositories: rows,
      })),
    });
    const direct = list.handle({}).pipe(
      Effect.provideService(FeatureInvocation, double<Invocation>({ scope: child })),
      Effect.provideService(FeatureEvidence, evidence),
      Effect.map(Schema.decodeUnknownSync(list.definition.output, { onExcessProperty: 'error' })),
      Effect.map(Schema.decodeUnknownSync(PluginOperationJson)),
    ) as Effect.Effect<Json, FeatureDomainReadError>;
    const delegated = expand.handle({ threadId: child.threadId, read: 'repositories', input: {} }).pipe(
      Effect.provideService(FeatureInvocation, double<Invocation>({
        scope, readDescendantTool: request => {
          assert.deepEqual(request, { threadId: child.threadId, toolId: 'code-repositories', input: {} });
          return direct;
        },
      })),
      Effect.map(Schema.decodeUnknownSync(expand.definition.output, { onExcessProperty: 'error' })),
      Effect.map(Schema.decodeUnknownSync(PluginOperationJson)),
    ) as Effect.Effect<Json, unknown>;
    const reply = await Effect.runPromise(delegated);
    assert.deepEqual(reply, await Effect.runPromise(direct));
    assert.deepEqual(reply, { repositories: rows.map(({ id }) => ({ id, name: '界'.repeat(96) })), partial: false });

    const listing: Listing = { current: () => ({ ok: true, value: reply }) };
    const { selection, last, signal } = host(listing);
    selection.refresh();
    await settled();
    const choices = selection.getSnapshot().offered;
    assert.equal(new Set(repositoryLabels(choices).values()).size, count);
    const assertRefused = (repository: string) => assert.rejects(Effect.runPromise(
      handler(operations, 'code-query').handle({ operation: 'status', repository }).pipe(
        Effect.provideService(FeatureInvocation, double<Invocation>({
          scope: child, queryProjectWorker: () => assert.fail('An unlisted checkout reached the worker'),
        })),
        Effect.provideService(FeatureEvidence, evidence),
      ) as Effect.Effect<unknown, unknown>), { _tag: 'FeatureDomainReadError', reason: 'unavailable' });
    const parentId = token(String(count - 1), 'parent');
    await assertRefused(parentId);
    selection.choose(parentId);
    assert.equal(selection.getSnapshot().selected, undefined);
    selection.choose(choices.at(-1)!.id);
    const map = selection.readers(selection.getSnapshot().selected).readMap(root, signal);
    assert.equal(last().input.repository, rows.at(-1)!.id);
    last().resolve({ ok: true, value: survey('2'.repeat(64)) });
    await map;
    const removed = rows.pop()!;
    await assertRefused(removed.id);
    const updated = await Effect.runPromise(direct);
    listing.current = () => ({ ok: true, value: updated });
    selection.refresh();
    await settled();
    assert.equal(selection.getSnapshot().withdrawn, 'repository');
    assert.equal(selection.getSnapshot().selected, undefined);
  }
});

test('repositories are listed for a plain folder and chosen only by the user', async () => {
  const listing: Listing = { current: offered(api) };
  const { selection, reads, listings, last, signal, advance } = host(listing);
  const folder = selection.readers(undefined);

  // A Git checkout needs no choice and never asks for one.
  const git = folder.readMap(root, signal);
  last().resolve({ ok: true, value: survey('1'.repeat(64)) });
  await git;
  assert.equal(listings(), 0);

  const first = folder.readMap(root, signal);
  last().resolve({ ok: true, value: survey('0'.repeat(64), 'workspace') });
  await first;
  await settled();
  assert.equal(listings(), 1);
  // One registered repository is still the user's decision.
  assert.deepEqual(selection.getSnapshot(), { offered: [api], withdrawn: false });

  // Typing, paging and entering folders reuse that listing. Later reads share one new listing.
  const pages = [{ ...root, search: 'a' }, { ...root, search: 'ap' }, { ...root, directory: 'api' }, { ...root, offset: 12 }, root];
  const visit = async () => {
    for (const query of pages) {
      const read = folder.readMap(query, signal);
      last().resolve({ ok: true, value: survey('0'.repeat(64), 'workspace') });
      await read;
      await settled();
    }
  };
  await visit();
  assert.equal(listings(), 1);
  advance(30_000);
  listing.current = offered(api, web);
  await visit();
  assert.equal(listings(), 2);
  assert.deepEqual(selection.getSnapshot(), { offered: [api, web], withdrawn: false });

  // Only a listed ID can be chosen, and only the thread readers for that choice carry it.
  selection.choose('/workspace/api');
  assert.deepEqual(selection.getSnapshot(), { offered: [api, web], withdrawn: 'repository' });
  selection.choose(api.id);
  assert.deepEqual(selection.getSnapshot(), { offered: [api, web], selected: api.id, withdrawn: false });
  const address = { checkoutId: '2'.repeat(64), head: null };
  const chosen = selection.readers(api.id);
  const before = reads.length;
  const map = chosen.readMap({ ...root, search: 'run' }, signal);
  last().resolve({ ok: true, value: survey(address.checkoutId) });
  const places = chosen.readPlaces({ ...address, search: 'run' }, signal);
  last().resolve({ ok: true, value: { state: 'stale' } });
  const graph = chosen.readGraph({ ...address, paths: ['src'] }, signal);
  last().resolve({ ok: true, value: { ...address, state: 'stale', generation: null, observedAt: 1, nodes: [], edges: [],
    coverage: { filesListed: 0, filesIndexed: 0, unresolved: 0, truncated: false, limitations: [] } } });
  await Promise.all([map, places, graph]);
  assert.deepEqual(reads.slice(before).map(read => [read.operation, read.input.repository]),
    [['checkout-map', api.id], ['checkout-places', api.id], ['checkout-graph', api.id]]);
  await settled();
  assert.equal(listings(), 2);
});

test('a replacement with the same name is never selected in place of the repository it replaced', async () => {
  const listing: Listing = { current: offered(api) };
  const { selection, reads, listings, last, signal, advance } = host(listing);
  selection.refresh();
  await settled();
  selection.choose(api.id);
  advance(5_000);

  // T3 now registers a different checkout under the same name.
  const replacement = { id: repositoryId('beta'), name: api.name };
  assert.deepEqual(repositoryLabels([replacement]), repositoryLabels([api].map(row => ({ ...row, id: replacement.id }))));
  listing.current = offered(replacement);
  const refused = selection.readers(api.id).readMap(root, signal);
  last().resolve({ ok: false, code: 'plugin-error', retryable: false });
  await assert.rejects(refused, { message: 'Repository map unavailable' });
  await settled();
  assert.equal(listings(), 2);
  assert.deepEqual(selection.getSnapshot(), { offered: [replacement], withdrawn: 'repository' });

  // The world is back on the thread checkout. No read carries either ID until the user chooses.
  const folder = selection.readers(selection.getSnapshot().selected).readMap(root, signal);
  assert.deepEqual(last().input, root);
  last().resolve({ ok: true, value: survey('0'.repeat(64), 'workspace') });
  await folder;
  assert.ok(reads.every(read => read.input.repository !== replacement.id));
  selection.choose(replacement.id);
  assert.deepEqual(selection.getSnapshot(), { offered: [replacement], selected: replacement.id, withdrawn: false });
});

test('a late reply or refusal for an earlier choice cannot reach the same repository after leaving it', async () => {
  const listing: Listing = { current: offered(api, web) };
  const { selection, reads, listings, signal } = host(listing);
  selection.refresh();
  await settled();
  selection.choose(api.id);
  const earlier = selection.readers(api.id);
  const address = { checkoutId: '2'.repeat(64), head: null };
  const pending = [
    earlier.readMap(root, signal), earlier.readMap(root, signal),
    earlier.readGraph({ ...address, paths: ['src'] }, signal), earlier.readPlaces({ ...address, search: 'run' }, signal),
  ];
  const [delivered, revoked, graph, places] = reads.slice(-4);
  selection.choose(web.id);
  selection.choose(api.id);

  assert.ok(delivered && revoked && graph && places);
  delivered.resolve({ ok: true, value: survey(address.checkoutId) });
  revoked.resolve({ ok: false, code: 'plugin-error', retryable: false });
  graph.resolve({ ok: false, code: 'unavailable', retryable: false });
  places.resolve({ ok: true, value: { ...address, state: 'search', next: null, hits: [], limitations: [] } });
  const [map, refusal, structure, directory] = await Promise.allSettled(pending);
  for (const reply of [map, refusal, structure]) assert.equal(reply?.status === 'rejected' && reply.reason?.name, 'AbortError');
  assert.deepEqual(directory?.status === 'fulfilled' && directory.value, { state: 'unavailable' });
  await settled();

  // The refusal belonged to the earlier choice. It neither lists again nor disturbs the current one.
  assert.equal(listings(), 1);
  assert.deepEqual(selection.getSnapshot(), { offered: [api, web], selected: api.id, withdrawn: false });
});

test('closing a mounted choice ends its pending listing and reads', async () => {
  const { selection, listings, last, signal } = host({ current: undefined });
  const first = selection.readers(undefined).readMap(root, signal);
  const oldMap = last();
  selection.refresh();
  const oldListing = last();
  selection.close();
  assert.equal(oldListing.signal.aborted, true);

  // Strict Mode can set up again before the old listing settles.
  selection.refresh();
  assert.equal(listings(), 2);
  const currentListing = last();
  oldListing.resolve(offered(api)());
  oldMap.resolve({ ok: true, value: survey('0'.repeat(64), 'workspace') });
  await assert.rejects(first, { name: 'AbortError' });
  await settled();
  selection.refresh();
  assert.equal(listings(), 2);
  assert.deepEqual(selection.getSnapshot().offered, []);

  currentListing.resolve(offered(web)());
  await settled();
  assert.deepEqual(selection.getSnapshot().offered, [web]);
  assert.equal(selection.getSnapshot().selected, undefined);
});

test('a refused read relists once and a withdrawn repository returns the world to the thread checkout', async () => {
  const listing: Listing = { current: offered(api, web) };
  const { selection, reads, listings, last, signal, advance } = host(listing);
  selection.refresh();
  await settled();
  selection.choose(api.id);
  const chosen = selection.readers(api.id);
  const address = { checkoutId: '2'.repeat(64), head: null };
  const refuse = async () => {
    const read = chosen.readMap({ ...root, search: 'x'.repeat(reads.length) }, signal);
    last().resolve({ ok: false, code: 'plugin-error', retryable: false });
    await assert.rejects(read, { message: 'Repository map unavailable' });
    await settled();
  };

  // A refusal just after a listing waits. The repository is still registered, so a failing
  // search keeps the choice and lists once, not per keystroke.
  await refuse();
  assert.equal(listings(), 1);
  advance(5_000);
  for (let key = 0; key < 4; key++) await refuse();
  assert.equal(listings(), 2);
  assert.equal(selection.getSnapshot().selected, api.id);

  // A cancelled read is not a refusal. A stale result is not one either.
  const cancelled = new AbortController();
  const aborted = chosen.readMap(root, cancelled.signal);
  cancelled.abort();
  last().resolve({ ok: false, code: 'cancelled', retryable: false });
  await assert.rejects(aborted, { name: 'AbortError' });
  advance(5_000);
  const stale = chosen.readPlaces({ ...address, search: 'run' }, signal);
  last().resolve({ ok: true, value: { state: 'stale' } });
  assert.deepEqual(await stale, { state: 'stale' });
  await settled();
  assert.equal(listings(), 2);

  // A listing that cannot answer keeps the choice. T3 still checks every read.
  for (const failure of [{ ok: false, code: 'deadline', retryable: true }, { ok: false, code: 'cancelled', retryable: false }]) {
    listing.current = () => failure;
    selection.refresh();
    await settled();
    assert.equal(selection.getSnapshot().selected, api.id);
  }
  assert.equal(listings(), 4);

  listing.current = offered(web);
  advance(5_000);
  const unavailable = chosen.readPlaces({ ...address, search: 'run' }, signal);
  last().resolve({ ok: false, code: 'unavailable', retryable: false });
  assert.deepEqual(await unavailable, { state: 'unavailable', cause: 'internal', retryable: false });
  await settled();
  assert.equal(listings(), 5);
  assert.deepEqual(selection.getSnapshot(), { offered: [web], withdrawn: 'repository' });
  selection.choose(undefined);
  assert.deepEqual(selection.getSnapshot(), { offered: [web], withdrawn: false });

  // Losing access to the listing itself ends any choice.
  selection.choose(web.id);
  listing.current = () => ({ ok: false, code: 'forbidden', retryable: false });
  selection.refresh();
  await settled();
  assert.deepEqual(selection.getSnapshot(), { offered: [], withdrawn: 'repository' });
});

test('repositories that share a name stay distinguishable', () => {
  const rows = [{ id: 'a', name: 'api' }, { id: 'b', name: 'web' }, { id: 'c', name: 'api' }, { id: 'd', name: 'api' }];
  assert.deepEqual([...repositoryLabels(rows)], [['a', 'api'], ['b', 'web'], ['c', 'api (2)'], ['d', 'api (3)']]);
});

test('generated labels leave real suffixes and the project folder label distinct', () => {
  const rows = [{ id: 'a', name: 'api' }, { id: 'b', name: 'api' }, { id: 'c', name: 'api (2)' },
    { id: 'd', name: 'api (2)' }, { id: 'e', name: 'Project folder' }, { id: 'f', name: 'Project folder (2)' }];
  assert.deepEqual([...repositoryLabels(rows)], [
    ['a', 'api'], ['b', 'api (3)'], ['c', 'api (2)'], ['d', 'api (2) (2)'],
    ['e', 'Project folder (3)'], ['f', 'Project folder (2)'],
  ]);
});

const treeId = (name: string, seed = name) => [token(name), digest(['worktree', seed])].join('.');
const tipOf = (survey: Reply, name: string) => survey.tips.find(tip => tip.name === name);

test('a project reads the streets of a linked worktree only through its opaque ID', async t => {
  const { temp, api, readers, queryProjectWorker, registered } = await repositories(t);
  const path = join(temp, 'topic');
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'topic', path], { cwd: api.path });
  await writeFile(join(path, 'extra.ts'), 'export function extra() { return 1; }\n');
  execFileSync('git', ['add', '.'], { cwd: path });
  execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'extra'], { cwd: path });
  const id = treeId('topic');
  registered.set(id, path);
  let page = { worktrees: [{ id, repositoryId: token('api'), name: 'topic', branch: 'topic', head: null }], truncated: false, partial: false };
  const host = {
    scope: project,
    queryProjectRoot: (worker: string, resource: string, input: Json) => queryProjectWorker(worker, resource, input, api.id),
    readProjectWorktrees: Effect.sync(() => ({ ...page, observedAt: '' })),
    queryProjectWorktree: (...args: Parameters<typeof queryProjectWorker>) => queryProjectWorker(...args)
      .pipe(Effect.mapError(() => new FeatureServiceError({ reason: 'unavailable' }))),
  };
  const provide = await maps(t);
  const invoke = await projectReads(host, provide);
  const home = await invoke('project-map', root);
  const map = await invoke('project-map', { ...root, worktree: id });
  assert.deepEqual([map.branch, map.checkoutId], ['topic', tipOf(home, 'topic')?.checkoutId]);
  assert.deepEqual(map.entries.map(row => row.path), ['app.ts', 'extra.ts']);
  assert.ok(!JSON.stringify([map, await invoke('project-worktrees', {})]).includes(temp));
  // The list gives a worktree the address of its own survey, and only beside its own repository.
  assert.match(home.repository!, /^[a-f0-9]{64}$/);
  assert.equal(map.repository, home.repository);
  const beside = await invoke('project-worktrees', { repository: home.repository });
  assert.deepEqual(beside, { state: 'listed', incomplete: false,
    worktrees: [{ id, name: 'topic', branch: 'topic', checkoutId: map.checkoutId }] });
  assert.ok(!JSON.stringify([home, beside]).includes(temp));
  assert.deepEqual(await invoke('project-worktrees', { repository: digest(['another']) }), { state: 'listed', incomplete: false, worktrees: [] });
  const address = { checkoutId: map.checkoutId, head: map.head, worktree: id };
  assert.equal((await invoke('project-places', { ...address, search: 'extra' })).hits[0]?.path, 'extra.ts');
  assert.equal((await invoke('project-graph', { ...address, paths: ['extra.ts'] })).state, 'partial');
  // One read names one checkout, and only by an ID.
  await assert.rejects(invoke('project-map', { ...root, worktree: id, repository: token('api') }), unavailable);
  for (const worktree of [path, 'topic', token('api')])
    await assert.rejects(invoke('project-map', { ...root, worktree }), Schema.isSchemaError);
  await assert.rejects(invoke('project-map', { ...root, worktree: treeId('other') }), unavailable);

  for (const patch of [{ truncated: true }, { partial: true }]) {
    page = { ...page, truncated: false, partial: false, ...patch };
    assert.equal((await invoke('project-worktrees', {})).incomplete, true);
  }
  const reader = readers.get(path);
  assert.ok(reader);
  reader.close();
  readers.delete(path);
  await rm(path, { recursive: true });
  await assert.rejects(invoke('project-map', { ...root, worktree: id }), { state: 'unavailable', cause: 'missing', retryable: false });

  const older = await projectReads({ scope: project, queryProjectRoot: host.queryProjectRoot }, provide);
  assert.deepEqual(await older('project-worktrees', {}), { state: 'unsupported' });
  assert.deepEqual(await older('open-pull-requests', {}), { state: 'unsupported' });
  await assert.rejects(older('project-map', { ...root, worktree: id }), unavailable);
});

test('a project with a hundred worktrees reads twelve addresses, four at a time', async () => {
  const own = digest(['own']), foreign = digest(['foreign']);
  const row = (name: string, repositoryId = 'own', branchUnknown?: true) =>
    ({ id: treeId(name), repositoryId, name, branch: name, head: null, ...(branchUnknown && { branchUnknown }) });
  const reads: string[] = [];
  let running = 0, most = 0;
  const list = (rows: ReturnType<typeof row>[], answer: (name: string) => Effect.Effect<Json, FeatureServiceError>) => {
    reads.length = 0;
    const names = new Map(rows.map(({ id, name }) => [id, name]));
    return projectReads({
      scope: project,
      readProjectWorktrees: Effect.succeed({ worktrees: rows, truncated: false, partial: false, observedAt: '' }),
      queryProjectWorktree: (_worker: string, _resource: string, input: Json, id: string) => Effect.gen(function* () {
        assert.deepEqual(input, { member: { environmentId: project.environmentId } });
        const name = names.get(id)!;
        reads.push(name);
        most = Math.max(most, ++running);
        yield* Effect.sleep('1 millis');
        return yield* answer(name);
      }).pipe(Effect.ensuring(Effect.sync(() => { running--; }))),
    }).then(invoke => invoke('project-worktrees', { repository: own }));
  };
  const identity = (name: string, repository = own) => Effect.succeed({ checkoutId: digest(['at', name]), key: '',
    checkout: { id: digest(['git', name]), repository, linked: true } });
  const refused = Effect.fail(new FeatureServiceError({ reason: 'unavailable' }));

  const many = Array.from({ length: 120 }, (_, i) => row('tree-' + i));
  const nested = Array.from({ length: 30 }, (_, i) => row('nested-' + i, 'nested'));
  const finalReads = new Set(many.slice(11, 15).map(row => row.name));
  const replies = Promise.withResolvers<void>();
  let waiting = 0;
  const full = await list([...nested, ...many], name => Effect.gen(function* () {
    if (finalReads.has(name)) {
      if (++waiting === finalReads.size) replies.resolve();
      yield* Effect.promise(() => replies.promise);
    }
    return yield* identity(name, name.startsWith('nested') ? foreign : own);
  }));
  assert.equal(waiting, 4);
  assert.equal(full.incomplete, false);
  assert.deepEqual(full.worktrees.map(tree => tree.name), many.map(tree => tree.name), 'Every worktree is listed, so none looks withdrawn');
  const addressed = full.worktrees.filter(tree => tree.checkoutId);
  assert.equal(addressed.length, 12);
  assert.equal(addressed[0]!.checkoutId, digest(['at', 'tree-0']));
  assert.equal(most, 4);
  assert.ok(reads.filter(name => name.startsWith('nested')).length <= 4, 'One answer settles a whole repository');

  // A worktree that does not answer stays listed without an address. One without a known branch is not asked.
  const holes = await list([row('gone'), row('here'), row('vague', 'own', true)], name => name === 'gone' ? refused : identity(name));
  assert.deepEqual(holes.worktrees.map(tree => [tree.name, !!tree.checkoutId]), [['gone', false], ['here', true], ['vague', false]]);
  assert.deepEqual(reads, ['gone', 'here']);
  // When none answers, their repository is unknown. That is not an empty list.
  assert.deepEqual(await list(many, () => refused), { state: 'listed', incomplete: true, worktrees: [] });
  assert.ok(reads.length <= 24, String(reads.length));
  assert.deepEqual(await list([], () => refused), { state: 'listed', incomplete: false, worktrees: [] });
  // A worker that never answers costs its own address and no other.
  const stuck = await Effect.runPromise(addressWorktrees([row('slow'), row('quick')], own, 50, id =>
    id === treeId('quick') ? identity('quick') : Effect.never));
  assert.deepEqual(stuck.worktrees.map(tree => [tree.name, !!tree.checkoutId]), [['slow', false], ['quick', true]]);
});

test('the project list and a thread link give one pull request one identity', async () => {
  const row = { provider: 'github', host: 'github.com', repository: 'Example/App', number: 7, title: 'Open', state: 'open', isDraft: true,
    author: 'ada', headBranch: 'topic', baseBranch: 'main', headSha: null, url: 'https://github.com/Example/App/pull/7',
    updatedAt: '2026-12-01T00:00:00Z' } as const;
  let page: FeatureOpenPullRequests | undefined = { pullRequests: [row], truncated: false, failures: [], observedAt: '2026-12-02T00:00:00Z' };
  const invoke = await projectReads({ scope: project, readOpenPullRequests: Effect.suspend(() =>
    page ? Effect.succeed(page) : Effect.fail(new FeatureServiceError({ reason: 'unavailable' }))) });
  const listed = await invoke('open-pull-requests', {});
  assert.equal(listed.incomplete, false);
  const [linked] = threadLinkedWork(double<Parameters<typeof threadLinkedWork>[0]>({ pullRequests: [{ ...row, repository: 'example/app', source: 'manual', snapshot: null, stack: null, linkedAt: row.updatedAt }] }));
  assert.ok(linked && listed.pullRequests[0]);
  assert.equal(listed.pullRequests[0].id, linked.id);
  assert.partialDeepStrictEqual(listed.pullRequests[0], { key: '#7', title: 'Open', snapshot: { state: 'open', draft: true, checks: null,
    author: 'ada', headBranch: 'topic', baseBranch: 'main', syncedAt: page.observedAt } });
  for (const patch of [{ truncated: true }, { failures: ['rate-limited'] as const }]) {
    page = { ...page, truncated: false, failures: [], ...patch };
    assert.equal((await invoke('open-pull-requests', {})).incomplete, true);
  }
  // A failed read is an error, never an empty list.
  page = undefined;
  await assert.rejects(invoke('open-pull-requests', {}), unavailable);
});

test('a landing opens only the worktree whose survey proves the same checkout, and leaves it once T3 stops listing it', async () => {
  const survey = (checkoutId: string) => ({ checkoutId, branch: 'topic', head: null, tips: [], entries: [] });
  const rows = [{ id: treeId('one'), name: 'lib', branch: 'topic' }, { id: treeId('two'), name: 'lib', branch: 'topic' }] as const;
  const checkouts = new Map([[rows[0].id, 'elsewhere'], [rows[1].id, 'linked']]);
  let list: { ok: true; value: { state: string; incomplete?: boolean; worktrees?: readonly { id: string; name: string; branch: string }[] } } | { ok: false; code: string; retryable: boolean } = { ok: true, value: { state: 'listed', incomplete: false, worktrees: rows } };
  const calls: [string, unknown, string | undefined][] = [];
  const client = { async invoke(_identity: unknown, operation: { localId: string }, input: { worktree?: string }, { scope }: { scope: unknown }): Promise<unknown> {
    calls.push([operation.localId, scope, input.worktree]);
    if (operation.localId === 'project-worktrees') return list;
    const checkoutId = input.worktree === undefined ? 'home' : checkouts.get(input.worktree);
    return checkoutId ? { ok: true, value: survey(checkoutId) } : { ok: false, code: 'operation-error', retryable: false };
  } };
  const tip = { name: 'topic', worktree: 'lib', checkoutId: 'linked', current: false, primary: false, prunable: false, at: null, ahead: null, behind: null };
  const signal = new AbortController().signal;
  const selection = createRepositorySelection(client as Parameters<typeof createRepositorySelection>[0], scope);
  const settle = () => new Promise(resolve => setImmediate(resolve));
  const found = await selection.findWorktree(tip, signal);
  assert.equal(found.state, 'found');
  assert.equal(selection.getSnapshot().worktree, undefined, 'Finding it does not enter it');
  found.enter();
  const { selected } = selection.getSnapshot();
  assert.equal(selected, rows[1].id);
  const readers = selection.readers(selected);
  assert.equal((await readers.readMap(root, signal)).checkoutId, 'linked');
  // A thread has no worktree read of its own. The project reads it.
  assert.deepEqual(calls.at(-1), ['project-map', project, rows[1].id]);

  checkouts.delete(rows[1].id);
  for (const reply of [{ ok: true, value: { state: 'listed', incomplete: true, worktrees: [] } }, { ok: false, code: 'operation-error', retryable: false }] as const) {
    list = reply;
    await assert.rejects(readers.readMap(root, signal));
    selection.refresh();
    await settle();
    assert.equal(selection.getSnapshot().selected, rows[1].id, 'An incomplete or failed list proves nothing');
    assert.equal((await selection.findWorktree(tip, signal)).state, 'unknown');
  }
  list = { ok: true, value: { state: 'listed', incomplete: false, worktrees: [rows[0]] } };
  selection.refresh();
  await settle();
  assert.deepEqual(selection.getSnapshot(), { offered: [], withdrawn: 'worktree' });
  assert.equal(selection.isCurrent(readers), false);
  assert.equal((await selection.findWorktree(tip, signal)).state, 'missing');
  list = { ok: true, value: { state: 'unsupported' } };
  assert.equal((await selection.findWorktree(tip, signal)).state, 'unsupported');
});
