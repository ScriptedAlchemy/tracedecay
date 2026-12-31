import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, test, rs, type TestContext } from '@rstest/core';
import { createReader } from '../../engine.ts';
import { codeAnswer, lineageProof } from './replies.ts';
import type { WorkerResult } from '../../src/lineage/definition.ts';
import { loadNativeEngine, type NativeEngine, type ProjectCodeAnswer } from '../nativeFixture.ts';
import { nativeAddon } from '../engineResources.mjs';

afterEach(() => { rs.restoreAllMocks(); });

const CodeEngine = loadNativeEngine(nativeAddon);
type Postimage = { startLine: number; lineCount: number; digest: string; changedLines?: number[] };
const sha256 = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

async function fixture(t: TestContext, files: Record<string, string | Uint8Array> = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tracedecay-lineage-proof-')));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', '--template=', root], {
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
  for (const [path, contents] of Object.entries(files)) {
    await mkdir(join(root, dirname(path)), { recursive: true });
    await writeFile(join(root, path), contents);
  }
  const reader = createReader({ projectId: 'lineage-proof', workspaceRoot: root }, nativeAddon);
  t.onTestFinished(() => reader.close());
  const prove = (filePath: string, postimages: Postimage[] = [], symbol?: string): Promise<typeof WorkerResult.Type> =>
    reader.query(null, { codeLineage: { filePath, ...(symbol === undefined ? {} : { symbol }), postimages } }).then(lineageProof);
  const lineDigest = (source: string | Uint8Array, startLine: number, lineCount = 1) => {
    const bytes = Buffer.from(source);
    const starts = [0];
    for (let i = 0; i < bytes.length; i += 1) if (bytes[i] === 10) starts.push(i + 1);
    if (starts.at(-1) !== bytes.length) starts.push(bytes.length);
    const start = starts[startLine - 1];
    const end = starts[startLine - 1 + lineCount];
    if (start === undefined || end === undefined) throw new Error('requested line window is outside fixture');
    return sha256(bytes.subarray(start, end));
  };
  const unavailable = (filePath: string) => ({
    checkoutPath: root, filePath, state: 'unavailable', cause: 'unreadable', retryable: false, digest: null,
    symbolsComplete: false, symbols: [], postimages: [],
  });
  return { root, reader, prove, write: (path: string, contents: string | Uint8Array) => writeFile(join(root, path), contents), lineDigest, unavailable };
}

test('duplicate and overlapping complete-line windows are classified from line boundaries', async t => {
  const source = [
    'export function first() {',
    '  return "same";',
    '}',
    'export function second() {',
    '  return "same";',
    '}',
    '// repeated terminal',
    '// repeated terminal',
    '',
    'after duplicate block',
  ].join('\n');
  const { prove, lineDigest } = await fixture(t, { 'overlap.ts': source });
  const requests = [
    { startLine: 2, lineCount: 1, digest: lineDigest(source, 2) },
    { startLine: 5, lineCount: 1, digest: lineDigest(source, 5) },
    { startLine: 1, lineCount: 3, digest: lineDigest(source, 1, 3) },
    { startLine: 4, lineCount: 3, digest: lineDigest(source, 4, 3) },
    { startLine: 7, lineCount: 2, digest: lineDigest(source, 7, 2) },
    { startLine: 8, lineCount: 2, digest: lineDigest(source, 8, 2) },
    { startLine: 7, lineCount: 1, digest: lineDigest(source, 7) },
    { startLine: 8, lineCount: 1, digest: lineDigest(source, 8) },
    { startLine: 10, lineCount: 1, digest: lineDigest(source, 10) },
  ];
  const result = await prove('overlap.ts', requests, 'first');
  assert.equal(result.state, 'verified');
  assert.equal(result.digest, sha256(source));
  assert.deepEqual(result.postimages, [
    'ambiguous', 'ambiguous', 'matched', 'matched',
    'matched', 'matched', 'ambiguous', 'ambiguous', 'matched',
  ]);
  assert.deepEqual(result.symbols.map(row => [row.name, row.startLine, row.endLine]), [['first', 1, 3]]);
});

