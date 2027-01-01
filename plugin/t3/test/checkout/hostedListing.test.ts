import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import files, { mkdtemp, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, test, type TestContext } from '@rstest/core';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import { listHinted, listNames } from '../../src/core/checkoutListing.ts';
import { digest } from '../../src/core/digest.ts';
import { readSources, checkSources } from '../../src/core/sourceReader.ts';
import { HostFiles, HostSources, hostExclusions, hostReader, type CheckoutHost, type HostReads } from '../../src/core/hostFiles.ts';
import { queryFrameBytes } from '../../src/core/queryFrame.ts';

type Query = { cursor?: string; since?: string };
type Page = { state: string; [field: string]: unknown };

/** Every Git call of a checkout, and those that look through all of it. */
const calls = new Map<string, { all: number; scans: number }>();
const { execFile } = childProcess;
childProcess.execFile = new Proxy(execFile, {
  apply(target, self, call) {
    const [, args, { cwd }] = call as [unknown, string[], { cwd: string }];
    const count = calls.get(cwd) ?? { all: 0, scans: 0 };
    count.all++;
    if ((args.includes('--others') || args.includes('--untracked') || args.includes('status')) &&
        (!args.includes('--literal-pathspecs') || args.at(-1) === '--')) count.scans++;
    calls.set(cwd, count);
    return Reflect.apply(target, self, call);
  },
});
syncBuiltinESMExports();
afterAll(() => {
  childProcess.execFile = execFile;
  syncBuiltinESMExports();
});

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', ...args],
  { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
function put(root: string, ...paths: string[]) {
  for (const path of paths) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), path);
  }
}
async function checkout(t: TestContext) {
  const root = realpathSync(await mkdtemp(join(tmpdir(), 'td-hosted-')));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  git(root, 'init', '-q', '-b', 'main', '--template=');
  put(root, '.gitignore', 'src/a.ts');
  writeFileSync(join(root, '.gitignore'), '*.log\nout/\n');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'start');
  return root;
}

/** T3's side: a journal of names, sent in pages. */
function host(root: string, names: string[]) {
  const state = { names, epoch: 1, starting: 0, gaps: [] as string[], queries: [] as Query[] };
  const pageSize = 500;
  const read = (query: Query): Effect.Effect<Page> => Effect.sync(() => {
    state.queries.push(query);
    if (state.starting-- > 0) return { state: 'starting' };
    const [epoch, at] = (query.since ?? query.cursor ?? `${state.epoch}:0`).split(':').map(Number) as [number, number];
    if (epoch !== state.epoch) return { state: 'rescan' };
    const files = state.names.slice(at, at + pageSize), next = at + files.length, more = next < state.names.length;
    return { state: 'ready', kind: query.since ? 'changes' : 'snapshot', files, more, gaps: state.gaps,
      ...(more && !query.since && { cursor: `${epoch}:${next}` }),
      ...(!state.gaps.length && { revision: `${epoch}:${query.since ? next : state.names.length}` }) };
  });
  return Object.assign(state, { root, read });
}
type Listing = { others: readonly string[]; note?: string };
const run = (listing: Effect.Effect<Listing, unknown>, from: ReturnType<typeof host> | undefined) => Effect.runPromise(
  Effect.provideService(listing, HostFiles, from as CheckoutHost | undefined)).then(({ others, note }) => ({ others: [...others].sort(), note }));
const list = (root: string, from: ReturnType<typeof host> | undefined) => run(listNames(root), from);
/** What a disk that is too slow to read leaves: T3's names. */
const hinted = (root: string, from: ReturnType<typeof host>, named: string[] = []) => run(
  listHinted(root, from as CheckoutHost, named, { cached: git(root, 'ls-files').split('\n').filter(Boolean), modules: new Set(), links: new Set() }), from);
const truth = (root: string) => git(root, 'ls-files', '--others', '--exclude-standard').split('\n').filter(Boolean).sort();

