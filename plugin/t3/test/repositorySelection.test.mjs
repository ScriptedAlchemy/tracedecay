import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { FeatureDomainReadError, FeatureInvocation, validateFeatureOperationHandlers } from '@t3tools/plugin-api/feature-server';
import { PluginOperationJson } from '@t3tools/contracts';
import { FeatureServiceError, FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import { traceDecayRelease } from '../src/release.ts';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { createReader } from '../engine.mjs';
import { createRepositorySelection, repositoryLabels } from '../src/repositorySelection.ts';
import { projectGraph, projectPlaces, projectSurvey, threadGraph, threadPlaces, threadSurvey } from '../src/schema.ts';
import { featurePlugin } from '../src/server.ts';
import { threadLinkedWork } from '../src/threadWork.ts';
import { nativeAddon } from './engineResources.mjs';
import { mapHost, noRecords } from './mapHost.mjs';

const scope = { environmentId: 'local', projectId: 'project', threadId: 'thread' };
const root = { directory: '', offset: 0, branches: false };
/** T3's storage and the plugin's own worker, which saves the maps that these pages stand on. */
async function maps(t) {
  const directory = await mkdtemp(join(tmpdir(), 'td-repository-maps-'));
  const host = mapHost(noRecords(), directory, scope);
  t.after(async () => { await host.close(); await rm(directory, { recursive: true, force: true }); });
  return host.provide;
}
const repositoryId = name => (name.charCodeAt(0) % 16).toString(16).repeat(64) + '.' + 'f'.repeat(64);

async function repositories(t) {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'td-repository-selection-')));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const workspace = join(temp, 'workspace');
  await mkdir(workspace);
  const env = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  async function repository(name, symbol) {
    const path = join(workspace, name);
    await mkdir(path);
    const git = (...args) => execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', ...args],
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
  const readers = new Map();
  t.after(() => { for (const reader of readers.values()) reader.close(); });
  const asked = [];
  const queryProjectWorker = (worker, resource, input, id) => Effect.gen(function* () {
    assert.deepEqual([worker, resource], ['project', 'engine']);
    asked.push(id);
    const path = id === undefined ? workspace : registered.get(id);
    if (path === undefined) return yield* new FeatureDomainReadError({ reason: 'unavailable' });
    if (!readers.has(path)) readers.set(path, createReader({ projectId: scope.projectId, workspaceRoot: path }, nativeAddon));
    return yield* Effect.promise(() => readers.get(path).query(null, input));
  });
  return { temp, api, web, registered, readers, asked, queryProjectWorker };
}

