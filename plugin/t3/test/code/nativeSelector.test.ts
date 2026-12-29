import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, realpath, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rs, test, type TestContext } from '@rstest/core';
import { createReader } from '../../engine.mjs';
import { nativeAddon } from '../engineResources.mjs';
import type { ProjectCodeAnswer } from '../nativeFixture.ts';


type Row = { path: string; source: string };
type Span = { startByte: number; endByte: number };
type Receipt = {
  partialPaths: string[];
  coverage: { filesListed: number; filesIndexed: number; filesPartial: number; notRead: { path: string; reason: string }[] };
};
type Facts = {
  files: { path: string }[];
  symbols: (Span & { id: string; name: string; path: string })[];
  relations: { kind: string; target: string }[];
  unresolved: (Span & { source: string; name: string })[];
};
type Transfer = { files: Facts['files']; symbols: Facts['symbols']; relations: Facts['relations']; unresolved: Facts['unresolved'] };
type Engine = {
  index(files: Row[]): Promise<Receipt>;
  indexRetained(changed: Row[], retained: Row[], head?: string): Promise<unknown>;
  facts(resolveImports?: boolean): Promise<Facts>;
  selectProjectCodeV1(operation: string, limit: number, depth: number, path?: string, name?: string): Promise<Transfer>;
  account(...args: unknown[]): Promise<unknown>;
  close(): void;
};
const { CodeEngine }: {
  CodeEngine: { new (projectId: string, worktreeId: string): Engine; prototype: Engine };
} = createRequire(import.meta.url)(nativeAddon);
const definition = 'export function greet() { return 1; }\n';
const caller = 'import { greet } from "./defs";\nexport function caller() { return greet(); }\n';
const symbol = { name: 'greet', filePath: 'defs.ts' };
const names = (value: ProjectCodeAnswer) => value.nodes.map(node => node.name);
const digest = (source: string) => createHash('sha256').update(source).digest('hex');

async function fixture(t: TestContext, sources: Record<string, string>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tracedecay-native-selector-')));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', root], {
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
  const write = (path: string, source: string) => writeFile(join(root, path), source);
  await Promise.all(Object.entries(sources).map(([path, source]) => write(path, source)));
  const reader = createReader({ projectId: 'selector-fixture', workspaceRoot: root }, nativeAddon);
  t.onTestFinished(() => reader.close());
  return { root, write, run: (projectCode: object): Promise<ProjectCodeAnswer> => reader.query(null, { projectCode }) };
}

