import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, test, type TestContext } from '@rstest/core';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { createReader } from '../../engine.ts';
import { ProjectCodeQueryResult } from '../../src/core/projectCode.ts';
import { listNames } from '../../src/core/checkoutListing.ts';
import { HostFiles } from '../../src/core/hostFiles.ts';
import { nativeAddon } from '../engineResources.mjs';

const env = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', ...args],
  { cwd, encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'ignore'] });
// Folder times prove nothing about a change in the last 100 ms.
const settle = () => sleep(150);
const reuses = ['darwin', 'linux'].includes(process.platform);

/** Counts the times that Git looks through a whole checkout. */
const walks = new Map<string, number>();
const afterListing = new Map<string, { command: string; before?: () => void; run: () => void }>();
const { execFile } = childProcess;
childProcess.execFile = new Proxy(execFile, {
  apply(target, self, call) {
    const [, args, options]: [unknown, string[], { cwd: string }] = call as [unknown, string[], { cwd: string }];
    if (args.includes('--others') && !args.includes('--literal-pathspecs')) walks.set(options.cwd, (walks.get(options.cwd) ?? 0) + 1);

    const after = afterListing.get(options.cwd);
    const intercept = after && args.includes(after.command);
    if (intercept) after.before?.();
    const child = Reflect.apply(target, self, call);
    if (intercept) {
      afterListing.delete(options.cwd);
      child.prependOnceListener('close', after.run);
    }
    return child;
  },
});
syncBuiltinESMExports();
afterAll(() => {
  childProcess.execFile = execFile;
  syncBuiltinESMExports();
});

async function checkout(t: TestContext, files: Record<string, string>) {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'td-listing-')));
  t.onTestFinished(() => rm(scratch, { recursive: true, force: true }));
  const root = join(scratch, 'main');
  mkdirSync(root);
  git(root, 'init', '-q', '-b', 'main', '--template=');
  for (const [path, text] of Object.entries(files)) put(root, path, text);
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'start');
  return root;
}
function put(root: string, path: string, text: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}
/** Saves the way editors do: a new file takes the place of the old one. */
function replace(root: string, path: string, text: string) {
  put(root, path + '.tmp', text);
  renameSync(join(root, path + '.tmp'), join(root, path));
}
/** T3's watcher misses changes, so a listing in T3 must not need its index. */
const silentHost = (root: string) => ({ root, read: () => Effect.die('The listing asked T3') });
const listed = (root: string, hosted = false) => Effect.runPromise(
  Effect.provideService(listNames(root), HostFiles, hosted ? silentHost(root) : undefined)).then(({ cached, others }) => ({ cached: [...new Set(cached)].sort(), others: [...others].sort() }));
const truth = (root: string) => {
  const read = (...which: string[]) => [...new Set(git(root, 'ls-files', '-z', ...which).split('\0').filter(Boolean))].sort();
  return { cached: read('--cached'), others: read('--others', '--exclude-standard') };
};

for (const hosted of [false, true]) {
  const mode = hosted ? 'in T3' : 'standalone';
  test(`an ignored folder replacing an untracked file is dropped from the listing ${mode}`, async t => {
    const root = await checkout(t, { '.gitignore': 'build/\n', 'src/a.ts': '' });
    put(root, 'build', 'script');
    await settle();
    assert.deepEqual((await listed(root, hosted)).others, ['build']);

    rmSync(join(root, 'build'));
    put(root, 'build/output.js', '');
    await settle();
    assert.deepEqual(await listed(root, hosted), truth(root));
  });

  for (const temporary of [false, true]) test(`a ${temporary ? 'temporary' : 'deleted'} exclude file is noticed on the next read ${mode}`, async t => {
    const root = await checkout(t, { 'src/a.ts': '' });
    const exclude = '.git/info/exclude';
    const create = () => put(root, exclude, 'local.ts\n');
    if (temporary) mkdirSync(join(root, '.git/info'), { recursive: true });
    else create();
    put(root, 'src/local.ts', '');
    await settle();
    afterListing.set(root, {
      command: hosted ? 'check-ignore' : '--others',
      ...(temporary && { before: create }),
      run: () => rmSync(join(root, exclude)),
    });
    t.onTestFinished(() => { afterListing.delete(root); });
    assert.deepEqual((await listed(root, hosted)).others, []);
    assert.equal(existsSync(join(root, exclude)), false);
    assert.deepEqual(await listed(root, hosted), truth(root));
  });
}

