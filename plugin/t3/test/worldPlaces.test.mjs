import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { FeatureInvocation } from '@t3tools/plugin-api/feature-server';
import { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { featurePlugin } from '../src/server.ts';
import { traceDecayRelease } from '../src/release.ts';
import { analyze } from '../../../dashboard/scripts/bramblewick-index/analyze.mjs';
import { coverage } from '../../../dashboard/scripts/bramblewick-index/coverage.mjs';
import { directoryFor, programSchema } from '../../../dashboard/src/workspaces/agents/squad/village/program.ts';
import { createReader } from '../engine.mjs';
import { Places } from '../src/core/survey.ts';
import { nativeAddon } from './engineResources.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const environmentId = 'places-fixture';

async function fixture(t, files, commit = true) {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'td-places-')));
  const root = join(temp, 'main');
  let reader;
  t.after(async () => {
    reader?.close();
    await rm(temp, { recursive: true, force: true });
  });
  await mkdir(root);
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null',
    '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', ...args], {
    cwd: root, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
  git('init', '-q', '-b', 'main');
  async function write(path, text) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  for (const [path, text] of Object.entries(files)) await write(path, text);
  if (commit) {
    git('add', '.');
    git('commit', '-qm', 'seed');
  }
  reader = createReader({ projectId: 'places-test', workspaceRoot: root }, nativeAddon);
  const { checkoutId, head } = await reader.query(null, { survey: { environmentId, directory: '', offset: 0, branches: false } });
  const identity = { environmentId, checkoutId, head };
  async function query(input, worktree = null) {
    const result = await reader.query(worktree, { worldPlaces: { ...identity, ...input } });
    assert.ok(Buffer.byteLength(JSON.stringify({ id: Number.MAX_SAFE_INTEGER, value: result })) < 65_536);
    return Schema.decodeUnknownSync(Places)(result);
  }
  async function program(input) {
    const chunks = [];
    let generation, gzip, offset = 0;
    do {
      const page = await query({ ...input, ...(generation && { generation }), offset });
      assert.equal(page.state, 'page');
      generation ??= page.generation;
      gzip ??= page.gzip;
      assert.equal(page.gzip, gzip);
      assert.deepEqual([page.generation, page.checkoutId, page.head, page.offset], [generation, checkoutId, head, offset]);
      const part = Buffer.from(page.data, 'base64');
      assert.ok(part.length > 0 && part.length <= 42_000);
      chunks.push(part);
      if (page.next !== null) assert.equal(page.next, offset + part.length);
      offset = page.next;
    } while (offset !== null);
    const payload = Buffer.concat(chunks);
    const bytes = gzip ? gunzipSync(payload, { maxOutputLength: 8 * 1024 * 1024 }) : payload;
    assert.ok(bytes.length <= 8 * 1024 * 1024);
    assert.equal(hash(bytes), generation);
    const value = programSchema.parse(JSON.parse(bytes.toString('utf8')));
    directoryFor(value);
    return value;
  }
  return { root, temp, git, reader, write, query, program, identity };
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
  const { program, identity, query, git, root } = await fixture(t, contents);
  const actual = await program({ path: 'src/main.ts' });
  const expected = analyze(Object.entries(contents).map(([path, text]) => ({ path, text })));
  assert.equal(actual.analyzer, expected.analyzer);
  assert.equal(actual.configuration, expected.configuration);
  assert.equal(actual.revision, identity.head);
  assert.equal(actual.dirty, false);
  assert.deepEqual(actual.files, expected.files);
  const directory = directoryFor(actual);
  const nested = directory.files.get('src/main.ts').definitions.find(row => row.name === 'nested');
  assert.equal(nested.owner, 'outer');
  const helper = directory.files.get('src/helper.ts').definitions[0];
  assert.equal(directory.callers.get(helper.id)[0].id, nested.id);
  assert.deepEqual((await query({ search: 'Nested' })).hits, [{
    path: 'src/main.ts', id: nested.id, owner: 'outer', name: 'nested', line: 3, kind: 'function',
    digest: hash(scripts['src/main.ts']),
  }]);
  const linked = join(dirname(root), 'linked');
  git('worktree', 'add', '-q', '--detach', linked);
  assert.equal((await query({ path: 'src/main.ts' }, linked)).state, 'unavailable');
  const checkoutId = hash(JSON.stringify([environmentId, linked]));
  assert.equal((await query({ path: 'src/main.ts', checkoutId }, linked)).state, 'page');
  await writeFile(join(linked, 'src/edited.ts'), 'export const fromLinked = () => 4;');
  const result = await query({ search: 'fromLinked', checkoutId }, linked);
  assert.deepEqual(result.hits.map(hit => [hit.path, hit.line]), [['src/edited.ts', 1]]);
  assert.deepEqual((await query({ search: 'fromLinked' })).hits, []);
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
  assert.deepEqual(await query({ ...range, startLine: 1, endLine: 101 }), { state: 'unavailable' });
  assert.deepEqual(await query({ ...range, startLine: 3, endLine: 2 }), { state: 'unavailable' });
  await write(path, bytes.replace('世界', 'changed'));
  assert.equal((await query(range)).state, 'stale');
  await rm(join(root, path));
  assert.notEqual((await query(range)).state, 'source');
});