test('warm selectors return bounded native rows and rebuild after an equal-length caller edit', async t => {
  const files: Record<string, string> = { 'defs.ts': definition, 'use.ts': caller };
  for (let i = 2; i < 64; i++) {
    files['other' + i + '.ts'] = Array.from({ length: 8 }, (_, j) =>
      'export function unrelated' + i + '_' + j + '() { return ' + j + '; }\n').join('');
  }
  const calls = { operation: 'callers', symbol, limit: 2 };
  const outline = { operation: 'symbols', filePath: symbol.filePath };
  const { root, run, write } = await fixture(t, files);
  const sourcePath = join(root, 'use.ts');
  await utimes(sourcePath, 1_700_000_000, 1_700_000_000);
  const { mtime } = await stat(sourcePath);
  const { selectProjectCodeV1 } = CodeEngine.prototype;
  const transfers: number[][] = [];
  const select = rs.spyOn(CodeEngine.prototype, 'selectProjectCodeV1').mockImplementation(async function (this: Engine, ...args) {
    const value = await selectProjectCodeV1.apply(this, args);
    const { files, symbols, relations, unresolved } = value;
    transfers.push([files.length, symbols.length, relations.length, unresolved.length]);
    return value;
  });
  const index = rs.spyOn(CodeEngine.prototype, 'index');
  const update = rs.spyOn(CodeEngine.prototype, 'indexRetained');
  const census = rs.spyOn(CodeEngine.prototype, 'facts');
  const cold = await run(calls);
  assert.deepEqual(names(cold), ['greet', 'caller']);
  assert.equal(cold.coverage.filesIndexed, 64);
  assert.equal(cold.coverage.state, 'partial');
  assert.equal(cold.edges.length, 1);
  assert.equal(cold.edges[0]?.column, 'export function caller() { return '.length);
  assert.equal(cold.stats?.nodes, 498);
  assert.deepEqual(cold.sourceDigests.map(row => row.digest), [digest(definition), digest(caller)]);
  assert.equal(cold.coverage.resultLimitReached, false);

  for (let repeat = 0; repeat < 5; repeat++) {
    assert.deepEqual(await run(calls), cold);
    const symbols = await run(outline);
    assert.deepEqual(names(symbols), ['greet']);
    assert.equal(symbols.index.generation, cold.index.generation);
    assert.deepEqual(symbols.stats, cold.stats);
  }
  assert.equal((await run({ operation: 'status' })).index.generation, cold.index.generation);
  assert.equal(index.mock.calls.length, 1);
  assert.equal(census.mock.calls.length, 0);
  assert.equal(select.mock.calls.length, 11);
  assert.deepEqual(transfers, [[2, 2, 1, 0],
    ...Array.from({ length: 5 }, () => [[2, 2, 1, 0], [1, 1, 0, 0]]).flat()]);

  const edit = caller.replace('greet();', '    42 ;');
  assert.equal(Buffer.byteLength(edit), Buffer.byteLength(caller));
  await write('use.ts', edit);
  await utimes(sourcePath, mtime, mtime);
  assert.equal((await stat(sourcePath)).mtimeMs, mtime.getTime());
  const stale = await run({ operation: 'freshness' });
  assert.equal(stale.index.state, 'stale');
  assert.deepEqual(stale.index.changedPaths, ['use.ts']);
  assert.equal(index.mock.calls.length, 1);
  const changed = await run(calls);
  assert.deepEqual(names(changed), ['greet']);
  assert.equal(changed.edges.length, 0);
  assert.equal(changed.index.generation, cold.index.generation + 1);
  assert.equal(index.mock.calls.length, 1);
  assert.equal(update.mock.calls.length, 1);
  const [changedFiles, retainedFiles] = update.mock.calls[0]!;
  assert.deepEqual(changedFiles.map(({ path, source }) => [path, source]), [['use.ts', edit]]);
  assert.equal(retainedFiles.length, 63);
  assert.ok(retainedFiles.every(row => !('source' in row)));
  assert.deepEqual(transfers.at(-1), [1, 1, 0, 0]);
  assert.equal(census.mock.calls.length, 0);
});

test('a saved edit to an unselected file invalidates a warm response before publication', async t => {
  const { root, run, write } = await fixture(t, {
    'defs.ts': definition, 'use.ts': caller, 'quiet.ts': 'export function idle() {}',
  });
  const quiet = join(root, 'quiet.ts');
  await utimes(quiet, 1_700_000_000, 1_700_000_000);
  const query = { operation: 'callers', symbol };
  const baseline = await run(query);
  const { selectProjectCodeV1 } = CodeEngine.prototype;
  rs.spyOn(CodeEngine.prototype, 'selectProjectCodeV1').mockImplementationOnce(async function (this: Engine, ...args) {
    const result = await selectProjectCodeV1.apply(this, args);
    await write('quiet.ts', 'export function live() {}');
    await utimes(quiet, 1_700_000_000, 1_700_000_000);
    return result;
  });
  assert.deepEqual(await run(query), { state: 'unavailable', cause: 'stale', retryable: true });
  const next = await run(query);
  assert.deepEqual(next.edges, baseline.edges);
  assert.equal(next.index.generation, baseline.index.generation + 1);
});