test('overlapping duplicate windows are ambiguous when their complete line ranges recur', async t => {
  const source = ['a', 'a', 'a', 'b', 'c', 'a', 'b', 'c', 'd'].join('\n') + '\n';
  const { prove, lineDigest } = await fixture(t, { 'overlap-aaa.ts': source });
  const requests = [
    { startLine: 1, lineCount: 2, digest: lineDigest(source, 1, 2) },
    { startLine: 2, lineCount: 2, digest: lineDigest(source, 2, 2) },
    { startLine: 4, lineCount: 3, digest: lineDigest(source, 4, 3) },
    { startLine: 7, lineCount: 2, digest: lineDigest(source, 7, 2) },
    { startLine: 5, lineCount: 3, digest: lineDigest(source, 5, 3) },
  ];
  const result = await prove('overlap-aaa.ts', requests);
  assert.deepEqual(result.postimages, ['ambiguous', 'ambiguous', 'matched', 'ambiguous', 'matched']);
});

test('CRLF and final unterminated windows preserve exact bytes and duplicate identity', async t => {
  const source = 'const shared = 1;\r\nconst shared = 1;\r\nexport const tail = "🧪";';
  const { prove } = await fixture(t, { 'crlf.ts': source });
  const requests = [
    { startLine: 1, lineCount: 1, digest: sha256('const shared = 1;\r\n') },
    { startLine: 1, lineCount: 1, digest: sha256('const shared = 1;\n') },
    { startLine: 2, lineCount: 1, digest: sha256('const shared = 1;\r\n') },
    { startLine: 3, lineCount: 1, digest: sha256('export const tail = "🧪";') },
    { startLine: 3, lineCount: 1, digest: sha256('export const tail = "🧪"\n') },
    { startLine: 4, lineCount: 1, digest: sha256('missing\n') },
  ];
  const result = await prove('crlf.ts', requests);
  assert.equal(result.state, 'verified');
  assert.equal(result.digest, sha256(source));
  assert.deepEqual(result.postimages, ['ambiguous', 'historical', 'ambiguous', 'matched', 'historical', 'historical']);
});

test('missing files return the exact missing envelope and absent postimages', async t => {
  const { root, prove } = await fixture(t);
  const result = await prove('absent.ts', [{ startLine: 1, lineCount: 1, digest: sha256('x\n') }]);
  assert.deepEqual(result, {
    checkoutPath: root, filePath: 'absent.ts', state: 'missing', cause: 'missing', retryable: false, digest: null,
    symbolsComplete: false, symbols: [], postimages: [],
  });
});

test('ignored regular files follow the same fail-closed Git roster as code evidence', async t => {
  const source = 'export function ignored() { return 1; }\n';
  const { prove, unavailable } = await fixture(t, { '.gitignore': 'ignored.ts\n', 'ignored.ts': source });
  assert.deepEqual(await prove('ignored.ts', [{ startLine: 1, lineCount: 1, digest: sha256(source) }]),
    unavailable('ignored.ts'));
});

test('symlinks are refused with the complete unavailable envelope', async t => {
  const target = 'export function target() { return 1; }\n';
  const { root, prove, unavailable } = await fixture(t, {
    'target.ts': target,
    'real-dir/child.ts': 'export function child() {}\n',
  });
  await symlink('target.ts', join(root, 'inside-link.ts'));
  await symlink('/etc/hosts', join(root, 'outside-link.ts'));
  await symlink('real-dir', join(root, 'dir-link'));
  for (const filePath of ['inside-link.ts', 'outside-link.ts', 'dir-link/child.ts']) {
    assert.deepEqual(await prove(filePath, []), unavailable(filePath));
  }
});

test('oversized files use the complete unavailable envelope', async t => {
  const oversized = Buffer.alloc(1024 * 1024 + 1, 97);
  const { prove, unavailable } = await fixture(t, { 'oversized.ts': oversized });
  assert.deepEqual(await prove('oversized.ts', []), unavailable('oversized.ts'));
});

test('invalid UTF-8 still proves exact bytes but withholds native symbols', async t => {
  const invalidUtf8 = Buffer.from([0x65, 0x78, 0x70, 0x6f, 0x72, 0x74, 0x20, 0x66, 0x75, 0x6e, 0x63, 0x74, 0x69, 0x6f, 0x6e, 0x20, 0x61, 0x28, 0x29, 0x20, 0x7b, 0xff, 0x7d, 0x0a]);
  const { prove } = await fixture(t, { 'invalid.ts': invalidUtf8 });
  const result = await prove('invalid.ts', [{ startLine: 1, lineCount: 1, digest: sha256(invalidUtf8) }]);
  assert.equal(result.state, 'verified');
  assert.equal(result.digest, sha256(invalidUtf8));
  assert.deepEqual(result.postimages, ['matched']);
  assert.equal(result.symbolsComplete, false);
  assert.deepEqual(result.symbols, []);
});