test('a thread reads a registered repository through its host ID and nothing else', async t => {
  const { temp, api, web, registered, readers, asked, queryProjectWorker } = await repositories(t);
  const operations = await Effect.runPromise(featurePlugin.activate), provide = await maps(t);
  const invoke = (localId, input) => {
    const { definition, handle } = operations.find(row => row.definition.localId === localId);
    return Effect.runPromise(provide(handle(Schema.decodeUnknownSync(definition.input, { onExcessProperty: 'error' })(input))
      .pipe(Effect.provideService(FeatureInvocation, { scope, queryProjectWorker }))));
  };

  const folder = await invoke('checkout-map', root);
  assert.equal(folder.source, 'workspace');
  assert.deepEqual(folder.entries.map(row => row.path), ['api', 'web']);
  assert.deepEqual(asked, [undefined]);

  const surveys = {};
  for (const row of [api, web]) {
    const survey = surveys[row.name] = await invoke('checkout-map', { ...root, repository: row.id });
    assert.equal(survey.source, undefined);
    assert.deepEqual([survey.head, survey.branch], [row.head, 'main']);
    assert.deepEqual(survey.entries.map(entry => entry.path), ['app.ts']);
    assert.ok(!JSON.stringify(survey).includes(temp));
  }
  assert.equal(new Set([folder.checkoutId, surveys.api.checkoutId, surveys.web.checkoutId]).size, 3);
  assert.deepEqual(asked.slice(1), [api.id, web.id]);

  const address = { checkoutId: surveys.api.checkoutId, head: api.head };
  const places = await invoke('checkout-places', { ...address, search: 'load', repository: api.id });
  assert.deepEqual([places.state, places.hits.map(hit => [hit.path, hit.name])], ['search', [['app.ts', 'load']]]);
  const graph = await invoke('checkout-graph', { ...address, paths: ['app.ts'], repository: api.id });
  assert.equal(graph.state, 'partial');
  assert.deepEqual([...new Set(graph.nodes.map(node => node.path))], ['app.ts']);

  // An address belongs to one repository. The folder and the other repository cannot answer for it.
  for (const repository of [undefined, web.id]) {
    const selected = repository === undefined ? {} : { repository };
    assert.deepEqual(await invoke('checkout-places', { ...address, search: 'load', ...selected }), { state: 'unavailable' });
    assert.equal((await invoke('checkout-graph', { ...address, paths: ['app.ts'], ...selected })).state, 'unavailable');
  }

  // A path is never an ID, and the operations take no other selector.
  for (const repository of [api.path, 'api', repositoryId('zeta')]) {
    await assert.rejects(invoke('checkout-map', { ...root, repository }), unavailable);
    assert.deepEqual(await invoke('checkout-places', { ...address, search: 'load', repository }), { state: 'unavailable' });
    assert.equal((await invoke('checkout-graph', { ...address, paths: ['app.ts'], repository })).state, 'unavailable');
  }
  for (const selector of [{ repositoryRoot: api.path }, { worktreePath: api.path }, { repository: '' }, { repository: 'x'.repeat(513) }])
    assert.throws(() => invoke('checkout-map', { ...root, ...selector }), Schema.isSchemaError);

  // T3 withdraws the repository. Its ID stops working for every read.
  registered.delete(api.id);
  await assert.rejects(invoke('checkout-map', { ...root, repository: api.id }), unavailable);
  assert.deepEqual(await invoke('checkout-places', { ...address, search: 'load', repository: api.id }), { state: 'unavailable' });
  assert.equal((await invoke('checkout-graph', { ...address, paths: ['app.ts'], repository: api.id })).state, 'unavailable');
  assert.equal((await invoke('checkout-map', { ...root, repository: web.id })).head, web.head);

  // A registered ID whose checkout lost its history must not come back as a folder page.
  await rm(join(web.path, '.git'), { recursive: true });
  readers.get(web.path).close();
  readers.delete(web.path);
  await assert.rejects(invoke('checkout-map', { ...root, repository: web.id }), unavailable);
  assert.equal((await invoke('checkout-map', root)).source, 'workspace');
});

const project = { type: 'project', environmentId: scope.environmentId, projectId: scope.projectId };
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const token = (name, checkout = name) => digest(['project', project.environmentId, project.projectId, name]) + '.' + digest(checkout);
const unavailable = { _tag: 'FeatureProjectStorageError', reason: 'unavailable' };

async function projectReads(invocation, provide = effect => effect) {
  const operations = validateFeatureOperationHandlers(await Effect.runPromise(featurePlugin.activate),
    traceDecayRelease('node.js', 'web.js'));
  return async (localId, input) => {
    const { definition, handle } = operations.find(row => row.definition.localId === localId);
    const decoded = Schema.decodeUnknownSync(definition.input, { onExcessProperty: 'error' })(input);
    const value = await Effect.runPromise(provide(handle(decoded).pipe(Effect.provideService(FeatureServiceInvocation, invocation))));
    return Schema.decodeUnknownSync(PluginOperationJson)(Schema.encodeSync(definition.output)(value));
  };
}

