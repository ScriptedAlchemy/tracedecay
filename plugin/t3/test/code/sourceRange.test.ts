import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from '@rstest/core';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { readSourceRange, SourceRangeQuery, type SourceRangeFile } from '../../src/core/sourceRange.ts';

const encoder = new TextEncoder();
type Entries = Readonly<Record<string, string | Uint8Array>>;
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

// An in-memory checkout. Every read records the path it was given.
function files(entries: Entries) {
  const reads: string[] = [];
  const readFile: SourceRangeFile = path => {
    reads.push(path);
    const content = entries[path];
    if (content === undefined) return Effect.fail(Object.assign(new Error('missing'), { code: 'ENOENT' }));
    return Effect.succeed(typeof content === 'string' ? encoder.encode(content) : content);
  };
  return { readFile, reads };
}

const read = (query: unknown, entries: Entries) => Effect.runPromise(readSourceRange(query, files(entries).readFile));
const failure = (query: unknown, entries: Entries) => Effect.runPromise(Effect.flip(readSourceRange(query, files(entries).readFile)));
const decodes = Schema.is(SourceRangeQuery);
const decode = Schema.decodeUnknownSync(SourceRangeQuery);

test('the query schema bounds paths, lines, window and byte budget', () => {
  assert.equal(decode({ path: 'src/a.ts', startLine: 1, endLine: 1 }).maxBytes, 32768);
  assert.equal(decode({ path: 'src/a.ts', startLine: 5, endLine: 2004, maxBytes: 65536 }).maxBytes, 65536);
  assert.equal(decode({ path: 'src/a.ts', startLine: 1, endLine: 1, maxBytes: 1 }).maxBytes, 1);

  const valid = { path: 'src/a.ts', startLine: 1, endLine: 1, maxBytes: 10 };
  for (const change of [
    { path: '' }, { path: '../a.ts' }, { path: '/etc/passwd' }, { path: 'a/./b' }, { path: '.git/config' },
    { path: 'a\\b' }, { path: 'x'.repeat(361) }, { path: 'é'.repeat(181) },
    { startLine: 0 }, { startLine: 1.5, endLine: 2 }, { startLine: -1 }, { startLine: '1' },
    { endLine: 0 }, { startLine: 3, endLine: 2 }, { startLine: 1, endLine: 2001 }, { endLine: Infinity },
    { maxBytes: 0 }, { maxBytes: 65537 }, { maxBytes: 1.5 }, { maxBytes: null },
  ]) assert.equal(decodes({ ...valid, ...change }), false, JSON.stringify(change));
  assert.equal(decodes({ ...valid, startLine: 1, endLine: 2000 }), true);
  assert.equal(decodes({ path: 'a', startLine: 1, endLine: 1 }), false, 'the decoded type carries maxBytes');
});

test('invalid input is refused before the file is read', async () => {
  const checkout = files({ 'a.ts': 'one\n' });
  const error = await Effect.runPromise(Effect.flip(readSourceRange({ path: '../a.ts', startLine: 1, endLine: 1 },
    checkout.readFile)));
  assert.equal(error._tag, 'FeatureProjectStorageError');
  assert.equal(error.reason, 'invalid-input');
  const extra = await Effect.runPromise(Effect.flip(readSourceRange({
    path: 'a.ts', startLine: 1, endLine: 1, checkout: 'other',
  }, checkout.readFile)));
  assert.equal(extra.reason, 'invalid-input');
  const missing = await Effect.runPromise(Effect.flip(readSourceRange({ path: 'gone.ts', startLine: 0, endLine: 1 },
    checkout.readFile)));
  assert.equal(missing.reason, 'invalid-input', 'a missing file is not reported before its query is validated');
  assert.deepEqual(checkout.reads, []);
});

test('an unreadable file is unavailable and the decoded relative path is what gets read', async () => {
  const checkout = files({});
  const error = await Effect.runPromise(Effect.flip(readSourceRange({ path: 'src/gone.ts', startLine: 1, endLine: 2 },
    checkout.readFile)));
  assert.equal(error._tag, 'FeatureProjectStorageError');
  assert.equal(error.reason, 'unavailable');
  assert.deepEqual(checkout.reads, ['src/gone.ts']);
});