test('unsupported non-source files prove postimages but never claim symbol coverage', async t => {
  const source = 'plain text with SECRET_PROOF_MARKER no parser\nsecond line\n';
  const { prove } = await fixture(t, { 'notes.txt': source });
  const result = await prove('notes.txt', [{ startLine: 1, lineCount: 2, digest: sha256(source) }]);
  assert.equal(result.state, 'verified');
  assert.equal(result.digest, sha256(source));
  assert.equal(result.symbolsComplete, false);
  assert.deepEqual(result.symbols, []);
  assert.deepEqual(result.postimages, ['matched']);
  assert.doesNotMatch(JSON.stringify(result), /SECRET_PROOF_MARKER/);
});

test('native symbol truncation is explicit for all-symbol and selector reads', async t => {
  const source = Array.from({ length: 70 }, (_, i) => `export function fn${String(i).padStart(2, '0')}() { return ${i}; }\n`).join('');
  const { prove } = await fixture(t, { 'many.ts': source });
  const all = await prove('many.ts');
  assert.equal(all.state, 'verified');
  assert.equal(all.symbolsComplete, false);
  assert.equal(all.symbols.length, 64);
  assert.equal(new Set(all.symbols.map(row => row.id)).size, 64);
  const selected = await prove('many.ts', [], 'fn69');
  assert.equal(selected.state, 'verified');
  assert.equal(selected.symbolsComplete, true);
  assert.deepEqual(selected.symbols.map(row => row.name), ['fn69']);
  const missing = await prove('many.ts', [], 'doesNotExist');
  assert.equal(missing.state, 'verified');
  assert.equal(missing.symbolsComplete, true);
  assert.deepEqual(missing.symbols, []);
});

test('file lineage prioritizes verified changes beyond the symbol page without crediting context or stale hunks', async t => {
  const lines = Array.from({ length: 160 }, (_, i) => `fn helper_${i + 1}() {}\n`);
  lines.push('fn repeated() {}\n', 'fn repeated() {}\n');
  const source = lines.join('');
  const { reader, prove, lineDigest } = await fixture(t, { 'large.rs': source });
  const hunk = (startLine: number, lineCount: number, changedLines: number[]) => ({
    startLine, lineCount, changedLines, digest: lineDigest(source, startLine, lineCount),
  });
  const requests = [
    { ...hunk(159, 1, [159]), digest: sha256('fn stale() {}\n') },
    hunk(161, 1, [161]),
    hunk(65, 90, [150, 152]),
    hunk(149, 3, [150]),
    hunk(160, 1, [160]),
  ];
  const result = await prove('large.rs', requests);
  assert.equal(result.digest, sha256(source));
  assert.deepEqual(result.postimages, ['historical', 'ambiguous', 'matched', 'matched', 'matched']);
  assert.equal(result.symbolsComplete, false);
  assert.equal(result.symbols.length, 64);
  assert.equal(new Set(result.symbols.map(row => row.id)).size, 64);
  assert.deepEqual(result.symbols.filter(row => row.startLine > 64).map(row => row.startLine).sort(),
    [150, 152, 160]);
  const named = await prove('large.rs', requests, 'helper_159');
  assert.equal(named.symbolsComplete, true);
  assert.deepEqual(named.symbols.map(row => row.name), ['helper_159']);
  const repeated = await prove('large.rs', requests, 'repeated');
  assert.deepEqual(repeated.symbols.map(row => row.startLine), [161, 162]);
  const outside = await reader.query(null, { codeLineage: { filePath: 'large.rs', postimages: [hunk(65, 2, [150])] } });
  assert.deepEqual(outside, { state: 'unavailable', cause: 'invalid-input', retryable: false });
});

