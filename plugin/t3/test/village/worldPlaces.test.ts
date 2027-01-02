import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, chmod, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, rs, type TestContext } from '@rstest/core';
import { gunzipSync } from 'node:zlib';
import { EnvironmentId, ProjectId, ThreadId } from '@t3tools/contracts';
import { FeatureInvocation } from '@t3tools/plugin-api/feature-server';
import { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import type { Scope } from 'effect/Scope';
import { featurePlugin } from '../../src/server.ts';
import { traceDecayRelease } from '../../src/release.ts';
import { coverage } from '../../../../dashboard/scripts/bramblewick-index/coverage.ts';
import { scriptProgram } from '../../../../dashboard/scripts/bramblewick-index/scripts.ts';
import { directoryFor, programSchema } from '../../../../dashboard/src/workspaces/agents/squad/village/program.ts';
import { createReader } from '../../engine.ts';
import { dashboardProjectMethods, type DashboardReader } from '../../src/core/dashboardProjectData.ts';
import { openDashboardProjects } from '../../src/core/dashboardProjects.ts';
import { openStandaloneQueries } from '../../standalone.ts';
import { ProjectCodeQueryResult } from '../../src/core/projectCode.ts';
import { Analysis } from '../../src/core/impact.ts';
import { loadNativeEngine, type NativeEngine } from '../nativeFixture.ts';
import { Places, RepositoryGraph, Survey } from '../../src/core/survey.ts';
import { nativeAddon } from '../engineResources.mjs';

type Place = typeof Places.Type;
type Search = Extract<Place, { state: 'search' }>;
type Page = Extract<Place, { state: 'page' }>;
type Ready = Extract<typeof Analysis.Type, { state: 'ready' }>;
const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const environmentId = 'places-fixture';

async function fixture(t: TestContext, files: Record<string, string | Buffer>, commit = true) {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'td-places-')));
  const root = join(temp, 'main');
  let reader: ReturnType<typeof createReader> | undefined;
  t.onTestFinished(async () => {
    reader?.close();
    await rm(temp, { recursive: true, force: true });
  });
  await mkdir(root);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null',
    '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', ...args], {
    cwd: root, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
  git('init', '-q', '-b', 'main');
  async function write(path: string, text: string | Buffer) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  for (const [path, text] of Object.entries(files)) await write(path, text);
  if (commit) {
    git('add', '.');
    git('commit', '-qm', 'seed');
  }
  const opened = reader = createReader({ projectId: 'places-test', workspaceRoot: root }, nativeAddon);
  const { checkoutId, head } = Schema.decodeUnknownSync(Survey)(
    await opened.query(null, { survey: { environmentId, directory: '', offset: 0, branches: false } }));
  const identity = { environmentId, checkoutId, head };
  async function query(input: object, worktree: string | null = null) {
    const result = await opened.query(worktree, { worldPlaces: { ...identity, ...input } });
    assert.ok(Buffer.byteLength(JSON.stringify({ id: Number.MAX_SAFE_INTEGER, value: result })) < 65_536);
    return Schema.decodeUnknownSync(Places)(result);
  }
  async function search(input: object, worktree?: string) {
    const result = await query(input, worktree);
    assert.equal(result.state, 'search');
    return result;
  }
  async function page(input: object) {
    const result = await query(input);
    assert.equal(result.state, 'page');
    return result;
  }
  async function program(input: object) {
    const chunks = [];
    let generation: string | undefined;
    let gzip: boolean | undefined;
    let offset: number | null = 0;
    do {
      const partPage: Page = await page({ ...input, ...(generation && { generation }), offset });
      generation ??= partPage.generation;
      gzip ??= partPage.gzip;
      assert.equal(partPage.gzip, gzip);
      assert.deepEqual([partPage.generation, partPage.checkoutId, partPage.head, partPage.offset], [generation, checkoutId, head, offset]);
      const part = Buffer.from(partPage.data, 'base64');
      assert.ok(part.length > 0 && part.length <= 42_000);
      chunks.push(part);
      if (partPage.next !== null) assert.equal(partPage.next, offset + part.length);
      offset = partPage.next;
    } while (offset !== null);
    const payload = Buffer.concat(chunks);
    const bytes = gzip ? gunzipSync(payload, { maxOutputLength: 8 * 1024 * 1024 }) : payload;
    assert.ok(bytes.length <= 8 * 1024 * 1024);
    assert.equal(hash(bytes), generation);
    const value = programSchema.parse(JSON.parse(bytes.toString('utf8')));
    directoryFor(value);
    return value;
  }
  return { root, temp, git, reader: opened, write, query, search, page, program, identity };
}

const scripts = {
  'src/main.ts': `import { helper } from './helper.js';
export function outer(value: string) {
  function nested(value: string) { return helper(value); }
  return nested(value);
}`,
  'src/helper.ts': 'export function helper(value: string) { return value.trim(); }',
};