test('a question right after a change sees what the T3 watcher never reports', async t => {
  const root = await checkout(t);
  put(root, 'src/deep/b.ts', 'out/built.ts', 'plain.ts');
  // This index was read once and hears of nothing since. That looks the same as a checkout without changes.
  const from = host(root, ['src/a.ts', 'src/deep/b.ts', 'plain.ts']);
  const steps: [change: string, apply: () => unknown, others: string[]][] = [
    ['nothing', () => {}, ['plain.ts', 'src/deep/b.ts']],
    ['a new file', () => put(root, 'src/new.ts'), ['plain.ts', 'src/deep/b.ts', 'src/new.ts']],
    ['a deleted file', () => rmSync(join(root, 'plain.ts')), ['src/deep/b.ts', 'src/new.ts']],
    ['a rule in .git/info/exclude', () => put(root, '.git/info/exclude'), ['src/deep/b.ts', 'src/new.ts']],
    ['another rule there', () => writeFileSync(join(root, '.git/info/exclude'), 'new.ts\n'), ['src/deep/b.ts']],
    ['an ignored file that is staged', () => git(root, 'add', '-f', 'out/built.ts'), ['src/deep/b.ts']],
    ['a tracked file that is unstaged', () => git(root, 'rm', '-q', '--cached', 'src/a.ts'), ['src/a.ts', 'src/deep/b.ts']],
    ['a .gitignore', () => writeFileSync(join(root, 'src/.gitignore'), 'deep/\n'), ['src/.gitignore', 'src/a.ts']],
    ['a file named in .ignore', () => { writeFileSync(join(root, '.ignore'), 'soft.ts\n'); put(root, 'soft.ts'); },
      ['.ignore', 'soft.ts', 'src/.gitignore', 'src/a.ts']],
    ['a repository inside', () => {
      git(root, 'init', '-q', '--template=', 'inner');
      put(root, 'inner/secret.ts');
      git(join(root, 'inner'), 'add', '.');
      git(join(root, 'inner'), 'commit', '-qm', 'inner');
    }, ['.ignore', 'inner/', 'soft.ts', 'src/.gitignore', 'src/a.ts']],
    ['a file in that repository', () => put(root, 'inner/more.ts'), ['.ignore', 'inner/', 'soft.ts', 'src/.gitignore', 'src/a.ts']],
  ];
  for (const [change, apply, others] of steps) {
    apply();
    const found = await list(root, from);
    assert.deepEqual(found, { others, note: undefined }, change);
    assert.deepEqual(found.others, truth(root), change);
  }
  assert.equal(from.queries.length, 0, 'no answer rests on the index');
  assert.equal(calls.get(root)!.scans, 0);
  await list(root, undefined);
  assert.ok(calls.get(root)!.scans > 0, 'standalone still lists by Git');
});

test('a kept listing takes one added file without reading the checkout again', async t => {
  const root = await checkout(t), from = host(root, []);
  put(root, ...Array.from({ length: 300 }, (_, i) => `lib/d${i}/f.ts`));
  git(root, 'add', 'lib');
  await sleep(150);
  await list(root, from);
  const count = async () => {
    const before = calls.get(root)!.all, { others } = await list(root, from);
    return { others, git: calls.get(root)!.all - before };
  };
  // Windows keeps no listing, because its folder times prove nothing.
  if (process.platform === 'win32') return;
  assert.deepEqual(await count(), { others: [], git: 0 });
  put(root, 'lib/d7/new.ts');
  // Git says whether the name is ignored, twice, and that it is untracked.
  assert.deepEqual(await count(), { others: ['lib/d7/new.ts'], git: 3 });
});

test('a slow disk leaves the names of T3, more than 25,000, and a note', async t => {
  const root = await checkout(t);
  put(root, 'new.ts', 'src/deep/b.ts', 'trace.log', 'hidden.ts');
  const tracked = Array.from({ length: 26_000 }, (_, i) => `lib/f${i}.ts`);
  // Only the index has to hold these.
  const blob = git(root, 'rev-parse', 'HEAD:src/a.ts').trim();
  execFileSync('git', ['update-index', '--index-info'], { cwd: root, input: tracked.map(path => `100644 ${blob}\t${path}\n`).join('') });
  // T3 still names a file that is gone, one that is ignored and a folder with tracked files.
  const from = host(root, [...tracked, 'src/a.ts', 'src', 'new.ts', 'src/deep/b.ts', 'gone.ts', 'trace.log']);
  from.starting = 1;
  const first = await hinted(root, from);
  assert.deepEqual(first.others, ['new.ts', 'src/deep/b.ts']);
  assert.match(first.note!, /could not be read in time.*can be missing/);
  assert.ok(from.queries.length > 52, 'every page is read');
  from.names.push('later.ts');
  put(root, 'later.ts');
  from.queries.length = 0;
  assert.deepEqual((await hinted(root, from)).others, ['later.ts', 'new.ts', 'src/deep/b.ts']);
  assert.equal(from.queries.length, 1, 'only what changed is read');
  // T3 lost track, or nothing watches the checkout. Then no revision counts as unchanged.
  from.epoch++;
  from.gaps = ['unwatched'];
  assert.equal((await hinted(root, from)).others.length, 3);
  from.queries.length = 0;
  await hinted(root, from);
  assert.ok(from.queries.length > 52);
  // A file that the question names is found without T3. An ignored one stays out.
  assert.deepEqual((await hinted(root, from, ['hidden.ts', 'trace.log'])).others, ['hidden.ts', 'later.ts', 'new.ts', 'src/deep/b.ts']);
  assert.equal(calls.get(root)?.scans ?? 0, 0);
});

