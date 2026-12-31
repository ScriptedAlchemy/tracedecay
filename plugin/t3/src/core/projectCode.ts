import {
  ProjectCodeCoverage, ProjectCodeEdge, ProjectCodeIndexInfo, ProjectCodeMatch, ProjectCodePathSearch,
  ProjectCodeQuery as T3ProjectCodeQuery, ProjectCodeQueryResult as T3ProjectCodeQueryResult,
  ProjectCodeSelection, ProjectCodeSourceDigest, ProjectCodeStats, ProjectCodeSymbol, ProjectCodeSymbolGroup,
  ProjectCodeSymbolSelector,
  ProjectCodeUnresolvedReference,
} from '@t3tools/contracts/projectCode';
import * as Schema from 'effect/Schema';
import { gitHead, sha256Hex } from './hex.ts';
import { codePath as relativePath } from './path.ts';
import { queryResultSize } from './queryFrame.ts';

export { queryFrameBytes } from './queryFrame.ts';
const positive = Schema.Int.check(Schema.isGreaterThan(0));
const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const pathDepth = positive.check(Schema.isLessThanOrEqualTo(8));
const name = Schema.String.check(Schema.isBetweenLength(1, 512));
const text = Schema.String.check(Schema.isBetweenLength(1, 2048));
const range = Schema.Struct({ start: positive, end: positive })
  .annotate({ description: 'Inclusive lines. The start line must be less than or equal to the end line.' })
  .check(Schema.makeFilter(({ start, end }) => start <= end || 'The start line must be less than or equal to the end line.'));
const rows = <S extends Schema.Constraint>(item: S, max = 200) =>
  Schema.Array(item).check(Schema.isMaxLength(max));

const { cases } = Schema.Union(T3ProjectCodeQuery.members).pipe(Schema.toTaggedUnion('operation'));
// Query extras travel through a JSON worker frame, so optional keys must be
// absent or valid values. T3's optional fields also admit explicit undefined.
const exactOptional = <S extends Schema.Constraint>(field: Schema.optional<S>) => Schema.optionalKey(field.schema.members[0]);
const limit = exactOptional(cases.search.fields.limit);
const depth = exactOptional(cases.callers.fields.depth);
const selector = ProjectCodeSymbolSelector.mapFields(fields => ({
  ...fields, filePath: Schema.optionalKey(relativePath), line: exactOptional(fields.line),
}));

export const projectCodeQuerySchema = <const Fields extends Schema.Struct.Fields>(fields: Fields) => Schema.Union([
  Schema.Struct({ ...cases.status.fields, ...fields }),
  Schema.Struct({ ...cases.freshness.fields, ...fields }),
  // Without a path the review covers the whole checkout. T3's own schema still requires one, so its field is not taken over.
  Schema.Struct({ operation: cases['dead-code'].fields.operation, ...fields, filePath: Schema.optionalKey(relativePath), limit }),
  Schema.Struct({ ...cases.search.fields, ...fields, limit }),
  Schema.Struct({ ...cases.symbols.fields, ...fields, name, filePath: Schema.optionalKey(relativePath), limit }),
  Schema.Struct({ ...cases.symbols.fields, ...fields, name: Schema.optionalKey(name), filePath: relativePath, limit }),
  Schema.Struct({ ...cases.callers.fields, ...fields, symbol: selector, depth, limit }),
  Schema.Struct({ ...cases.callees.fields, ...fields, symbol: selector, depth, limit }),
  Schema.Struct({ ...cases.impact.fields, ...fields, symbol: selector, depth, limit }),
  Schema.Struct({ ...cases.tests.fields, ...fields, symbol: selector, depth, limit }),
  Schema.Struct({ ...cases.references.fields, ...fields, symbol: selector, limit }),
  Schema.Struct({ ...cases.dependencies.fields, ...fields, filePath: relativePath, limit }),
  Schema.Struct({ ...cases.affected.fields, ...fields, filePath: relativePath, lineRanges: Schema.optionalKey(rows(range)), limit }),
  Schema.Struct({ ...cases.path.fields, ...fields, from: selector, to: selector, depth: exactOptional(cases.path.fields.depth) }),
]);

export const ProjectCodeQuery = projectCodeQuerySchema({});

