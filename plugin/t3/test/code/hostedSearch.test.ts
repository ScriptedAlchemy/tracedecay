import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { copyFile, mkdir, mkdtemp, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from '@rstest/core';
import * as Cause from 'effect/Cause';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import { HostSources, hostReader, type SourceQuery, type SourceRow } from '../../src/core/hostFiles.ts';
import { findWords } from '../../src/core/wordIndex.ts';
import { checkoutAddon, nativeAddon } from '../engineResources.mjs';
import { hostReadFrames } from '../hostGitFixture.mjs';
import { installStandalone } from '../standaloneFixture.mjs';

const root = '/hosted-search';
type Words = { find(names: string[], ahead?: string[]): Effect.Effect<{ keys(): Iterable<string> }[], unknown>; readonly leftOut: string[] };

test('only a complete reply to a negotiated search names files', async () => {
  const ask = (frames: object[], negotiated: number | null = 1) => {
    const sent: { read: object }[] = [];
    const reader = hostReader(frame => Effect.sync(() => {
      sent.push(frame);
      for (const checkoutSearch of frames) reader.receive({ id: frame.id, read: { checkoutSearch } });
      if (!frames.length) reader.end();
    }));
    const use = Effect.gen(function* () {
      const host = yield* HostSources;
      return host?.search ? yield* host.search([['one'], ['* as', 'two']]) : 'no search';
    });
    return Effect.runPromise(Effect.result(reader.during(1, root, use, 1, negotiated ?? undefined))).then(result => ({ result, sent }));
  };
  const row = { found: [{ path: 'a.ts', terms: [0, 1] }] }, ready = { state: 'ready' };

  const { result, sent } = await ask([row, { unsearched: ['c.ts'] }, { found: [{ path: 'b.ts', terms: [1] }] }, { unsearched: ['d.ts'] }, ready]);
  assert.deepEqual(sent.map(frame => frame.read), [{ checkoutSearch: { terms: [['one'], ['* as', 'two']] } }]);
  assert.ok(result._tag === 'Success');
  assert.deepEqual(result.success, { found: [new Set(['a.ts']), new Set(['a.ts', 'b.ts'])], unsearched: ['c.ts', 'd.ts'] });

  const old = await ask([ready], null);
  assert.ok(old.result._tag === 'Success');
  assert.deepEqual([old.result.success, old.sent], ['no search', []]);

  const partial = await ask([row, { state: 'unavailable' }]);
  assert.ok(partial.result._tag === 'Success');
  assert.equal(partial.result.success, undefined);

  for (const frames of [[row, { state: 'denied' }], [{ found: [{ path: 'a.ts', terms: [2] }] }, ready], [{ found: [{ terms: [0] }] }, ready], [{}, ready], []])
    assert.equal((await ask(frames)).result._tag, 'Failure', JSON.stringify(frames));
});

test('the index covers what T3 did not search, and everything when T3 cannot search', async () => {
  const api = createRequire(import.meta.url)(nativeAddon);
  // What stands on disk. T3 searched an older `edited.ts`, and never saw `new.ts`.
  const disk: Record<string, string> = { 'clean.ts': 'plugins()', 'edited.ts': 'gone()', 'korean.md': 'see /plugins를', 'new.ts': 'plugins()',
    'none.ts': 'other()', 'link.ts': 'link', 'unsaved.ts': 'other()' };
  const paths = Object.keys(disk), tracked = new Set(paths.filter(path => !['new.ts', 'link.ts'].includes(path)));
  const ask = <A>(use: (words: Words) => Effect.Effect<A, unknown>,
    { state = 'ready', room = Infinity, late = false } = {}) => {
    const sent: string[] = [], searches: (readonly (readonly string[])[])[] = [];
    const read = ({ files }: SourceQuery) => Effect.sync(() => files.map(({ path }) => {
      const bytes = Buffer.from(disk[path] ?? '');
      if (path === 'link.ts') return { state: 'denied' } as SourceRow;
      sent.push(path);
      return { state: 'read', size: bytes.length, version: path.padStart(64, '0'), bytes } as SourceRow;
    }));
    const search = (terms: readonly (readonly string[])[]) => {
      searches.push(terms);
      const holders = ['clean.ts', 'edited.ts', 'unsaved.ts'];
      if (state === 'silent') return Effect.never;
      return Effect.delay(state === 'slow' ? 300 : 0)(Effect.succeed(state === 'unavailable' ? undefined : {
        found: terms.map(([text]) => new Set(text === 'plugins' ? holders : [])),
        // T3 can learn of an edit between two searches.
        unsearched: ['korean.md', ...late && searches.length === 1 ? [] : ['edited.ts']],
      }));
    };
    const host = { root, read, search, left: () => ({ reads: room, bytes: Infinity }), searched: { found: new Map(), unsearched: new Set<string>(), failed: false } };
    const documents = new Map([['unsaved.ts', { text: 'plugins()' }]]);
    const words = findWords(api, root, paths, documents, state === 'silent' ? 50 : state === 'slow' ? 500 : 60_000, { tracked, unread: new Set(['clean.ts']) }) as unknown as Effect.Effect<Words, unknown>;
    return Effect.runPromise(Effect.result(words.pipe(Effect.flatMap(use), Effect.provideService(HostSources, host)))).then(result => ({ result, sent, searches }));
  };
  const plugins = (words: Words) => Effect.map(words.find(['plugins']), ([found]) => [...found?.keys() ?? []].sort());

  for (const late of [false, true]) {
    const { result, sent } = await ask(plugins, { late });
    assert.ok(result._tag === 'Success');
    assert.deepEqual(result.success, ['clean.ts', 'korean.md', 'new.ts', 'unsaved.ts'], 'an edited file counts as it is now');
    assert.ok(!sent.includes('clean.ts') && !sent.includes('none.ts'), 'files that T3 searched are not sent');
  }
  const unread = await ask(words => Effect.succeed([...words.leftOut].sort()));
  assert.ok(unread.result._tag === 'Success');
  assert.deepEqual(unread.result.success, ['clean.ts', 'link.ts'], 'a candidate without its text is not passed over');

  // The search is asked once, and a partial reply names nothing. The bytes of every file answer instead.
  const refused = await ask(plugins, { state: 'unavailable' });
  assert.ok(refused.result._tag === 'Success');
  assert.deepEqual(refused.result.success, ['clean.ts', 'new.ts', 'unsaved.ts']);
  assert.deepEqual([refused.searches.length, refused.sent.length], [1, 5]);

  for (const limits of [{ room: 0 }, { state: 'silent' }]) {
    const { result } = await ask(plugins, limits);
    assert.ok(result._tag === 'Failure' && Cause.isTimeoutError(result.failure), 'an unfinished search is a timeout and no answer');
  }

  const many = await ask(words => words.find([...Array.from({ length: 40 }, (_, i) => 'name' + i), 'whole module plugins']));
  assert.deepEqual(many.searches.map(terms => terms.length), [1, 32, 9]);
  assert.ok(many.searches.flat().some(term => term.join('|') === '* as|from|plugins'));
  // A package uses two search slots. One valid hint fits, and its answer
  // remains available to the next hop without expanding the current result.
  const together = await ask(words => Effect.gen(function* () {
    const names = [...Array.from({ length: 29 }, (_, i) => 'name' + i), 'package/kit'];
    const rows = yield* words.find(names, ['bad\nterm', 'name0', 'plugins', 'no-room']);
    return [rows.length, yield* plugins(words)];
  }));
  assert.ok(together.result._tag === 'Success');
  assert.deepEqual(together.result.success, [30, ['clean.ts', 'korean.md', 'new.ts', 'unsaved.ts']]);
  assert.deepEqual(together.searches.map(terms => terms.length), [1, 32]);
  // T3 finishes a search once it has begun, and the reply waits for it.
  const slow = await ask(words => words.find(['late']), { state: 'slow' });
  assert.ok(slow.result._tag === 'Failure' && Cause.isTimeoutError(slow.result.failure));
  assert.equal(slow.searches.length, 1, 'no search starts that would end too late');
  const long = await ask(words => words.find(['x'.repeat(257)]));
  assert.deepEqual([long.result._tag, long.searches.length, long.sent.length], ['Success', 1, 5], 'T3 takes no term this long');
});

test('a cancelled question leaves its search, and the late reply reaches no other', async () => {
  const sent: number[] = [], asked = Deferred.makeUnsafe<void>();
  const reply = (id: number, path: string) => {
    for (const checkoutSearch of [{ found: [{ path, terms: [0] }] }, { state: 'ready' }]) reader.receive({ id, read: { checkoutSearch } });
  };
  const reader = hostReader(({ id }: { id: number }) => Effect.sync(() => {
    sent.push(id);
    if (id === 1) { Deferred.doneUnsafe(asked, Effect.void); return; }
    reply(1, 'late.ts');
    reply(2, 'own.ts');
  }));
  const search = Effect.gen(function* () {
    const host = yield* HostSources;
    return host?.search && (yield* host.search([['one']]));
  });
  const value = await Effect.runPromise(Effect.gen(function* () {
    const first = yield* Effect.forkChild(reader.during(1, root, search, 1, 1));
    yield* Deferred.await(asked);
    yield* Fiber.interrupt(first);
    return yield* reader.during(2, root, search, 1, 1);
  }).pipe(Effect.timeout('5 seconds')));
  assert.deepEqual([sent, value?.found], [[1, 2], [new Set(['own.ts'])]]);
});

test('a worker finds every user of a declaration in its first answer and reads no unrelated file', async t => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'td-hosted-search-')));
  t.onTestFinished(() => rm(scratch, { recursive: true, force: true }));
  const staged = await installStandalone(scratch), plugin = join(staged.root, 'plugin/t3'), workspaceRoot = join(scratch, 'repository');
  await copyFile(checkoutAddon(staged.root), join(plugin, 'engine.node'));
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: scratch, NODE_NO_WARNINGS: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  await mkdir(workspaceRoot);
  const put = (path: string, text: string) => writeFile(join(workspaceRoot, path), text);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: workspaceRoot, env });
  const user = "import { target } from './lib';\nexport const use = () => target();\n";
  await Promise.all(Array.from({ length: 70 }, (_, i) => put(`pad${i}.ts`, `export const pad${i} = 1;\n`)));
  await Promise.all([put('package.json', '{"name":"kit"}'), put('lib.ts', 'export function target() {}\n'),
    put('clean.ts', user), put('edited.ts', '\n'), put('dropped.ts', user)]);
  git('init', '-q');
  git('add', '-A');
  await Promise.all([put('edited.ts', user), put('untracked.ts', user), put('dropped.ts', '\n')]);

  const callers = async (offer: object) => {
    const searches: string[][][] = [];
    const child = spawn(process.execPath, [join(plugin, 'engine.ts')], { cwd: scratch, env, stdio: ['pipe', 'pipe', 'inherit'] });
    const kinds = new Set<string>(), read = new Set<string>(), send = (frame: object) => child.stdin.write(JSON.stringify(frame) + '\n');
    send({ format: 1, project: { projectId: 'hosted-search', workspaceRoot } });
    send({ id: 1, worktreePath: null, checkoutGit: 1, ...offer, input: { projectCode: { operation: 'callers', symbol: { name: 'target', filePath: 'lib.ts' } } } });
    for await (const line of createInterface({ input: child.stdout })) {
      const frame = JSON.parse(line);
      if (!frame.read) {
        child.stdin.end();
        await once(child, 'exit');
        const paths: string[] = frame.value.nodes.map((node: { path: string }) => node.path);
        return { paths: [...new Set(paths)].sort(), kinds, read, searches };
      }
      for (const kind of Object.keys(frame.read)) kinds.add(kind);
      if (frame.read.checkoutSearch) searches.push(frame.read.checkoutSearch.terms);
      for (const { path } of frame.read.checkoutBytes?.files ?? []) read.add(path);
      if (frame.read.checkoutExclusions) send({ id: 1, read: { state: 'ready', decisions: frame.read.checkoutExclusions.paths.map(() => 'included') } });
      else for (const reply of hostReadFrames(frame.read, workspaceRoot, env)) send({ id: 1, read: reply });
    }
    throw new Error('The worker ended without an answer');
  };
  const [searched, old] = await Promise.all([callers({ checkoutSearch: 1 }), callers({})]);
  const users = ['clean.ts', 'edited.ts', 'lib.ts', 'untracked.ts'];
  assert.deepEqual([searched.paths, old.paths], [users, users]);
  assert.deepEqual([searched.kinds.has('checkoutSearch'), old.kinds.has('checkoutSearch')], [true, false]);
  assert.equal(searched.searches.length, 1, 'one scan covers the declaration, module, package and re-exports');
  const batch = searched.searches[0]!.flat();
  for (const term of ['target', 'lib', '"kit', "'kit", 'export *']) assert.ok(batch.includes(term), term);
  assert.deepEqual([...searched.read].filter(path => path.startsWith('pad')), []);
  assert.equal([...old.read].filter(path => path.startsWith('pad')).length, 70);
});

