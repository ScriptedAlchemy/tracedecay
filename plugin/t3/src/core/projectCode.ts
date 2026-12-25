import * as Schema from 'effect/Schema';
import { gitHead, sha256Hex } from './hex.ts';
import { codePath as relativePath } from './path.ts';
import { queryResultSize } from './queryFrame.ts';

export { queryFrameBytes } from './queryFrame.ts';
const positive = Schema.Int.check(Schema.isGreaterThan(0));
const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const limit = Schema.optionalKey(positive.check(Schema.isLessThanOrEqualTo(200)));
const depth = Schema.optionalKey(positive.check(Schema.isLessThanOrEqualTo(4)));
const pathDepth = positive.check(Schema.isLessThanOrEqualTo(8));
const name = Schema.String.check(Schema.isBetweenLength(1, 512));
const text = Schema.String.check(Schema.isBetweenLength(1, 2048));
const selector = Schema.Struct({
  name, filePath: Schema.optionalKey(relativePath), line: Schema.optionalKey(positive),
});
const range = Schema.Struct({ start: positive, end: positive })
  .check(Schema.makeFilter(({ start, end }) => start <= end || 'The start line must be less than or equal to the end line.'));
const rows = <S extends Schema.Constraint>(item: S, max = 200) =>
  Schema.Array(item).check(Schema.isMaxLength(max));

export const projectCodeQuerySchema = <const Fields extends Schema.Struct.Fields>(fields: Fields) => Schema.Union([
  Schema.Struct({ ...fields, operation: Schema.Literals(['status', 'freshness']) }),
  Schema.Struct({ ...fields, operation: Schema.Literal('dead-code'), filePath: relativePath, limit }),
  Schema.Struct({ ...fields, operation: Schema.Literal('search'), text, limit }),
  Schema.Struct({ ...fields, operation: Schema.Literal('symbols'), name, filePath: Schema.optionalKey(relativePath), limit }),
  Schema.Struct({ ...fields, operation: Schema.Literal('symbols'), name: Schema.optionalKey(name), filePath: relativePath, limit }),
  Schema.Struct({ ...fields, operation: Schema.Literals(['callers', 'callees', 'impact', 'tests']), symbol: selector, depth, limit }),
  Schema.Struct({ ...fields, operation: Schema.Literal('references'), symbol: selector, limit }),
  Schema.Struct({
    ...fields, operation: Schema.Literal('dependencies'), filePath: relativePath,
    direction: Schema.Literals(['imports', 'imported-by']), limit,
  }),
  Schema.Struct({
    ...fields, operation: Schema.Literal('affected'), filePath: relativePath, lineRanges: Schema.optionalKey(rows(range)), limit,
  }),
  Schema.Struct({ ...fields, operation: Schema.Literal('path'), from: selector, to: selector, depth: Schema.optionalKey(pathDepth) }),
]);

export const ProjectCodeQuery = projectCodeQuerySchema({});

const symbol = Schema.Struct({
  id: text, name, qualifiedName: text, kind: name, language: name, path: relativePath,
  identity: Schema.optionalKey(text),
  startLine: positive, endLine: positive, startColumn: count, endColumn: count,
  signature: Schema.NullOr(Schema.String.check(Schema.isMaxLength(2048))), isExported: Schema.Boolean,
});
const edge = Schema.Struct({
  source: text, target: text, kind: name, confidence: Schema.NullOr(Schema.Finite),
  resolvedBy: Schema.NullOr(name), provenance: Schema.NullOr(Schema.Literals(['tree-sitter', 'scip', 'heuristic'])),
  evidenceGrade: Schema.Literals(['static-candidate', 'heuristic-candidate']),
  line: Schema.NullOr(positive), column: Schema.NullOr(count),
  referenceName: Schema.NullOr(name), candidateTargets: rows(text, 20),
});
const reference = Schema.Struct({
  from: text, name, kind: name, filePath: relativePath, language: Schema.NullOr(name),
  line: positive, column: count, candidates: rows(text, 20),
});
const coverage = Schema.Struct({
  // An answer can be complete although the index holds only the files it needed.
  state: Schema.Literals(['complete', 'partial', 'stale', 'unavailable']),
  catalogRevision: text, relationSemantics: Schema.Literal('static-candidates'),
  columnEncoding: Schema.Literal('utf16-code-units'),
  languages: rows(name, 64), indexedLanguages: Schema.optionalKey(rows(name, 64)),
  filesListed: count, filesIndexed: count, filesSkipped: count, filesUnsupported: count, filesFailed: count,
  pendingReferences: count, resultLimitReached: Schema.Boolean, limitations: rows(text, 16),
});
const index = Schema.Struct({
  // `ready` stands beside a complete answer, which leaves nothing out that it needs.
  state: Schema.Literals(['ready', 'partial', 'stale', 'unindexed']), indexedCommit: gitHead, headCommit: gitHead,
  generation: count, indexedAt: Schema.NullOr(count), changedFiles: count, changedPaths: rows(relativePath, 20),
});

/** The limitation on a `tests` answer that names the symbol but could not look for its tests. */
export const untracedTests = 'Tests were not looked up. The tests in the files read for this query reach too much code to trace. ' +
  'This does not mean the symbol has no tests. Use callers or impact for this symbol, or search the test files by name.';

export const ProjectCodeQueryResult = Schema.Struct({
  operation: Schema.Union(ProjectCodeQuery.members.map(query => query.fields.operation)),
  checkoutPath: Schema.String.check(Schema.isBetweenLength(1, 4096)),
  matches: rows(Schema.Struct({ symbol, score: Schema.Finite, highlights: rows(text, 16) })),
  nodes: rows(symbol), edges: rows(edge), files: rows(Schema.Struct({ path: relativePath })),
  unresolvedReferences: rows(reference),
  selection: Schema.Struct({
    state: Schema.Literals(['not-required', 'matched', 'ambiguous', 'not-found']), candidates: rows(symbol),
  }),
  sourceDigests: rows(Schema.Struct({
    path: relativePath, digest: sha256Hex, verified: Schema.Boolean,
  })),
  stats: Schema.NullOr(Schema.Struct({ nodes: count, edges: count, files: count, lastUpdated: count })),
  coverage, index,
  symbolGroups: Schema.optionalKey(rows(Schema.Struct({ symbol: text, callers: rows(text), tests: rows(text) }), 20)),
  pathSearch: Schema.optionalKey(Schema.Struct({
    found: Schema.Boolean, maxDepth: pathDepth, visitedSymbols: count, walkTruncated: Schema.Boolean,
    unresolvedEndpoint: Schema.NullOr(Schema.Literals(['from', 'to'])),
  })),
}).check(queryResultSize, Schema.makeFilter(result => {
  if ((result.operation === 'path') !== (result.pathSearch !== undefined))
    return 'Path search details must appear exactly for a path operation.';
  if (result.operation !== 'freshness' && !['ready', 'partial'].includes(result.index.state) &&
      !(result.operation === 'status' && result.index.state === 'unindexed'))
    return 'Only freshness can report a stale generation, and only it and status an unindexed one.';
  if (result.coverage.state === 'complete' || result.index.state === 'ready' ?
      result.coverage.state !== 'complete' || result.index.state !== 'ready' || result.coverage.resultLimitReached :
      result.coverage.state !== (result.index.state === 'unindexed' ? 'unavailable' : result.index.state))
    return 'Coverage state must agree with the index state.';
}));
