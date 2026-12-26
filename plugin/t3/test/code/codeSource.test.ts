import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from '@rstest/core';
import * as Cause from 'effect/Cause';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as Schema from 'effect/Schema';
import { makeSourceLookup, SourceLookupError, SourceLookupResult } from '../../src/core/codeSource.ts';

type LookupOptions = Parameters<typeof makeSourceLookup>[0];
type ProjectCode = LookupOptions['projectCode'];
type Answer = Effect.Success<ReturnType<ProjectCode>>;
type CodeAnswer = Extract<Answer, { operation: string }>;
type Digest = CodeAnswer['sourceDigests'][number];
type Row = CodeAnswer['nodes'][number];

const checkoutPath = '/work/checkout';
const path = 'src/defs.ts';
const index = { generation: 7, indexedCommit: '1'.repeat(40) };
const declaration = 'export function greet() {\r\n  return "こんにちは";\r\n}\r\n';
const source = '// prior line\r\n' + declaration + '// next line\r\n';
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const decodeResult = Schema.decodeUnknownSync(SourceLookupResult, { onExcessProperty: 'error' });

function symbol(file = path, startLine = 2, endLine = 4, name = 'greet'): Row {
  return {
    id: file + '#' + startLine, name, qualifiedName: file + '::' + name, kind: 'function', language: 'typescript',
    path: file, startLine, endLine, startColumn: 7, endColumn: 1, signature: null, isExported: true,
  };
}

const verified = (file = path, text = source): Digest => ({ path: file, digest: sha256(text), verified: true });

interface Fixture {
  nodes?: Row[];
  digests?: Digest[];
  resultLimitReached?: boolean;
  readFile?: LookupOptions['readFile'];
  projectCode?: () => ReturnType<ProjectCode>;
  reportedCheckout?: string;
}

function fixture({ nodes = [symbol()], digests = [verified()], resultLimitReached = false,
  readFile = () => Effect.succeed(Buffer.from(source)), projectCode, reportedCheckout = checkoutPath }: Fixture = {}) {
  const queries: Parameters<ProjectCode>[0][] = [];
  const reads: string[] = [];
  const answer: CodeAnswer = {
    operation: 'symbols', checkoutPath: reportedCheckout, nodes, sourceDigests: digests,
    matches: [], edges: [], files: [], unresolvedReferences: [], stats: null,
    selection: { state: 'matched', candidates: [] },
    coverage: {
      state: 'partial', catalogRevision: 'test', relationSemantics: 'static-candidates',
      columnEncoding: 'utf16-code-units', languages: ['typescript'], filesListed: 1,
      filesIndexed: 1, filesSkipped: 0, filesUnsupported: 0, filesFailed: 0,
      pendingReferences: 0, resultLimitReached, limitations: [],
    },
    index: { ...index, state: 'partial', headCommit: null, indexedAt: null, changedFiles: 0, changedPaths: [] },
  };
  const lookup = makeSourceLookup({
    checkoutPath,
    projectCode: query => Effect.suspend(() => {
      queries.push(query);
      return projectCode?.() ?? Effect.succeed(answer);
    }),
    readFile: file => Effect.suspend(() => {
      reads.push(file);
      return readFile(file);
    }),
  }).lookup;
  return {
    lookup, reads, queries,
    run: (input: unknown = { symbol: { name: 'greet' } }) => Effect.runPromise(lookup(input)).then(decodeResult),
    refuse: (input: unknown) => Effect.runPromise(Effect.flip(lookup(input))),
  };
}

function assertInvalid(error: unknown) {
  assert.ok(error instanceof SourceLookupError);
  assert.equal(error._tag, 'FeatureProjectStorageError');
  assert.equal(error.reason, 'invalid-input');
}

test('reads the exact inclusive declaration lines from the selected generation', async () => {
  const book = fixture();
  assert.deepEqual(await book.run({ symbol: { name: 'greet', filePath: path } }), {
    state: 'source', checkoutPath, symbol: symbol(), path, startLine: 2, endLine: 4,
    text: declaration, truncated: false, digest: sha256(source), index,
  });
  assert.deepEqual(book.queries, [{ operation: 'symbols', name: 'greet', filePath: path }]);
  assert.deepEqual(book.reads, [path]);
});