type Found = { readonly found: ReadonlyMap<string, readonly number[]>; readonly unsearched: readonly string[] };

test.skipIf(!process.env.T3_ROOT)('the stand-in for the file search of T3 answers like the pinned T3', { timeout: 60_000 }, async t => {
  const { fixtureHost, serverImports, workspaceFiles } = await import('../fixtureHost.mjs');
  const projectId = 'search-parity', host = await fixtureHost(t, projectId), root: string = host.workspaceRoot;
  const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, env });
  const put = (path: string, text: string) => writeFile(join(root, path), text);
  await mkdir(join(root, 'gone'));
  await Promise.all([
    put('clean.ts', "import { target } from './lib';\n"), put('src/deep file.ts', 'target();\n'),
    put('near.ts', 'const targets = 1, targetSize = 2, mytarget = 3, größer = 4, exporter = 5;\n'),
    put('wide.ts', 'größe();\n'), put('korean.md', 'see /target를\n'), put('package.json', '{"name":"kit"}\n'),
    put('barrel.ts', "export  * from './lib';\nimport * as p from 'kit';\n"), put('order.ts', "'kit' from * as\n"),
    put('overlap.ts', 'load red\tgreen blue\n'), put('apart.ts', 'red\ngreen\n'), put('touched.ts', 'target();\n'),
    put('edited.ts', '\n'), put('dropped.ts', 'target();\n'), put('deleted.ts', 'target();\n'), put('gone/a.ts', 'target();\n'),
    symlink('target', join(root, 'link.ts')),
  ]);
  git('init', '-q', '--template=');
  git('add', '-A');
  await Promise.all([put('edited.ts', 'target();\n'), put('dropped.ts', '\n'), put('untracked.ts', 'target();\n'), rm(join(root, 'deleted.ts')),
    rm(join(root, 'gone'), { recursive: true }), utimes(join(root, 'touched.ts'), 1_700_000_000, 1_700_000_000)]);
  const terms = [['target'], ['größe'], ['export *'], ['* as', 'from', 'kit'], ['"kit'], ['red green'], ['green blue'], ["'./lib'"]];
  const rows = ({ found, unsearched }: Found) => ({
    found: Object.fromEntries([...found].map(([path, held]): [string, number[]] => [path, [...held].sort()]).sort(([a], [b]) => a < b ? -1 : 1)),
    unsearched: [...unsearched].sort(),
  });

  const { load } = serverImports();
  const [{ FeatureCheckoutGit }, { FeatureProjectRepositories }, { admitSearch }, files] = await Promise.all([
    load('plugins/FeatureCheckoutGit'), load('plugins/FeatureProjectRepositories'), load('plugins/FeatureCheckoutSearch'), workspaceFiles()]);
  // The steps of T3's own worker channel, with its real Git, folder and file reads.
  const pinned: Found = await host.run(Effect.gen(function* () {
    yield* host.createProjectAt(projectId, root);
    const reader = (yield* FeatureCheckoutGit).bind(root, { verify: Effect.void, association: {} });
    const exclusions = (yield* FeatureProjectRepositories).checkoutExclusions(projectId, root, root);
    const { readCheckoutBytes } = yield* files.WorkspaceFileSystem;
    return yield* admitSearch(yield* reader.search(terms), exclusions.read, (query: object) => readCheckoutBytes(root, query), false, new Set());
  }).pipe(Effect.provide(files.layer)), host.infrastructure);

  const frames = hostReadFrames({ checkoutSearch: { terms } }, root, env) as { checkoutSearch: {
    found?: { path: string; terms: number[] }[]; unsearched?: string[]; state?: string } }[];
  assert.deepEqual(frames.at(-1), { checkoutSearch: { state: 'ready' } });
  const standIn = {
    found: new Map(frames.flatMap(({ checkoutSearch }) => checkoutSearch.found ?? []).map(({ path, terms }) => [path, terms])),
    unsearched: frames.flatMap(({ checkoutSearch }) => checkoutSearch.unsearched ?? []),
  };
  assert.deepEqual(rows(pinned), {
    found: { 'barrel.ts': [2, 3, 7], 'clean.ts': [0, 7], 'korean.md': [0], 'overlap.ts': [5, 6], 'package.json': [4], 'src/deep file.ts': [0],
      'touched.ts': [0], 'wide.ts': [1] },
    unsearched: ['deleted.ts', 'dropped.ts', 'edited.ts'],
  });
  assert.deepEqual(rows(standIn), rows(pinned));
});