test('source previews identify the compiler line after a verified terminal newline', async t => {
  const lf = 'export function f() {\n  return 1;\n';
  const crlf = lf.replaceAll('\n', '\r\n');
  const unterminated = lf.trimEnd();
  const { query, program, write, identity } = await fixture(t, {
    'lf.ts': lf, 'crlf.ts': crlf, 'no-newline.ts': unterminated,
  });
  const { environmentId: _, ...address } = identity;
  for (const [path, bytes, ending] of [['lf.ts', lf, '\n'], ['crlf.ts', crlf, '\r\n']]) {
    const { files } = await program({ path });
    assert.deepEqual(files.find(file => file.path === path).diagnostics, [
      { line: 3, source: 'TS1005', message: "'}' expected." },
    ]);
    const base = { path, digest: hash(bytes), source: true };
    const eof = { ...base, startLine: 3, endLine: 3 };
    const last = { ...address, path, digest: base.digest, state: 'source',
      startLine: 2, endLine: 2, nextLine: null, truncated: false, text: '  return 1;' + ending };
    assert.deepEqual(await query({ ...base, startLine: 2, endLine: 2 }), last);
    assert.deepEqual(await query(eof), { ...last, eofLine: 3 });
    assert.deepEqual(await query({ ...eof, startLine: 4, endLine: 4 }), { state: 'unavailable' });
    assert.deepEqual(await query({ ...eof, endLine: 4 }), { state: 'unavailable' });
    await write(path, bytes + '}' + ending);
    assert.deepEqual(await query(eof), { state: 'stale' });
  }
  const noNewline = { path: 'no-newline.ts', digest: hash(unterminated), source: true };
  const regular = await query({ ...noNewline, startLine: 2, endLine: 2 });
  assert.equal(regular.state, 'source');
  assert.equal(regular.text, '  return 1;');
  assert.equal(regular.eofLine, undefined);
  assert.deepEqual(await query({ ...noNewline, startLine: 3, endLine: 3 }), { state: 'unavailable' });
});

test('search hits carry the declaration ID and owner of same-line methods', async t => {
  const contents = {
    'src/twins.ts': 'export class Reader { run() {} } export class Writer { run() {} }\n',
    'twins.rs': 'struct Reader; struct Writer; impl Reader { fn run(&self) {} } impl Writer { fn run(&self) {} }\n',
  };
  const { query, program } = await fixture(t, contents);
  const search = await query({ search: 'run' });
  for (const path of Object.keys(contents)) {
    const hits = search.hits.filter(hit => hit.path === path);
    assert.deepEqual(hits.map(hit => [hit.owner, hit.line]).sort(), [['Reader', 1], ['Writer', 1]], path);
    const file = (await program({ path, digest: hits[0].digest })).files.find(row => row.path === path);
    for (const hit of hits) {
      assert.deepEqual(file.definitions.filter(row => row.id === hit.id).map(row => [row.owner, row.name]),
        [[hit.owner, 'run']], path);
    }
  }
});

test('a qualified selector separates a top-level function from a same-named method', async t => {
  const { reader } = await fixture(t, {
    'a.ts': 'export function run() {}\nexport class Reader { run() {} }\nexport function useMethod() { new Reader().run(); }\n',
  });
  const inspect = symbol => reader.query(null, { path: 'a.ts', symbol });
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
  const helper = listed.files.get('src/helper.ts').definitions[0];
  assert.equal(listed.callers.get(helper.id).length, 1);
});

