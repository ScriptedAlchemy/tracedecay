import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readFile as readNodeFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import { physicalPath } from './checkoutRoot.ts';
import { codePath } from './path.ts';
import { type HostedEngineCodeResult, ProjectCodeQueryResult } from './projectCode.ts';

const positive = Schema.Int.check(Schema.isGreaterThan(0));
export const defaultLookupBytes = 16_384;
export const SourceLookupQuery = Schema.Struct({
  symbol: Schema.Struct({
    name: Schema.String.check(Schema.isBetweenLength(1, 512)),
    filePath: Schema.optionalKey(codePath),
    line: Schema.optionalKey(positive),
  }),
  maxBytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_536 }))
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed(defaultLookupBytes))),
});

const { checkoutPath: checkout, nodes, index, sourceDigests } = ProjectCodeQueryResult.fields;
const symbolRow = nodes.value;
const digest = sourceDigests.value.fields.digest;
const maxCandidates = 20;
export const SourceLookupResult = Schema.Union([
  Schema.Struct({
    state: Schema.Literal('source'), checkoutPath: checkout, symbol: symbolRow,
    path: codePath, startLine: positive, endLine: positive, text: Schema.String,
    digest, truncated: Schema.Boolean,
    index: Schema.Struct({ generation: index.fields.generation, indexedCommit: index.fields.indexedCommit }),
  }),
  Schema.Struct({
    state: Schema.Literal('ambiguous'), checkoutPath: checkout,
    candidates: Schema.Array(symbolRow).check(Schema.isMaxLength(maxCandidates)),
  }),
  Schema.Struct({ state: Schema.Literal('not-found'), checkoutPath: checkout }),
  Schema.Struct({
    state: Schema.Literal('stale'), checkoutPath: checkout, path: codePath,
    indexedDigest: Schema.NullOr(digest), currentDigest: Schema.NullOr(digest),
  }),
  Schema.Struct({ state: Schema.Literal('unavailable'), checkoutPath: checkout }),
]).pipe(Schema.toTaggedUnion('state'));

export class SourceLookupError extends Schema.TaggedError<SourceLookupError>()('FeatureProjectStorageError', {
  reason: Schema.Literals(['invalid-input', 'unavailable']),
  code: Schema.optionalKey(Schema.Literals(['ENOENT', 'ENOTDIR'])),
}) {}

const invalidInput = () => new SourceLookupError({ reason: 'invalid-input' });
const fileErrorCode = (error: unknown) => (error as { code?: unknown } | null)?.code;
const storageReason = (error: unknown) => {
  const tagged = error as { _tag?: unknown; reason?: unknown } | null;
  return tagged?._tag === 'FeatureProjectStorageError' ? tagged.reason : undefined;
};
const decodeInput = Schema.decodeUnknownEffect(SourceLookupQuery, { onExcessProperty: 'error' });
const validPath = Schema.is(codePath);
const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
const lf = 0x0a;

type CodeAnswer = typeof ProjectCodeQueryResult.Type;
type SymbolsQuery = { operation: 'symbols'; name: string; filePath?: string };
type ReaderAnswer = CodeAnswer | typeof HostedEngineCodeResult.Type | { state: 'unavailable' | 'stale' };
type LookupResult = typeof SourceLookupResult.Type;
type ReadFile = (path: string) => Effect.Effect<Uint8Array, unknown>;
type SourceLookupOptions = {
  checkoutPath: string;
  projectCode: (query: SymbolsQuery) => Effect.Effect<ReaderAnswer, unknown>;
  readFile: ReadFile;
};

function declarationText(bytes: Uint8Array, startLine: number, endLine: number, maxBytes: number) {
  if (endLine < startLine || !isUtf8(bytes)) return null;
  let start = 0;
  let end = 0;
  for (let line = 1; line <= endLine; line += 1) {
    if (end === bytes.length) return null;
    if (line === startLine) start = end;
    const newline = bytes.indexOf(lf, end);
    end = newline === -1 ? bytes.length : newline + 1;
  }
  let limit = Math.min(end, start + maxBytes);
  // A byte limit may land before a UTF-8 continuation byte.
  while (limit < end && (bytes[limit]! & 0xc0) === 0x80) limit -= 1;
  return { text: decoder.decode(bytes.subarray(start, limit)), truncated: limit < end };
}