test('NUL in the first 8 KiB or invalid UTF-8 is binary, ahead of range checks', async () => {
  const query = { path: 'b', startLine: 50, endLine: 60 };
  assert.equal((await failure(query, { b: 'text\0more\n' })).reason, 'binary');
  assert.equal((await failure(query, { b: Uint8Array.of(0x61, 0xff, 0x0a) })).reason, 'binary');
  assert.equal((await failure(query, { b: Uint8Array.of(0x61, 0xe2, 0x82) })).reason, 'binary', 'cut 3-byte sequence');
  const edgeNul = `${'a'.repeat(8191)}\0\n`;
  assert.equal((await failure(query, { b: edgeNul })).reason, 'binary', 'the last byte that is probed');
  const lateNul = `${'a'.repeat(8192)}\0\n`;
  const result = await read({ path: 'b', startLine: 1, endLine: 1 }, { b: lateNul });
  assert.equal(result.text, lateNul);
  const lateSurrogate = Buffer.concat([Buffer.from(`first\n${'a'.repeat(8192)}`), Uint8Array.of(0xed, 0xa0, 0x80)]);
  assert.equal((await failure({ path: 'b', startLine: 1, endLine: 1 }, { b: lateSurrogate })).reason, 'binary',
    'invalid UTF-8 counts past the probe and outside the requested line');
});

test('a start past the end is out of range and reports the line count', async () => {
  const error = await failure({ path: 'a', startLine: 4, endLine: 9 }, { a: 'one\ntwo\nthree\n' });
  assert.equal(error._tag, 'FeatureProjectStorageError');
  assert.equal(error.reason, 'out-of-range');
  assert.equal(error.totalLines, 3);
  const empty = await failure({ path: 'a', startLine: 1, endLine: 1 }, { a: '' });
  assert.deepEqual([empty.reason, empty.totalLines], ['out-of-range', 0]);
});

test('an end past the last line clips, with or without a trailing newline', async () => {
  const cases: [content: string, totalLines: number, text: string][] = [
    ['one\ntwo\nthree\n', 3, 'two\nthree\n'],
    ['one\ntwo\nthree', 3, 'two\nthree'],
    ['one\ntwo\n\n', 3, 'two\n\n'],
  ];
  for (const [content, totalLines, text] of cases) {
    const result = await read({ path: 'a', startLine: 2, endLine: 40 }, { a: content });
    assert.deepEqual(result, {
      path: 'a', startLine: 2, endLine: totalLines, totalLines, text, truncated: false, nextLine: null,
      digest: sha256(encoder.encode(content)),
    });
  }
});

test('CRLF and LF count lines alike and keep their bytes', async () => {
  const crlf = 'one\r\ntwo\r\nthree\r\n';
  const lf = 'one\ntwo\nthree\n';
  const mixed = 'one\r\ntwo\nthr\ree\r\nfour';
  const fromCrlf = await read({ path: 'a', startLine: 2, endLine: 3 }, { a: crlf });
  const fromLf = await read({ path: 'a', startLine: 2, endLine: 3 }, { a: lf });
  assert.deepEqual([fromCrlf.totalLines, fromCrlf.text], [3, 'two\r\nthree\r\n']);
  assert.deepEqual([fromLf.totalLines, fromLf.text], [3, 'two\nthree\n']);
  const fromMixed = await read({ path: 'a', startLine: 3, endLine: 4 }, { a: mixed });
  assert.deepEqual([fromMixed.totalLines, fromMixed.text], [4, 'thr\ree\r\nfour'], 'a lone CR is not a line end');
});