test('real catalog discovery includes mixed languages beyond the graph sample and native places open the bodies they can read', async t => {
  const contents = {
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
  ]) {
    const hit = search.hits.find(item => item.path === path);
    assert.equal(hit.digest, hash(contents[path]));
    const result = await program({ path, digest: hit.digest });
    assert.match(result.analyzer, /TraceDecay/);
    const file = result.files.find(item => item.path === path);
    assert.equal(file.status, 'partial');
    assert.doesNotMatch(file.limitations.join(' '), /unavailable/);
    const def = file.definitions.find(item => item.name === 'gather');
    assert.equal(def.kind, 'method');
    assert.match(def.id, /^symbol\./);
    assert.deepEqual([def.owner, def.line, def.endLine, def.exported], [owner, line, endLine, false]);
    assert.deepEqual(def.blocks.flatMap(block => block.operations).map(row => row.kind + ' ' + row.text), operations);
  }
  // A language without a flow table keeps its signs and says why they are bare.
  const [lua] = (await program({ path: 'z.lua' })).files;
  assert.match(lua.limitations.join(' '), /TraceDecay.*Statements.*unavailable/);
  assert.deepEqual(lua.definitions.map(row => [row.name, row.blocks]), [['gather', []]]);
});

test('unsupported files, sanitized sources and unadmitted paths never provide fallback text or search hits', async t => {
  const secret = ['sk', '-test-', '1234567890abcdef'].join('');
  const hidden = 'export function hidden() { return "' + secret + '"; }';
  const { query, program, root, temp, write } = await fixture(t, {
    '.gitignore': 'ignored.ts\n', 'unknown.blah': hidden, 'binary.ts': Buffer.from([0, 255]), 'filtered.ts': hidden, 'clean.ts': 'export function safe() {}',
  });
  await write('ignored.ts', 'export function hidden() {}');
  await symlink(join(root, 'clean.ts'), join(root, 'alias.ts'));
  await symlink(temp, join(root, 'outside'));
  const unknown = await program({ path: 'unknown.blah' });
  assert.equal(unknown.files[0].status, 'unsupported');
  assert.deepEqual(unknown.files[0].definitions, []);
  assert.ok(unknown.files[0].limitations.length);
  const binary = await program({ path: 'binary.ts' });
  assert.deepEqual(binary.files.map(row => [row.path, row.status]), [['binary.ts', 'unsupported']]);
  const clean = await program({ path: 'clean.ts' });
  assert.deepEqual(clean.files.map(row => row.path), ['clean.ts']);
  assert.ok(!JSON.stringify([clean, unknown]).includes(secret));
  assert.deepEqual((await query({ search: 'hidden' })).hits, []);
  for (const [path, text] of [
    ['ignored.ts', 'export function hidden() {}'],
    ['alias.ts', 'export function safe() {}'],
    ['filtered.ts', hidden],
    ['unknown.blah', hidden],
  ]) {
    assert.notEqual((await query({ path, source: true, digest: hash(text), startLine: 1, endLine: 1 })).state, 'source');
  }
  for (const path of ['ignored.ts', 'filtered.ts', 'alias.ts', 'outside/main/clean.ts', '../escape', '.git/config']) {
    assert.deepEqual(await query({ path }), { state: 'unavailable' });
  }
});

test('a filtered opening comment preserves verified method lines and the checkout digest', async t => {
  const marker = ['sk', '-test-', '1234567890abcdef'].join('');
  const path = 'library.ts';
  const source = ['/**', ' * ' + marker, ' */', 'export class Library {', '  run() { return 42; }', '}'].join('\n');
  const { program, query } = await fixture(t, {
    [path]: source,
    'gap.ts': ['/**', ' */ const value = "' + marker + '";', '/*', ' */', 'export function other() {}'].join('\n'),
  });
  const index = await program({ path, digest: hash(source) });
  const file = index.files.find(row => row.path === path);
  assert.equal(file.digest, hash(source));
  assert.equal(file.status, 'partial');
  assert.ok(file.limitations.some(reason => reason.includes('filtered opening comment')));
  assert.ok(file.definitions.some(row => row.name === 'run' && row.line === 5));
  assert.ok(!JSON.stringify(index).includes(marker));
  assert.deepEqual((await query({ search: 'run' })).hits, []);
  assert.deepEqual(await query({ path: 'gap.ts' }), { state: 'unavailable' });
});

