// T3 proves the checkout around every batch of files, so what a question costs is how many batches it reads.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { copyFile, mkdtemp, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as wait } from 'node:timers/promises';
import { test, type TestContext } from '@rstest/core';
import * as Effect from 'effect/Effect';
import { HostSources, hostReader, type SourceQuery, type SourceRow } from '../../src/core/hostFiles.ts';
import { openWords } from '../../src/core/wordIndex.ts';
import { checkoutAddon, nativeAddon } from '../engineResources.mjs';
import { hostReadFrames } from '../hostGitFixture.mjs';
import { installStandalone } from '../standaloneFixture.mjs';

const fileCount = 4000, folders = 80;
const padding = Array.from({ length: fileCount }, (_, i) => `src/part${i % folders}/pad${i}.ts`);
/** A file that was just written can change again without a trace, so nothing about it is kept. */
const settle = () => wait(2100);

async function checkout(t: TestContext, files: Record<string, string>, names = padding) {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'td-large-')));
  t.onTestFinished(() => rm(scratch, { recursive: true, force: true }));
  const root = join(scratch, 'repository'), put = (path: string, text: string) => writeFileSync(join(root, path), text);
  for (let i = 0; i < folders; i++) mkdirSync(join(root, `src/part${i}`), { recursive: true });
  for (const [i, path] of names.entries()) put(path, `export const pad${i} = ${i};\n`);
  for (const [path, text] of Object.entries(files)) put(path, text);
  return { scratch, root, put };
}

async function workers(scratch: string, root: string) {
  const staged = await installStandalone(scratch), plugin = join(staged.root, 'plugin/t3');
  await copyFile(checkoutAddon(staged.root), join(plugin, 'engine.node'));
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: scratch, NODE_NO_WARNINGS: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, env });
  /** A worker, and a T3 that may be able to search and hands over at most `perQuestion` files that it did not send before. */
  const open = (offer: object, perQuestion = Infinity) => {
    const child = spawn(process.execPath, [join(plugin, 'engine.ts')], { cwd: scratch, env, stdio: ['pipe', 'pipe', 'inherit'] });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator](), send = (frame: object) => child.stdin.write(JSON.stringify(frame) + '\n');
    send({ format: 1, project: { projectId: 'large', workspaceRoot: root } });
    let id = 0;
    const sent = new Set<string>();
    const ask = async (projectCode: object) => {
      const files = new Set<string>();
      let reads = 0, searches = 0, given = 0;
      const allowed = (path: string) => sent.has(path) || (++given <= perQuestion && Boolean(sent.add(path)));
      send({ id: ++id, worktreePath: null, checkoutGit: 1, ...offer, input: { projectCode } });
      for (;;) {
        const { value: line, done } = await lines.next();
        assert.ok(!done, 'the worker ended without an answer');
        const { read, value } = JSON.parse(line);
        if (!read) {
          const { index, coverage: _coverage, stats: _stats, ...answer } = value;
          return { answer, state: index?.state as string | undefined, notes: value.coverage?.limitations as string[], files, reads, searches };
        }
        if (read.checkoutSearch) searches++;
        if (read.checkoutBytes) reads++;
        for (const { path } of read.checkoutBytes?.files ?? []) files.add(path);
        if (read.checkoutExclusions) send({ id, read: { state: 'ready', decisions: read.checkoutExclusions.paths.map(() => 'included') } });
        else if (read.checkoutBytes) {
          const wanted = read.checkoutBytes.files.map((file: { path: string }) => ({ file, sends: allowed(file.path) }));
          const files = wanted.filter(({ sends }: { sends: boolean }) => sends).map(({ file }: { file: object }) => file);
          for (const reply of hostReadFrames({ checkoutBytes: { ...read.checkoutBytes, files } }, root, env)) {
            const { checkoutBytes } = reply as { checkoutBytes: { results?: object[] } }, results = checkoutBytes.results?.values();
            send({ id, read: results ? { checkoutBytes: { state: 'ready', results: wanted.map(({ sends }: { sends: boolean }) =>
              sends ? results.next().value : { state: 'oversized', size: 1, reason: 'budget' }) } } : reply });
          }
        }
        else for (const reply of hostReadFrames(read, root, env)) send({ id, read: reply });
      }
    };
    return { ask, close: () => { child.stdin.end(); return once(child, 'exit'); } };
  };
  return { open, git };
}

