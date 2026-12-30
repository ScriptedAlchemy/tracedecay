import * as Schema from 'effect/Schema';
import { defaultLookupBytes, SourceLookupQuery, SourceLookupResult } from './codeSource.ts';
import { sha256Hex } from './hex.ts';
import { queryResultSize } from './queryFrame.ts';
import { defaultRangeBytes, maxRangeBytes, SourceRangeQuery } from './sourceRange.ts';

const maxBytes = Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxRangeBytes })));
const { path, startLine, endLine } = SourceRangeQuery.fields;

export const sourceQuerySchema = <const Fields extends Schema.Struct.Fields>(fields: Fields) => Schema.Union([
  Schema.Struct({ ...fields, symbol: SourceLookupQuery.fields.symbol, maxBytes }),
  // Keep the inclusive window check. The worker applies standalone byte defaults after dispatch.
  SourceRangeQuery.mapFields(range => ({ ...fields, ...range, maxBytes }), { unsafePreserveChecks: true }),
]);
export const WorkerSourceQuery = sourceQuerySchema({});

export const HostedSourceResult = Schema.Union([
  ...SourceLookupResult.members,
  Schema.Struct({
    state: Schema.Literal('range'), checkoutPath: SourceLookupResult.cases.source.fields.checkoutPath,
    path, startLine, endLine, totalLines: endLine, nextLine: Schema.NullOr(startLine),
    text: Schema.String, truncated: Schema.Boolean, digest: sha256Hex,
  }),
]).check(queryResultSize);

// readSourceRange counts LF boundaries, without an extra line after a terminal LF.
function completeLines(text: string) {
  let lines = text.length && !text.endsWith('\n') ? 1 : 0;
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) lines++;
  return lines;
}

export function matchesSource(query: typeof WorkerSourceQuery.Type, value: typeof HostedSourceResult.Type) {
  if (!('symbol' in query)) {
    if (value.state !== 'range') return false;
    const lastLine = Math.min(query.endLine, value.totalLines);
    return value.path === query.path && value.startLine === query.startLine &&
      value.endLine >= value.startLine && (value.truncated ? value.endLine <= lastLine : value.endLine === lastLine) &&
      value.nextLine === (value.truncated && value.endLine < value.totalLines ? value.endLine + 1 : null) &&
      Buffer.byteLength(value.text) <= (query.maxBytes ?? defaultRangeBytes) &&
      (value.truncated || completeLines(value.text) === value.endLine - value.startLine + 1);
  }
  const { name, filePath, line } = query.symbol;
  const matches = (row: typeof SourceLookupResult.cases.source.Type.symbol) =>
    (row.name === name || row.qualifiedName === name) && (filePath === undefined || row.path === filePath) &&
    (line === undefined || (line >= row.startLine && line <= row.endLine));
  switch (value.state) {
    case 'range': return false;
    case 'source': return matches(value.symbol) && value.path === value.symbol.path &&
      value.startLine === value.symbol.startLine && value.endLine === value.symbol.endLine &&
      Buffer.byteLength(value.text) <= (query.maxBytes ?? defaultLookupBytes);
    case 'ambiguous': return value.candidates.length > 1 && value.candidates.every(matches);
    case 'stale': return filePath === undefined || value.path === filePath;
    default: return true;
  }
}