test('truncation stops at the last complete line that fits', async () => {
  const content = 'aaaa\nbbbb\ncccc\ndddd\n';
  const result = await read({ path: 'a', startLine: 1, endLine: 4, maxBytes: 14 }, { a: content });
  assert.deepEqual({ ...result, digest: undefined }, {
    path: 'a', startLine: 1, endLine: 2, totalLines: 4, text: 'aaaa\nbbbb\n', truncated: true, nextLine: 3,
    digest: undefined,
  });
  const exact = await read({ path: 'a', startLine: 2, endLine: 3, maxBytes: 10 }, { a: content });
  assert.deepEqual([exact.text, exact.truncated, exact.nextLine], ['bbbb\ncccc\n', false, null]);
  const crlf = await read({ path: 'a', startLine: 1, endLine: 2, maxBytes: 6 }, { a: 'one\r\ntwo\r\n' });
  assert.deepEqual([crlf.text, crlf.endLine, crlf.nextLine], ['one\r\n', 1, 2], 'CRLF is never split at a boundary');
});

test('a first line longer than the budget stops at a UTF-8 character boundary', async () => {
  const line = 'aé€😀b\nnext\n'; // 1 + 2 + 3 + 4 + 1 bytes before LF
  const cuts: [maxBytes: number, text: string][] = [[1, 'a'], [2, 'a'], [3, 'aé'], [5, 'aé'], [6, 'aé€'], [9, 'aé€'], [10, 'aé€😀'], [11, 'aé€😀b']];
  for (const [maxBytes, text] of cuts) {
    const result = await read({ path: 'a', startLine: 1, endLine: 2, maxBytes }, { a: line });
    assert.deepEqual([result.text, result.endLine, result.truncated, result.nextLine], [text, 1, true, 2],
      `maxBytes ${maxBytes}`);
    assert.ok(encoder.encode(result.text).length <= maxBytes);
  }
  const tooSmall = await read({ path: 'a', startLine: 1, endLine: 1, maxBytes: 3 }, { a: '😀' });
  assert.deepEqual([tooSmall.text, tooSmall.truncated, tooSmall.nextLine], ['', true, null]);
  const lastLine = await read({ path: 'a', startLine: 2, endLine: 2, maxBytes: 2 }, { a: 'x\nyyyy' });
  assert.deepEqual([lastLine.text, lastLine.truncated, lastLine.nextLine], ['yy', true, null],
    'a partial final line has no continuation');
});

test('the UTF-8 BOM is preserved and uses three bytes of the page budget', async () => {
  const content = '\uFEFFa\nb\n', query = { path: 'a', startLine: 1, endLine: 2 };
  const whole = await read(query, { a: content });
  assert.deepEqual([whole.text, whole.totalLines], [content, 2]);
  const partial = await read({ ...query, maxBytes: 4 }, { a: content });
  assert.deepEqual([partial.text, partial.endLine, partial.truncated, partial.nextLine], ['\uFEFFa', 1, true, 2]);
  const complete = await read({ ...query, maxBytes: 5 }, { a: content });
  assert.deepEqual([complete.text, complete.endLine, complete.truncated, complete.nextLine], ['\uFEFFa\n', 1, true, 2]);
});

test('following nextLine reconstructs the file exactly', async () => {
  const lines = Array.from({ length: 257 }, (_, index) =>
    `${'x'.repeat(index % 23)}${index % 5 === 0 ? 'ü€😀' : ''}${index % 7 === 0 ? '\r\n' : '\n'}`);
  const content = `\uFEFF${lines.join('')}tail`;
  const bytes = encoder.encode(content);
  for (const maxBytes of [48, 100, 1000, 65536]) {
    const pages: string[] = [];
    let startLine = 1;
    for (;;) {
      const page = await read({ path: 'a', startLine, endLine: startLine + 99, maxBytes }, { a: bytes });
      assert.ok(!page.truncated || page.text.endsWith('\n'), 'every line here fits the budget');
      assert.equal(page.digest, sha256(bytes));
      pages.push(page.text);
      if (page.endLine === page.totalLines) break;
      assert.ok(!page.truncated || page.nextLine !== null);
      startLine = page.nextLine ?? page.endLine + 1;
    }
    assert.equal(pages.join(''), content, `maxBytes ${maxBytes}`);
    assert.ok(pages.join('').startsWith('\uFEFF'), 'the BOM stays verbatim');
  }
});