test('direct native places keep only declarations in verified lines of a filtered file', async t => {
  const marker = ['sk', '-test-', '1234567890abcdef'].join('');
  const path = 'library.rs';
  const source = [
    'fn prefix() {}',
    '',
    'fn crossing() {',
    '    let _value = "' + marker + '";',
    '}',
    '',
    'fn suffix() { prefix(); }',
    '',
  ].join('\n');
  const { program, query, write } = await fixture(t, {
    [path]: source,
    'filtered.rs': '// Unchanged header.\nfn hidden() { let _value = "' + marker + '"; }\n',
  });
  const digest = hash(source);
  const index = await program({ path });
  assert.equal(index.files.length, 1);
  const [file] = index.files;
  assert.equal(file.path, path);
  assert.equal(file.digest, digest);
  assert.equal(file.status, 'partial');
  assert.ok(file.limitations.some(reason => reason.includes('filtered source')));
  assert.deepEqual(file.definitions.map(({ name, line, endLine }) => [name, line, endLine]),
    [['prefix', 1, 1], ['suffix', 7, 7]]);
  assert.ok(file.definitions.every(def => def.blocks.length === 0));
  assert.equal(file.nativeCalls, undefined);
  assert.equal(file.diagnostics.length, 0);
  assert.ok(!JSON.stringify(index).includes(marker));

  assert.deepEqual(await query({ path: 'filtered.rs' }), { state: 'unavailable' });
  assert.deepEqual(await query({ path, source: true, digest, startLine: 1, endLine: 1 }), { state: 'unavailable' });
  assert.deepEqual((await query({ search: 'suffix' })).hits, []);
  assert.deepEqual(await query({ path, checkoutId: hash('foreign') }), { state: 'unavailable' });
  await write(path, source + '\n');
  assert.deepEqual(await query({ path, digest }), { state: 'stale' });
});

test('repeat visits reuse the verified program but refresh after an edit or a new dependency', async t => {
  const path = 'src/main.ts';
  const { query, write, program } = await fixture(t, scripts);
  const { CodeEngine } = createRequire(import.meta.url)(nativeAddon);
  const calls = t.mock.method(CodeEngine.prototype, 'index');
  const first = await query({ path });
  assert.equal(first.state, 'page');
  assert.deepEqual(await query({ path }), first);
  assert.equal(calls.mock.callCount(), 1);
  await write('src/helper.ts', 'export function helper() { return 42; }');
  const edit = await query({ path });
  assert.notEqual(edit.generation, first.generation);
  assert.equal(calls.mock.callCount(), 2);
  await write('src/another.ts', 'export function another() {}');
  const next = await program({ path });
  assert.ok(next.files.some(file => file.path === 'src/another.ts'));
  assert.equal(calls.mock.callCount(), 3);
});

test('unborn and dirty files, stale hits, checkout identity, publication races and malformed requests', async t => {
  const path = 'src/main.ts';
  const { query, program, write, git, reader, identity } = await fixture(t, scripts, false);
  const unborn = await program({ path });
  assert.equal(unborn.revision, null);
  assert.equal(unborn.dirty, null);
  const { digest } = (await query({ search: 'outer' })).hits[0];
  await write(path, 'function changed() {}');
  assert.deepEqual(await query({ path, digest }), { state: 'stale' });
  for (const input of [{ path, search: 'abc' }, { search: ' ' }, { search: 'x'.repeat(129) }, { path, offset: 1 },
    { path, generation: hash('x') }, { path, digest: 'bad' }, { path, checkoutId: hash('foreign') }]) {
    assert.deepEqual(await query(input), { state: 'unavailable' });
  }
  assert.deepEqual(await reader.query(null, { worldPlaces: { ...identity, path }, path }), { state: 'unavailable' });
  git('add', '.');
  git('commit', '-qm', 'first');
  assert.deepEqual(await query({ path }), { state: 'stale' });
  const head = git('rev-parse', 'HEAD').toString().trim();
  await write(path, 'function changedAgain() {}');
  const current = await query({ head, path });
  assert.equal(JSON.parse(Buffer.from(current.data, 'base64')).dirty, true);
  const { CodeEngine } = createRequire(import.meta.url)(nativeAddon);
  const facts = CodeEngine.prototype.facts;
  await write(path, 'function editing() {}');
  const save = t.mock.method(CodeEngine.prototype, 'facts', async function (...args) {
    const result = await facts.apply(this, args);
    await write(path, 'function saved() {}');
    return result;
  }, { times: 1 });
  assert.deepEqual(await query({ head, path }), { state: 'stale' });
  assert.equal(save.mock.callCount(), 1);
});

