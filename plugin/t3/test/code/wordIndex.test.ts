import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, realpath, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, rs, type TestContext } from '@rstest/core';
import { setTimeout as wait } from 'node:timers/promises';
import * as Effect from 'effect/Effect';
import { captureWalk, nameScorer, sample, source } from '../../src/core/workerSources.mjs';
import { openWords, wordIndex } from '../../src/core/wordIndex.mjs';
import type { NativeEngine } from '../nativeFixture.ts';
import { nativeAddon } from '../engineResources.mjs';

type WordView = {
  changed: number;
  split: number;
  bytes: number;
  holders(names: string[]): { files: Uint32Array; evidence: Uint8Array }[];
  leftOut(): Uint32Array;
  data(): Uint32Array;
  links(): Uint32Array;
  sizes(): Uint32Array;
};
type NativeSymbol = { id: string; test?: boolean };
type NativeRows = { symbols: NativeSymbol[]; files: { path: string }[] };
type Sample = Parameters<NativeEngine['index']>[0];
const api: {
  WordIndex: new () => {
    refresh(root: string, paths: string[], ticket: number, documents?: { path: string; text: string }[]): Promise<WordView>;
    cancel(ticket: number): void;
  };
  CodeEngine: new (project: string, worktree: string) => Pick<NativeEngine, 'index' | 'close'> & {
    declarationNames(files: Sample): Promise<{ path: string; names: string[] }[]>;
    facts(resolveImports: boolean): Promise<NativeRows>;
    outline(files: Sample): Promise<NativeRows>;
  };
} = createRequire(import.meta.url)(nativeAddon);

async function folder(t: TestContext, files: Record<string, string>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'td-words-')));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  await Promise.all(Object.entries(files).map(([path, text]) => writeFile(join(root, path), text)));
  return root;
}
const many = (count: number, text: (index: number) => string) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`f${i}.ts`, text(i)]));
const holding = (view: WordView, paths: string[], name: string) => {
  const [holder] = view.holders([name]);
  assert.ok(holder);
  return Array.from(holder.files, at => paths[at]).sort();
};

test('a walk leaves over-budget sources out of the query memo and can admit them later', async t => {
  const files: Record<string, string> = { 'go.mod': 'module demo\n', 'defs.go': 'package demo\nfunc Target() {}\n' };
  for (let i = 0; i < sample.walk.files; i++) files[`use${i}.go`] = 'package demo\nfunc use() { Target() }\n';
  files['a.go'] = files['use0.go'] + '// ' + 'x'.repeat(1024);
  const root = await folder(t, files);
  execFileSync('git', ['init', '-q', '--template=', root], {
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
  const memo = new Map();
  const walk = (bytes: number) => Effect.runPromise(captureWalk(root, {
    starts: ['defs.go'], rounds: [[{ path: 'defs.go', name: 'Target' }]], bytes,
  }, { api, memo }) as Effect.Effect<Effect.Success<ReturnType<typeof captureWalk>>, unknown>);
  const small = await walk(100);
  assert.ok(small);
  assert.deepEqual(small.files.map((file: { path: string }) => file.path), ['defs.go', 'go.mod', 'use0.go']);
  assert.equal(memo.has('a.go'), false);
  assert.equal(small.failed, 0);
  const full = await walk(Infinity);
  assert.ok(full);
  assert.equal(full.files.length, sample.walk.files);
  assert.ok(memo.has('a.go'));
  assert.equal(Object.keys(files).filter(path => memo.has(path)).length, sample.walk.files);
  assert.deepEqual(full.relevant.rounds, [{ matched: sample.walk.files + 1, omitted: 3 }]);
});

test('a refresh reads new, changed and just written files and nothing else', async t => {
  const files = many(100, i => `export const word${i} = 1;\n`), paths = Object.keys(files);
  const root = await folder(t, files), index = new api.WordIndex();
  const early = await index.refresh(root, paths, 1);
  // A second change within one clock tick would leave no trace, so new files are read again.
  assert.deepEqual([early.changed, (await index.refresh(root, paths, 2)).changed], [100, 100]);
  await wait(2100);
  assert.deepEqual([(await index.refresh(root, paths, 3)).changed, (await index.refresh(root, paths, 4)).changed], [100, 0]);

  // Neither the size nor the time that a file reports gives this edit away.
  const { atime, mtime } = await stat(join(root, 'f7.ts'));
  await writeFile(join(root, 'f7.ts'), 'export const thing = 1;\n');
  await utimes(join(root, 'f7.ts'), atime, mtime);
  const edited = await index.refresh(root, paths, 5);
  assert.deepEqual([edited.changed, holding(edited, paths, 'thing'), holding(edited, paths, 'word7')], [1, ['f7.ts'], []]);
  // A view stays as it was, whatever a later refresh reads.
  assert.deepEqual(holding(early, paths, 'word7'), ['f7.ts']);

  // An editor's text counts instead of the file, for this one question.
  const typed = await index.refresh(root, [...paths, 'new.ts'], 6, [{ path: 'f1.ts', text: 'typed' }, { path: 'new.ts', text: 'typed' }]);
  assert.deepEqual([holding(typed, [...paths, 'new.ts'], 'typed'), holding(typed, paths, 'word1')], [['f1.ts', 'new.ts'], []]);
  const saved = await index.refresh(root, paths, 7);
  assert.deepEqual([holding(saved, paths, 'typed'), holding(saved, paths, 'word1')], [[], ['f1.ts']]);

  await rm(join(root, 'f2.ts'));
  assert.deepEqual(holding(await index.refresh(root, paths, 8), paths, 'word2'), []);
});

test('a checkout switch and a second worktree each get their own answer from shared words', async t => {
  const root = await folder(t, many(400, i => `export function first${i}(own${i}) { return shared + own${i}; }\n`));
  const env = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: root, env });
  git('init', '-q', '-b', 'one');
  git('add', '.');
  git('commit', '-qm', 'one');
  git('checkout', '-qb', 'two');
  await writeFile(join(root, 'f0.ts'), 'export function second() {}\n');
  git('commit', '-qam', 'two');
  const other = join(root, 'other');
  git('worktree', 'add', '-q', other, 'one');
  const paths = (await readdir(other)).filter(source), index = new api.WordIndex();
  const here = await index.refresh(root, paths, 1), there = await index.refresh(other, paths, 2);
  assert.deepEqual([holding(here, paths, 'second'), holding(there, paths, 'second')], [['f0.ts'], []]);
  assert.deepEqual([holding(here, paths, 'first0'), holding(there, paths, 'first0')], [[], ['f0.ts']]);
  // The second worktree adds rows, but not its words again.
  assert.ok(there.bytes - here.bytes < here.bytes * 0.6, `${here.bytes} then ${there.bytes}`);
  git('worktree', 'remove', '--force', other);
  git('checkout', '-q', 'one');
  assert.deepEqual(holding(await index.refresh(root, paths, 3), paths, 'first0'), ['f0.ts']);
});

