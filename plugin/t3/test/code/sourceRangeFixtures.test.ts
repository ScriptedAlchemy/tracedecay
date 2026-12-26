import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from '@rstest/core';
import * as Effect from 'effect/Effect';
import { readSourceRange, type SourceRangeError } from '../../src/core/sourceRange.ts';

type Query = { path: string; startLine: number; endLine: number; maxBytes?: number };
const sha256 = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');

async function fixture(t: TestContext, files: Readonly<Record<string, string | Uint8Array>>) {
  const dir = await fs.mkdtemp(join(tmpdir(), 'source-range-'));
  t.onTestFinished(() => fs.rm(dir, { recursive: true, force: true }));
  for (const [path, bytes] of Object.entries(files)) {
    const target = join(dir, path);
    await fs.mkdir(dirname(target), { recursive: true });
    await fs.writeFile(target, bytes);
  }
  const readFile = (path: string) => Effect.tryPromise(() => fs.readFile(join(dir, path)));
  return {
    read: (query: Query) => Effect.runPromise(readSourceRange(query, readFile)),
    failure: async (query: Query, reason: SourceRangeError['reason'], totalLines?: number) => {
      const error = await Effect.runPromise(Effect.flip(readSourceRange(query, readFile)));
      assert.equal(error._tag, 'FeatureProjectStorageError');
      assert.equal(error.reason, reason, query.path);
      if (totalLines !== undefined) assert.equal(error.totalLines, totalLines);
    },
  };
}

test('LF, CRLF and mixed endings count alike and preserve their bytes', async t => {
  const files = {
    'lf.txt': 'first\nsecond\nthird\n',
    'crlf.txt': 'first\r\nsecond\r\nthird\r\n',
    'mixed.txt': 'first\r\nsec\rond\nthird\r\n',
    'blank-lf.txt': 'a\n\n',
  };
  const { read } = await fixture(t, files);
  const cases: [path: string, expected: string][] = [
    ['lf.txt', 'second\nthird\n'],
    ['crlf.txt', 'second\r\nthird\r\n'],
    ['mixed.txt', 'sec\rond\nthird\r\n'],
  ];
  for (const [path, expected] of cases) {
    const page = await read({ path, startLine: 2, endLine: 3 });
    assert.equal(page.totalLines, 3, path);
    assert.equal(page.endLine, 3, path);
    assert.deepEqual(Buffer.from(page.text), Buffer.from(expected), path);
  }
  const blank = await read({ path: 'blank-lf.txt', startLine: 2, endLine: 3 });
  assert.deepEqual([blank.totalLines, blank.endLine, blank.text], [2, 2, '\n']);
});

test('the UTF-8 BOM is preserved and uses three bytes of the page budget', async t => {
  const path = 'bom.txt';
  const source = '\uFEFFa\nb\n';
  const { read } = await fixture(t, { [path]: source });
  const query = { path, startLine: 1, endLine: 2 };
  const whole = await read(query);
  assert.deepEqual(Buffer.from(whole.text), Buffer.from(source));
  assert.equal(whole.totalLines, 2);

  const partial = await read({ ...query, maxBytes: 4 });
  assert.deepEqual([partial.text, partial.endLine, partial.truncated, partial.nextLine], ['\uFEFFa', 1, true, 2]);
  assert.equal(Buffer.byteLength(partial.text), 4);

  const complete = await read({ ...query, maxBytes: 5 });
  assert.deepEqual([complete.text, complete.endLine, complete.truncated, complete.nextLine], ['\uFEFFa\n', 1, true, 2]);
  assert.equal(Buffer.byteLength(complete.text), 5);
});

test('an oversized line is cut only at complete UTF-8 characters', async t => {
  const path = 'long-line.txt';
  const { read } = await fixture(t, {
    [path]: `aé€😀${'x'.repeat(128)}`,
    'astral-first.txt': '😀tail',
  });
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const cuts: [maxBytes: number, expected: string][] = [[2, 'a'], [5, 'aé'], [9, 'aé€'], [10, 'aé€😀']];
  for (const [maxBytes, expected] of cuts) {
    const page = await read({ path, startLine: 1, endLine: 1, maxBytes });
    assert.equal(page.text, expected, `maxBytes ${maxBytes}`);
    const bytes = Buffer.from(page.text);
    assert.ok(bytes.length <= maxBytes);
    assert.equal(decoder.decode(bytes), page.text);
    assert.deepEqual([page.endLine, page.totalLines, page.truncated, page.nextLine], [1, 1, true, null]);
  }
  const emptyPrefix = await read({ path: 'astral-first.txt', startLine: 1, endLine: 1, maxBytes: 3 });
  assert.deepEqual([emptyPrefix.text, emptyPrefix.endLine, emptyPrefix.truncated, emptyPrefix.nextLine], ['', 1, true, null]);
});