test('places use offline definitions, captured bindings and resolved nearby calls without executing checkout code', async t => {
  const contents = { ...scripts, 'src/plain.js': 'throw Error("never evaluate"); export function mine() {}' };
  const { program, identity, query, search, git, root } = await fixture(t, contents);
  const actual = await program({ path: 'src/main.ts' });
  const engine = new (loadNativeEngine(nativeAddon))('places', 'expected');
  t.onTestFinished(() => engine.close());
  const expected = await scriptProgram(engine, Object.entries(contents).map(([path, text]) => ({ path, text })),
    { engineRevision: actual.analyzer.replace('TraceDecay ', '') });
  assert.equal(actual.analyzer, expected.analyzer);
  assert.equal(actual.configuration, expected.configuration);
  assert.equal(actual.revision, identity.head);
  assert.equal(actual.dirty, false);
  assert.deepEqual(actual.files, expected.files);
  const directory = directoryFor(actual);
  const nested = directory.files.get('src/main.ts')?.definitions.find(row => row.name === 'nested');
  assert.ok(nested);
  assert.equal(nested.owner, 'outer');
  const helper = directory.files.get('src/helper.ts')?.definitions[0];
  assert.ok(helper);
  assert.equal(directory.callers.get(helper.id)?.[0]?.id, nested.id);
  assert.deepEqual((await search({ search: 'Nested' })).hits, [{
    path: 'src/main.ts', id: nested.id, owner: 'outer', name: 'nested', line: 3, kind: 'function',
    digest: hash(scripts['src/main.ts']),
  }]);
  const linked = join(dirname(root), 'linked');
  git('worktree', 'add', '-q', '--detach', linked);
  assert.equal((await query({ path: 'src/main.ts' }, linked)).state, 'unavailable');
  const checkoutId = hash(JSON.stringify([environmentId, linked]));
  assert.equal((await query({ path: 'src/main.ts', checkoutId }, linked)).state, 'page');
  await writeFile(join(linked, 'src/edited.ts'), 'export const fromLinked = () => 4;');
  const result = await search({ search: 'fromLinked', checkoutId }, linked);
  assert.deepEqual(result.hits.map(hit => [hit.path, hit.line]), [['src/edited.ts', 1]]);
  assert.deepEqual((await search({ search: 'fromLinked' })).hits, []);
});

test('source spans verify file bytes, scope and path before returning verbatim lines', async t => {
  const bytes = 'const one = 1;\r\nconst two = "世界";\r\n' + '// line\r\n'.repeat(99);
  const path = 'src/shared.ts';
  const { root, query, write, identity } = await fixture(t, { [path]: bytes, 'other/shared.ts': 'const other = 0;' });
  const range = { path, digest: hash(bytes), source: true, startLine: 2, endLine: 2 };
  const { environmentId: _, ...address } = identity;
  assert.deepEqual(await query(range), { ...address, state: 'source', path, digest: hash(bytes),
    startLine: 2, endLine: 2, nextLine: null, truncated: false, text: 'const two = "世界";\r\n' });
  assert.equal((await query({ ...range, checkoutId: hash('foreign') })).state, 'unavailable');
  assert.equal((await query({ ...range, path: 'other/shared.ts' })).state, 'stale');
  const full = await query({ ...range, startLine: 1, endLine: 100 });
  assert.equal(full.state, 'source');
  assert.equal(full.text.split('\r\n').filter(Boolean).length, 100);
  assert.deepEqual(await query({ ...range, startLine: 1, endLine: 101 }), { state: 'unavailable', cause: 'invalid-input', retryable: false });
  assert.deepEqual(await query({ ...range, startLine: 3, endLine: 2 }), { state: 'unavailable', cause: 'invalid-input', retryable: false });
  await write(path, bytes.replace('世界', 'changed'));
  assert.equal((await query(range)).state, 'stale');
  await rm(join(root, path));
  assert.notEqual((await query(range)).state, 'source');
});

test('source previews identify the parser line after a verified terminal newline', async t => {
  const lf = 'export function f() {\n  return 1;\n';
  const crlf = lf.replaceAll('\n', '\r\n');
  const unterminated = lf.trimEnd();
  const { query, program, write, identity } = await fixture(t, {
    'lf.ts': lf, 'crlf.ts': crlf, 'no-newline.ts': unterminated,
  });
  const { environmentId: _, ...address } = identity;
  for (const [path, bytes, ending] of [['lf.ts', lf, '\n'], ['crlf.ts', crlf, '\r\n']] as const) {
    const { files } = await program({ path });
    assert.deepEqual(files.find(file => file.path === path)?.diagnostics, [
      { line: 3, source: 'TraceDecay', message: 'The parser could not read this syntax.' },
    ]);
    const base = { path, digest: hash(bytes), source: true };
    const eof = { ...base, startLine: 3, endLine: 3 };
    const last = { ...address, path, digest: base.digest, state: 'source',
      startLine: 2, endLine: 2, nextLine: null, truncated: false, text: '  return 1;' + ending };
    assert.deepEqual(await query({ ...base, startLine: 2, endLine: 2 }), last);
    assert.deepEqual(await query(eof), { ...last, eofLine: 3 });
    assert.deepEqual(await query({ ...eof, startLine: 4, endLine: 4 }), { state: 'unavailable', cause: 'invalid-input', retryable: false });
    assert.deepEqual(await query({ ...eof, endLine: 4 }), { state: 'unavailable', cause: 'invalid-input', retryable: false });
    await write(path, bytes + '}' + ending);
    assert.deepEqual(await query(eof), { state: 'stale', cause: 'stale', retryable: true });
  }
  const noNewline = { path: 'no-newline.ts', digest: hash(unterminated), source: true };
  const regular = await query({ ...noNewline, startLine: 2, endLine: 2 });
  assert.equal(regular.state, 'source');
  assert.equal(regular.text, '  return 1;');
  assert.equal(regular.eofLine, undefined);
  assert.deepEqual(await query({ ...noNewline, startLine: 3, endLine: 3 }), { state: 'unavailable', cause: 'invalid-input', retryable: false });
});