test('cold and edited status reads transfer only the native census and still verify their sources', async t => {
  const { run, write } = await fixture(t, { 'defs.ts': definition, 'use.ts': caller });
  const { selectProjectCodeV1 } = CodeEngine.prototype;
  const transfers: [operation: string, ...sizes: number[]][] = [];
  let editDuringRead = false;
  rs.spyOn(CodeEngine.prototype, 'selectProjectCodeV1').mockImplementation(async function (this: Engine, ...args) {
    const value = await selectProjectCodeV1.apply(this, args);
    transfers.push([args[0], value.files.length, value.symbols.length, value.relations.length, value.unresolved.length]);
    if (editDuringRead) {
      editDuringRead = false;
      await write('defs.ts', definition.replace('return 1', 'return 2'));
    }
    return value;
  });
  const facts = rs.spyOn(CodeEngine.prototype, 'facts').mockImplementation(() => {
    throw new Error('Status cannot transfer the full graph');
  });
  const query = { operation: 'status' };
  const initial = await run(query);
  assert.equal(initial.stats?.nodes, 2);
  assert.equal(initial.stats?.edges, 1);
  assert.equal(initial.stats?.files, 2);
  assert.deepEqual(await run(query), initial);
  assert.deepEqual(transfers, [['status', 0, 0, 0, 0]]);
  await write('use.ts', caller.replace('greet();', '    42 ;'));
  const edited = await run(query);
  assert.equal(edited.index.generation, initial.index.generation + 1);
  assert.equal(edited.stats?.edges, 0);
  assert.deepEqual(transfers.at(-1), ['status', 0, 0, 0, 0]);
  await write('use.ts', caller);
  editDuringRead = true;
  assert.deepEqual(await run(query), { state: 'unavailable', cause: 'stale', retryable: true });
  const verified = await run(query);
  assert.equal(verified.stats?.edges, 1);
  assert.equal(verified.index.generation, edited.index.generation + 2);
  assert.ok(transfers.every(([, ...sizes]) => sizes.every(size => size === 0)));
  assert.equal(facts.mock.calls.length, 0);
});

function commit(root: string) {
  const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Fixture',
    '-c', 'user.email=fixture@example.test', ...args], {
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    encoding: 'utf8',
  });
  git('add', '-A');
  git('commit', '-qm', 'query selection');
  return git('rev-parse', 'HEAD').trim();
}

test('freshness finds a new caller in a previously skipped file without rebuilding', async t => {
  const files: Record<string, string> = { 'defs.ts': definition, 'zz.ts': caller.replaceAll('greet', 'other') };
  for (let i = 0; i < 63; i++) files[`pad${i}.ts`] = `export function idle${i}() {}\n`;
  const { root, write, run } = await fixture(t, files);
  const file = join(root, 'zz.ts');
  await utimes(file, 1700000000, 1700000000);
  const head = commit(root);
  const calls = { operation: 'callers', symbol };
  const freshness = { operation: 'freshness' };
  const update = rs.spyOn(CodeEngine.prototype, 'indexRetained');
  const first = await run(calls);
  assert.deepEqual(names(first), ['greet']);
  assert.equal(update.mock.calls.length, 0);
  assert.equal(first.index.headCommit, head);
  // Only a file that can hold the call is read.
  assert.equal(first.coverage.filesSkipped, 64);
  assert.deepEqual((await run(freshness)).index, first.index);
  assert.deepEqual(await run(calls), first);

  const { size, mtime } = await stat(file);
  await write('zz.ts', caller);
  await utimes(file, mtime, mtime);
  assert.equal((await stat(file)).size, size);
  const stale = await run(freshness);
  assert.equal(stale.index.headCommit, head);
  assert.equal(stale.index.state, 'stale');
  assert.equal(stale.index.generation, first.index.generation);
  assert.ok(stale.index.changedPaths?.includes('zz.ts'));
  assert.equal(update.mock.calls.length, 0);

  const next = await run(calls);
  assert.deepEqual(names(next), ['greet', 'caller']);
  assert.equal(next.index.generation, first.index.generation + 1);
  assert.deepEqual(next.sourceDigests.find(row => row.path === 'zz.ts'),
    { path: 'zz.ts', verified: true, digest: digest(caller) });
  assert.deepEqual((await run(freshness)).index, next.index);
  assert.deepEqual(await run(calls), next);
  assert.equal(update.mock.calls.length, 1);
  const [added, shared] = update.mock.calls[0]!;
  assert.deepEqual(added.map(row => row.path), ['zz.ts']);
  assert.equal(shared.length, 1);
});