test('a question about a name reads only the files that can hold it', async t => {
  const user = (name: string) => `import { ${name} } from './lib';\nexport const use = () => ${name}();\n`;
  const { scratch, root, put } = await checkout(t, {
    'src/lib.ts': 'export function target() {}\nexport function größe() {}\n', 'src/clean.ts': user('target'), 'src/edited.ts': '\n',
    'src/dropped.ts': user('target'), 'src/wide.ts': user('größe'), 'src/one.ts': 'export function twice() {}\n', 'src/two.ts': 'export function twice() {}\n',
    'src/near.ts': 'export const targets = 1, targetSize = 2, größer = 3;\n',
    'package.json': '{ "name": "@large/app" }\n', 'src/deep.ts': 'export function buried() {}\n', 'src/inner.ts': "export * from './deep';\n",
    'src/middle.ts': "export { buried } from './inner';\n", 'src/outer.ts': "export * from './middle';\n",
    'src/far.ts': "import { buried } from './outer';\nexport const dig = () => buried();\n",
    'src/spread.ts': "export * from './one';\nimport * as deep from './deep';\nexport { deep };\n",
    'src/whole.ts': "import { deep } from './spread';\nexport const dug = () => deep.buried();\n",
  });
  const { open, git } = await workers(scratch, root);
  git('init', '-q');
  git('add', '-A');
  put('src/edited.ts', user('target'));
  put('src/dropped.ts', '\n');
  put('src/untracked.ts', user('target'));
  // A checkout can lack more of its tracked files than may change before T3 has to search again.
  for (let i = 60; i < 66; i++) rmSync(join(root, `src/part${i}`), { recursive: true });
  await settle();

  const searching = open({ checkoutSearch: 1 }), older = open({});
  const callers = (name: string) => ({ operation: 'callers', symbol: { name } });
  const users = (answer: { nodes: { path: string }[] }) => [...new Set(answer.nodes.map(node => node.path))].sort();

  const first = await searching.ask(callers('target')), full = await older.ask(callers('target'));
  assert.deepEqual(users(first.answer), ['src/clean.ts', 'src/edited.ts', 'src/lib.ts', 'src/untracked.ts']);
  assert.deepEqual(first.answer, full.answer);
  assert.ok(full.reads >= fileCount / 32, 'without a search every file is read');
  assert.ok(first.reads <= 12 && first.searches <= 2, `${first.reads} reads and ${first.searches} searches`);
  assert.deepEqual([...first.files].filter(path => path.includes('/pad')), []);

  // The same answer again takes no search, and neither does another operation on the same name.
  for (const question of [callers('target'), { operation: 'references', symbol: { name: 'target' } }]) {
    const again = await searching.ask(question);
    assert.deepEqual([again.searches, users(again.answer)], [0, users(first.answer)]);
    assert.ok(again.reads <= first.reads);
  }
  for (const question of [callers('größe'), callers('twice'), callers('missing'), { operation: 'symbols', name: 'target' },
    { operation: 'symbols', name: 'größe' }, { operation: 'symbols', name: 'missing' }, { operation: 'callees', symbol: { name: 'use', filePath: 'src/clean.ts' } },
    { operation: 'affected', filePath: 'src/lib.ts' }, { operation: 'affected', filePath: 'src/lib.ts' },
    { operation: 'path', from: { name: 'use', filePath: 'src/clean.ts' }, to: { name: 'target' } }]) {
    const [narrow, whole] = [await searching.ask(question), await older.ask(question)];
    assert.deepEqual(narrow.answer, whole.answer, JSON.stringify(question));
    assert.ok(narrow.reads <= 12, `${JSON.stringify(question)} took ${narrow.reads} reads`);
  }
  // Every barrel on the way is a new name to look for. One search for each would take longer than T3 waits.
  const chain = open({ checkoutSearch: 1 }), buried = await chain.ask(callers('buried'));
  assert.deepEqual([users(buried.answer), buried.searches], [['src/deep.ts', 'src/far.ts', 'src/whole.ts'], 2]);
  assert.deepEqual(buried.answer, (await older.ask(callers('buried'))).answer);
  await chain.close();
  const named = await searching.ask({ operation: 'symbols', name: 'target' });
  assert.ok(named.notes.some(note => note.includes('Folders that T3 excludes were not searched')));

  // What T3 said before no longer holds for a file that changed since.
  put(padding[7] ?? '', "import { target } from '../lib';\nexport const late = () => target();\n");
  put('src/clean.ts', '\n');
  const changed = await searching.ask(callers('target'));
  assert.equal(changed.searches, 0);
  const affected = { operation: 'affected', filePath: 'src/lib.ts' };
  assert.deepEqual((await searching.ask(affected)).answer, (await older.ask(affected)).answer);
  assert.deepEqual(users(changed.answer), ['src/edited.ts', 'src/lib.ts', padding[7], 'src/untracked.ts'].sort());

  // Free text can be part of any name, so it needs every file once. The next search needs none of them again.
  let text = await searching.ask({ operation: 'search', text: 'argetsiz' }), textReads = text.reads;
  // A slow machine needs more than one question to read them all.
  while (text.state === 'indexing') { text = await searching.ask({ operation: 'search', text: 'argetsiz' }); textReads += text.reads; }
  const next = await searching.ask({ operation: 'search', text: 'pad39' });
  assert.equal(text.answer.matches[0].symbol.name, 'targetSize');
  assert.ok(textReads >= (fileCount - 100) / 32);
  assert.ok(next.answer.matches.length > 0 && next.reads < 40, `${next.reads} reads`);
  await Promise.all([searching.close(), older.close()]);
});