test('search hits carry the declaration ID and owner of same-line methods', async t => {
  const contents = {
    'src/twins.ts': 'export class Reader { run() {} } export class Writer { run() {} }\n',
    'twins.rs': 'struct Reader; struct Writer; impl Reader { fn run(&self) {} } impl Writer { fn run(&self) {} }\n',
  };
  const { query, program } = await fixture(t, contents);
  const search = await query({ search: 'run' });
  assert.equal(search.state, 'search');
  for (const path of Object.keys(contents)) {
    const hits: Search['hits'] = search.hits.filter(hit => hit.path === path);
    assert.deepEqual(hits.map(hit => [hit.owner, hit.line]).sort(), [['Reader', 1], ['Writer', 1]], path);
    const file = (await program({ path, digest: hits[0]!.digest })).files.find(row => row.path === path);
    for (const hit of hits) {
      assert.deepEqual(file?.definitions.filter(row => row.id === hit.id).map(row => [row.owner, row.name]),
        [[hit.owner, 'run']], path);
    }
  }
});

test('a qualified selector separates a top-level function from a same-named method', async t => {
  const { reader } = await fixture(t, {
    'a.ts': 'export function run() {}\nexport class Reader { run() {} }\nexport function useMethod() { new Reader().run(); }\n',
  });
  const inspect = async (symbol: string): Promise<Ready> => {
    const result = Schema.decodeUnknownSync(Analysis)(await reader.query(null, { path: 'a.ts', symbol }));
    assert.equal(result.state, 'ready');
    return result;
  };
  assert.equal((await inspect('run')).selection, 'symbol_ambiguous');
  const free = await inspect('a.ts::run');
  assert.deepEqual([free.selection, free.symbols.map(row => row.line)], ['symbol', [1]]);
  const method = await inspect('a.ts::Reader::run');
  assert.deepEqual([method.selection, method.symbols.map(row => row.line), method.callers.map(row => row.name)],
    ['symbol', [2], ['useMethod']]);
});

test('on a large checkout only the selected module and reachable imports need interiors', async t => {
  const { program } = await fixture(t, {
    ...scripts,
    ...Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`lib/${i}.ts`, 'export function unrelated() {}'])),
  });
  const current = await program({ path: 'src/main.ts' });
  assert.deepEqual(current.files.map(row => row.path), ['src/helper.ts', 'src/main.ts']);
  const listed = directoryFor(current);
  const helper = listed.files.get('src/helper.ts')?.definitions[0];
  assert.ok(helper);
  assert.equal(listed.callers.get(helper.id)?.length, 1);
});

test('real catalog discovery includes mixed languages beyond the graph sample and native places open the bodies they can read', async t => {
  const contents: Record<string, string> = {
    '.gitattributes': '*.ts filter=check diff=check\n',
    'main.rs': 'struct Worker;\nimpl Worker {\n    pub fn gather(&self) {}\n}\n',
    'pkg/job.py': 'class Reader:\n    def gather(self):\n        return None\n',
    'other.ts': 'export function gather() {}',
    'z.lua': 'function gather()\n  return 1\nend\n',
    ...Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`a/${i}.ts`, '// unrelated'])),
  };
  const { program, query, root, git } = await fixture(t, contents);
  git('config', 'filter.check.clean', 'touch ran-clean && cat');
  git('config', 'diff.check.textconv', 'touch ran-textconv && cat');
  const search = await query({ search: 'GATHER' });
  assert.equal(search.state, 'search');
  assert.ok(search.limitations.length);
  assert.deepEqual(search.hits.map(hit => hit.path).sort(), ['main.rs', 'other.ts', 'pkg/job.py', 'z.lua']);
  await program({ path: 'other.ts' });
  for (const name of ['ran-clean', 'ran-textconv']) await assert.rejects(access(join(root, name)), { code: 'ENOENT' });
  for (const [path, owner, line, endLine, operations] of [
    ['main.rs', 'Worker', 3, 3, ['input &self']],
    ['pkg/job.py', 'Reader', 2, 3, ['input self', 'operation None', 'return return None']],
  ] as const) {
    const hit: Search['hits'][number] | undefined = search.hits.find(item => item.path === path);
    const source = contents[path];
    assert.ok(hit && source);
    assert.equal(hit.digest, hash(source));
    const result = await program({ path, digest: hit.digest });
    assert.match(result.analyzer, /TraceDecay/);
    const file = result.files.find(item => item.path === path);
    assert.ok(file);
    assert.equal(file.status, 'partial');
    assert.doesNotMatch(file.limitations.join(' '), /unavailable/);
    const def = file.definitions.find(item => item.name === 'gather');
    assert.ok(def);
    assert.equal(def.kind, 'method');
    assert.match(def.id, /^symbol\./);
    assert.deepEqual([def.owner, def.line, def.endLine, def.exported], [owner, line, endLine, false]);
    assert.deepEqual(def.blocks.flatMap(block => block.operations).map(row => row.kind + ' ' + row.text), operations);
  }
  // A language without a flow table keeps its signs and says why they are bare.
  const [lua] = (await program({ path: 'z.lua' })).files;
  assert.ok(lua);
  assert.match(lua.limitations.join(' '), /TraceDecay.*Statements.*unavailable/);
  assert.deepEqual(lua.definitions.map(row => [row.name, row.blocks]), [['gather', []]]);
});