test('a new worktree takes over the words of files with the same path and bytes, and of no others', async t => {
  const plain = many(60, i => `export function first${i}() {}\n`);
  const root = await folder(t, { ...plain, 'same.ts': 'export const here = 1;\n', 'bytes.ts': 'const \0 = 1;\n', 'made.ts': '// @generated\n', 'turned.rot': 'uryyb\n', 'moved.go': 'const name = `a ${inner}`\n' });
  const env = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd, env });
  git(root, 'init', '-q');
  await writeFile(join(root, '.gitattributes'), '*.rot filter=rot\n');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'one');
  const other = join(root, 'other');
  // Git calls both copies of this blob unchanged, but a filter wrote other bytes here.
  git(root, '-c', 'filter.rot.smudge=tr a-z n-za-m', 'worktree', 'add', '-q', other);
  git(other, 'mv', 'moved.go', 'moved.ts');
  const { atime, mtime } = await stat(join(other, 'same.ts'));
  await writeFile(join(other, 'same.ts'), 'export const that = 1;\n');
  await utimes(join(other, 'same.ts'), atime, mtime);

  const paths = (await readdir(other)).filter(path => path !== '.git'), index = new api.WordIndex();
  // What an editor holds is no file, so no other checkout may take it over.
  await index.refresh(root, paths, 1, [{ path: 'f1.ts', text: 'typed' }]);
  const here = await index.refresh(root, paths, 2), there = await index.refresh(other, paths, 3), fresh = await new api.WordIndex().refresh(other, paths, 1);
  // Of the files read again, only the one that an editor held is split again. Then the renamed, edited and filtered ones.
  assert.deepEqual([here.split, there.changed, there.split], [1, paths.length, 3]);
  const names = ['first1', 'typed', 'here', 'that', 'hello', 'uryyb', 'inner', 'generated header'];
  for (const name of names) assert.deepEqual(holding(there, paths, name), holding(fresh, paths, name), name);
  assert.deepEqual([holding(there, paths, 'that'), holding(there, paths, 'hello'), holding(here, paths, 'uryyb')], [['same.ts'], ['turned.rot'], ['turned.rot']]);
  assert.deepEqual([there.data(), there.links(), there.sizes()], [fresh.data(), fresh.links(), fresh.sizes()]);
});

test('huge files are left out and counted, and files without text hold no words', async t => {
  const root = await folder(t, { 'huge.js': `var needle;${' '.repeat(1024 * 1024)}`,
    'minified.js': `var needle${Array.from({ length: 60_000 }, (_, i) => `,a${i}=1`).join('')};`,
    'binary.c': 'needle\0needle', 'plain.ts': 'needle' });
  await symlink('plain.ts', join(root, 'link.ts'));
  const paths = ['huge.js', 'minified.js', 'binary.c', 'plain.ts', 'link.ts', 'missing.ts'];
  const view = await new api.WordIndex().refresh(root, paths, 1);
  assert.deepEqual([holding(view, paths, 'needle'), view.leftOut().length], [['minified.js', 'plain.ts'], 1]);
});

