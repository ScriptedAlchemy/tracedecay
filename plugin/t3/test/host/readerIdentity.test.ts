import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { afterAll, beforeAll, test, type TestContext } from '@rstest/core';
import { featureResourceDirectory } from '@t3tools/plugin-api/feature-resources';
import { identity } from '../../src/schema.ts';
import { engineResourceDirectory, stageFixtureAddon } from '../engineResources.mjs';
import { hostReadFrames } from '../hostGitFixture.mjs';
import type { ProjectCodeAnswer } from '../nativeFixture.ts';

// The members of the worker's replies that these tests read. Each query kind fills its own.
type Reply = Pick<ProjectCodeAnswer, 'index' | 'edges' | 'checkoutPath'> & {
  state?: string; head: string; checkoutId: string;
  nodes: { name: string; path: string }[]; symbols: { name: string }[]; entries: { path: string }[];
};
type Exit = { code: number | null; signal: NodeJS.Signals | null; stderr: string };
type Handle = {
  child: ChildProcess; exit: Promise<Exit>;
  ask(input: object, worktreePath?: string | null, repositoryRoot?: string): Promise<Reply>;
  close(): Promise<Exit>;
};

const here = resolve(import.meta.dirname, '..');
const dist = process.env.TD_BUILD_DIST ?? resolve(here, '../dist');
const staged = engineResourceDirectory() ?? join(dist, 'resources', featureResourceDirectory(identity.pluginId, identity.releaseId));
const timeoutMs = 20_000;
const unavailable = { state: 'unavailable' };
const symbols = { projectCode: { operation: 'symbols', filePath: 'src/a.ts' } };
const impact = { path: 'src/a.ts' };
const survey = { survey: { directory: 'src', offset: 0, branches: false, filesOnly: true, environmentId: 'reader-identity' } };

const foreign = { tag: 'secondSecret', branch: 'branch-b', only: 'src/b-only.ts' };
let helper: string;
let scratchRoot: string;

beforeAll(async () => {
  scratchRoot = await realpath(await mkdtemp(join(tmpdir(), 'td-reader-identity-')));
  // The worker loads the emitted addon from beside its entry point.
  helper = join(scratchRoot, 'helper');
  await mkdir(helper);
  await copyFile(join(staged, 'engine.mjs'), join(helper, 'engine.mjs'));
  await stageFixtureAddon(staged, join(helper, 'engine.node'));
});
afterAll(async () => { if (scratchRoot) await rm(scratchRoot, { recursive: true, force: true }); });

