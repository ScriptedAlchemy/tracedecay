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
import { createReader } from '../../engine.mjs';
import { listNames } from '../../src/core/checkoutListing.mjs';
import { nativeAddon } from '../engineResources.mjs';
import type { ProjectCodeAnswer } from '../nativeFixture.ts';

const env = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', ...args],
  { cwd, encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'ignore'] });
// Folder times prove nothing about a change in the last 100 ms.
const settle = () => sleep(150);
const reuses = ['darwin', 'linux'].includes(process.platform);

/** Counts the times that Git looks through a whole checkout. */
const walks = new Map<string, number>();
const { execFile } = childProcess;
childProcess.execFile = new Proxy(execFile, {
  apply(target, self, call) {
    const [, args, options]: [unknown, string[], { cwd: string }] = call as [unknown, string[], { cwd: string }];
    if (args.includes('--others') && !args.includes('--literal-pathspecs')) walks.set(options.cwd, (walks.get(options.cwd) ?? 0) + 1);
    return Reflect.apply(target, self, call);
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
const listed = (root: string) => Effect.runPromise(listNames(root)).then(({ cached, others }) => ({ cached: [...new Set(cached)].sort(), others: [...others].sort() }));
const truth = (root: string) => {
  const read = (...which: string[]) => [...new Set(git(root, 'ls-files', '-z', ...which).split('\0').filter(Boolean))].sort();
  return { cached: read('--cached'), others: read('--others', '--exclude-standard') };
};

test('random changes never leave an old listing', async t => {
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
    assert.deepEqual(await listed(root), truth(root));
    const before = walks.get(root);
    replace(root, 'a/one.ts', 'updated');
    assert.deepEqual(await listed(root), truth(root));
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
      assert.deepEqual(await listed(root), truth(root), `seed ${seed}: ${history.join(', ')}`);
    }
    assert.ok(applied > refused * 5, 'most changes must apply');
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
    const answer: ProjectCodeAnswer = await reader.query(at, { projectCode: { operation: 'search', text: name, limit: 10 } });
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

test('a folder page shows what Git lists now, and an unchanged checkout is not listed again', async t => {
  const root = await checkout(t, { '.gitignore': '*.log\n', 'lib/one.ts': '1', 'lib/two.ts': '2', 'far/three.ts': '3', 'top.ts': '4' });
  const elsewhere = join(dirname(root), 'rules');
  writeFileSync(elsewhere, 'fresh.ts\n');
  const reader = createReader({ projectId: 'pages', workspaceRoot: root }, nativeAddon);
  t.onTestFinished(() => reader.close());
  type Page = { count: number; entries: { path: string }[] };
  const page = async (directory: string, search = ''): Promise<Page> => {
    const answer = await reader.query(null, { survey: { environmentId: 'pages', directory, offset: 0, branches: false,
      ...(search && { search }), standalone: { continuation: null } } }) as Page;
    assert.ok(answer.entries, JSON.stringify(answer));
    return answer;
  };
  /** The files that Git names, without those that are gone. A name that ends with a separator is another repository. */
  const files = () => {
    const { cached, others } = truth(root), gone = new Set(git(root, 'ls-files', '-z', '--deleted').split('\0'));
    return [...new Set([...cached, ...others])].filter(path => !gone.has(path));
  };
  const agree = async (label: string) => {
    const now = files(), own = now.filter(path => !path.endsWith('/'));
    const top = [...new Set(now.map(path => path.split('/')[0]!))].sort();
    const whole = await page('');
    assert.deepEqual(whole.entries.map(entry => entry.path).sort(), top, label);
    assert.equal(whole.count, own.length, label);
    assert.deepEqual((await page('', '.ts')).entries.map(entry => entry.path).sort(), own.filter(path => path.includes('.ts')).sort(), label);
  };
  const steps: [label: string, change: () => unknown][] = [
    ['an edited file', () => writeFileSync(join(root, 'top.ts'), 'edited')],
    ['a new file', () => put(root, 'new/fresh.ts', '')],
    ['another in the same second', () => put(root, 'new/later.ts', '')],
    ['a rule in .gitignore', () => appendFileSync(join(root, '.gitignore'), 'later.ts\n')],
    ['a rule in info/exclude', () => put(root, '.git/info/exclude', 'fresh.ts\n')],
    ['that rule removed', () => put(root, '.git/info/exclude', '')],
    ['rules in a file of the user', () => git(root, 'config', 'core.excludesFile', elsewhere)],
    ['a change to that file', () => writeFileSync(elsewhere, '')],
    ['no such file any more', () => git(root, 'config', '--unset', 'core.excludesFile')],
    ['a name that changes only its case', () => renameSync(join(root, 'lib/one.ts'), join(root, 'lib/ONE.ts'))],
    ['a sparse checkout', () => git(root, 'sparse-checkout', 'set', 'lib')],
    ['a file where the sparse checkout has none', () => put(root, 'far/extra.ts', '')],
    ['the whole checkout again', () => git(root, 'sparse-checkout', 'disable')],
    ['a commit', () => { git(root, 'add', 'new', 'far'); git(root, 'commit', '-qm', 'more'); }],
    // From here on nothing can be reused, so these stay last.
    ['a folder where a file stood', () => { rmSync(join(root, 'top.ts')); put(root, 'top.ts/inner.ts', ''); }],
    ['the file again', () => { rmSync(join(root, 'top.ts'), { recursive: true }); put(root, 'top.ts', ''); }],
    ['another repository inside', () => git(root, 'init', '-q', '--template=', 'nested')],
  ];
  await agree('at first');
  await settle();
  await page('');
  const before = walks.get(root);
  replace(root, 'top.ts', 'saved');
  await agree('a saved file');
  if (reuses) assert.equal(walks.get(root), before, 'pages of an unchanged listing must not look through the checkout');
  for (const [label, change] of steps) {
    change();
    // Half of what goes wrong is asked right after the change, the other half once the times have settled.
    await agree(label);
    await settle();
    await agree(label + ', settled');
  }
}, 120_000);