test('a repeated question about a bare name goes on from the walk it already made', async t => {
  const files: Record<string, string> = { 'defs.ts': definition, 'use.ts': caller };
  for (let i = 0; i < 70; i++) files[`pad${i}.ts`] = `export function idle${i}() {}\n`;
  const { write, run } = await fixture(t, files);
  const index = rs.spyOn(CodeEngine.prototype, 'index'), update = rs.spyOn(CodeEngine.prototype, 'indexRetained');
  const builds = () => index.mock.calls.length + update.mock.calls.length;
  const calls = { operation: 'callers', symbol: { name: 'greet' } };
  const first = await run(calls);
  assert.deepEqual(names(first), ['greet', 'caller']);
  const before = builds();
  assert.deepEqual(await run(calls), first);
  assert.equal(builds(), before);

  // A new caller is in no sample yet.
  await write('late.ts', caller.replace('caller', 'later'));
  assert.deepEqual(names(await run(calls)).sort(), ['caller', 'greet', 'later']);
  // The declaration itself changes without its name.
  await write('defs.ts', definition.replace('return 1', 'return 2'));
  const edited = await run(calls);
  assert.deepEqual(names(edited).sort(), ['caller', 'greet', 'later']);
  assert.equal(edited.sourceDigests.find(row => row.path === 'defs.ts')?.digest, digest(definition.replace('return 1', 'return 2')));
  // A second declaration makes the name ambiguous, which the held walk does not know.
  await write('again.ts', definition);
  assert.equal((await run(calls)).selection?.state, 'ambiguous');
});

test('a bare name samples the files that hold it and reuses the ones it shares with the last question', async t => {
  const zebra = 'export function zebra() { return 2; }\n';
  const files: Record<string, string> = { 'aa.ts': definition, 'zz.ts': zebra,
    'both.ts': 'import { greet } from "./aa";\nimport { zebra } from "./zz";\nexport const sum = () => greet() + zebra() + unheld();\n' };
  for (let i = 0; i < 62; i++) files[`other${i}.ts`] = `export function idle${i}() {}\n`;
  const { root, run } = await fixture(t, files);
  const head = commit(root);
  const index = rs.spyOn(CodeEngine.prototype, 'index');
  const update = rs.spyOn(CodeEngine.prototype, 'indexRetained');
  const facts = rs.spyOn(CodeEngine.prototype, 'facts');
  const outline = (name: string) => run({ operation: 'symbols', name });

  const first = await outline('greet');
  assert.deepEqual(names(first), ['greet']);
  assert.equal(first.index.headCommit, head);
  assert.equal(first.coverage.filesIndexed, 2);
  assert.equal(first.coverage.filesSkipped, 63);
  assert.equal(first.coverage.state, 'partial');
  assert.equal(first.sourceDigests[0]?.digest, digest(definition));
  assert.deepEqual(index.mock.calls[0]![0].map(row => row.path), ['aa.ts', 'both.ts']);

  const second = await outline('zebra');
  assert.deepEqual(names(second), ['zebra']);
  assert.equal(second.index.headCommit, head);
  assert.equal(second.index.generation, first.index.generation + 1);
  assert.equal(second.sourceDigests[0]?.digest, digest(zebra));
  assert.deepEqual(await outline('zebra'), second);
  const [added, shared, indexedHead] = update.mock.calls[0]!;
  assert.deepEqual(added.map(({ path, source }) => [path, source]), [['zz.ts', zebra]]);
  assert.deepEqual(shared.map(row => row.path), ['both.ts']);
  assert.ok(shared.every(row => !('source' in row)));
  assert.equal(indexedHead, head);

  const again = await outline('greet');
  assert.deepEqual(names(again), ['greet']);
  assert.equal(again.index.headCommit, head);
  assert.equal(again.index.generation, second.index.generation + 1);
  assert.deepEqual(update.mock.calls[1]?.map(rows => Array.isArray(rows) ? rows.length : rows), [1, 1, head]);
  assert.equal(index.mock.calls.length, 1);
  assert.equal(update.mock.calls.length, 2);
  assert.equal(facts.mock.calls.length, 0);

  // The word index can miss a declaration. Without a file that seems to declare the name, the sample stays wide.
  const unknown = await outline('unheld');
  assert.deepEqual(names(unknown), []);
  assert.equal(unknown.coverage.filesIndexed, 64);
});