test('Go declarations name their receiver and are not called static', async t => {
  const { program } = await fixture(t, {
    'pool.go': 'package p\n\nvar limit = 4\n\nvar later int\n\ntype Pool[T any] struct{}\n\ntype Bare struct{}\n\n' +
      'func (p *Pool[T]) Run() int { return limit }\n\nfunc (Bare) Stop() {}\n\nfunc free() {}\n',
  });
  const [pool] = (await program({ path: 'pool.go' })).files;
  assert.ok(pool);
  const shown = (name: string) => {
    const row = pool.definitions.find(row => row.name === name);
    assert.ok(row);
    return [row.owner, row.kind];
  };
  assert.deepEqual(['Run', 'Stop', 'free', 'limit', 'later'].map(shown),
    [['Pool', 'method'], ['Bare', 'method'], ['', 'function'], ['', 'var'], ['', 'var']]);
});

test('a deeply nested script costs its own room, not the rooms of the scripts beside it', async t => {
  const levels = 5000;
  const { query, program } = await fixture(t, {
    'plain.ts': 'export function plain() { return 1; }\nexport function other() { return plain(); }\n',
    'deep.ts': `export function deep() { return ${'('.repeat(levels)}1${' + 1)'.repeat(levels)}; }\n`,
  });
  const page = await query({ path: 'plain.ts' });
  assert.equal(page.state, 'page');
  const { files } = await program({ path: 'plain.ts' });
  assert.deepEqual(files.find(file => file.path === 'plain.ts')?.definitions.map(row => row.name), ['plain', 'other']);
  const deep = files.find(file => file.path === 'deep.ts');
  assert.ok(deep);
  assert.deepEqual([deep.status, deep.definitions, deep.limitations],
    ['failed', [], ['This file is nested too deeply to analyze.']]);
});

test('unsupported files and unadmitted paths never provide fallback text or search hits', async t => {
  const hidden = 'export function hidden() {}';
  const { query, search, program, root, temp, write } = await fixture(t, {
    '.gitignore': 'ignored.ts\n', 'unknown.blah': hidden, 'binary.ts': Buffer.from([0, 255]), 'clean.ts': 'export function safe() {}',
  });
  await write('ignored.ts', 'export function hidden() {}');
  await symlink(join(root, 'clean.ts'), join(root, 'alias.ts'));
  await symlink(temp, join(root, 'outside'));
  const unknown = await program({ path: 'unknown.blah' });
  assert.equal(unknown.files[0]?.status, 'unsupported');
  assert.deepEqual(unknown.files[0]?.definitions, []);
  assert.ok(unknown.files[0]?.limitations.length);
  const binary = await program({ path: 'binary.ts' });
  assert.deepEqual(binary.files.map(row => [row.path, row.status]), [['binary.ts', 'unsupported']]);
  const clean = await program({ path: 'clean.ts' });
  assert.deepEqual(clean.files.map(row => row.path), ['clean.ts']);
  assert.deepEqual((await search({ search: 'hidden' })).hits, []);
  for (const [path, text] of [
    ['ignored.ts', 'export function hidden() {}'],
    ['alias.ts', 'export function safe() {}'],
    ['unknown.blah', hidden],
  ] as const) {
    assert.notEqual((await query({ path, source: true, digest: hash(text), startLine: 1, endLine: 1 })).state, 'source');
  }
  for (const path of ['ignored.ts', 'outside/main/clean.ts', '../escape', '.git/config']) {
    assert.deepEqual(await query({ path }), { state: 'unavailable', cause: path.startsWith('.') ? 'invalid-input' : 'missing', retryable: false });
  }
});

// One shape from each group of rooms that the removed credential filter refused in Module
// Federation core, TraceDecay and Rspack. Every value is synthetic.
const formerlyRefused: Record<string, [string, string[], string, number]> = {
  'a credential name read from the environment': ['commit-gen.js', [
    "import OpenAI from 'openai';", 'const client = new OpenAI({', '  apiKey: process.env.OPENAI_API_KEY,', '});',
    'export function ask() { return client; }'], 'ask', 5],
  'a password in plain text': ['login.ts', [
    "const password = 'hunter-2-plain-words';", 'export function login() { return password; }'], 'login', 2],
  'a provider key': ['key.ts', [
    'export function key() { return "' + ['sk', '-test-', '1234567890abcdef'].join('') + '"; }'], 'key', 1],
  'a long link in the first line': ['compare.ts', [
    '// https://github.com/example/node-semver/blob/7d2f1b9c4e6a8053f1d2c3b4a5968778695a4b3c/functions/compare.js#L12-L48',
    'export function compare() { return 0; }'], 'compare', 2],
  'a long generated word': ['StartupHelpers.ts', [
    "export const id = 'webpack/runtime/x7Kq2ZtWm9Lx4Rb8Vn3Yc6Pd1Hs5Jf0Ga';", 'export function start() { return id; }'], 'start', 2],
  'a credential name in a native language': ['config.rs', [
    'pub struct Config { pub api_key: String }', 'pub fn load() -> Config {',
    '    Config { api_key: "abcdef0123456789abcdef".to_owned() }', '}'], 'load', 2],
};
for (const [group, [path, lines, name, line]] of Object.entries(formerlyRefused))
  test('a room opens, is found and shows its lines despite ' + group, async t => {
    const source = lines.join('\n') + '\n';
    const { program, query, search } = await fixture(t, { [path]: source });
    const index = await program({ path, digest: hash(source) });
    const file = index.files.find(row => row.path === path);
    assert.ok(file);
    assert.equal(file.digest, hash(source));
    assert.ok(file.definitions.some(row => row.name === name && row.line === line), JSON.stringify(file));
    assert.ok((await search({ search: name })).hits.some(hit => hit.path === path && hit.line === line));
    const span = await query({ path, source: true, digest: hash(source), startLine: 1, endLine: lines.length });
    assert.equal(span.state, 'source');
    assert.equal(span.text, source);
  });