test('byte pages and name search stay within frames and continuations recheck dependency bytes', async t => {
  const path = 'src/many.ts';
  const text = Array.from({ length: 520 }, (_, i) => `export function flower${i}() { return "🌷"; }`).join('\n');
  const { program, query, write } = await fixture(t, { ...scripts, [path]: text });
  const result = await program({ path });
  assert.equal(result.files.find(file => file.path === path).definitions.length, 520);
  const hits = [];
  let offset = 0;
  do {
    const search = await query({ search: 'flower', offset });
    assert.equal(search.state, 'search');
    assert.ok(search.hits.length > 0 && search.hits.length <= 40);
    hits.push(...search.hits);
    offset = search.next;
  } while (offset !== null);
  assert.equal(new Set(hits.map(item => item.name)).size, 520);
  const first = await query({ path });
  assert.equal(first.gzip, true);
  assert.equal(first.next, 42_000);
  const continuation = { path, generation: first.generation, offset: first.next };
  assert.deepEqual(await query({ ...continuation, generation: hash('other') }), { state: 'stale' });
  await write('src/helper.ts', 'export function helper() { return "new"; }');
  assert.deepEqual(await query(continuation), { state: 'stale' });
  assert.notEqual((await query({ path })).generation, first.generation);
});

test('oversized context can be omitted without leaving dangling calls or emitting an oversized target', async t => {
  const path = 'small.ts';
  const { program, query } = await fixture(t, {
    [path]: 'import { large } from "./large"; export function start() { large(1); }',
    'large.ts': Array.from({ length: 6 }, (_, i) => `export function ${i ? 'large' + i : 'large'}(a: number) {\n` +
      'a++;\n'.repeat(6_000) + '}\n').join(''),
    'body.ts': 'export function body(a: number) {\n' + 'a++;\n'.repeat(36_000) + '}\n',
  });
  const result = await program({ path });
  assert.deepEqual(result.files.map(file => file.path), [path]);
  const call = result.files[0].definitions[0].blocks.flatMap(row => row.operations).find(op => op.kind === 'call');
  assert.equal(call.binding, 'unresolved');
  assert.equal(call.target, undefined);
  assert.deepEqual(await query({ path: 'large.ts' }), { state: 'unavailable' });
  // One body past its own limit costs only that room.
  const [body] = (await program({ path: 'body.ts' })).files.find(file => file.path === 'body.ts').definitions;
  assert.deepEqual(body.blocks, []);
  assert.match(body.limitations[0], /None are shown/);
});

test('different map samples and file visits preserve the active agent index and recheck uncommitted edits', async t => {
  const { reader, identity, program, write } = await fixture(t, { ...scripts, 'pkg/lib.ts': 'export function other() {}' });
  const { CodeEngine } = createRequire(import.meta.url)(nativeAddon);
  const calls = t.mock.method(CodeEngine.prototype, 'index');
  const symbols = () => reader.query(null, { projectCode: { operation: 'symbols', filePath: 'src/main.ts' } });
  const map = () => reader.query(null, { worldGraph: { ...identity, paths: ['pkg'] } });
  const first = await symbols();
  assert.ok(first.nodes.some(node => node.name === 'outer'));
  const graph = await map();
  assert.equal(graph.coverage.filesIndexed, 1);
  assert.deepEqual((await map()).nodes, graph.nodes);
  assert.equal(calls.mock.callCount(), 2);
  await program({ path: 'src/main.ts' });
  const next = await symbols();
  assert.deepEqual(next.nodes, first.nodes);
  assert.equal(next.index.generation, first.index.generation);
  assert.equal(calls.mock.callCount(), 3);
  await write('pkg/lib.ts', 'export function changed() {}');
  assert.notEqual((await map()).generation, graph.generation);
  const freshness = await reader.query(null, { projectCode: { operation: 'freshness' } });
  assert.equal(freshness.index.generation, first.index.generation);
  assert.notEqual((await symbols()).index.generation, first.index.generation);
});