async function fixture(t: TestContext) {
  const scratch = await realpath(await mkdtemp(join(scratchRoot, 'case-')));
  const home = join(scratch, 'home');
  await mkdir(home);
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home,
    XDG_CONFIG_HOME: home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  const workers: Handle[] = [];
  t.onTestFinished(async () => {
    for (const worker of workers) worker.child.kill('SIGKILL');
    await Promise.all(workers.map(worker => worker.exit));
    await rm(scratch, { recursive: true, force: true });
  });

  async function repository(path: string, { tag, branch = 'main', extra }: { tag: string; branch?: string; extra?: string }) {
    await mkdir(join(path, 'src'), { recursive: true });
    git(scratch, 'init', '-q', '-b', branch, path);
    await writeFile(join(path, 'src/a.ts'), `export function ${tag}() { return 1; }\n`);
    if (extra) await writeFile(join(path, extra), 'export const extra = 1;\n');
    git(path, 'add', '.');
    git(path, '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', tag);
    return git(path, 'rev-parse', 'HEAD');
  }

  function worker(workspaceRoot: string): Handle {
    const child = spawn(process.execPath, [join(helper, 'engine.mjs')], { cwd: scratch, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', chunk => stderr += chunk);
    const replies = new Map<number, (value: Reply) => void>();
    const roots = new Map<number, string>();
    createInterface({ input: child.stdout }).on('line', line => {
      const frame = JSON.parse(line);
      if (frame.read) {
        for (const read of hostReadFrames(frame.read, roots.get(frame.id) ?? workspaceRoot, env))
          child.stdin.write(JSON.stringify({ id: frame.id, read }) + '\n');
      } else replies.get(frame.id)?.(frame.value);
    });
    const exit = new Promise<Exit>(done => child.once('exit', (code, signal) => done({ code, signal, stderr })));
    child.stdin.write(JSON.stringify({ format: 1, project: { projectId: 'reader-identity', workspaceRoot } }) + '\n');
    let id = 0;
    const handle: Handle = {
      child, exit,
      ask: (input: object, worktreePath: string | null = null, repositoryRoot?: string) => new Promise<Reply>((done, fail) => {
        const request = ++id;
        const timer = setTimeout(() => fail(new Error('No reply to request ' + request)), timeoutMs);
        replies.set(request, value => { clearTimeout(timer); done(value); });
        roots.set(request, repositoryRoot ?? worktreePath ?? workspaceRoot);
        child.stdin.write(JSON.stringify({ id: request, worktreePath, repositoryRoot, checkoutGit: 1, input }) + '\n');
      }),
      async close() {
        child.stdin.end();
        return await settle(handle);
      },
    };
    workers.push(handle);
    return handle;
  }
  async function settle(handle: Handle) {
    const result = await Promise.race([handle.exit, new Promise<never>((_, fail) =>
      setTimeout(() => fail(new Error('The worker did not exit')), timeoutMs).unref())]);
    assert.deepEqual(result, { code: 0, signal: null, stderr: '' });
    assert.deepEqual((await readdir(helper)).sort(), ['engine.mjs', 'engine.node']);
    assert.deepEqual(await readdir(home), []);
    return result;
  }
  async function swapIn(path: string, incoming: string) {
    await rename(path, path + '.old');
    await rename(incoming, path);
  }
  async function stranger(name = 'incoming') {
    const path = join(scratch, name);
    const head = await repository(path, { tag: foreign.tag, branch: foreign.branch, extra: foreign.only });
    return { path, head, leak: new RegExp([foreign.tag, foreign.branch, foreign.only, head].join('|')) };
  }
  return { scratch, home, git, repository, worker, swapIn, stranger, settle };
}

const names = (value: Reply) => value.nodes.map(node => node.name);

function refused(value: Reply, leak: RegExp, label: string, allowed = [unavailable]) {
  assert.doesNotMatch(JSON.stringify(value), leak, label + ' leaked the foreign repository');
  assert.ok(allowed.some(state => state.state === value?.state), label + ' was not refused: ' + JSON.stringify(value).slice(0, 200));
  assert.equal(value.nodes, undefined, label);
  assert.equal(value.symbols, undefined, label);
  assert.equal(value.entries, undefined, label);
}
const impactRefusal = [unavailable, { state: 'changed' }];

test('stdio retains the module graph through an equal-length edit that removes the sole call', async t => {
  const { scratch, git, repository, worker } = await fixture(t);
  const checkout = join(scratch, 'checkout');
  const head = await repository(checkout, { tag: 'first' });
  const path = 'src/use.ts';
  const source = 'import { first } from "./a";\nexport function invoke() { first(); }\n';
  const edit = source.replace('first();', '    42 ;');
  assert.equal(Buffer.byteLength(edit), Buffer.byteLength(source));
  await writeFile(join(checkout, path), source);
  const child = worker(checkout);
  const symbol = { name: 'first', filePath: 'src/a.ts' };
  const read = (projectCode: object) => child.ask({ projectCode });
  const before = await read({ operation: 'references', symbol });
  assert.deepEqual(before.edges.map(edge => edge.kind), ['calls', 'imports', 'contains']);
  await writeFile(join(checkout, path), edit);
  const stale = await read({ operation: 'freshness' });
  assert.equal(stale.index.state, 'stale');
  assert.deepEqual(stale.index.changedPaths, [path]);
  const after = await read({ operation: 'references', symbol });
  assert.equal(after.index.headCommit, head);
  assert.equal(git(checkout, 'rev-parse', 'HEAD'), head);
  assert.equal(after.index.generation, before.index.generation + 1);
  assert.deepEqual(after.edges.map(edge => edge.kind), ['imports', 'contains']);
  assert.deepEqual((await read({ operation: 'callers', symbol })).edges, []);
  const dependencies = await read({ operation: 'dependencies', filePath: symbol.filePath, direction: 'imported-by' });
  // The importer's declarations come first, then the file that still imports it, the queried file and the statement.
  assert.deepEqual(names(dependencies), ['invoke', 'use.ts', 'a.ts', './a']);
  await child.close();
});

for (const replaced of ['directory', '.git']) {
  test(`an explicit repository selection reads a replaced ${replaced} on its first request`, async t => {
    const { scratch, worker, repository } = await fixture(t);
    const workspace = join(scratch, 'workspace');
    const root = join(workspace, 'alpha');
    const peer = join(workspace, 'beta');
    const first = await repository(root, { tag: 'original' });
    await repository(peer, { tag: 'sibling' });
    const child = worker(workspace);
    const ask = (input: object) => child.ask(input, null, root);
    const freshness = { projectCode: { operation: 'freshness' } };
    const path = 'src/a.ts';
    async function inspect(head: string, name: string, paths: string[]) {
      const map = await ask(survey);
      assert.equal(map.head, head, JSON.stringify(map));
      assert.deepEqual(map.entries.map(row => row.path), paths);
      assert.equal((await ask(freshness)).index.state, 'unindexed');
      const address = { environmentId: survey.survey.environmentId, checkoutId: map.checkoutId, head };
      const digest = createHash('sha256').update(`export function ${name}() { return 1; }\n`).digest('hex');
      const page = await ask({ worldPlaces: { ...address, path, digest } });
      assert.equal(page.state, 'page');
      const graph = await ask({ worldGraph: { ...address, paths } });
      assert.equal(graph.state, 'partial');
      assert.deepEqual([...new Set(graph.nodes.map(node => node.path))].sort(), paths);
      assert.deepEqual(names(await ask(symbols)), [name]);
    }
    await inspect(first, 'original', [path]);
    const sibling = await child.ask(symbols, null, peer);
    assert.deepEqual(names(sibling), ['sibling']);

    await rename(replaced === '.git' ? join(root, '.git') : root, join(scratch, 'removed'));
    const next = await repository(root, { tag: 'replacement', extra: 'src/new.ts' });
    await inspect(next, 'replacement', [path, 'src/new.ts']);
    assert.deepEqual((await child.ask(freshness, null, peer)).index, sibling.index);
    assert.deepEqual(await child.ask({ ...symbols, repositoryRoot: root }),
      { state: 'unavailable', cause: 'invalid-input', retryable: false });
    await child.close();
  });
}

test('a different repository moved into the registered directory is refused for every query kind',
  { timeout: 90_000 }, async t => {
    const { scratch, repository, worker, swapIn, stranger } = await fixture(t);
    const registered = join(scratch, 'registered');
    await repository(registered, { tag: 'first' });
    const topLevel = (await readdir(registered)).sort();
    const first = worker(registered);

    const before = await first.ask(symbols);
    assert.deepEqual(names(before), ['first']);
    assert.equal(before.checkoutPath, registered);
    assert.deepEqual((await first.ask(impact)).symbols.map(row => row.name), ['first']);
    assert.ok((await first.ask(survey)).entries.some(entry => entry.path === 'src/a.ts'));

    const other = await stranger();
    await swapIn(registered, other.path);

    const control = worker(registered);
    const readable = await control.ask(symbols);
    assert.deepEqual(names(readable), [foreign.tag]);
    assert.match(JSON.stringify(await control.ask(survey)), other.leak);
    await control.close();

    for (const attempt of ['first', 'repeat']) {
      refused(await first.ask(symbols), other.leak, 'symbols ' + attempt);
      refused(await first.ask({ projectCode: { operation: 'freshness' } }), other.leak, 'freshness ' + attempt);
      refused(await first.ask(impact), other.leak, 'impact ' + attempt, impactRefusal);
      refused(await first.ask(survey), other.leak, 'survey ' + attempt);
    }
    assert.equal((await first.ask(survey, null, registered)).head, other.head);
    refused(await first.ask(survey), other.leak, 'unselected after explicit selection');
    await first.close();
    assert.deepEqual((await readdir(join(registered + '.old'))).sort(), topLevel, 'the parked checkout is untouched');
  });

test('a symlinked registered path cannot be retargeted or hollowed out into another repository',
  { timeout: 90_000 }, async t => {
    const { scratch, repository, worker, swapIn, stranger } = await fixture(t);

    await repository(join(scratch, 'actual-1'), { tag: 'first' });
    const retargeted = join(scratch, 'registered-1');
    await symlink(join(scratch, 'actual-1'), retargeted, 'dir');
    const one = worker(retargeted);
    const before = await one.ask(symbols);
    assert.deepEqual(names(before), ['first']);
    assert.equal(before.checkoutPath, retargeted, 'responses stay keyed by the registered path');
    const second = await stranger('incoming-1');
    await rm(retargeted);
    await symlink(second.path, retargeted, 'dir');
    refused(await one.ask(symbols), second.leak, 'retargeted symbols');
    refused(await one.ask(survey), second.leak, 'retargeted survey');
    await one.close();

    await repository(join(scratch, 'actual-2'), { tag: 'first' });
    const hollowed = join(scratch, 'registered-2');
    await symlink(join(scratch, 'actual-2'), hollowed, 'dir');
    const two = worker(hollowed);
    assert.deepEqual(names(await two.ask(symbols)), ['first']);
    const third = await stranger('incoming-2');
    await swapIn(join(scratch, 'actual-2'), third.path);
    refused(await two.ask(symbols), third.leak, 'hollowed symbols');
    refused(await two.ask(impact), third.leak, 'hollowed impact', impactRefusal);
    refused(await two.ask(survey), third.leak, 'hollowed survey');
    await two.close();
  });

test('a linked worktree, direct or through a symlink, answers for its own checkout and is refused once swapped',
  { timeout: 120_000 }, async t => {
    const { scratch, git, repository, worker, swapIn, stranger } = await fixture(t);
    const registered = join(scratch, 'registered');
    await repository(registered, { tag: 'first' });
    const linked = join(scratch, 'linked');
    git(registered, 'worktree', 'add', '-q', '-b', 'topic', linked);
    await writeFile(join(linked, 'src/a.ts'), 'export function linkedOnly() { return 2; }\n');
    const alias = join(scratch, 'linked-alias');
    await symlink(linked, alias, 'dir');
    const bound = worker(registered);

    assert.deepEqual(names(await bound.ask(symbols)), ['first']);
    const direct = await bound.ask(symbols, linked);
    assert.deepEqual(names(direct), ['linkedOnly']);
    assert.equal(direct.checkoutPath, linked);
    const through = await bound.ask(symbols, alias);
    assert.deepEqual(names(through), ['linkedOnly']);
    assert.equal(through.checkoutPath, alias, 'a symlinked worktree retains its public path');
    assert.deepEqual(names(await bound.ask(symbols)), ['first']);

    const incoming = await stranger('incoming-worktree');
    await swapIn(linked, incoming.path);
    for (const path of [linked, alias]) {
      refused(await bound.ask(symbols, path), incoming.leak, 'swapped worktree ' + path);
      refused(await bound.ask(survey, path), incoming.leak, 'swapped worktree survey ' + path);
    }
    assert.deepEqual(names(await bound.ask(symbols)), ['first'], 'the registered checkout still answers');
    await bound.close();

    const cold = worker(registered);
    const unrelated = await stranger('unrelated');
    refused(await cold.ask(symbols, unrelated.path), unrelated.leak, 'unrelated checkout');
    refused(await cold.ask(survey, unrelated.path), unrelated.leak, 'unrelated checkout survey');
    await cold.close();
  });

test('swapping the registered directory refuses its linked worktree queries as well',
  { timeout: 90_000 }, async t => {
    const { scratch, git, repository, worker, swapIn, stranger } = await fixture(t);
    const registered = join(scratch, 'registered');
    await repository(registered, { tag: 'first' });
    const linked = join(scratch, 'linked');
    git(registered, 'worktree', 'add', '-q', '-b', 'topic', linked);
    await writeFile(join(linked, 'src/a.ts'), 'export function linkedOnly() { return 2; }\n');
    const bound = worker(registered);
    assert.deepEqual(names(await bound.ask(symbols, linked)), ['linkedOnly']);
    assert.deepEqual(names(await bound.ask(symbols)), ['first']);

    const incoming = await stranger();
    await swapIn(registered, incoming.path);
    refused(await bound.ask(symbols), incoming.leak, 'swapped registered symbols');
    refused(await bound.ask(symbols, linked), incoming.leak, 'worktree of the swapped project');
    refused(await bound.ask(survey), incoming.leak, 'swapped registered survey');
    refused(await bound.ask(survey, linked), incoming.leak, 'worktree survey of the swapped project');
    await bound.close();
  });

test('a repository moved in before the first query is not adopted as the registered project',
  { timeout: 60_000 }, async t => {
    const { scratch, repository, worker, swapIn, stranger } = await fixture(t);
    const registered = join(scratch, 'registered');
    await repository(registered, { tag: 'first' });
    const bound = worker(registered);
    // An invalid-path reply confirms startup without querying the checkout.
    // The checkout binding resolves asynchronously.
    assert.deepEqual(await bound.ask({ path: '../escape' }), { state: 'invalid-path' });
    await new Promise(done => setTimeout(done, 1000));
    const incoming = await stranger();
    await swapIn(registered, incoming.path);
    refused(await bound.ask(symbols), incoming.leak, 'first symbols');
    refused(await bound.ask(survey), incoming.leak, 'first survey');
    await bound.close();
  });

test('moving the original repository back restores service without borrowing the foreign generation',
  { timeout: 90_000 }, async t => {
    const { scratch, repository, worker, swapIn, stranger } = await fixture(t);
    const registered = join(scratch, 'registered');
    await repository(registered, { tag: 'first' });
    const bound = worker(registered);
    assert.deepEqual(names(await bound.ask(symbols)), ['first']);
    const incoming = await stranger();
    await swapIn(registered, incoming.path);
    refused(await bound.ask(symbols), incoming.leak, 'swapped symbols');
    await rename(registered, join(scratch, 'foreign'));
    await rename(registered + '.old', registered);
    const restored = await bound.ask(symbols);
    assert.doesNotMatch(JSON.stringify(restored), incoming.leak, 'restored symbols leaked the foreign repository');
    assert.deepEqual(names(restored), ['first']);
    assert.equal(restored.checkoutPath, registered);
    assert.ok((await bound.ask(survey)).entries.some(entry => entry.path === 'src/a.ts'));
    await bound.close();
  });

test('a worker closes cleanly when the host ends its input or signals it, and leaves no addon behind',
  { timeout: 60_000 }, async t => {
    const { scratch, repository, worker, settle } = await fixture(t);
    const registered = join(scratch, 'registered');
    await repository(registered, { tag: 'first' });
    const topLevel = (await readdir(registered)).sort();
    const ended = worker(registered);
    assert.deepEqual(names(await ended.ask(symbols)), ['first']);
    assert.ok((await ended.ask(survey)).entries.some(entry => entry.path === 'src/a.ts'));
    await ended.close();
    const signalled = worker(registered);
    assert.deepEqual(names(await signalled.ask(symbols)), ['first']);
    signalled.child.kill('SIGTERM');
    await settle(signalled);
    assert.deepEqual((await readdir(registered)).sort(), topLevel, 'reading never writes into the checkout');
  });