test('limits ambiguous candidates and never reads any file', async () => {
  const nodes = Array.from({ length: 22 }, (_, n) => symbol('src/' + n + '.ts'));
  const book = fixture({ nodes });
  assert.deepEqual(await book.run(), { state: 'ambiguous', checkoutPath, candidates: nodes.slice(0, 20) });
  assert.deepEqual(book.reads, []);
});

test('reports not-found when no declaration matches the selector', async () => {
  const book = fixture({ nodes: [symbol(path, 2, 4, 'farewell')] });
  assert.deepEqual(await book.run(), { state: 'not-found', checkoutPath });
  assert.deepEqual(book.reads, []);
});

test('uses the inclusive declaration span to select a line', async () => {
  const selected = 'function greet() {\n  return 1;\n}';
  const text = 'function greet() {}\n\n' + selected;
  const second = symbol(path, 3, 5);
  const book = fixture({ nodes: [symbol(path, 1, 1), second], digests: [verified(path, text)],
    readFile: () => Effect.succeed(Buffer.from(text)) });
  for (const line of [3, 4, 5]) {
    const result = await book.run({ symbol: { name: second.qualifiedName, line } });
    assert.ok(result.state === 'source');
    assert.deepEqual(result.symbol, second);
    assert.equal(result.text, selected);
  }
  assert.deepEqual(await book.run({ symbol: { name: 'greet', line: 2 } }), { state: 'not-found', checkoutPath });
  assert.equal(book.reads.length, 3);
});

test('keeps nested declarations ambiguous when both spans contain the line', async () => {
  const nodes = [symbol(path, 2, 4), symbol(path, 3, 3)];
  const book = fixture({ nodes });
  assert.deepEqual(await book.run({ symbol: { name: 'greet', line: 3 } }),
    { state: 'ambiguous', checkoutPath, candidates: nodes });
  assert.deepEqual(book.reads, []);
});

test('refuses to infer a unique match from a truncated symbol list', async () => {
  const book = fixture({ resultLimitReached: true });
  assert.deepEqual(await book.run(), { state: 'unavailable', checkoutPath });
  assert.deepEqual(book.reads, []);
});

test('truncates on a UTF-8 boundary and preserves the symbol span', async () => {
  const text = 'a€𐍈\nnext line';
  const book = fixture({ nodes: [symbol(path, 1, 2)], digests: [verified(path, text)],
    readFile: () => Effect.succeed(Buffer.from(text)) });
  const cuts: [maxBytes: number, expected: string][] = [[2, 'a'], [4, 'a€'], [7, 'a€'], [8, 'a€𐍈'], [10, 'a€𐍈\nn']];
  for (const [maxBytes, expected] of cuts) {
    const result = await book.run({ symbol: { name: 'greet' }, maxBytes });
    assert.ok(result.state === 'source');
    assert.equal(result.text, expected);
    assert.equal(result.endLine, 2);
    assert.equal(result.truncated, true);
  }
});

test('defaults to 16,384 bytes and accepts a 65,536-byte budget', async () => {
  const text = 'a'.repeat(65_537);
  const book = fixture({ nodes: [symbol(path, 1, 1)], digests: [verified(path, text)],
    readFile: () => Effect.succeed(Buffer.from(text)) });
  const byDefault = await book.run();
  const byBudget = await book.run({ symbol: { name: 'greet' }, maxBytes: 65_536 });
  assert.ok(byDefault.state === 'source' && byBudget.state === 'source');
  assert.equal(byDefault.text.length, 16_384);
  assert.equal(byBudget.text.length, 65_536);
});