export function makeSourceLookup({ checkoutPath, projectCode, readFile }: SourceLookupOptions) {
  const unavailable = { state: 'unavailable', checkoutPath } as const;
  const lookup = Effect.fn('TraceDecay.sourceLookup')(function* (input: unknown) {
    const { symbol: selector, maxBytes } = yield* decodeInput(input).pipe(Effect.mapError(invalidInput));
    const { name, filePath, line } = selector;
    const answer = yield* Effect.result(projectCode({ operation: 'symbols', name, ...(filePath !== undefined && { filePath }) }));
    if (Result.isFailure(answer)) {
      if (storageReason(answer.failure) === 'invalid-input') return yield* invalidInput();
      return unavailable;
    }
    const result = answer.success;
    if ('state' in result || result.operation !== 'symbols' || result.checkoutPath !== checkoutPath) return unavailable;

    const candidates = result.nodes.filter(row =>
      (row.name === name || row.qualifiedName === name) && (filePath === undefined || row.path === filePath) &&
      (line === undefined || (row.startLine <= line && line <= row.endLine)));
    if (candidates.length > 1) {
      return { state: 'ambiguous', checkoutPath, candidates: candidates.slice(0, maxCandidates) } satisfies LookupResult;
    }
    // A bounded native response can prove ambiguity, but cannot prove uniqueness.
    if (result.coverage.resultLimitReached) return unavailable;
    const symbol = candidates[0];
    if (!symbol) return { state: 'not-found', checkoutPath } satisfies LookupResult;
    const { path, startLine, endLine } = symbol;
    if (!validPath(path)) return yield* invalidInput();

    const digests = new Set(result.sourceDigests.filter(row => row.path === path && row.verified).map(row => row.digest));
    const indexedDigest = digests.size === 1 ? digests.values().next().value ?? null : null;
    const stale = (currentDigest: string | null): LookupResult => ({
      state: 'stale', checkoutPath, path, indexedDigest, currentDigest,
    });
    if (indexedDigest === null) return stale(null);

    const read = yield* Effect.result(readFile(path));
    if (Result.isFailure(read)) {
      if (storageReason(read.failure) === 'invalid-input') return yield* invalidInput();
      const code = fileErrorCode(read.failure);
      return code === 'ENOENT' || code === 'ENOTDIR' ? stale(null) : unavailable;
    }
    const bytes = read.success;
    const currentDigest = createHash('sha256').update(bytes).digest('hex');
    if (currentDigest !== indexedDigest) return stale(currentDigest);
    const text = declarationText(bytes, startLine, endLine, maxBytes);
    if (!text) return unavailable;
    const { generation, indexedCommit } = result.index;
    return {
      state: 'source', checkoutPath, symbol, path, startLine, endLine, ...text,
      digest: currentDigest, index: { generation, indexedCommit },
    } satisfies LookupResult;
  });
  return { lookup };
}

export const readCheckoutFile = (checkoutPath: string) => (path: string) => Effect.tryPromise({
  try: async signal => {
    if (!validPath(path)) throw invalidInput();
    const root = resolve(checkoutPath);
    if (await physicalPath(root) !== root) throw invalidInput();
    const components = path.split('/');
    const file = join(root, ...components);
    let parent = root;
    for (const part of components.slice(0, -1)) {
      signal.throwIfAborted();
      parent = join(parent, part);
      if ((await lstat(parent)).isSymbolicLink()) throw invalidInput();
    }
    const initial = await lstat(file, { bigint: true });
    if (!initial.isFile()) throw invalidInput();
    if (await realpath(file) !== file) throw invalidInput();
    signal.throwIfAborted();
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const pinned = await handle.stat({ bigint: true });
      if (!pinned.isFile() || pinned.dev !== initial.dev || pinned.ino !== initial.ino) throw invalidInput();
      const verifyPath = async () => {
        if (await realpath(file) !== file) throw invalidInput();
        const current = await lstat(file, { bigint: true });
        if (!current.isFile() || current.dev !== pinned.dev || current.ino !== pinned.ino) throw invalidInput();
      };
      await verifyPath();
      const bytes = await readNodeFile(handle, { signal });
      await verifyPath();
      return bytes;
    } finally {
      await handle.close();
    }
  },
  catch: error => {
    if (error instanceof SourceLookupError) return error;
    const code = fileErrorCode(error);
    if (code === 'ELOOP' || code === 'EMLINK') return invalidInput();
    return new SourceLookupError({ reason: 'unavailable', ...(code === 'ENOENT' || code === 'ENOTDIR' ? { code } : {}) });
  },
});
