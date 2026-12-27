import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, test, type TestContext } from '@rstest/core';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import { listNames } from '../../src/core/checkoutListing.mjs';
import { HostFiles, hostReader } from '../../src/core/hostFiles.mjs';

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
const list = (root: string, from: ReturnType<typeof host> | undefined, named: string[] = []) => Effect.runPromise(
  Effect.provideService(listNames(root, named), HostFiles, from)).then(({ others, note }: { others: string[]; note?: string }) => ({ others: [...others].sort(), note }));

test('T3 names more than 25,000 files, and Git confirms them without a scan', async t => {
  const root = await checkout(t);
  put(root, 'new.ts', 'src/deep/b.ts', 'trace.log', 'hidden.ts');
  const tracked = Array.from({ length: 26_000 }, (_, i) => `lib/f${i}.ts`);
  // Only the index has to hold these.
  const blob = git(root, 'rev-parse', 'HEAD:src/a.ts').trim();
  git(root, 'read-tree', 'HEAD');
  execFileSync('git', ['update-index', '--index-info'], { cwd: root, input: tracked.map(path => `100644 ${blob}\t${path}\n`).join('') });
  // The index still names a file that is gone, one that is ignored and a folder with tracked files.
  const from = host(root, [...tracked, 'src/a.ts', 'src', 'new.ts', 'src/deep/b.ts', 'gone.ts', 'trace.log']);
  from.starting = 1;
  const first = await list(root, from);
  assert.deepEqual(first.others, ['new.ts', 'src/deep/b.ts']);
  assert.match(first.note!, /T3's file index/);
  assert.ok(from.queries.length > 52, 'every page is read');

  // Edits outside T3: a warm read asks only for what changed.
  put(root, 'later.ts');
  rmSync(join(root, 'new.ts'));
  git(root, 'add', 'src/deep/b.ts');
  from.names.push('later.ts', 'new.ts');
  from.queries.length = 0;
  const before = calls.get(root)!.all;
  assert.deepEqual((await list(root, from)).others, ['later.ts']);
  assert.equal(from.queries.length, 1);
  assert.equal(calls.get(root)!.all - before, 2, 'Git reads its index and confirms the names');

  // T3 lost track of what changed.
  from.epoch++;
  assert.deepEqual((await list(root, from)).others, ['later.ts']);
  // T3 does not index this file, but the question names it. An ignored one stays out.
  assert.deepEqual((await list(root, from, ['hidden.ts', 'trace.log'])).others, ['hidden.ts', 'later.ts']);
  from.gaps = ['unwatched'];
  from.epoch++;
  assert.match((await list(root, from)).note!, /incomplete when it was read/);
  assert.equal(calls.get(root)!.scans, 0);

  // Standalone has no host. Git still lists everything.
  assert.deepEqual(await list(root, undefined), { others: ['hidden.ts', 'later.ts'], note: undefined });
  assert.ok(calls.get(root)!.scans > 0);
});

test('a checkout never takes names from the index of another', async t => {
  const root = await checkout(t), other = await checkout(t);
  put(root, 'mine.ts', 'packages/app/new.ts');
  put(other, 'mine.ts', 'theirs.ts');
  const from = host(other, ['mine.ts', 'theirs.ts']);
  const found = await list(root, from);
  assert.deepEqual(found.others, []);
  assert.match(found.note!, /only the selected checkout/);
  assert.equal(from.queries.length, 0);
  assert.deepEqual((await list(other, from)).others, ['mine.ts', 'theirs.ts']);
  // A project can be a folder inside its repository.
  assert.deepEqual((await list(root, host(join(root, 'packages/app'), ['new.ts']))).others, ['packages/app/new.ts']);
  assert.equal(calls.get(root)!.scans, 0);
});

test('a host that cannot read its index ends in a timeout, not a scan', async t => {
  const root = await checkout(t);
  const from = Object.assign(host(root, []), { read: () => Effect.succeed({ state: 'unavailable' }) });
  await assert.rejects(list(root, from), /not ready/);
  assert.equal(calls.get(root)!.scans, 0);
});

test('reads go out one at a time, and none after the reply', async () => {
  const sent: { id: number; read: { checkoutFiles: Query } }[] = [];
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
    assert.deepEqual(sent.map(frame => frame.read.checkoutFiles.since), ['a', 'b']);
    reader.receive({ id: 7, read: page('b') });
    assert.deepEqual(yield* Fiber.join(next), page('b'));
    yield* Effect.forkChild(from.read({ since: 'c' }));
    yield* settle;
  })));
  reader.receive({ id: 7, read: page('c') });
  assert.equal(await Effect.runPromise(HostFiles), undefined);
});