test('the symbols of one file read that file alone, and status describes that sample', async t => {
  const files: Record<string, string> = { 'defs.ts': definition, 'use.ts': caller, 'README.md': 'greet\n' };
  for (let i = 0; i < 70; i++) files[`pad${i}.ts`] = `export function idle${i}() {}\n`;
  const { write, run } = await fixture(t, files);
  const index = rs.spyOn(CodeEngine.prototype, 'index');
  const outline = { operation: 'symbols', filePath: 'defs.ts' };
  const first = await run(outline);
  assert.deepEqual(names(first), ['greet']);
  assert.deepEqual(index.mock.calls[0]![0].map(row => row.path), ['defs.ts']);
  assert.match(first.coverage.limitations[0]!, /^Only the named file is analyzed/);
  const status = await run({ operation: 'status' });
  assert.deepEqual([status.coverage.filesIndexed, status.coverage.filesListed, status.index.state], [1, 73, 'partial']);

  await write('use.ts', '\n' + caller);
  assert.equal((await run({ operation: 'freshness' })).index.state, 'partial');
  await write('defs.ts', '\n' + definition);
  assert.deepEqual((await run({ operation: 'freshness' })).index.changedPaths, ['defs.ts']);
  assert.equal((await run(outline)).nodes[0]?.startLine, 2);
  // The next question about uses is not limited to that file.
  assert.deepEqual(names(await run({ operation: 'callers', symbol })), ['greet', 'caller']);
  assert.equal((await run({ operation: 'symbols', filePath: 'README.md' })).coverage.filesUnsupported, 1);
});

test('other mentions are explained again only after a file that holds the name changed', async t => {
  const files: Record<string, string> = { 'defs.ts': definition, 'use.ts': caller, 'page.html': '<a>greet</a>\n' };
  for (let i = 0; i < 70; i++) files[`pad${i}.ts`] = `export function idle${i}() {}\n`;
  const { root, write, run } = await fixture(t, files);
  const account = rs.spyOn(CodeEngine.prototype, 'account');
  const calls = { operation: 'callers', symbol };
  const notes = (value: ProjectCodeAnswer) => value.coverage.limitations.join('\n');
  // A file that was just written can change again without a new stamp. Building the fixture can take
  // longer than that lasts, so write it again right before the question.
  await write('page.html', files['page.html']!);
  await run(calls);
  await run(calls);
  assert.equal(account.mock.calls.length, 2);
  await new Promise(resolve => setTimeout(resolve, 2100));
  const first = await run(calls);
  assert.match(notes(first), /page\.html:1/);
  const before = account.mock.calls.length;
  assert.deepEqual(await run(calls), first);
  assert.equal(account.mock.calls.length, before);

  // An edit of equal length that keeps the old time still has a new stamp.
  const file = join(root, 'page.html'), { mtime } = await stat(file);
  await write('page.html', '\n<a>greet</a>');
  await utimes(file, mtime, mtime);
  assert.match(notes(await run(calls)), /page\.html:2/);
  await rm(file);
  assert.doesNotMatch(notes(await run(calls)), /page\.html/);
  await write('other.html', 'greet\n');
  assert.match(notes(await run(calls)), /other\.html:1/);
});

test('native callers preserve ambiguity, depth, repeated edges and result caps', async t => {
  const { run } = await fixture(t, {
    'defs.ts': definition,
    'Zoo.ts': '\nexport function greet() {}\n',
    'apple.ts': 'export function greet() {}\n',
    'use.ts': 'import { greet } from "./defs";\n' +
      'export function caller() { greet(); greet(); unknown(); }\n' +
      'export function upstream() { caller(); }\n',
  });
  const ambiguous = await run({ operation: 'callers', symbol: { name: 'greet' }, limit: 1 });
  assert.equal(ambiguous.selection?.state, 'ambiguous');
  const expected = ['defs.ts', 'Zoo.ts', 'apple.ts'].sort((a, b) => a.localeCompare(b));
  assert.deepEqual(ambiguous.selection?.candidates.map(node => node.path), expected.slice(0, 1));
  assert.deepEqual(ambiguous.nodes, []);
  assert.deepEqual(ambiguous.edges, []);
  assert.equal(ambiguous.coverage.resultLimitReached, true);
  const all = await run({ operation: 'symbols', name: 'greet' });
  assert.deepEqual(all.nodes.map(node => node.path), expected);
  assert.equal((await run({ operation: 'callers', symbol: { ...symbol, line: 2 } })).selection?.state, 'not-found');

  const direct = await run({ operation: 'callers', symbol, depth: 1 });
  assert.deepEqual(names(direct), ['greet', 'caller']);
  assert.equal(direct.edges.length, 2);
  assert.deepEqual(direct.unresolvedReferences?.map(row => row.name), ['unknown']);
  const transitive = await run({ operation: 'callers', symbol, depth: 2 });
  assert.deepEqual(names(transitive), ['greet', 'caller', 'upstream']);
  assert.equal(transitive.edges.length, 3);

  const limited = await run({ operation: 'callers', symbol, depth: 2, limit: 2 });
  assert.deepEqual(names(limited), ['greet', 'caller']);
  assert.deepEqual(limited.edges, direct.edges);
  assert.equal(limited.coverage.resultLimitReached, true);
});

