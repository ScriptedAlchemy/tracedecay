import { createHash } from 'node:crypto';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { codePath } from './path.ts';

export const maxRangeLines = 2000;
export const maxRangeBytes = 65_536;
export const defaultRangeBytes = 32_768;
const binaryProbeBytes = 8192;

const lineNumber = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

// An explicit, inclusive line window in one checkout file. A symbol's own
// declaration text is read through codeSource.ts instead.
export const SourceRangeQuery = Schema.Struct({
  path: codePath,
  startLine: lineNumber,
  endLine: lineNumber,
  maxBytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxRangeBytes }))
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed(defaultRangeBytes))),
}).check(Schema.makeFilter(query => query.endLine >= query.startLine
  && query.endLine - query.startLine < maxRangeLines));

export class SourceRangeError extends Schema.TaggedError<SourceRangeError>()('FeatureProjectStorageError', {
  reason: Schema.Literals(['invalid-input', 'unavailable', 'out-of-range', 'binary']),
  totalLines: Schema.optionalKey(Schema.Int),
}) {}

export type SourceRange = {
  path: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  text: string;
  truncated: boolean;
  nextLine: number | null;
  digest: string;
};

// readFile receives the decoded checkout-relative path. Any failure means the
// file cannot be read.
export type SourceRangeFile = (path: string) => Effect.Effect<Uint8Array, unknown>;

const decodeQuery = Schema.decodeUnknownEffect(SourceRangeQuery, { onExcessProperty: 'error' });
const strictText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const text = new TextDecoder('utf-8', { ignoreBOM: true });
const newline = 0x0a;

function isText(bytes: Uint8Array) {
  if (bytes.subarray(0, binaryProbeBytes).includes(0)) return false;
  try {
    strictText.decode(bytes);
    return true;
  } catch {
    return false;
  }
}

// Byte offset where each line starts. Lines end at LF, so CRLF and LF count
// alike and the CR stays in the line's text.
function lineStarts(bytes: Uint8Array) {
  const starts = [0];
  for (let index = bytes.indexOf(newline); index !== -1; index = bytes.indexOf(newline, index + 1)) {
    if (index + 1 < bytes.length) starts.push(index + 1);
  }
  return bytes.length === 0 ? [] : starts;
}

// Reads lines startLine..endLine verbatim. Past maxBytes the text stops at the
// last complete line that fits; if the first line alone does not fit, it stops
// at a UTF-8 character boundary inside that line. A truncated page whose text
// does not end in LF ends inside a line, and nextLine skips that line's rest.
// digest covers the whole file, so pages of one file revision share it.
export const readSourceRange = Effect.fn('TraceDecay.readSourceRange')(function* (
  input: unknown,
  readFile: SourceRangeFile,
) {
  const query = yield* decodeQuery(input).pipe(
    Effect.mapError(() => new SourceRangeError({ reason: 'invalid-input' })));
  // A typed refusal from the file reader (for example the read policy naming
  // an ignored file) reaches the caller unchanged; anything else is unavailable.
  const bytes = yield* readFile(query.path).pipe(Effect.mapError(error =>
    (error as { _tag?: unknown } | null)?._tag === 'FeatureProjectStorageError'
      ? error as SourceRangeError : new SourceRangeError({ reason: 'unavailable' })));
  if (!isText(bytes)) return yield* new SourceRangeError({ reason: 'binary' });

  const starts = lineStarts(bytes);
  const totalLines = starts.length;
  if (query.startLine > totalLines) return yield* new SourceRangeError({ reason: 'out-of-range', totalLines });
  const lastLine = Math.min(query.endLine, totalLines);
  const lineEnd = (line: number) => line < totalLines ? starts[line]! : bytes.length;
  const begin = starts[query.startLine - 1]!;
  const limit = begin + query.maxBytes;

  let endLine = lastLine;
  let end = lineEnd(lastLine);
  let nextLine: number | null = null;
  if (end > limit) {
    endLine = query.startLine;
    while (endLine < lastLine && lineEnd(endLine + 1) <= limit) endLine += 1;
    end = lineEnd(endLine);
    if (end > limit) {
      end = limit;
      while ((bytes[end]! & 0xc0) === 0x80) end -= 1;
    }
    nextLine = endLine < totalLines ? endLine + 1 : null;
  }

  return {
    path: query.path,
    startLine: query.startLine,
    endLine,
    totalLines,
    text: text.decode(bytes.subarray(begin, end)),
    truncated: nextLine !== null || end < lineEnd(endLine),
    nextLine,
    digest: createHash('sha256').update(bytes).digest('hex'),
  } satisfies SourceRange;
});
