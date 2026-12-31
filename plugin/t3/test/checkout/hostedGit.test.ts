import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import childProcess, { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from '@rstest/core';
import * as Effect from 'effect/Effect';
import { createWorker } from '../../engine.mjs';
import { HostGit, readHostGit } from '../../src/core/hostGit.ts';
import { HostFiles, hostReader } from '../../src/core/hostFiles.ts';
import { nativeAddon } from '../engineResources.mjs';

test('Git and file reads share a scoped worker channel', async () => {
  const sent: { id: number; read: Record<string, unknown> }[] = [];
  const root = '/fixture';
  const oid = 'a'.repeat(40);
  const channel = hostReader(frame => Effect.sync(() => {
    sent.push(frame);
    channel.receive({ id: frame.id - 1, read: { state: 'stale' } });
    channel.receive({ id: frame.id, read: 'checkoutFiles' in frame.read ? { state: 'starting' } :
      'base' in frame.read.checkoutGit! ? { state: 'ready', kind: 'compare', base: oid, tip: oid,
        after: { path: 'another.txt', blob: oid, mode: '100644' }, before: null, directBase: null, index: [] } :
        { state: 'ready', kind: 'snapshot', revision: 'bound', refs: [], changes: [], partial: false } });
  }));
  const use = Effect.gen(function* () {
    const files = yield* HostFiles;
    const host = yield* HostGit;
    assert.equal((yield* files!.read({})).state, 'starting');
    const evidence = yield* readHostGit(host!, root);
    return yield* evidence.compare('requested.txt', oid, oid);
  });
  const result = await Effect.runPromise(Effect.result(channel.during(2, root, use as Effect.Effect<unknown, unknown>, 1)));
  assert.equal(result._tag, 'Failure');
  assert.deepEqual(result.failure, { state: 'unavailable', cause: 'stale', retryable: true });
  assert.deepEqual(sent.map(frame => Object.keys(frame.read)), [['checkoutFiles'], ['checkoutGit'], ['checkoutGit']]);
});

test('scoped surveys and change comparisons consume T3 evidence without worker Git metadata scans', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'td-host-git-')));
  const sibling = root + '-private';
  t.onTestFinished(async () => { await Promise.all([root, sibling].map(path => rm(path, { force: true, recursive: true }))); });
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', ...args],
    { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).trim();
  git('init', '-qb', 'main', '--template=');
  for (const path of ['old.txt', 'gone.txt', 'conflict.txt', 'skip.txt']) await writeFile(join(root, path), 'base\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  git('remote', 'add', 'upstream', 'https://example.invalid/fixture.git');
  git('update-ref', 'refs/remotes/upstream/trunk', base);
  git('symbolic-ref', 'refs/remotes/upstream/HEAD', 'refs/remotes/upstream/trunk');
  await writeFile(join(root, 'conflict.txt'), 'topic\n');
  git('commit', '-qam', 'topic');
  const tip = git('rev-parse', 'HEAD');
  const before = { path: 'conflict.txt', blob: git('rev-parse', base + ':conflict.txt'), mode: '100644' };
  const after = { ...before, blob: git('rev-parse', tip + ':conflict.txt') };
  const old = { path: 'old.txt', blob: git('rev-parse', tip + ':old.txt'), mode: '100644' };
  const gone = { path: 'gone.txt', blob: git('rev-parse', tip + ':gone.txt'), mode: '100644' };
  const skipped = { path: 'skip.txt', blob: git('rev-parse', tip + ':skip.txt'), mode: '100644' };
  git('worktree', 'add', '-qb', 'private-branch', sibling);
  git('checkout', '-q', '--detach', tip);
  git('mv', 'old.txt', 'new.txt');
  git('rm', '-q', 'gone.txt');
  await writeFile(join(root, 'untracked.txt'), 'untracked\n');
  git('update-index', '--skip-worktree', 'skip.txt');
  await writeFile(join(root, 'skip.txt'), 'changed despite the index hint\n');
  // Put a real unmerged index entry on the path independently of the worker.
  childProcess.execFileSync('git', ['update-index', '--index-info'], {
    cwd: root, input: `0 ${'0'.repeat(40)}\tconflict.txt\n100644 ${before.blob} 1\tconflict.txt\n100644 ${after.blob} 2\tconflict.txt\n100644 ${before.blob} 3\tconflict.txt\n`,
  });

  const calls: string[][] = [];
  const original = childProcess.execFile;
  childProcess.execFile = new Proxy(original, { apply(target, self, args) {
    if (args[2]?.cwd === root || args[2]?.cwd === sibling) calls.push(args[1]);
    return Reflect.apply(target, self, args);
  } });
  syncBuiltinESMExports();
  t.onTestFinished(() => { childProcess.execFile = original; syncBuiltinESMExports(); });

  const worker = createWorker({ projectId: 'fixture', workspaceRoot: root }, createRequire(import.meta.url)(nativeAddon), null);
  t.onTestFinished(() => worker.close());
  const survey = { environmentId: 'fixture', directory: '', offset: 0, branches: false };
  const requests: Record<string, unknown>[] = [];
  let revision = 'one', next = revision, partial = false, shallow = false, staleComparison = false;
  let association: Record<string, string> = { threadId: 'thread' };
  const host = hostReader(({ id, read }) => Effect.sync(() => {
    if (read.checkoutBytes) {
      const query = read.checkoutBytes;
      const bytes: Buffer[] = [];
      const results = query.files.map(({ path, version }: { path: string; version?: string }) => {
        if (path === 'gone.txt') return { state: 'missing' };
        assert.ok(['conflict.txt', 'new.txt', 'skip.txt', 'untracked.txt'].includes(path));
        const body = readFileSync(join(root, path));
        const sha256 = createHash('sha256').update(body).digest('hex');
        if (version === sha256) return { state: 'unchanged', size: body.length, version };
        assert.equal(query.validateOnly, undefined);
        bytes.push(body);
        return { state: 'read', size: body.length, version: sha256, sha256 };
      });
      if (bytes.length) host.receive({ id, read: { checkoutBytes: { data: Buffer.concat(bytes).toString('base64') } } });
      host.receive({ id, read: { checkoutBytes: { state: 'ready', results } } });
      return;
    }
    assert.deepEqual(Object.keys(read), ['checkoutGit']);
    const query = read.checkoutGit!;
    requests.push(query);
    let reply;
    if (query.kind === 'snapshot') {
      reply = {
        state: 'ready', kind: 'snapshot', revision: query.cursor ? next : revision,
        head: { ref: null, oid: tip }, defaultRef: { ref: 'refs/remotes/upstream/trunk', oid: base, source: 'remote-head' },
        shallow, partial, divergence: shallow ? null : { ref: 'refs/remotes/upstream/trunk', ahead: 1, behind: 0 }, association,
        refs: query.cursor ? [] : [{ ref: 'refs/heads/main', oid: tip, at: 1 }],
        changes: query.cursor ? [
          { path: 'new.txt', previousPath: 'old.txt', index: 'R', working: '.' },
          { path: 'gone.txt', previousPath: null, index: 'D', working: '.' },
          { path: 'conflict.txt', previousPath: null, index: 'U', working: 'U' },
          { path: 'untracked.txt', previousPath: null, index: '?', working: '?' },
        ] : [],
        ...(!query.cursor && { cursor: revision + ':1' }),
      };
    } else {
      assert.equal(query.revision, revision);
      if (staleComparison) reply = { state: 'stale' };
      else if (![base, tip].includes(query.base)) reply = { state: 'unavailable' };
      else {
        const entry = (commit: string) => query.path === 'conflict.txt' ? (commit === base ? before : after)
          : [old, gone, skipped].find(row => row.path === query.path) ?? null;
        const index = query.path === 'conflict.txt' ? [{ ...before, stage: 1 }, { ...after, stage: 2 }, { ...before, stage: 3 }]
          : query.path === 'new.txt' ? [{ ...old, path: query.path, stage: 0 }]
          : query.path === 'skip.txt' ? [{ ...skipped, stage: 0 }] : [];
        reply = { state: 'ready', kind: 'compare', base: query.base, tip: query.tip,
          mergeBase: query.base, before: entry(query.base), after: entry(query.tip),
          directBase: entry(query.base), rename: null, partial, index };
      }
    }
    host.receive({ id, read: reply });
  }));
  let id = 0;
  const query = (input: object, frame: object = { worktreePath: null }, capability: number | null = 1, hostRoot = root) =>
    Effect.runPromise(host.during(++id, hostRoot, worker.read({ ...frame, input }) as Effect.Effect<any, unknown>, capability ?? undefined));

  const thread = await query({ survey });
  assert.equal(thread.baseline, 'upstream/trunk');
  assert.equal(thread.branch, null);
  assert.equal(thread.head, tip);
  assert.equal(thread.partial, false);
  assert.equal(thread.tips[0].ahead, 1);
  assert.equal(thread.tips[0].checkoutId, thread.checkoutId);
  assert.deepEqual(thread.changes, [{ from: 'old.txt', to: 'new.txt' }, { from: 'gone.txt', to: null }]);
  assert.equal(thread.entries.find((entry: { path: string }) => entry.path === 'conflict.txt').changed, 1);
  assert.equal(thread.entries.find((entry: { path: string }) => entry.path === 'untracked.txt').changed, 1);
  assert.ok(thread.tips.every((entry: { worktree: string | null }) => entry.worktree === null));
  // T3 names the sibling and binds the read to it. The answer says that both share one repository.
  const beside = await query({ member: { environmentId: survey.environmentId } }, { repositoryRoot: sibling }, 1, sibling);
  assert.equal(beside.checkout.repository, thread.repository);
  assert.equal(beside.checkout.linked, true);
  assert.notEqual(beside.checkoutId, thread.checkoutId);
  association = { repositoryId: 'registered' };
  const project = await query({ survey }, { repositoryRoot: root });
  assert.deepEqual(project.tips, thread.tips);
  assert.deepEqual(project.changes, thread.changes);
  association = { worktreeId: 'admitted' };
  assert.equal((await query({ survey: { ...survey, worktreeId: 'different' } })).cause, 'stale');
  assert.equal((await query({ survey: { ...survey, worktreeId: 'admitted' } })).checkoutId, thread.checkoutId);
  const branches = await query({ survey: { ...survey, branches: true } });
  assert.deepEqual(branches.tips.map((row: { name: string | null }) => row.name), [null, 'main']);
  assert.equal(branches.tips[1].checkoutId, null);
  assert.deepEqual(requests.slice(0, 10).map(request => request.cursor ?? null), Array.from({ length: 10 }, (_, n) => n % 2 ? 'one:1' : null));

  const address = { environmentId: survey.environmentId, checkoutId: thread.checkoutId, head: tip, path: 'conflict.txt' };
  const place = (input: object) => query({ worldPlaces: { ...address, ...input } });
  const change = await place({ change: true });
  assert.equal(change.state, 'change');
  assert.equal(change.conflict, true);
  assert.equal(change.before.blob, after.blob);
  assert.deepEqual(change.base, { name: 'upstream/trunk', commit: base, remote: true, standing: 'absent' });
  const renamed = await place({ change: true, path: 'new.txt' });
  assert.equal(renamed.state, 'change');
  assert.equal(renamed.before.path, 'old.txt');
  assert.equal(renamed.after.blob, old.blob);
  const deleted = await place({ change: true, path: 'gone.txt' });
  assert.equal(deleted.state, 'change');
  assert.equal(deleted.before.blob, gone.blob);
  assert.equal(deleted.after, null);
  const untracked = await place({ change: true, path: 'untracked.txt' });
  assert.equal(untracked.state, 'change');
  assert.equal(untracked.before, null);
  assert.ok(untracked.after.blob);
  const edited = await place({ change: true, path: 'skip.txt' });
  assert.equal(edited.state, 'change');
  assert.equal(edited.dirty, true);
  assert.notEqual(edited.after.blob, skipped.blob);
  const touches = async (base: string | null) => (await place({ proposal: tip, base })).touches;
  assert.equal(await touches(base), true);
  assert.equal(await touches('e'.repeat(40)), null);
  assert.equal(await touches(null), null);
  partial = shallow = true;
  const incomplete = await query({ survey });
  assert.equal(incomplete.shallow, true);
  assert.equal(incomplete.partial, true);
  assert.equal(incomplete.tips[0].ahead, null);
  assert.equal(await touches(base), null);
  staleComparison = true;
  assert.equal((await place({ proposal: tip, base })).cause, 'stale');
  next = 'wrong';
  assert.equal((await query({ survey })).cause, 'stale');

  const sent = requests.length;
  assert.equal((await query({ survey }, {}, null)).state, 'unavailable');
  assert.equal((await query({ survey }, { repositoryRoot: sibling })).state, 'unavailable');
  assert.equal(requests.length, sent);
  assert.ok(calls.length > 0);
  assert.deepEqual(calls.filter(args =>
    args.some(arg => ['symbolic-ref', 'worktree', 'diff', 'status', 'merge-base', 'ls-tree', '--is-shallow-repository'].includes(arg)) ||
    (args.includes('for-each-ref') && !args.includes('refs/t3/orchestration-v2/checkpoints')) ||
    (args.includes('rev-parse') && args.includes('--verify')) || args.includes('--others') || args.includes('--deleted')), []);
  assert.match(JSON.stringify(calls), /ls-files/);
});