test('a stopped refresh keeps what it read, and an idle index gives its memory back', async t => {
  const files = many(3000, i => `export const word${i} = ${'other + '.repeat(200)}1;\n`), paths = Object.keys(files);
  const root = await folder(t, files), index = new api.WordIndex();
  await wait(2100);
  const stopped = index.refresh(root, paths, 1).then(() => false, () => true);
  await wait(2);
  index.cancel(1);
  const was = await stopped, next = await index.refresh(root, paths, 2);
  assert.equal(holding(next, paths, 'word2999').length, 1);
  if (was) assert.ok(next.changed > 0 && next.changed <= 3000);

  rs.useFakeTimers({ toFake: ['setTimeout'] });
  t.onTestFinished(() => { rs.useRealTimers(); });
  const shared = wordIndex(api);
  assert.equal(wordIndex(api), shared);
  const changed = async () => (await shared.refresh(root, paths, 3)).changed;
  assert.deepEqual([await changed(), await changed()], [3000, 0]);
  rs.advanceTimersByTime(15 * 60 * 1000);
  assert.equal(await changed(), 3000);
  shared.clear();
});

test('the index scores a word as the search scores a declaration', async t => {
  const words = ['state', 'State', 'stateFull', 'my_state', 'getUserName', 'user_name', 'userName', 'name', 'userNameOf', 'username', 'usr', 'is', 'isname'];
  const root = await folder(t, many(words.length, i => `const ${words[i]} = 1;\n`));
  const paths = words.map((_, i) => `f${i}.ts`);
  for (const terms of [['state'], ['user', 'name'], ['name', 'user'], ['is', 'isname'], ['nothing']]) {
    const view = await Effect.runPromise(openWords(api, root, paths, undefined, undefined));
    const ranked = view.rank(terms), score = nameScorer(terms);
    assert.deepEqual(words.map((_, i) => ranked.get(`f${i}.ts`)?.score ?? 0),
      words.map(word => score(word.toLowerCase(), word.toLowerCase()).score), terms.join(' '));
  }
});

// The parser is the judge. A declaration that the index takes for a use is parsed late or not at all.
test('the index marks what the parser lists in this plugin and in the engine', async t => {
  const root = join(import.meta.dirname, '../../../..'), engine = new api.CodeEngine('words', 'words');
  t.onTestFinished(() => engine.close());
  const listed = execFileSync('git', ['ls-files', '-z', 'plugin/t3/src', 'plugin/t3/test', 'crates/tracedecay-engine-node', 'crates/tracedecay-code-extraction'],
    { cwd: root, maxBuffer: 1 << 26 }).toString().split('\0').filter(source);
  const paths = [];
  let names = 0, missed = 0, marked = 0, real = 0;
  const view = await new api.WordIndex().refresh(root, listed, 1);
  for (let from = 0; from < listed.length; from += 200) {
    const files = [];
    for (const path of listed.slice(from, from + 200)) files.push({ path, source: await readFile(join(root, path), 'utf8').catch(() => '') });
    paths.push(...await engine.declarationNames(files));
  }
  const found = new Map(paths.map(row => [row.path, new Set(row.names)]));
  const all = [...new Set(paths.flatMap(row => row.names))].filter(name => /^[A-Za-z_]\w*$/.test(name));
  view.holders(all).forEach(({ files, evidence }, i) => files.forEach((at, k) => {
    const path = listed[at], name = all[i], mark = evidence[k];
    assert.ok(path !== undefined && name !== undefined && mark !== undefined);
    const listedThere = found.get(path)?.has(name);
    if (listedThere) { names++; missed += Number(!mark); }
    if (mark > 1) { marked++; real += Number(listedThere ?? false); }
  }));
  assert.ok(names > 3000 && missed / names < 0.02, `${missed} of ${names} declarations are not marked`);
  assert.ok(real / marked > 0.6, `${real} of ${marked} marks are declarations`);
});

test('an outline lists the declarations of a graph with the same identities', async t => {
  const engine = new api.CodeEngine('outline', 'outline');
  t.onTestFinished(() => engine.close());
  const files = [];
  for (const path of ['src/core/searchHints.mjs', 'src/core/deadline.ts', 'src/core/wordIndex.mjs', 'test/code/wordIndex.test.ts'])
    files.push({ path, source: await readFile(join(import.meta.dirname, '../..', path), 'utf8').catch(() => 'export const gone = 1;\n') });
  files.push({ path: 'a.rs', source: '#[test]\nfn checks() {}\npub struct S { field: u8 }\nimpl S { fn own(&self) {} }\n' });
  const outline = await engine.outline(files);
  await engine.index(files);
  const facts = await engine.facts(false);
  // Only a graph knows which declarations tests reach, so the outline's mark may differ.
  const rows = (list: NativeSymbol[]) => list.map(({ test: _, ...row }) => row).sort((a, b) => (a.id < b.id ? -1 : 1));
  assert.ok(outline.symbols.length > 10);
  assert.deepEqual(rows(outline.symbols), rows(facts.symbols));
  assert.deepEqual(outline.files.map(file => file.path).sort(), facts.files.map(file => file.path).sort());
});