test('a room names what stands in the way of reading its file', async t => {
  const large = 'x'.repeat(1024 * 1024 + 1);
  const { root, temp, git, program, query, write } = await fixture(t, {
    'pnpm-lock.yaml': large, 'locked.ts': 'export const a = 1;', 'gone.ts': 'export const b = 2;' });
  await writeFile(join(temp, 'private.ts'), 'export function outsideTheCheckout() {}');
  await symlink('../../skills/walk', join(root, 'walk'));
  await symlink(join(temp, 'private.ts'), join(root, 'away.ts'));
  await symlink('nowhere.ts', join(root, 'dangling.ts'));
  git('add', '.');
  const room = async (path: string) => {
    const { files, dirty, revision } = await program({ path });
    assert.deepEqual([files.length, dirty, typeof revision], [1, null, 'string']);
    const [file] = files;
    assert.ok(file?.limitations[0]);
    assert.deepEqual([file.path, file.status, file.definitions], [path, 'unsupported', []]);
    return file.limitations[0];
  };
  assert.match(await room('pnpm-lock.yaml'), /^This file is 1\.0 MiB\. Files over 1\.0 MiB are not read\./);
  assert.equal(await room('walk'), 'This is a symbolic link to ../../skills/walk. The link is not followed.');
  assert.equal(await room('dangling.ts'), 'This is a symbolic link to nowhere.ts. The link is not followed.');
  assert.ok((await room('away.ts')).includes(join(temp, 'private.ts')));
  assert.ok(!JSON.stringify(await program({ path: 'away.ts' })).includes('outsideTheCheckout'));
  await rm(join(root, 'gone.ts'));
  assert.deepEqual(await query({ path: 'gone.ts' }), { state: 'unavailable', cause: 'missing', retryable: false });
  await chmod(join(root, 'locked.ts'), 0);
  // Root can read any file, so only an ordinary account sees the refusal.
  if (process.getuid?.() !== 0)
    assert.deepEqual(await query({ path: 'locked.ts' }), { state: 'unavailable', cause: 'unreadable', retryable: false });
  assert.deepEqual(await query({ path: 'absent.ts' }), { state: 'unavailable', cause: 'missing', retryable: false });
  await write('pnpm-lock.yaml', large + 'x');
  assert.equal((await query({ path: 'pnpm-lock.yaml', digest: hash('an earlier visit') })).state, 'stale');
});

test('a file that moved or lost its folder is missing, not unreadable or changed', async t => {
  const { query, root, write } = await fixture(t, { 'folder/file.ts': 'export const a = 1;', 'Notes.md': '# Notes' });
  await rm(join(root, 'folder'), { recursive: true });
  await write('folder', 'now a file');
  assert.deepEqual(await query({ path: 'folder/file.ts' }), { state: 'unavailable', cause: 'missing', retryable: false });
  await rename(join(root, 'Notes.md'), join(root, 'moving.md'));
  await rename(join(root, 'moving.md'), join(root, 'NOTES.md'));
  assert.deepEqual(await query({ path: 'Notes.md' }), { state: 'unavailable', cause: 'missing', retryable: false });
});

test.skipIf(process.platform === 'win32')('the dashboard names a link but keeps a nested repository closed', async t => {
  const text = 'export function foreign() {}\n';
  const { root, git, write, identity: { head } } = await fixture(t, { '.gitignore': 'dist/\n', 'vendor/inside.ts': text, 'own.ts': text });
  await write('dist/out.js', text);
  await symlink('dist/out.js', join(root, 'built.js'));
  await symlink('/nowhere/else.ts', join(root, 'away.ts'));
  // The parent repository tracks this file, then the folder becomes a repository of its own.
  git('init', '-q', 'vendor');
  await symlink('inside.ts', join(root, 'vendor/link.ts'));
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    assert.ok(openStandaloneQueries);
    const reader = yield* openStandaloneQueries({ root }) as Effect.Effect<DashboardReader, unknown, Scope>;
    const projects = yield* openDashboardProjects(root);
    // Without a run of its own, each method is the effect that it would run.
    const { places } = dashboardProjectMethods(projects, (_place, use) => use(reader),
      (<A>(operation: A) => operation) as unknown as Parameters<typeof dashboardProjectMethods>[2], () => new Error('invalid'), undefined);
    const { projectId, checkoutId } = projects.main;
    const ask = (input: object) => places({ projectId, checkoutId, head, ...input }) as unknown as Effect.Effect<Place, unknown>;
    for (const input of [{ path: 'vendor/inside.ts' }, { path: 'vendor/link.ts' }, { path: 'dist/out.js' },
      { path: 'vendor/inside.ts', source: true, digest: hash(text), startLine: 1, endLine: 1 }]) {
      const answer = yield* ask(input);
      assert.equal(answer.state, 'unavailable', JSON.stringify([input, answer]));
      assert.equal(JSON.stringify(answer).includes('foreign'), false);
    }
    for (const [path, target] of [['built.js', 'dist/out.js'], ['away.ts', '/nowhere/else.ts']]) {
      const page = yield* ask({ path });
      assert.equal(page.state, 'page', path);
      assert.ok(Buffer.from(page.data, 'base64').toString().includes('symbolic link to ' + target));
    }
    assert.equal((yield* ask({ path: 'own.ts' })).state, 'page');
  })));
});