test('lineage proves unique complete lines against the native declaration without changing navigation', async t => {
  const lines = ['// é\r\n', 'export function load() {\r\n', '  return 1;\r\n', '}\r\n', '// é\r\n', '// end'];
  const content = lines.join('');
  const { root, write } = await fixture(t, { 'sample.ts': content });
  const reader = createReader({ projectId: 'proof', workspaceRoot: root }, nativeAddon);
  t.onTestFinished(() => reader.close());
  const navigation = () => reader.query(null, { projectCode: { operation: 'symbols', filePath: 'sample.ts' } });
  const before = await navigation();
  type Proof = {
    state: string; digest: string; symbolsComplete: boolean; postimages: string[];
    symbols: { name: string; startLine: number; endLine: number }[];
  };
  const prove = (filePath: string, postimages: object[], symbol = 'load'): Promise<Proof> => reader.query(null, { codeLineage: { filePath, postimages, symbol } });
  const line = (startLine: number, value: string, lineCount = 1) => ({ startLine, lineCount, digest: digest(value) });
  const requests = [line(1, lines[0]!), line(2, lines.slice(1, 4).join(''), 3), line(5, lines[4]!),
    line(6, lines[5]!), line(7, ''), line(1, '// é\n'), line(4, lines[2]!)];
  const proof = await prove('sample.ts', requests);
  assert.equal(proof.digest, digest(content));
  assert.equal(proof.symbolsComplete, true);
  assert.deepEqual(proof.symbols.map(s => [s.name, s.startLine, s.endLine]), [['load', 2, 4]]);
  assert.deepEqual(proof.postimages, ['ambiguous', 'matched', 'ambiguous', 'matched', 'historical', 'historical', 'historical']);
  assert.deepEqual((await prove('sample.ts', [], 'missing')).symbols, []);
  assert.deepEqual(await navigation(), before);
  assert.equal((await prove('../sample.ts', [])).state, 'unavailable');
  assert.equal((await prove('absent.ts', [])).state, 'missing');
  assert.equal((await prove('sample.ts', Array(65).fill(requests[0]))).state, 'unavailable');
  await write('sample.ts', content.replace('1', '2'));
  assert.equal((await prove('sample.ts', requests)).postimages[1], 'historical');
});

test('unrelated member sites cannot hide receiver suggestions or make a test reach the method', async t => {
  const method = { name: 'refresh', filePath: 'item.rs' };
  const { run, write } = await fixture(t, {
    'item.rs': 'pub struct Item;\nimpl Item { pub fn refresh(&mut self) {} }',
    'calls.rs': 'fn run(other: &mut Other, new_item: &mut Item) {\n' +
      '  other.refresh();\n'.repeat(201) + '  new_item.refresh();\n}\n#[test]\nfn test_runner() { run(); }',
  });
  const read = (operation: string) => run({ operation, symbol: method });
  const callers = await read('callers');
  const references = await read('references');
  assert.deepEqual(names(callers), ['refresh', 'run']);
  assert.deepEqual(callers.edges.map(edge => [edge.referenceName, edge.evidenceGrade]),
    [['new_item.refresh', 'heuristic-candidate']]);
  assert.deepEqual(references.edges.filter(edge => edge.evidenceGrade === 'heuristic-candidate'), callers.edges);
  assert.deepEqual((await read('tests')).symbolGroups?.[0]?.tests, []);
  const affected = await run({ operation: 'affected', filePath: method.filePath });
  const group = affected.symbolGroups?.find(group => group.symbol === callers.nodes[0]?.id);
  assert.ok(group);
  assert.deepEqual([group.callers, group.tests], [[], []]);
  assert.equal((await run({ operation: 'path', from: { name: 'run' }, to: method })).pathSearch?.found, false);
  await write('other.rs', 'pub struct Other;\nimpl Other { pub fn refresh(&mut self) {} }');
  for (const operation of ['callers', 'references']) {
    assert.ok((await read(operation)).edges.every(edge => edge.evidenceGrade !== 'heuristic-candidate'));
  }
});