test('an empty file has no addressable lines', async t => {
  const path = 'empty.txt';
  const { failure } = await fixture(t, { [path]: '' });
  await failure({ path, startLine: 1, endLine: 1 }, 'out-of-range', 0);
});

test('a single unterminated line clips the end of the range to EOF', async t => {
  const path = 'nested/single.txt';
  const text = 'one line with no terminator';
  const { read, failure } = await fixture(t, { [path]: text });
  const page = await read({ path, startLine: 1, endLine: 2000 });
  assert.deepEqual(page, {
    path, startLine: 1, endLine: 1, totalLines: 1, text, truncated: false, nextLine: null, digest: sha256(text),
  });
  await failure({ path, startLine: 2, endLine: 2 }, 'out-of-range', 1);
});

test('byte-limited pages reconstruct a 10,000-line file with one whole-file digest', async t => {
  const path = 'many-lines.txt';
  const lines = Array.from({ length: 10000 }, (_, index) => {
    const word = `${index + 1}:${'x'.repeat(index % 31)}${index % 5 === 0 ? 'é€😀' : ''}`;
    return index === 9999 ? word : word + (index % 7 === 0 ? '\r\n' : '\n');
  });
  const bytes = Buffer.from(lines.join(''));
  assert.ok(bytes.length < 1024 * 1024);
  const digest = sha256(bytes);
  const { read } = await fixture(t, { [path]: bytes });
  const maxBytes = 1024;
  const pages: string[] = [];
  let sawTruncation = false;
  for (let startLine = 1; startLine <= lines.length;) {
    const endLine = startLine + 1999;
    const page = await read({ path, startLine, endLine, maxBytes });
    const selectedEnd = Math.min(endLine, lines.length);
    assert.equal(page.path, path);
    assert.equal(page.startLine, startLine);
    assert.equal(page.totalLines, lines.length);
    assert.equal(page.digest, digest);
    assert.ok(page.endLine >= startLine && page.endLine <= selectedEnd);
    assert.equal(page.text, lines.slice(startLine - 1, page.endLine).join(''));
    assert.ok(Buffer.byteLength(page.text) <= maxBytes);
    if (page.truncated) {
      sawTruncation = true;
      assert.ok(page.endLine < selectedEnd);
      assert.ok(page.text.endsWith('\n'));
      assert.equal(page.nextLine, page.endLine + 1);
      assert.ok(Buffer.byteLength(page.text + lines[page.endLine]) > maxBytes);
    } else {
      assert.equal(page.endLine, selectedEnd);
      assert.equal(page.nextLine, null);
    }
    pages.push(page.text);
    if (page.endLine === page.totalLines) break;
    startLine = page.nextLine ?? page.endLine + 1;
  }
  assert.ok(sawTruncation);
  assert.deepEqual(Buffer.from(pages.join('')), bytes);
});

test('NUL detection includes byte 8192 but does not scan past it', async t => {
  const lateNul = `${'a'.repeat(8192)}\0\n`;
  const { read, failure } = await fixture(t, {
    'early-nul.txt': `${'a'.repeat(8191)}\0\n`,
    'late-nul.txt': lateNul,
  });
  await failure({ path: 'early-nul.txt', startLine: 2, endLine: 2 }, 'binary');
  const page = await read({ path: 'late-nul.txt', startLine: 1, endLine: 1 });
  assert.equal(page.totalLines, 1);
  assert.equal(page.text, lateNul);
  assert.equal(page.truncated, false);
});

test('invalid UTF-8 is binary even outside the requested line and NUL window', async t => {
  const { failure } = await fixture(t, {
    'incomplete.txt': Uint8Array.of(0xc3),
    'surrogate.txt': Buffer.concat([Buffer.from(`first\n${'a'.repeat(8192)}`), Uint8Array.of(0xed, 0xa0, 0x80)]),
  });
  await failure({ path: 'incomplete.txt', startLine: 2, endLine: 2 }, 'binary');
  await failure({ path: 'surrogate.txt', startLine: 1, endLine: 1 }, 'binary');
});

test('a missing file is unavailable only after its input is validated', async t => {
  const { failure } = await fixture(t, { 'nested/present.txt': 'present\n' });
  const query = { path: 'nested/missing.txt', startLine: 1, endLine: 1 };
  await failure({ ...query, startLine: 0 }, 'invalid-input');
  await failure(query, 'unavailable');
});