test('deliberately broken JSON opens a room', async t => {
  const path = 'tsconfig-extends/1/b.json';
  const { program } = await fixture(t, { [path]: '{ "compilerOptions": { "strict": \n' });
  const index = await program({ path });
  assert.deepEqual(index.files.map(row => row.path), [path]);
});

test('repeat visits reuse the verified program but refresh after an edit or a new dependency', async t => {
  const path = 'src/main.ts';
  const { page, write, program } = await fixture(t, scripts);
  const { CodeEngine }: { CodeEngine: { prototype: NativeEngine } } = createRequire(import.meta.url)(nativeAddon);
  const calls = rs.spyOn(CodeEngine.prototype, 'program');
  const first = await page({ path });
  assert.deepEqual(await page({ path }), first);
  assert.equal(calls.mock.calls.length, 1);
  await write('src/helper.ts', 'export function helper() { return 42; }');
  const edit = await page({ path });
  assert.notEqual(edit.generation, first.generation);
  assert.equal(calls.mock.calls.length, 2);
  await write('src/another.ts', 'export function another() {}');
  const next = await program({ path });
  assert.ok(next.files.some(file => file.path === 'src/another.ts'));
  assert.equal(calls.mock.calls.length, 3);
});

test('unborn and dirty files, stale hits, checkout identity, publication races and malformed requests', async t => {
  const path = 'src/main.ts';
  const { query, page, search, program, write, git, reader, identity } = await fixture(t, scripts, false);
  const unborn = await program({ path });
  assert.equal(unborn.revision, null);
  assert.equal(unborn.dirty, null);
  const { digest } = (await search({ search: 'outer' })).hits[0]!;
  await write(path, 'function changed() {}');
  assert.deepEqual(await query({ path, digest }), { state: 'stale', cause: 'stale', retryable: true });
  for (const input of [{ path, search: 'abc' }, { search: ' ' }, { search: 'x'.repeat(129) }, { path, offset: 1 },
    { path, generation: hash('x') }, { path, digest: 'bad' }, { path, checkoutId: hash('foreign') }]) {
    assert.deepEqual(await query(input), { state: 'unavailable', cause: 'invalid-input', retryable: false });
  }
  assert.deepEqual(await reader.query(null, { worldPlaces: { ...identity, path }, path }), { state: 'unavailable', cause: 'invalid-input', retryable: false });
  git('add', '.');
  git('commit', '-qm', 'first');
  assert.deepEqual(await query({ path }), { state: 'stale', cause: 'stale', retryable: true });
  const head = git('rev-parse', 'HEAD').toString().trim();
  await write(path, 'function changedAgain() {}');
  const current = await page({ head, path });
  assert.equal(JSON.parse(Buffer.from(current.data, 'base64').toString('utf8')).dirty, true);
  const { CodeEngine }: { CodeEngine: { prototype: NativeEngine } } = createRequire(import.meta.url)(nativeAddon);
  const read = CodeEngine.prototype.program;
  await write(path, 'function editing() {}');
  const save = rs.spyOn(CodeEngine.prototype, 'program').mockImplementationOnce(async function (this: NativeEngine, ...args) {
    const result = await read.apply(this, args);
    await write(path, 'function saved() {}');
    return result;
  });
  assert.deepEqual(await query({ head, path }), { state: 'stale', cause: 'stale', retryable: true });
  assert.equal(save.mock.calls.length, 1);
});

test('byte pages and name search stay within frames and continuations recheck dependency bytes', async t => {
  const path = 'src/many.ts';
  const text = Array.from({ length: 520 }, (_, i) => `export function flower${i}() { return "🌷"; }`).join('\n');
  const { program, query, page, write } = await fixture(t, { ...scripts, [path]: text });
  const result = await program({ path });
  assert.equal(result.files.find(file => file.path === path)?.definitions.length, 520);
  const hits: Search['hits'][number][] = [];
  let offset: number | null = 0;
  do {
    const search = await query({ search: 'flower', offset });
    assert.equal(search.state, 'search');
    assert.ok(search.hits.length > 0 && search.hits.length <= 40);
    hits.push(...search.hits);
    offset = search.next;
  } while (offset !== null);
  assert.equal(new Set(hits.map(item => item.name)).size, 520);
  const first = await page({ path });
  assert.equal(first.gzip, true);
  assert.equal(first.next, 42_000);
  const continuation = { path, generation: first.generation, offset: first.next };
  assert.deepEqual(await query({ ...continuation, generation: hash('other') }), { state: 'stale', cause: 'stale', retryable: true });
  await write('src/helper.ts', 'export function helper() { return "new"; }');
  assert.deepEqual(await query(continuation), { state: 'stale', cause: 'stale', retryable: true });
  assert.notEqual((await page({ path })).generation, first.generation);
});