test('file limits preserve both neighboring declarations and explain omissions', async t => {
  const engine = new CodeEngine('isolation', 'fixture');
  t.onTestFinished(() => engine.close());
  const files = [
    { path: 'a.rs', source: 'pub fn before() {}' },
    { path: 'b.rs', source: ' '.repeat(1024 * 1024 + 1) },
    { path: 'c.rs', source: 'fn crowded() { ' + 'unknown();\n'.repeat(20_000) + '}' },
    { path: 'd.rs', source: 'pub fn after() {}' },
    { path: 'nested.swift', source: '/*'.repeat(5000) },
  ];
  const { coverage, partialPaths } = await engine.index(files);
  assert.equal(coverage.filesListed, 5);
  assert.equal(coverage.filesIndexed, 3);
  assert.deepEqual([coverage.filesPartial, partialPaths], [1, ['c.rs']]);
  const reasons = new Map(coverage.notRead.map(row => [row.path, row.reason]));
  assert.match(reasons.get('nested.swift') ?? '', /work limit/);
  assert.match(reasons.get('b.rs') ?? '', /1 MiB/);
  assert.equal(reasons.has('c.rs'), false);
  const facts = await engine.facts(false);
  assert.deepEqual(facts.files.map(file => file.path).sort(), ['a.rs', 'c.rs', 'd.rs']);
  for (const name of ['before', 'crowded', 'after']) assert.ok(facts.symbols.some(row => row.name === name));
  // The calls that fit are kept, from the start of the file.
  assert.ok(facts.unresolved.length > 10_000 && facts.unresolved.length < 20_000);
  assert.ok(Math.max(...facts.unresolved.map(row => row.startByte)) < 20_000 * 11);
});

test('deep Objective-C blocks spare neighboring files and can be repaired', async t => {
  const engine = new CodeEngine('blocks', 'fixture');
  t.onTestFinished(() => engine.close());
  const index = (source: string) => engine.index([
    { path: 'a.rs', source: 'pub fn before() {}' },
    { path: 'nested.m', source },
    { path: 'z.rs', source: 'pub fn after() {}' },
  ]);
  const names = async () => (await engine.facts(false)).symbols.map(row => row.name).sort();
  const { coverage } = await index('{-'.repeat(5000));
  assert.equal(coverage.filesIndexed, 2);
  assert.deepEqual(coverage.notRead.map(row => row.path), ['nested.m']);
  assert.match(coverage.notRead[0]!.reason, /work limit/);
  assert.deepEqual(await names(), ['after', 'before']);

  const repaired = await index('int recovered(void) { return 42; }');
  assert.deepEqual(repaired.coverage.notRead, []);
  assert.deepEqual(await names(), ['after', 'before', 'recovered']);
});

test('long method chains leave bounded qualified calls alongside other files', async t => {
  const engine = new CodeEngine('chains', 'fixture');
  t.onTestFinished(() => engine.close());
  const chain = 'x' + '.m()'.repeat(3000);
  const { coverage } = await engine.index([
    { path: 'a.rs', source: 'fn rust() { ' + chain + '; }' },
    { path: 'B.java', source: 'class B { void run() { ' + chain + '; } }' },
    { path: 'c.rb', source: 'def ruby\n  ' + chain + '\nend' },
    { path: 'd.ts', source: definition },
  ]);
  assert.equal(coverage.filesIndexed, 4);
  const facts = await engine.facts(false);
  assert.ok(facts.symbols.some(row => row.name === 'greet'));
  assert.ok(facts.unresolved.some(row => row.name === '….m'));
  assert.ok(facts.unresolved.every(row => Buffer.byteLength(row.name) <= 130));
});