test('large matched hunks share bounded native selection and keep changed symbols ahead of byte trimming', async t => {
  const prefix = 'a'.repeat(444);
  const source = Array.from({ length: 192 }, (_, i) => `export function ${prefix}${i}() { return ${i}; }\n`).join('');
  const { prove, lineDigest } = await fixture(t, { 'long.ts': source });
  const requests = [65, 97, 129, 161].map(startLine => ({
    startLine, lineCount: 32, digest: lineDigest(source, startLine, 32),
    changedLines: Array.from({ length: 32 }, (_, i) => startLine + i),
  }));
  const select = rs.spyOn(CodeEngine.prototype, 'selectProjectCodeV1');
  const result = await prove('long.ts', requests);
  assert.deepEqual(result.postimages, requests.map(() => 'matched'));
  assert.equal(result.symbolsComplete, false);
  assert.ok(result.symbols.length < 64);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 65_536 - 64);
  for (const { startLine } of requests) assert.ok(result.symbols.some(row => row.startLine === startLine));
  const lookups = select.mock.results.filter((_, index) => select.mock.calls[index]?.[5] !== undefined);
  assert.ok(lookups.length <= 64);
  const pages = await Promise.all(lookups.map(result => {
    assert.equal(result.type, 'return');
    return result.value as Promise<{ rows: { nodes: readonly unknown[] } }>;
  }));
  assert.ok(pages.reduce((sum, page) => sum + page.rows.nodes.length, 0) <= 64);
});

test('lineage keeps full-window proof separate from line selection and does not expand partial extractions', async t => {
  const source = Array.from({ length: 80 }, (_, i) => `export function fn${i}() { return ${i}; }\n`).join('');
  const { prove, lineDigest } = await fixture(t, { 'whole.ts': source, 'partial.ts': source + 'export function broken(\n' });
  const request = { startLine: 78, lineCount: 3, digest: lineDigest(source, 78, 3) };
  const result = await prove('whole.ts', [request]);
  assert.equal(result.symbolsComplete, false);
  assert.ok(result.symbols.some(row => row.name === 'fn78'));
  const partial = await prove('partial.ts', [{ ...request, changedLines: [79] }]);
  assert.deepEqual(partial.postimages, ['matched']);
  assert.equal(partial.symbolsComplete, false);
  assert.ok(!partial.symbols.some(row => row.name === 'fn78'));
  assert.equal((await prove('partial.ts', [request], 'fn78')).symbolsComplete, false);
});

test('UTF-16 columns count astral code units before a symbol anchor', async t => {
  const source = 'const emoji = "😀"; export function alpha() { return emoji; }\n';
  const { prove } = await fixture(t, { 'utf16.ts': source });
  const result = await prove('utf16.ts', [], 'alpha');
  assert.equal(result.state, 'verified');
  assert.equal(result.symbolsComplete, true);
  assert.equal(result.symbols.length, 1);
  const symbol = result.symbols[0];
  assert.ok(symbol);
  const exportIndex = source.indexOf('export');
  const functionIndex = source.indexOf('function');
  assert.equal(exportIndex, 20);
  assert.equal(functionIndex, 27);
  assert.equal(symbol.startColumn, functionIndex);
  assert.equal(symbol.endColumn, Buffer.from(source.replace(/\n$/, ''), 'utf16le').length / 2);
  const emojiIndex = source.indexOf('😀');
  assert.equal(emojiIndex, 15);
  assert.equal(source.codePointAt(emojiIndex), 0x1f600);
  assert.equal(Buffer.byteLength(source.slice(0, exportIndex)), 22);
});

test('a file edit during native selection invalidates symbols and proofs', async t => {
  const oldSource = 'export function race() { return 1; }\n';
  const newSource = 'export function race() { return 2222; }\n';
  const { root, prove, write } = await fixture(t, { 'race.ts': oldSource });
  const originalIndex = CodeEngine.prototype.index;
  let armed = true;
  rs.spyOn(CodeEngine.prototype, 'index').mockImplementation(async function (this: NativeEngine, ...args) {
    const result = await originalIndex.apply(this, args);
    if (armed) {
      armed = false;
      await write('race.ts', newSource);
    }
    return result;
  });
  const result = await prove('race.ts', [{ startLine: 1, lineCount: 1, digest: sha256(oldSource) }], 'race');
  assert.deepEqual(result, {
    checkoutPath: root, filePath: 'race.ts', state: 'unavailable', cause: 'stale', retryable: true, digest: null,
    symbolsComplete: false, symbols: [], postimages: [],
  });
});

