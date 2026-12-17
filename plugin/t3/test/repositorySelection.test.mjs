import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { FeatureDomainReadError, FeatureInvocation } from '@t3tools/plugin-api/feature-server';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { createReader } from '../engine.mjs';
import { createRepositorySelection, repositoryLabels } from '../src/repositorySelection.ts';
import { projectGraph, projectPlaces, projectSurvey, threadGraph, threadPlaces, threadSurvey } from '../src/schema.ts';
import { featurePlugin } from '../src/server.ts';
import { nativeAddon } from './engineResources.mjs';

const scope = { environmentId: 'local', projectId: 'project', threadId: 'thread' };
const root = { directory: '', offset: 0, branches: false };
const repositoryId = name => (name.charCodeAt(0) % 16).toString(16).repeat(64) + '.' + 'f'.repeat(64);

test('a thread reads a registered repository through its host ID and nothing else', async t => {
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
  const operations = await Effect.runPromise(featurePlugin.activate);
  const invoke = (localId, input) => {
    const { definition, handle } = operations.find(row => row.definition.localId === localId);
    return Effect.runPromise(handle(Schema.decodeUnknownSync(definition.input, { onExcessProperty: 'error' })(input))
      .pipe(Effect.provideService(FeatureInvocation, { scope, queryProjectWorker })));
  };
  const unavailable = { _tag: 'FeatureProjectStorageError', reason: 'unavailable' };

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

test('only thread reads can name a repository', () => {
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
    assert.throws(() => Schema.decodeUnknownSync(project.input, strict)({ ...input, repository }), Schema.isSchemaError);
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
  assert.deepEqual(selection.getSnapshot(), { offered: [api, web], withdrawn: true });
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
  assert.deepEqual(selection.getSnapshot(), { offered: [replacement], withdrawn: true });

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
  assert.deepEqual(selection.getSnapshot(), { offered: [web], withdrawn: true });
  selection.choose(undefined);
  assert.deepEqual(selection.getSnapshot(), { offered: [web], withdrawn: false });

  // Losing access to the listing itself ends any choice.
  selection.choose(web.id);
  listing.current = () => ({ ok: false, code: 'forbidden', retryable: false });
  selection.refresh();
  await settled();
  assert.deepEqual(selection.getSnapshot(), { offered: [], withdrawn: true });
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