const hostedSymbol = ProjectCodeSymbol.mapFields(fields => ({
  ...fields, id: text, name, qualifiedName: text, kind: name, language: name, path: relativePath,
}));
const standaloneSymbol = hostedSymbol.mapFields(fields => ({ ...fields, identity: Schema.optionalKey(text) }));
const edge = ProjectCodeEdge.mapFields(fields => ({
  ...fields, source: text, target: text, kind: name, confidence: Schema.NullOr(Schema.Finite),
  resolvedBy: Schema.NullOr(name), referenceName: Schema.NullOr(name), candidateTargets: rows(text, 20),
  evidenceGrade: Schema.Literals(['static-candidate', 'heuristic-candidate']),
}));
const reference = ProjectCodeUnresolvedReference.mapFields(fields => ({
  ...fields, from: text, name, kind: name, filePath: relativePath, language: Schema.NullOr(name),
  candidates: rows(text, 20),
}));
const coverage = ProjectCodeCoverage.mapFields(fields => ({
  ...fields, catalogRevision: text, languages: rows(name, 64), indexedLanguages: Schema.optionalKey(rows(name, 64)),
  limitations: rows(text, 16),
}));
const index = ProjectCodeIndexInfo.mapFields(fields => ({
  ...fields, state: Schema.Literals(['partial', 'stale', 'unindexed']), indexedCommit: gitHead, headCommit: gitHead,
  indexedAt: Schema.NullOr(count), changedPaths: rows(relativePath, 20),
}));
/** T3 limits what one question reads, so a hosted search can answer before every file is read. */
const hostedIndex = index.mapFields(fields => ({
  ...fields, state: Schema.Literals(['partial', 'stale', 'unindexed', 'indexing']),
}));

/** The limitation on a `tests` answer that names the symbol but could not look for its tests. */
export const untracedTests = 'Tests were not looked up. The tests in the files read for this query reach too much code to trace. ' +
  'This does not mean the symbol has no tests. Use callers or impact for this symbol, or search the test files by name.';

// The plugin always supplies an index report. T3's public schema also accepts
// earlier producers that omitted it.
export const HostedProjectCodeResult = T3ProjectCodeQueryResult.mapFields(fields => ({
  ...fields, index: ProjectCodeIndexInfo,
})).check(queryResultSize);

// The engine validates its own evidence before it reaches either transport.
const codeResult = <S extends typeof hostedSymbol | typeof standaloneSymbol, I extends typeof hostedIndex | typeof index>(symbol: S, index: I) =>
  T3ProjectCodeQueryResult.mapFields(fields => ({
    ...fields,
    checkoutPath: fields.checkoutPath.check(Schema.isNonEmpty()),
    matches: rows(ProjectCodeMatch.mapFields(fields => ({
      ...fields, symbol, score: Schema.Finite, highlights: rows(text, 16),
    }))),
    nodes: rows(symbol), edges: rows(edge), files: rows(Schema.Struct({ path: relativePath })),
    unresolvedReferences: rows(reference),
    selection: ProjectCodeSelection.mapFields(fields => ({ ...fields, candidates: rows(symbol) })),
    sourceDigests: rows(ProjectCodeSourceDigest.mapFields(fields => ({ ...fields, path: relativePath, digest: sha256Hex }))),
    stats: Schema.NullOr(ProjectCodeStats.mapFields(fields => ({ ...fields, lastUpdated: count }))),
    coverage, index,
    symbolGroups: Schema.optionalKey(rows(ProjectCodeSymbolGroup.mapFields(fields => ({
      ...fields, symbol: text, callers: rows(text), tests: rows(text),
    })), 20)),
    pathSearch: Schema.optionalKey(ProjectCodePathSearch.mapFields(fields => ({ ...fields, maxDepth: pathDepth }))),
  }));

const consistent = Schema.makeFilter((result: typeof T3ProjectCodeQueryResult.Type & { readonly index: typeof hostedIndex.Type }) => {
  const reading = result.operation === 'search' && result.index.state === 'indexing', state = reading ? 'partial' : result.index.state;
  if ((result.operation === 'path') !== (result.pathSearch !== undefined))
    return 'Path search details must appear exactly for a path operation.';
  if (result.operation !== 'freshness' && state !== 'partial' &&
      !(state === 'unindexed' && (result.operation === 'status' || result.coverage.filesUnsupported > 0)))
    return 'Only freshness can report a stale generation, and only it, status and an unsupported file an unindexed one.';
  if (result.coverage.state === 'complete' ? state !== 'partial' || result.coverage.resultLimitReached :
      result.coverage.state !== (state === 'unindexed' ? 'unavailable' : state))
    return 'Coverage state must agree with the index state.';
});

export const ProjectCodeQueryResult = codeResult(standaloneSymbol, index).check(queryResultSize, consistent);
export const HostedEngineCodeResult = codeResult(hostedSymbol, hostedIndex).check(queryResultSize, consistent);