test('an opened project can survey a registered checkout and inspect its graph and places without a thread', async t => {
  const { temp, api, web, registered, readers, queryProjectWorker } = await repositories(t);
  const catalog = new Map([[token('api'), api], [token('web'), web]]);
  const invoke = await projectReads({
    scope: project,
    readProjectRepositories: Effect.sync(() => [...catalog].map(([id, row]) => ({ id, name: 'app', root: row.path }))),
    queryProjectRoot(...args) {
      assert.equal(args.length, 3);
      return queryProjectWorker(...args);
    },
    queryProjectRepository(worker, resource, input, id) {
      const row = catalog.get(id);
      if (!row) return Effect.fail(new FeatureServiceError({ reason: 'unavailable' }));
      assert.ok(!JSON.stringify(input).includes(id));
      assert.equal(Object.values(input)[0].environmentId, project.environmentId);
      return queryProjectWorker(worker, resource, input, row.id);
    },
  }, await maps(t));
  assert.equal((await invoke('project-map', root)).source, 'workspace');
  const { repositories: choices } = await invoke('project-repositories', {});
  assert.deepEqual(choices, [{ id: token('api'), name: 'app' }, { id: token('web'), name: 'app' }]);
  const repository = choices[0].id;
  const map = await invoke('project-map', { ...root, repository });
  assert.equal(map.head, api.head);
  assert.ok(!JSON.stringify(map).includes(temp));
  const address = { checkoutId: map.checkoutId, head: api.head, repository };
  const places = await invoke('project-places', { ...address, search: 'load' });
  assert.deepEqual(places.hits.map(hit => [hit.path, hit.name]), [['app.ts', 'load']]);
  const graph = await invoke('project-graph', { ...address, paths: ['app.ts'] });
  assert.equal(graph.state, 'partial');
  assert.ok(graph.nodes.some(node => node.path === 'app.ts'));
  const second = await invoke('project-map', { ...root, repository: choices[1].id });
  assert.equal(second.head, web.head);
  assert.notEqual(second.checkoutId, map.checkoutId);
  assert.equal((await invoke('project-map', { ...root, repository })).checkoutId, map.checkoutId);

  // The host scopes checkout IDs. A valid thread ID has the same wire format.
  await assert.rejects(invoke('project-map', { ...root, repository: api.id }), unavailable);
  catalog.delete(repository);
  const replacement = token('api', 'new checkout');
  catalog.set(replacement, api);
  assert.deepEqual((await invoke('project-repositories', {})).repositories.map(row => row.id), [choices[1].id, replacement]);
  await assert.rejects(invoke('project-map', { ...root, repository }), unavailable);
  for (const id of [api.id, repository, choices[1].id]) {
    assert.equal((await invoke('project-graph', { ...address, repository: id, paths: ['app.ts'] })).state, 'unavailable');
    assert.equal((await invoke('project-places', { ...address, repository: id, search: 'load' })).state, 'unavailable');
  }
  assert.equal((await invoke('project-map', { ...root, repository: replacement })).head, api.head);
  readers.get(web.path).close();
  readers.delete(web.path);
  registered.set(web.id, join(temp, 'workspace'));
  await assert.rejects(invoke('project-map', { ...root, repository: choices[1].id }), unavailable);
});