test('oversized context can be omitted without leaving dangling calls or emitting an oversized target', async t => {
  const path = 'small.ts';
  const { program, query } = await fixture(t, {
    [path]: 'import { large } from "./large"; export function start() { large(1); }',
    'large.ts': 'export function large(a: number) {\n' + 'a++;\n'.repeat(36_000) + '}\n',
  });
  const result = await program({ path });
  assert.deepEqual(result.files.map(file => file.path), [path]);
  const call = result.files[0]?.definitions[0]?.blocks.flatMap(row => row.operations).find(op => op.kind === 'call');
  assert.equal(call?.binding, 'unresolved');
  assert.equal(call?.target, undefined);
  assert.deepEqual(await query({ path: 'large.ts' }), { state: 'unavailable', cause: 'limit', retryable: false });
});

test('different map samples and file visits preserve the active agent index and recheck uncommitted edits', async t => {
  const { reader, identity, program, write } = await fixture(t, { ...scripts, 'pkg/lib.ts': 'export function other() {}' });
  const { CodeEngine }: { CodeEngine: { prototype: NativeEngine } } = createRequire(import.meta.url)(nativeAddon);
  const calls = rs.spyOn(CodeEngine.prototype, 'index');
  const code = (projectCode: object) => reader.query(null, { projectCode }).then(Schema.decodeUnknownSync(ProjectCodeQueryResult));
  const symbols = () => code({ operation: 'symbols', filePath: 'src/main.ts' });
  const map = () => reader.query(null, { worldGraph: { ...identity, paths: ['pkg'] } }).then(Schema.decodeUnknownSync(RepositoryGraph));
  const first = await symbols();
  assert.ok(first.nodes.some(node => node.name === 'outer'));
  const graph = await map();
  assert.equal(graph.coverage.filesIndexed, 1);
  assert.deepEqual((await map()).nodes, graph.nodes);
  assert.equal(calls.mock.calls.length, 2);
  await program({ path: 'src/main.ts' });
  const next = await symbols();
  assert.deepEqual(next.nodes, first.nodes);
  assert.equal(next.index.generation, first.index.generation);
  // The rooms of scripts need no index at all.
  assert.equal(calls.mock.calls.length, 2);
  await write('pkg/lib.ts', 'export function changed() {}');
  assert.notEqual((await map()).generation, graph.generation);
  const freshness = await code({ operation: 'freshness' });
  assert.equal(freshness.index.generation, first.index.generation);
  assert.notEqual((await symbols()).index.generation, first.index.generation);
});

test('the plugin’s place operations bind place requests and reject malformed or cross-checkout replies', async () => {
  const handlers = await Effect.runPromise(featurePlugin.activate);
  const release = traceDecayRelease('node.js', 'web.js');
  const address = { checkoutId: hash('checkout'), head: null };
  const input = { ...address, search: 'read' };
  const priorHit = { path: 'src/app.ts', digest: hash('app'), kind: 'function', name: 'read', line: 1 };
  const value = { ...address, state: 'search', hits: [{ ...priorHit, id: 'declaration', owner: '' }], next: null, limitations: [] };
  for (const [id, type] of [['project-places', 'project'], ['checkout-places', 'thread']] as const) {
    const handler = handlers.find(row => row.definition.localId === id);
    assert.ok(handler);
    assert.equal(handler.definition.version, '2');
    const accepts = Schema.is(handler.definition.input);
    const path = 'src/app.ts';
    const generation = hash('source');
    for (const request of [{ path }, { path, generation, offset: 42_000 }, { search: 'read', offset: 1 }]) {
      assert.ok(accepts({ ...address, ...request }));
    }
    for (const request of [
      { search: ' read' }, { search: 'a\nb' }, { search: 'read', path }, { search: 'read', digest: generation },
      { path, offset: 42_000 }, { path, generation }, { path, generation, offset: 1 },
      { path, generation, offset: 42_000 * 200 },
    ]) {
      assert.equal(accepts({ ...address, ...request }), false, JSON.stringify(request));
    }
    const sourceSpan = { ...address, path, digest: generation, source: true, startLine: 2, endLine: 101,
      repository: type === 'project' ? generation + '.' + generation : 'linked' };
    assert.ok(accepts(sourceSpan));
    assert.equal(accepts({ ...sourceSpan, endLine: 102 }), false);
    assert.equal(accepts({ ...sourceSpan, endLine: 1 }), false);
    assert.ok(release.operations.some(row => row.localId === id && row.scope === type && row.version === '2'));
    const invoke = (reply: typeof Schema.Json.Type, scopeType: 'project' | 'thread' = type) => {
      const request = handler.handle(input);
      const query = (worker: string, resource: string, request: unknown) => {
        assert.deepEqual([worker, resource, request], ['project', 'engine', { worldPlaces: { ...input, environmentId } }]);
        return Effect.succeed(reply);
      };
      const scope = { environmentId: EnvironmentId.make(environmentId), projectId: ProjectId.make('project') };
      const principal = { taskId: 'world-places-fixture', commandId: 'world-places-fixture' };
      const handled = type === 'project'
        ? request.pipe(Effect.provideService(FeatureServiceInvocation, {
          scope: scopeType === 'project' ? { type: 'project', ...scope } : { type: 'thread', ...scope, threadId: ThreadId.make('thread') },
          queryProjectRoot: query, principal, pluginId: 'tracedecay', consumerPluginId: 'tracedecay',
        }))
        : request.pipe(Effect.provideService(FeatureInvocation, {
          scope: { ...scope, threadId: ThreadId.make('thread') },
          queryProjectWorker: query, principal: { sessionId: 'world-places-fixture' },
          readThreadContext: Effect.die('Unexpected thread context read'),
          readDomainSnapshot: () => Effect.die('Unexpected domain snapshot read'),
        }));
      return Effect.runPromise(handled as Effect.Effect<unknown, unknown>);
    };
    assert.deepEqual(await invoke(value), value);
    for (const invalid of [{}, { ...value, hits: [priorHit] }, { ...value, checkoutId: hash('other') },
      { ...value, head: 'a'.repeat(40) }])
      assert.deepEqual(await invoke(invalid), { state: 'unavailable', cause: 'internal', retryable: false });
    if (type === 'project') assert.deepEqual(await invoke(value, 'thread'), { state: 'unavailable', cause: 'internal', retryable: false });
  }
});