test('a search that cannot read every file answers from those it has, and the next one reads on', async t => {
  const { scratch, root } = await checkout(t, { 'src/lib.ts': 'export function target() {}\nexport const targetSize = 2;\n' }, padding.slice(0, 400));
  const { open, git } = await workers(scratch, root);
  git('init', '-q');
  git('add', '-A');
  await settle();
  const limited = open({}, 240), unread = (notes: string[] | undefined) => notes?.filter(note => note.includes('project files have not been searched yet'));
  const early = await limited.ask({ operation: 'search', text: 'pad399' });
  assert.deepEqual([early.answer.matches?.[0]?.symbol.name, early.state, unread(early.notes)?.length], ['pad399', 'indexing', 1], JSON.stringify(early.answer));
  const late = await limited.ask({ operation: 'search', text: 'argetsiz' });
  assert.deepEqual([late.answer.matches?.[0]?.symbol.name, late.state, unread(late.notes)], ['targetSize', 'partial', []]);
  await limited.close();
  // Without every file, a missing caller would look like no caller.
  const strict = open({}, 240);
  assert.equal((await strict.ask({ operation: 'callers', symbol: { name: 'target' } })).answer.cause, 'timeout');
  await strict.close();
});

test('a review of the whole project that cannot read every file says so, and asking again completes it', async t => {
  const { scratch, root } = await checkout(t, { 'src/lib.ts': 'export function target() {}\n', 'src/main.ts': "import './lib';\nfunction idle() {}\n" }, padding.slice(0, 400));
  const { open, git } = await workers(scratch, root);
  git('init', '-q');
  git('add', '-A');
  await settle();
  const limited = open({}, 240), rows = ({ answer }: { answer: { nodes: { name: string }[] } }) => answer.nodes.map(node => node.name).filter(name => !name.startsWith('pad'));
  const unread = (notes: string[] | undefined) => notes?.some(note => /not been read yet, so no export was reviewed\. Ask again to include them/.test(note));
  let review = await limited.ask({ operation: 'dead-code' });
  // An unread file can use the export. Nothing says yet that no file imports one either.
  assert.equal(unread(review.notes), true, JSON.stringify(review.answer));
  assert.ok(!rows(review).includes('target') && !review.notes?.some(note => note.startsWith('Nothing imports')));
  for (let asked = 1; unread(review.notes) && asked < 12; asked++) review = await limited.ask({ operation: 'dead-code' });
  assert.deepEqual([rows(review), unread(review.notes)], [['target', 'idle'], false], JSON.stringify(review.notes));
  await limited.close();
});