test('an overlong call in any language keeps its file and every other fact', async t => {
  const engine = new CodeEngine('overlong', 'fixture');
  t.onTestFinished(() => engine.close());
  const text = '"' + 'x'.repeat(2000) + '"';
  const { coverage } = await engine.index([
    { path: 'a.go', source: `package a\nfunc kept() { make(${text}).Run() }` },
    { path: 'b.ts', source: `export function kept() { make(${text}).run(); }` },
    { path: 'c.py', source: `def kept():\n    make(${text}).run()\n` },
    { path: 'd.ts', source: `function run() {}\nexport function kept() { (() => ${text})(); }` },
  ]);
  assert.deepEqual(coverage.notRead, []);
  assert.equal(coverage.filesIndexed, 4);
  const facts = await engine.facts(false);
  assert.equal(facts.symbols.filter(row => row.name === 'kept').length, 4);
  assert.ok(facts.unresolved.every(row => Buffer.byteLength(row.name) <= 1024));
  assert.ok(facts.unresolved.some(row => row.name === '….Run'));
  const kept = new Map(facts.symbols.map(row => [row.id, row]));
  for (const row of facts.unresolved) {
    const source = kept.get(row.source);
    assert.ok(source);
    const { startByte, endByte } = source;
    assert.ok(row.startByte >= startByte && row.endByte <= endByte);
  }
  // A shortened call must not bind to a declaration that shares its member.
  const run = facts.symbols.find(row => row.name === 'run');
  assert.ok(facts.relations.every(edge => edge.kind !== 'calls' || edge.target !== run?.id));
});

test('readers of the same files cut the same unresolved calls, whatever their project is', async () => {
  const sources = [{ path: 'a.ts', source: 'export function target() {}\n' + Array.from({ length: 12 }, (_, i) =>
    `export function user${i}() { target(); ${Array.from({ length: 5 }, (_, k) => `missing${i}x${k}();`).join(' ')} }\n`).join('') }];
  const shown: string[][] = [];
  for (const project of ['one', 'two', 'three']) {
    const engine = new CodeEngine(project, 'worktree');
    await engine.index(sources);
    const { unresolved } = await engine.selectProjectCodeV1('callers', 20, 1, 'a.ts', 'target');
    shown.push(unresolved.map(row => row.name));
    engine.close();
  }
  assert.equal(shown[0]?.length, 20);
  assert.deepEqual(shown[1], shown[0]);
  assert.deepEqual(shown[2], shown[0]);
  assert.deepEqual(shown[0], shown[0]?.toSorted((a, b) => a.localeCompare(b, 'en', { numeric: true })));
});

test('a search over a limited transfer names the files it left out', async t => {
  const sources: Record<string, string> = { 'defs.ts': definition };
  for (let i = 0; i < 9; i++) sources[`left${i}.ts`] = `export function left${i}() {}\n`;
  const { run } = await fixture(t, sources);
  const { facts } = CodeEngine.prototype;
  rs.spyOn(CodeEngine.prototype, 'facts').mockImplementation(async function (this: Engine, ...args) {
    const value = await facts.apply(this, args);
    const kept = (row: { path: string }) => row.path === 'defs.ts';
    return { ...value, files: value.files.filter(kept), symbols: value.symbols.filter(kept),
      notRead: value.files.filter(row => !kept(row)).map(({ path }) => ({ path, reason: 'its facts did not fit' })) };
  });
  await run({ operation: 'symbols', filePath: 'defs.ts', limit: 10 });
  const { coverage, stats } = await run({ operation: 'search', text: 'greet', limit: 10 });
  assert.equal(coverage.filesIndexed, 1);
  assert.equal(coverage.filesFailed, 9);
  assert.equal(coverage.limitations.filter(row => /was not read because its facts did not fit/.test(row)).length, 5);
  assert.ok(coverage.limitations.includes('4 more files were not read.'));
  // The census still describes the generation, which holds every file.
  assert.equal(stats?.files, 10);
});