test('the first hosted read drains journal pages even when the snapshot overflowed', async t => {
  for (const gaps of [[], ['overflow']]) {
    const root = await checkout(t);
    put(root, 'first.ts', 'second.ts', 'ignored.log');
    const from = host(root, []);
    from.read = query => Effect.sync(() => {
      from.queries.push(query);
      if (!query.since) return { state: 'ready', kind: 'snapshot', files: ['deleted.ts'], revision: 'a', more: false, gaps };
      if (query.since === 'a') return { state: 'ready', kind: 'changes', files: ['first.ts', 'ignored.log'], revision: 'b', more: true };
      return { state: 'ready', kind: 'changes', files: ['second.ts'], revision: 'c', more: false };
    });
    const first = await hinted(root, from);
    assert.deepEqual(first.others, ['first.ts', 'second.ts']);
    assert.match(first.note!, /can be missing/);
    assert.deepEqual(from.queries, [{}, { since: 'a' }, { since: 'b' }]);
    from.queries.length = 0;
    assert.deepEqual(await hinted(root, from), first);
    assert.deepEqual(from.queries, gaps.length ? [{}, { since: 'a' }, { since: 'b' }] : [{ since: 'c' }]);
    assert.equal(calls.get(root)?.scans, 0);
  }
});

test('a reset during initial catch-up discards the old snapshot and its changes', async t => {
  const root = await checkout(t), from = host(root, []);
  put(root, 'old.ts', 'discard.ts', 'new.ts');
  const pages = [
    { kind: 'snapshot', files: ['old.ts'], revision: 'old' },
    { kind: 'changes', files: ['discard.ts'], revision: 'changed', more: true },
    { state: 'rescan' },
    { kind: 'snapshot', files: ['new.ts'], revision: 'new' },
    { kind: 'changes', files: [], revision: 'new' },
  ];
  from.read = query => Effect.sync(() => {
    from.queries.push(query);
    return { state: 'ready', gaps: [], more: false, ...pages.shift() };
  });
  assert.deepEqual((await hinted(root, from)).others, ['new.ts']);
  assert.deepEqual(from.queries, [{}, { since: 'old' }, { since: 'changed' }, {}, { since: 'new' }]);
});

test('stuck and continually changing pages stop within the worker read budget', async t => {
  for (const mode of ['cursor', 'revision', 'churn']) {
    const root = await checkout(t), from = host(root, []);
    from.read = query => Effect.sync(() => {
      const n = from.queries.push(query);
      if (!query.since) return { state: 'ready', kind: 'snapshot', files: [], gaps: [], revision: 'a',
        ...(mode === 'cursor' && { more: true, cursor: 'same' }) };
      return { state: 'ready', kind: 'changes', files: ['p' + n], revision: mode === 'churn' ? String(n) : 'a', more: true };
    });
    await assert.rejects(hinted(root, from), /not ready/);
    assert.equal(from.queries.length, mode === 'churn' ? 512 : 2);
    assert.equal(calls.get(root)?.scans ?? 0, 0);
  }
});

test('folders that cannot be read in time are not taken for unchanged ones', async t => {
  const root = await checkout(t);
  put(root, 'new.ts');
  const { readdir } = files;
  files.readdir = ((path: string, ...rest: []) => path.startsWith(root) ? new Promise(() => {}) : readdir(path, ...rest)) as typeof readdir;
  syncBuiltinESMExports();
  t.onTestFinished(() => { files.readdir = readdir; syncBuiltinESMExports(); });
  const from = host(root, ['new.ts']), found = await list(root, from);
  assert.deepEqual(found.others, ['new.ts']);
  assert.match(found.note!, /could not be read in time/);
  assert.equal(calls.get(root)!.scans, 0);
});

test('the names of T3 never reach another checkout, and an index that fails is a timeout', async t => {
  const root = await checkout(t), other = await checkout(t);
  put(root, 'mine.ts', 'packages/app/new.ts');
  put(other, 'mine.ts', 'theirs.ts');
  const from = host(other, ['mine.ts', 'theirs.ts']);
  assert.deepEqual((await hinted(root, from)).others, []);
  assert.equal(from.queries.length, 0);
  assert.deepEqual((await hinted(other, from)).others, ['mine.ts', 'theirs.ts']);
  // A project can be a folder inside its repository.
  assert.deepEqual((await hinted(root, host(join(root, 'packages/app'), ['new.ts']))).others, ['packages/app/new.ts']);
  const failing = Object.assign(host(root, []), { read: () => Effect.succeed({ state: 'unavailable' }) });
  await assert.rejects(hinted(root, failing), /not ready/);
  assert.equal(calls.get(root)?.scans ?? 0, 0);
});