test('installed operation handlers bind place requests and reject malformed or cross-checkout replies', async () => {
  const handlers = await Effect.runPromise(featurePlugin.activate);
  const release = traceDecayRelease('node.js', 'web.js');
  const address = { checkoutId: hash('checkout'), head: null };
  const input = { ...address, search: 'read' };
  const priorHit = { path: 'src/app.ts', digest: hash('app'), kind: 'function', name: 'read', line: 1 };
  const value = { ...address, state: 'search', hits: [{ ...priorHit, id: 'declaration', owner: '' }], next: null, limitations: [] };
  for (const [id, type, service, key] of [
    ['project-places', 'project', FeatureServiceInvocation, 'queryProjectRoot'],
    ['checkout-places', 'thread', FeatureInvocation, 'queryProjectWorker'],
  ]) {
    const handler = handlers.find(row => row.definition.localId === id);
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
    const invoke = (reply, scopeType = type) => Effect.runPromise(handler.handle(input).pipe(Effect.provideService(service, {
      scope: { type: scopeType, environmentId, projectId: 'project', ...(type === 'thread' && { threadId: 'thread' }) },
      [key]: (worker, resource, request) => {
        assert.deepEqual([worker, resource, request], ['project', 'engine', { worldPlaces: { ...input, environmentId } }]);
        return Effect.succeed(reply);
      },
    })));
    assert.deepEqual(await invoke(value), value);
    for (const invalid of [{}, { ...value, hits: [priorHit] }, { ...value, checkoutId: hash('other') },
      { ...value, head: 'a'.repeat(40) }])
      assert.deepEqual(await invoke(invalid), { state: 'unavailable' });
    if (type === 'project') assert.deepEqual(await invoke(value, 'thread'), { state: 'unavailable' });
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
  const inspect = () => reader.query(null, { path: 'src/port.ts' });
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
  const secret = ['sk', '-test-', '1234567890abcdef'].join('');
  const { root, git, write } = await fixture(t, {
    ...scripts,
    'a/tally.ts': 'export function add(a: number) { return a + 1; }',
    'b/tally.ts': 'export class Tally { count = 0; bump() { this.count++; } }',
    'broken.ts': 'export const broken = ;',
    'census.py': 'LIMIT = 3\n\n\nclass Census:\n    def enroll(self):\n        return 1\n',
    'filtered.ts': 'export function hidden() { return "' + secret + '"; }',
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
    trackedFiles: 24, fileDestinations: 23, enterableInteriors: 5, supportedSymbols: 9,
    symbolsWithMachinery: 8,
  });
  const at = name => [report.categories[name].count, report.categories[name].first?.path];
  assert.deepEqual(at('withoutDestination'), [1, 'many/13.txt']);
  assert.deepEqual(at('unreadFolders'), [0, undefined]);
  assert.deepEqual(at('refused'), [2, 'alias.ts']);
  assert.deepEqual(at('failed'), [1, 'broken.ts']);
  assert.match(report.categories.failed.first.reason, /^TS1109 L1/);
  assert.deepEqual(at('unsupported'), [14, 'many/0.txt']);
  assert.deepEqual(at('partial'), [1, 'census.py']);
  assert.deepEqual(at('withoutDeclarations'), [1, 'types.ts']);
  assert.deepEqual(at('brokenRooms'), [0, undefined]);
  assert.deepEqual(at('symbolsWithoutMachinery'), [1, 'census.py']);
  assert.deepEqual(report.languages['.py'].signs,
    { 'This runs as part of the code around it. Its steps are in that room.': { const: 1 } });
  assert.equal(report.files.find(row => row.path === 'filtered.ts').status, 'refused');
  assert.ok(!JSON.stringify(report).includes(secret));
  assert.deepEqual(report.files.filter(row => row.path.endsWith('tally.ts')).map(row => [row.path, row.symbols]),
    [['a/tally.ts', 1], ['b/tally.ts', 1]]);
});