test('does not retry or pick another symbol when the selected file changed outside its span', async () => {
  const edited = source.replace('next line', 'new comment');
  const book = fixture({ nodes: [symbol(), symbol('src/other.ts', 8, 10)],
    readFile: () => Effect.succeed(Buffer.from(edited)) });
  assert.deepEqual(await book.run({ symbol: { name: 'greet', line: 3 } }), {
    state: 'stale', checkoutPath, path, indexedDigest: sha256(source), currentDigest: sha256(edited),
  });
  assert.equal(book.queries.length, 1);
  assert.deepEqual(book.reads, [path]);
});

test('withholds source when there is no single verified digest for the selected path', async () => {
  for (const digests of [[], [verified('src/other.ts')], [{ ...verified(), verified: false }],
    [verified(), verified(path, 'conflicting bytes')]]) {
    const book = fixture({ digests });
    assert.deepEqual(await book.run(), { state: 'stale', checkoutPath, path, indexedDigest: null, currentDigest: null });
    assert.deepEqual(book.reads, []);
  }
});

test('reports a missing file as stale with no current digest', async () => {
  const book = fixture({ readFile: () => Effect.fail(new SourceLookupError({ reason: 'unavailable', code: 'ENOENT' })) });
  assert.deepEqual(await book.run(), { state: 'stale', checkoutPath, path, indexedDigest: sha256(source), currentDigest: null });
});

test('withholds source when a reader is unavailable or answers for another checkout', async () => {
  for (const book of [fixture({ projectCode: () => Effect.succeed({ state: 'unavailable' }) }),
    fixture({ projectCode: () => Effect.fail(new SourceLookupError({ reason: 'unavailable' })) }),
    fixture({ reportedCheckout: '/another/checkout' })]) {
    assert.deepEqual(await book.run(), { state: 'unavailable', checkoutPath });
    assert.deepEqual(book.reads, []);
  }
  const denied = fixture({ readFile: () => Effect.fail(new SourceLookupError({ reason: 'unavailable' })) });
  assert.deepEqual(await denied.run(), { state: 'unavailable', checkoutPath });
});

test('rejects out-of-scope paths and malformed requests before querying the project', async () => {
  const book = fixture();
  for (const filePath of ['/etc/passwd', '../src/defs.ts', 'src/../defs.ts', 'src/\0defs.ts', 'src\\..\\defs.ts', 'C:/defs.ts']) {
    assertInvalid(await book.refuse({ symbol: { name: 'greet', filePath } }));
  }
  for (const input of [{ symbol: { name: 'greet', line: 0 } }, { symbol: { name: '' } },
    { symbol: { name: 'a'.repeat(513) } }, { symbol: { name: 'greet', column: 1 } },
    { symbol: { name: 'greet' }, unknown: true }, { symbol: { name: 'greet' }, maxBytes: 65_537 },
    { symbol: { name: 'greet' }, maxBytes: 0 }]) {
    assertInvalid(await book.refuse(input));
  }
  assert.deepEqual(book.queries, []);
  assert.deepEqual(book.reads, []);
});

test('refuses an invalid source path from a reader answer', async () => {
  const book = fixture({ nodes: [symbol('../escape.ts')] });
  assertInvalid(await book.refuse({ symbol: { name: 'greet' } }));
  assert.deepEqual(book.reads, []);
});

test('propagates interruption during a symbol query or source read', async () => {
  for (const operation of ['projectCode', 'readFile']) {
    await Effect.runPromise(Effect.gen(function* () {
      const pending = yield* Deferred.make<void>();
      const wait = () => Deferred.succeed(pending, undefined).pipe(Effect.andThen(Effect.never));
      const book = fixture({ [operation]: wait });
      const fiber = yield* Effect.forkChild(book.lookup({ symbol: { name: 'greet' } }));
      yield* Deferred.await(pending);
      yield* Fiber.interrupt(fiber);
      const outcome = yield* Fiber.await(fiber);
      assert.ok(Exit.isFailure(outcome) && Cause.hasInterruptsOnly(outcome.cause));
      assert.deepEqual(book.reads, operation === 'projectCode' ? [] : [path]);
    }));
  }
});