test('mixed lineage and another operation is refused as invalid input', async t => {
  const { reader } = await fixture(t, { 'mixed.ts': 'export function mixed() {}\n' });
  const mixedCode = await reader.query(null, {
    codeLineage: { filePath: 'mixed.ts', postimages: [] },
    projectCode: { operation: 'status' },
  });
  assert.deepEqual(mixedCode, { state: 'unavailable', cause: 'invalid-input', retryable: false });
  const mixedSurvey = await reader.query(null, {
    codeLineage: { filePath: 'mixed.ts', postimages: [] },
    survey: { kind: 'project' },
  });
  assert.deepEqual(mixedSurvey, { state: 'unavailable', cause: 'invalid-input', retryable: false });
});

for (const [filePath, preamble, line] of [
  ['body.ts', 'interface Handler {\n  <A>(a: A): Promise<A>\n  <B>(b: B): Promise<B>\n}\n', 5],
  ['bytecode.c', 'static const int entries[] = {\n#include "entries.h"\n};\n', 4],
  ['os.cc', 'LIB_BEGIN_NAMESPACE\nvoid wrapped() { LIB_TRY { load(); } LIB_CATCH(...) { recover(); } }\nLIB_END_NAMESPACE\n', 4],
  ['format.cc', 'TEST(suite, enum) { check(); }\n', 2],
] as const) {
  test('saved edits update unused hints and named lineage together in ' + filePath, async t => {
    const ts = filePath.endsWith('.ts');
    const body = ts
      ? 'function disconnected() {}\nfunction live() {}\nexport function run() { live(); }\n'
      : 'static void disconnected(void) {}\nstatic void live(void) {}\nvoid run(void) { live(); }\n';
    const source = preamble + body;
    const { reader, prove, write, lineDigest } = await fixture(t, { [filePath]: source });
    const hints = (): Promise<ProjectCodeAnswer> => reader.query(null, { projectCode: { operation: 'dead-code', filePath } }).then(codeAnswer);
    const request = { startLine: line, lineCount: 1, digest: lineDigest(source, line) };

    async function checkComplete(startLine: number) {
      const result = await hints();
      assert.deepEqual(result.nodes.map(row => [row.name, row.startLine]), [['disconnected', startLine]]);
      const proof = await prove(filePath, [{ ...request, startLine }], 'disconnected');
      assert.equal(proof.state, 'verified');
      assert.deepEqual(proof.postimages, ['matched']);
      assert.equal(proof.symbolsComplete, true);
      assert.deepEqual(proof.symbols.map(row => [row.name, row.startLine]), [['disconnected', startLine]]);
    }

    await checkComplete(line);
    await write(filePath, source + (ts ? 'const broken = ;\n' : 'int broken( {\n'));
    const withheld = await hints();
    assert.deepEqual(withheld.nodes, []);
    assert.equal(withheld.coverage.state, 'partial');
    const partial = await prove(filePath, [request], 'disconnected');
    assert.equal(partial.state, 'verified');
    assert.deepEqual(partial.postimages, ['matched']);
    assert.equal(partial.symbolsComplete, false);
    assert.deepEqual(partial.symbols.map(row => [row.name, row.startLine]), [['disconnected', line]]);

    await write(filePath, '// moved\n' + source);
    await checkComplete(line + 1);
  });
}

test('named lineage locates initializer tables, template methods and call operators', async t => {
  const { prove } = await fixture(t, {
    'table.c': 'static const struct entry entries[] = {\n#include "entries.h"\n};\n',
    'box.cc': [
      'template <typename Allocator>',
      'class Box : public Allocator {',
      ' public:',
      '  using typename Allocator::value_type;',
      '  value_type* allocate() { return alloc(); }',
      '};',
      '',
    ].join('\n'),
    'predicate.cc': [
      'struct Predicate {',
      '  template <typename T, LIB_ENABLE_IF(!is_integer<T>::value)>',
      '  auto operator()(T) -> bool { return accept(); }',
      '};',
      '',
    ].join('\n'),
  });
  for (const [path, name, start, end] of [
    ['table.c', 'entries', 1, 3],
    ['box.cc', 'allocate', 5, 5],
    ['predicate.cc', 'operator()', 2, 3],
  ] as const) {
    const result = await prove(path, [], name);
    assert.equal(result.state, 'verified', path);
    assert.equal(result.symbolsComplete, true, path);
    assert.deepEqual(result.symbols.map(row => [row.name, row.startLine, row.endLine]),
      [[name, start, end]], path);
  }
});