test('a project requires both repository capabilities and never routes a selection through the root', async t => {
  const provide = await maps(t);
  const repository = token('api');
  const address = { checkoutId: 'a'.repeat(64), head: null, repository };
  const calls = [];
  const readProjectRepositories = Effect.succeed([{ id: repository, name: 'api' }]);
  const queryProjectRepository = () => { throw new Error('Incomplete capability'); };
  const queryProjectRoot = (...args) => {
    calls.push(args);
    return Effect.succeed(survey(address.checkoutId, 'workspace'));
  };
  for (const capabilities of [{}, { readProjectRepositories }, { queryProjectRepository },
    { scope: { type: 'thread', ...scope }, queryProjectRepository, readProjectRepositories }]) {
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
  for (const [operation, repository] of [[projectSurvey, token('api')], [threadSurvey, repositoryId('api')]]) {
    const decode = Schema.decodeUnknownSync(operation.input, { onExcessProperty: 'error' });
    const locate = { ...root, locate: 'src/api.ts', repository };
    assert.deepEqual(decode(locate), locate);
    for (const change of [{ offset: 12 }, { branches: true }, { filesOnly: true }, { search: 'api' }])
      assert.throws(() => decode({ ...locate, ...change }), Schema.isSchemaError);
  }
});

test('project selectors accept digest pairs and reject paths and malformed IDs', () => {
  const strict = { onExcessProperty: 'error' };
  const address = { checkoutId: 'a'.repeat(64), head: null };
  const repository = repositoryId('api');
  for (const [thread, project, input] of [
    [threadSurvey, projectSurvey, root],
    [threadGraph, projectGraph, { ...address, paths: ['src'] }],
    [threadPlaces, projectPlaces, { ...address, search: 'run' }],
    [threadPlaces, projectPlaces, { ...address, path: 'src/app.ts' }],
  ]) {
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

const survey = (checkoutId, source) => ({ ...(source && { source }), checkoutId, branch: null, head: null, baseline: null,
  shallow: false, count: 0, total: 0, partial: true, observedAt: 1, tips: [], largest: [], changes: [], entries: [] });
const api = { id: repositoryId('api'), name: 'api' };
const web = { id: repositoryId('web'), name: 'web' };

// A T3 client double. Each read waits until the test answers it.
function host(listing) {
  const reads = [];
  let now = 0;
  const client = {
    invoke(_plugin, operation, input, { signal }) {
      const read = { operation: operation.localId, input, signal, ...Promise.withResolvers() };
      reads.push(read);
      if (read.operation === 'code-repositories' && listing.current) read.resolve(listing.current());
      return read.promise;
    },
  };
  const selection = createRepositorySelection(client, scope, () => now);
  const listings = () => reads.filter(read => read.operation === 'code-repositories').length;
  const last = () => reads.at(-1);
  const signal = new AbortController().signal;
  return { selection, reads, listings, last, signal, advance: ms => { now += ms; } };
}
const offered = (...repositories) => () => ({ ok: true, value: { repositories, partial: false } });
const settled = () => new Promise(resolve => setImmediate(resolve));

test('repositories are listed for a plain folder and chosen only by the user', async () => {
  const listing = { current: offered(api) };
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
  const listing = { current: offered(api) };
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
  const listing = { current: offered(api, web) };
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

  delivered.resolve({ ok: true, value: survey(address.checkoutId) });
  revoked.resolve({ ok: false, code: 'plugin-error', retryable: false });
  graph.resolve({ ok: false, code: 'unavailable', retryable: false });
  places.resolve({ ok: true, value: { ...address, state: 'search', next: null, hits: [], limitations: [] } });
  const [map, refusal, structure, directory] = await Promise.allSettled(pending);
  for (const reply of [map, refusal, structure]) assert.equal(reply.reason?.name, 'AbortError');
  assert.deepEqual(directory.value, { state: 'unavailable' });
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
  const listing = { current: offered(api, web) };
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
  assert.deepEqual(await unavailable, { state: 'unavailable' });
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

const treeId = (name, seed = name) => [token(name), digest(['worktree', seed])].join('.');
const tipOf = (survey, name) => survey.tips.find(tip => tip.name === name);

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
    queryProjectRoot: (worker, resource, input) => queryProjectWorker(worker, resource, input, api.id),
    readProjectWorktrees: Effect.sync(() => ({ ...page, observedAt: '' })),
    queryProjectWorktree: (...args) => queryProjectWorker(...args)
      .pipe(Effect.mapError(() => new FeatureServiceError({ reason: 'unavailable' }))),
  };
  const provide = await maps(t);
  const invoke = await projectReads(host, provide);
  const home = await invoke('project-map', root);
  const map = await invoke('project-map', { ...root, worktree: id });
  assert.deepEqual([map.branch, map.checkoutId], ['topic', tipOf(home, 'topic').checkoutId]);
  assert.deepEqual(map.entries.map(row => row.path), ['app.ts', 'extra.ts']);
  assert.ok(!JSON.stringify([map, await invoke('project-worktrees', {})]).includes(temp));
  const address = { checkoutId: map.checkoutId, head: map.head, worktree: id };
  assert.equal((await invoke('project-places', { ...address, search: 'extra' })).hits[0].path, 'extra.ts');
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
  readers.get(path).close();
  readers.delete(path);
  await rm(path, { recursive: true });
  await assert.rejects(invoke('project-map', { ...root, worktree: id }), unavailable);

  const older = await projectReads({ scope: project, queryProjectRoot: host.queryProjectRoot }, provide);
  assert.deepEqual(await older('project-worktrees', {}), { state: 'unsupported' });
  assert.deepEqual(await older('open-pull-requests', {}), { state: 'unsupported' });
  await assert.rejects(older('project-map', { ...root, worktree: id }), unavailable);
});

test('the project list and a thread link give one pull request one identity', async () => {
  const row = { provider: 'github', host: 'github.com', repository: 'Example/App', number: 7, title: 'Open', state: 'open', isDraft: true,
    author: 'ada', headBranch: 'topic', baseBranch: 'main', headSha: null, url: 'https://github.com/Example/App/pull/7',
    updatedAt: '2026-12-01T00:00:00Z' };
  let page = { pullRequests: [row], truncated: false, failures: [], observedAt: '2026-12-02T00:00:00Z' };
  const invoke = await projectReads({ scope: project, readOpenPullRequests: Effect.suspend(() =>
    page ? Effect.succeed(page) : Effect.fail(new FeatureServiceError({ reason: 'unavailable' }))) });
  const listed = await invoke('open-pull-requests', {});
  assert.equal(listed.incomplete, false);
  const [linked] = threadLinkedWork({ pullRequests: [{ ...row, repository: 'example/app', source: 'manual', snapshot: null }] });
  assert.equal(listed.pullRequests[0].id, linked.id);
  assert.partialDeepStrictEqual(listed.pullRequests[0], { key: '#7', title: 'Open', snapshot: { state: 'open', draft: true, checks: null,
    author: 'ada', headBranch: 'topic', baseBranch: 'main', syncedAt: page.observedAt } });
  for (const patch of [{ truncated: true }, { failures: ['rate-limited'] }]) {
    page = { ...page, truncated: false, failures: [], ...patch };
    assert.equal((await invoke('open-pull-requests', {})).incomplete, true);
  }
  // A failed read is an error, never an empty list.
  page = undefined;
  await assert.rejects(invoke('open-pull-requests', {}), unavailable);
});

test('a landing opens only the worktree whose survey proves the same checkout, and leaves it once T3 stops listing it', async () => {
  const survey = checkoutId => ({ checkoutId, branch: 'topic', head: null, tips: [], entries: [] });
  const rows = [{ id: treeId('one'), name: 'lib', branch: 'topic' }, { id: treeId('two'), name: 'lib', branch: 'topic' }];
  const checkouts = new Map([[rows[0].id, 'elsewhere'], [rows[1].id, 'linked']]);
  let list = { ok: true, value: { state: 'listed', incomplete: false, worktrees: rows } };
  const calls = [];
  const client = { async invoke(_identity, operation, input, { scope }) {
    calls.push([operation.localId, scope, input.worktree]);
    if (operation.localId === 'project-worktrees') return list;
    const checkoutId = input.worktree === undefined ? 'home' : checkouts.get(input.worktree);
    return checkoutId ? { ok: true, value: survey(checkoutId) } : { ok: false, code: 'operation-error', retryable: false };
  } };
  const tip = { name: 'topic', worktree: 'lib', checkoutId: 'linked' };
  const signal = new AbortController().signal;
  const selection = createRepositorySelection(client, scope);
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
  for (const reply of [{ ok: true, value: { state: 'listed', incomplete: true, worktrees: [] } }, { ok: false, code: 'operation-error', retryable: false }]) {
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