for (const hosted of [false, true]) test(`random changes never leave an old listing ${hosted ? 'in T3' : 'standalone'}`, async t => {
  const run = async (seed: number, steps = 90) => {
    let state = seed;
    const random = (below: number) => ((state = Number((BigInt(state) * 1103515245n + 12345n) % 2147483648n)) >>> 12) % below;
    const pick = <Row>(rows: readonly Row[]) => rows[random(rows.length)];
    const root = await checkout(t, { '.gitignore': '*.log\nout/\n', 'a/one.ts': '1', 'a/b/two.ts': '2', 'c/three.ts': '3', 'c/.gitignore': 'local/\n' });
    const folders = (at = ''): string[] => [at, ...readdirSync(join(root, at), { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name !== '.git').flatMap(entry => folders(join(at, entry.name)))];
    const files = () => folders().flatMap(at => readdirSync(join(root, at), { withFileTypes: true })
      .filter(entry => !entry.isDirectory() && entry.name !== '.git').map(entry => join(at, entry.name)));
    let made = 0;
    const name = () => pick(['n', 'out', 'local', 'x.log', 'y.ts'])! + (random(2) ? '' : ++made);
    const repositories = () => folders().filter(at => at && existsSync(join(root, at, '.git')));
    const changes = {
      nothing() {},
      add: () => put(root, join(pick(folders())!, name(), 'f.ts'), ''),
      addHere() { const path = join(root, pick(folders())!, 'new' + ++made + pick(['.ts', '.log'])!); writeFileSync(path, ''); },
      // A program that restores folder times cannot hide what it did.
      addAndRestoreTimes() {
        const folder = join(root, pick(folders())!), { atime, mtime } = statSync(folder);
        writeFileSync(join(folder, 'quiet' + ++made + '.ts'), '');
        utimesSync(folder, atime, mtime);
      },
      emptyFolder: () => mkdirSync(join(root, pick(folders())!, 'empty' + ++made)),
      remove() { const path = pick(files()); if (path) rmSync(join(root, path)); },
      removeFolder() { const path = pick(folders()); if (path && random(3) === 0) rmSync(join(root, path), { recursive: true }); },
      save() { const path = pick(files()); if (path) replace(root, path, String(++made)); },
      moveFolder() { const path = pick(folders()); if (path) renameSync(join(root, path), join(root, pick(['moved', 'out', 'c/local'])! + ++made)); },
      ignore: () => appendFileSync(join(root, pick(folders())!, '.gitignore'), pick(['*.ts', 'empty*', '!*.log', '!out/', 'moved*/', 'n*'])! + '\n'),
      ignoreEverywhere: () => put(root, '.git/info/exclude', pick(['', 'new*\n', 'n/\n'])!),
      stage: () => git(root, 'add', '-A'),
      stageIgnored() { const path = pick(files()); if (path && !lstatSync(join(root, path)).isSymbolicLink()) git(root, 'add', '-f', '--', path); },
      unstage: () => git(root, 'rm', '-rq', '--cached', '--ignore-unmatch', '.gitignore', 'a'),
      commit: () => git(root, 'commit', '-qam', 'more', '--allow-empty'),
      branch() { git(root, 'checkout', '-qfB', 'b' + random(3), pick(['HEAD', 'main'])!); },
      link() { const path = join(root, pick(folders())!, 'link' + ++made); symlinkSync(pick(['a', 'missing'])!, path); },
      folderForFile() { const path = pick(files()); if (path) { rmSync(join(root, path)); put(root, join(path, 'inner.ts'), ''); } },
      repository() { if (random(6) === 0) {
        const nested = 'nested' + ++made;
        git(root, 'init', '-q', '--template=', nested);
        if (random(2)) git(join(root, nested), 'commit', '-qm', 'inner', '--allow-empty');
      } },
      noLongerRepository() { for (const at of repositories()) rmSync(join(root, at, '.git'), { recursive: true }); },
      ownRules() {
        put(root, '.git/more', 'new*\n');
        put(root, '.git/included', '[core]\n\texcludesFile = ' + join(root, '.git/more') + '\n');
        git(root, 'config', ...pick([['core.excludesFile', join(root, '.git/more')], ['include.path', join(root, '.git/included')]])!);
      },
    };
    const history: string[] = [], config = readFileSync(join(root, '.git/config'));
    // Random changes can disable reuse for the entire run. Check a cacheable save first.
    await settle();
    assert.deepEqual(await listed(root, hosted), truth(root));
    const before = walks.get(root);
    replace(root, 'a/one.ts', 'updated');
    assert.deepEqual(await listed(root, hosted), truth(root));
    if (reuses) assert.equal(walks.get(root), before, 'saving a tracked file should reuse the listing');
    let applied = 0, refused = 0;
    for (let step = 0; step < steps; step++) {
      const change = step % 3 ? pick(Object.keys(changes) as (keyof typeof changes)[])! : 'nothing';
      history.push(change);
      // No listing is kept beside these, so do not let them last.
      if (step % 15 === 0) {
        writeFileSync(join(root, '.git/config'), config);
        changes.noLongerRepository();
      }
      // Git or the disk can refuse one, such as staging a repository without commits. The listing must hold either way.
      try { changes[change](); applied++; } catch { refused++; }
      // Half of the questions come right after the change.
      if (random(2)) await settle();
      assert.deepEqual(await listed(root, hosted), truth(root), `seed ${seed}: ${history.join(', ')}`);
    }
    assert.ok(applied > refused * 5, 'most changes must apply');
    if (hosted) assert.equal(walks.get(root), undefined, 'Git must not look through a checkout in T3');
  };
  // Two checkouts are retained at a time.
  await Promise.all((process.env.TD_LISTING_SEEDS ?? '5671,20261226').split(',').map(seed => run(Number(seed))));
}, 300_000);

test('a question sees each change to the checkout, and an unchanged one is not listed again', async t => {
  const declare = (name: string) => `export function ${name}() { return 1; }\n`;
  // More files than one sample reads, so a question depends on the listing and the word index.
  const root = await checkout(t, { '.gitignore': 'dist/\n', 'src/home.ts': declare('homeOnly'), 'gone.ts': declare('goneSoon'),
    ...Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`lib/f${i}.ts`, declare('filler' + i)])) });
  put(root, 'dist/built.ts', declare('builtOnly'));
  mkdirSync(join(root, 'waiting'));
  const linked = join(dirname(root), 'linked');
  git(root, 'worktree', 'add', '-q', '-b', 'side', linked);
  put(linked, 'src/side.ts', declare('sideOnly'));
  const reader = createReader({ projectId: 'listing', workspaceRoot: root }, nativeAddon);
  t.onTestFinished(() => reader.close());
  const holders = async (name: string, at?: string) => {
    const answer = Schema.decodeUnknownSync(ProjectCodeQueryResult)(
      await reader.query(at ?? null, { projectCode: { operation: 'search', text: name, limit: 10 } }));
    assert.notEqual(answer.coverage.state, 'unavailable', name);
    return answer.nodes.filter(node => node.name === name).map(node => node.path);
  };
  const steps: [label: string, name: string, expected: string[], change: () => unknown, keeps?: boolean][] = [
    ['a new file', 'freshOne', ['src/fresh.ts'], () => put(root, 'src/fresh.ts', declare('freshOne'))],
    ['a file in a folder that was empty', 'wokeUp', ['waiting/up.ts'], () => put(root, 'waiting/up.ts', declare('wokeUp'))],
    ['a changed file', 'homeAgain', ['src/home.ts'], () => writeFileSync(join(root, 'src/home.ts'), declare('homeAgain')), true],
    ['a file replaced on save', 'homeThird', ['src/home.ts'], () => replace(root, 'src/home.ts', declare('homeThird')), true],
    ['a deleted tracked file', 'goneSoon', [], () => rmSync(join(root, 'gone.ts')), true],
    ['a deleted untracked file', 'wokeUp', [], () => rmSync(join(root, 'waiting/up.ts'))],
    ['a newly ignored file', 'freshOne', [], () => put(root, 'src/.gitignore', 'fresh.ts\n')],
    ['a file that is no longer ignored', 'freshOne', ['src/fresh.ts'], () => writeFileSync(join(root, 'src/.gitignore'), '')],
    ['a new file in an ignored folder', 'hiddenOne', [], () => put(root, 'dist/more.ts', declare('hiddenOne')), true],
    ['a folder that is no longer ignored', 'builtOnly', ['dist/built.ts'], () => writeFileSync(join(root, '.gitignore'), '')],
    ['a newly ignored folder', 'builtOnly', [], () => writeFileSync(join(root, '.gitignore'), 'dist/\n')],
    ['an ignored file that is staged', 'builtOnly', ['dist/built.ts'], () => git(root, 'add', '-f', 'dist/built.ts')],
    ['the same file unstaged', 'builtOnly', [], () => git(root, 'rm', '-q', '--cached', 'dist/built.ts')],
    ['a rule outside the checkout', 'freshOne', [], () => put(root, '.git/info/exclude', 'fresh.ts\n')],
    ['another branch', 'branchOnly', ['src/branch.ts'], () => {
      git(root, 'checkout', '-qfb', 'other');
      put(root, 'src/branch.ts', declare('branchOnly'));
      git(root, 'add', 'src/branch.ts');
      git(root, 'commit', '-qm', 'branch');
    }],
    ['the first branch again', 'branchOnly', [], () => git(root, 'checkout', '-qf', 'main')],
  ];
  const count = () => walks.get(root) ?? 0;
  for (const [label, name, expected, change, keeps] of steps) {
    // The listing before the change is retained and used.
    await settle();
    await holders('filler1');
    const before = count();
    await holders('filler2');
    if (reuses) assert.equal(count(), before, label + ': an unchanged checkout must not be listed again');
    change();
    assert.deepEqual(await holders(name), expected, label);
    if (reuses && keeps) assert.equal(count(), before, label + ' names the same files');
    await settle();
    assert.deepEqual(await holders(name), expected, label + ', asked again');
  }
  assert.deepEqual(await holders('sideOnly', linked), ['src/side.ts']);
  assert.deepEqual(await holders('sideOnly'), [], 'each worktree has its own listing');
  put(linked, 'src/later.ts', declare('laterOnly'));
  assert.deepEqual(await holders('laterOnly', linked), ['src/later.ts']);
  assert.deepEqual(await holders('laterOnly'), []);
}, 120_000);