test('each question goes on where the last one stopped', async t => {
  const { root, put } = await checkout(t, {}), api = createRequire(import.meta.url)(nativeAddon);
  await settle();
  /** One question to a T3 that allows this many batches beside those it keeps for the answer. */
  const ask = async (batches: number, paths = padding) => {
    const left = { reads: 64 + batches, bytes: Infinity }, asked: string[] = [];
    const read = ({ files }: SourceQuery) => Effect.sync(() => {
      left.reads--;
      return files.map(({ path, version: known }) => {
        asked.push(path);
        const { size, mtimeNs, ino } = lstatSync(join(root, path), { bigint: true }), version = `${mtimeNs}${ino}`.padStart(64, '0');
        return (known === version ? { state: 'unchanged', size: Number(size), version } :
          { state: 'read', size: Number(size), version, bytes: readFileSync(join(root, path)) }) as SourceRow;
      });
    });
    const words = await Effect.runPromise(openWords(api, root, paths, undefined, 60_000).pipe(
      Effect.provideService(HostSources, { root, read, left: () => left })));
    return { words, asked, holders: (name: string) => [...words.holders([name])[0]?.keys() ?? []] };
  };
  const seen: string[] = [];
  const pending: number[] = [];
  do {
    const { words, asked } = await ask(50);
    seen.push(...asked);
    pending.push(words.pending);
  } while (pending.at(-1) && pending.length < 10);
  assert.deepEqual(pending, [2400, 800, 0]);
  assert.deepEqual(seen, padding, 'T3 is asked for each file once');

  put(padding[5] ?? '', 'export const renamed = 1;\n');
  const edited = await ask(50);
  assert.deepEqual([edited.asked, edited.holders('renamed'), edited.holders('pad5'), edited.holders('pad6')], [[padding[5]], [padding[5]], [], [padding[6]]]);

  // The addon forgets files that many questions in a row leave out. They are asked for again and never taken for unreadable.
  for (let i = 0; i < 40; i++) await ask(50, padding.slice(0, 32));
  const after = await ask(200);
  assert.deepEqual([after.asked.length >= fileCount - 32, after.words.leftOut, after.holders('pad3999')], [true, [], [padding[3999]]]);
});

test('a question that runs out of time replies only after T3 has finished its read', async () => {
  const sent: number[] = [], done: string[] = [];
  const reader = hostReader(({ id }: { id: number }) => Effect.sync(() => { sent.push(id); }));
  const read = Effect.gen(function* () {
    const host = yield* HostSources;
    return yield* host?.read({ files: [{ path: 'a.ts' }], maxBytes: 1 }) ?? Effect.die('no host');
  });
  const late = Effect.runPromise(reader.during(1, '/late', Effect.timeoutOption(read, 20))).then(() => done.push('late'));
  await wait(100);
  assert.deepEqual([sent, done], [[1], []]);
  reader.receive({ id: 1, read: { checkoutBytes: { state: 'ready', results: [{ state: 'missing' }] } } });
  await late;
  // T3 sends nothing more after it cancels a question, so that one must not wait.
  await Effect.runPromise(Effect.timeoutOption(reader.during(2, '/late', Effect.timeoutOption(read, 20)), 60));
  assert.deepEqual([sent, done], [[1, 2], ['late']]);
});