test('file impact shows verified importing modules separately from callers and tests', async t => {
  const contents = {
    'src/port.ts': 'export const make = () => 3;',
    'src/port.test.ts': '// import site\nimport { make } from "./port.ts";\nexport const value = make;',
    'src/use.ts': 'import { make } from "./port.ts";\nexport function use() { return make(); }',
    'src/unrelated.ts': 'export const text = "./port.ts";',
  };
  const { reader, write } = await fixture(t, contents);
  const inspect = async () => {
    const result = Schema.decodeUnknownSync(Analysis)(await reader.query(null, { path: 'src/port.ts' }));
    assert.equal(result.state, 'ready');
    return result;
  };
  const impact = await inspect();
  assert.equal(impact.state, 'ready');
  const callerModule = { path: 'src/use.ts', line: 1, sha256: hash(contents['src/use.ts']) };
  assert.deepEqual(impact.importers, [
    { path: 'src/port.test.ts', line: 2, sha256: hash(contents['src/port.test.ts']) },
    callerModule,
  ]);
  assert.deepEqual(impact.callers, [{ ...callerModule, name: 'use', line: 2 }]);
  assert.equal(impact.coverage.relationSemantics, 'static_candidates');
  assert.deepEqual(impact.tests, []);
  await write('src/port.test.ts', 'export const text = "./port.ts";');
  assert.deepEqual((await inspect()).importers, [callerModule]);
});

test('checkout coverage counts only rooms the game can furnish and names the first gap of each kind', async t => {
  const { root, git, write } = await fixture(t, {
    ...scripts,
    'a/tally.ts': 'export function add(a: number) { return a + 1; }',
    'b/tally.ts': 'export class Tally { count = 0; bump() { this.count++; } }',
    'broken.ts': 'export const broken = ;',
    'census.py': 'LIMIT = 3\n\n\nclass Census:\n    def enroll(self):\n        return 1\n',
    'notes.blah': 'Inventory notes',
    'types.ts': 'export interface Shape { side: number }',
    // A second survey page must not hide its doors.
    ...Object.fromEntries(Array.from({ length: 14 }, (_, i) => [`many/${i}.txt`, 'plain'])),
  });
  await symlink('src/main.ts', join(root, 'alias.ts'));
  git('add', 'alias.ts');
  git('commit', '-qm', 'link');
  await write('draft.ts', 'export function draft() {}');
  await write('output/build.ts', 'export function built() {}');
  await rm(join(root, 'many/13.txt'));
  const report = await coverage(root, { addon: nativeAddon, jobs: 2 });
  assert.equal(report.revision, git('rev-parse', 'HEAD').toString().trim());
  assert.deepEqual(report.counts, {
    trackedFiles: 23, fileDestinations: 22, enterableInteriors: 5, supportedSymbols: 9,
    symbolsWithMachinery: 8,
  });
  const at = (name: keyof typeof report.categories) => [report.categories[name].count, report.categories[name].first?.path];
  assert.deepEqual(at('withoutDestination'), [1, 'many/13.txt']);
  assert.deepEqual(at('unreadFolders'), [0, undefined]);
  assert.deepEqual(at('refused'), [0, undefined]);
  assert.deepEqual(at('failed'), [1, 'broken.ts']);
  assert.match(report.categories.failed.first!.reason, /^TraceDecay L1/);
  assert.deepEqual(at('unsupported'), [15, 'alias.ts']);
  assert.deepEqual(at('partial'), [1, 'census.py']);
  assert.deepEqual(at('withoutDeclarations'), [1, 'types.ts']);
  assert.deepEqual(at('brokenRooms'), [0, undefined]);
  assert.deepEqual(at('symbolsWithoutMachinery'), [1, 'census.py']);
  assert.deepEqual((report.languages as Record<string, { signs: unknown }>)['.py']?.signs,
    { 'This runs as part of the code around it. Its steps are in that room.': { const: 1 } });
  assert.deepEqual(report.files.filter(row => row.path.endsWith('tally.ts')).map(row => [row.path, row.symbols]),
    [['a/tally.ts', 1], ['b/tally.ts', 1]]);
});