test('reads go out one at a time, and none after the reply', async () => {
  const sent: { id: number; read: HostReads }[] = [];
  const reader = hostReader((frame: typeof sent[number]) => Effect.sync(() => { sent.push(frame); }));
  const settle = Effect.promise(() => new Promise(resolve => setImmediate(resolve)));
  const page = (since: string) => ({ state: 'ready', files: [since] });
  await Effect.runPromise(reader.during(7, '/one', Effect.gen(function* () {
    const from = (yield* HostFiles) !;
    assert.equal(from.root, '/one');
    const cancelled = yield* Effect.forkChild(from.read({ since: 'a' }));
    yield* settle;
    yield* Fiber.interrupt(cancelled);
    const next = yield* Effect.forkChild(from.read({ since: 'b' }));
    yield* settle;
    assert.equal(sent.length, 1, 'T3 still owes the page of the cancelled read');
    reader.receive({ id: 6, read: page('late') });
    reader.receive({ id: 7, read: page('a') });
    yield* settle;
    assert.deepEqual(sent.map(frame => frame.read.checkoutFiles?.since), ['a', 'b']);
    reader.receive({ id: 7, read: page('b') });
    assert.deepEqual(yield* Fiber.join(next), page('b'));
    yield* Effect.forkChild(from.read({ since: 'c' }));
    yield* settle;
  })));
  reader.receive({ id: 7, read: page('c') });
  assert.equal(await Effect.runPromise(HostFiles), undefined);
});

test('checkout exclusion reads batch relative candidates in order', async t => {
  const root = await checkout(t), nested = join(root, 'submodule');
  mkdirSync(nested);
  const paths = Array.from({ length: 259 }, (_, index) => 'folder-' + index);
  const batches: (readonly string[])[] = [];
  const host = hostReader(({ id, read }) => Effect.sync(() => {
    assert.ok(Buffer.byteLength(JSON.stringify({ id, read }) + '\n') <= queryFrameBytes);
    const { paths } = read.checkoutExclusions!;
    batches.push(paths);
    host.receive({ id, read: { state: 'ready', decisions: paths.map(path =>
      path.endsWith('-128') || path.endsWith('-258') ? 'excluded' : 'included') } });
  }));
  const excluded = await Effect.runPromise(host.during(1, root, Effect.gen(function* () {
    return yield* hostExclusions(yield* HostFiles, nested, paths);
  })).pipe(Effect.timeout('5 seconds')));
  assert.deepEqual(batches.map(batch => batch.length), [128, 128, 3]);
  assert.deepEqual(batches.flat(), paths.map(path => 'submodule/' + path));
  assert.deepEqual([...excluded], ['folder-128', 'folder-258']);

  batches.length = 0;
  const longPaths = paths.slice(0, 64).map(path => '山'.repeat(1000) + '/' + path);
  await Effect.runPromise(host.during(2, root, Effect.gen(function* () {
    return yield* hostExclusions(yield* HostFiles, nested, longPaths);
  })).pipe(Effect.timeout('5 seconds')));
  assert.ok(batches.length > 1);
  assert.deepEqual(batches.flat(), longPaths.map(path => 'submodule/' + path));
});

test('a hosted batch exposes exact bytes only after a valid terminal frame and refuses withdrawn access', async () => {
  const root = '/test-checkout';
  const bytes = Buffer.from([0xef, 0xbb, 0xbf, 0xff, 0x00, 0x42]);
  const version = '1'.repeat(64);
  let calls = 0;
  let mode = 'read';
  const reader = hostReader(frame =>
    Effect.sync(() => {
      calls++;
      const { id, read: { checkoutBytes: query } } = frame;
      const receive = (checkoutBytes: object) => reader.receive({ id, read: { checkoutBytes } });
      if (mode === 'withdrawn') {
        receive({ state: 'denied' });
        return;
      }
      if (mode === 'read') {
        receive({ data: bytes.subarray(0, 2).toString('base64') });
        receive({ data: bytes.subarray(2).toString('base64') });
      }
      receive({ state: 'ready', results: query!.files.map(file => mode === 'read'
        ? { state: 'read', version, sha256: digest(bytes), size: bytes.length }
        : { state: 'unchanged', version: file.version, size: bytes.length }) });
    }));
  await Effect.runPromise(reader.during(1, root, Effect.gen(function* () {
    assert.ok(yield* HostSources);
    const result = yield* readSources(root, [{ path: 'file.ts' }], { raw: true });
    const observed = result.get('file.ts');
    assert.equal(observed?._tag, 'Success');
    const file = observed.success!;
    assert.deepEqual(file.source, bytes);
    assert.equal(file.sha, digest(bytes));
    mode = 'validate';
    assert.equal(yield* checkSources(root, [file]), true);
    mode = 'withdrawn';
    const denied = yield* Effect.result(checkSources(root, [file]));
    assert.equal(denied._tag, 'Failure');
    assert.equal(calls, 3);
  })));
});
