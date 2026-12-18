import * as Schema from 'effect/Schema';
import { codePath, relativePath } from './path.ts';

const nullable = Schema.NullOr(Schema.String);
const nonnegative = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
export const surveyInput = Schema.Struct({
  directory: Schema.Union([Schema.Literal(''), relativePath]), offset: nonnegative, branches: Schema.Boolean,
  search: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(360))),
  filesOnly: Schema.optionalKey(Schema.Boolean),
  locate: Schema.optionalKey(relativePath),
});
const repositoryEntry = Schema.Struct({
  ordinal: Schema.optionalKey(nonnegative),
  parcel: Schema.optionalKey(nonnegative),
  bytes: Schema.optionalKey(nonnegative),
  path: relativePath, folder: Schema.Boolean, files: nonnegative, changed: nonnegative, extension: Schema.String,
});
const checkoutId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const head = Schema.NullOr(Schema.String.check(Schema.isPattern(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)));
export const Survey = Schema.Struct({
  source: Schema.optionalKey(Schema.Literal('workspace')),
  directoryRevision: Schema.optionalKey(checkoutId),
  checkoutId, branch: nullable, head, baseline: nullable, shallow: Schema.Boolean,
  count: nonnegative, total: nonnegative, partial: Schema.Boolean, observedAt: nonnegative,
  tips: Schema.Array(Schema.Struct({
    name: nullable, checkoutId: Schema.NullOr(checkoutId), worktree: nullable, current: Schema.Boolean, prunable: Schema.Boolean,
    at: Schema.NullOr(Schema.Int), primary: Schema.Boolean,
    ahead: Schema.NullOr(nonnegative), behind: Schema.NullOr(nonnegative),
  })),
  entries: Schema.Array(repositoryEntry),
  largest: Schema.Array(repositoryEntry),
  changes: Schema.Array(Schema.Struct({
    from: relativePath, to: Schema.NullOr(relativePath), before: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  })),
});

export const graphInput = Schema.Struct({
  paths: Schema.Array(codePath).check(Schema.isMinLength(1), Schema.isMaxLength(12)), checkoutId, head,
  reviewUnused: Schema.optionalKey(Schema.Boolean),
});
const identifier = Schema.NonEmptyString.check(Schema.isMaxLength(2048));
export const RepositoryGraph = Schema.Struct({
  checkoutId, head, generation: Schema.NullOr(checkoutId), observedAt: nonnegative,
  state: Schema.Literals(['partial', 'unavailable', 'stale']),
  buildings: Schema.optionalKey(Schema.Array(Schema.Struct({
    basis: Schema.optionalKey(Schema.Literal('graph')),
    path: codePath, declarations: nonnegative, functions: nonnegative, classes: nonnegative,
    methods: nonnegative, types: nonnegative, fields: nonnegative, imports: nonnegative,
    calls: nonnegative, branches: nonnegative, loops: nonnegative, awaits: nonnegative,
    writes: nonnegative, exports: nonnegative, shape: nonnegative.check(Schema.isLessThanOrEqualTo(0xffffffff)),
  })).check(Schema.isMaxLength(12))),
  unused: Schema.optionalKey(Schema.Struct({
    candidates: Schema.Array(Schema.Struct({
      id: identifier, path: codePath, name: Schema.String.check(Schema.isPattern(/^[a-zA-Z_]\w{0,127}$/)),
      startLine: Schema.Int.check(Schema.isGreaterThan(0)),
    })).check(Schema.isMaxLength(200)),
    limited: Schema.Boolean,
  })),
  nodes: Schema.Array(Schema.Struct({
    id: identifier, path: codePath, unresolved: Schema.optionalKey(nonnegative), kind: Schema.NonEmptyString.check(Schema.isMaxLength(128)),
  })).check(Schema.isMaxLength(200)),
  edges: Schema.Array(Schema.Struct({
    id: identifier, source: identifier, target: identifier,
    kind: Schema.NonEmptyString.check(Schema.isMaxLength(128)),
    authority: Schema.Literals(['syntax_exact', 'name_resolved', 'compiler_or_lsp_resolved', 'module_resolved']),
  })).check(Schema.isMaxLength(200)),
  coverage: Schema.Struct({
    filesListed: nonnegative, filesIndexed: nonnegative, unresolved: nonnegative, truncated: Schema.Boolean,
    limitations: Schema.Array(Schema.String.check(Schema.isMaxLength(256))).check(Schema.isMaxLength(16)),
  }),
}).check(Schema.makeFilter(graph => {
  const nodes = new Map(graph.nodes.map(node => [node.id, node.path]));
  if (graph.buildings && (graph.state !== 'partial' || graph.buildings.length > graph.coverage.filesIndexed ||
    new Set(graph.buildings.map(row => row.path)).size !== graph.buildings.length)) return false;
  if (graph.unused) {
    const { candidates } = graph.unused;
    if (graph.state !== 'partial' || !graph.coverage.filesIndexed ||
      new Set(candidates.map(row => row.id)).size !== candidates.length ||
      candidates.some(row => nodes.has(row.id) && nodes.get(row.id) !== row.path)) return false;
  }
  return nodes.size === graph.nodes.length && new Set(graph.edges.map(edge => edge.id)).size === graph.edges.length &&
    graph.nodes.reduce((sum, node) => sum + (node.unresolved ?? 0), 0) <= graph.coverage.unresolved &&
    graph.edges.every(edge => nodes.has(edge.source) && nodes.has(edge.target)) &&
    (graph.state === 'partial' ? graph.generation !== null : graph.nodes.length === 0 && graph.edges.length === 0);
}));

const address = { checkoutId, head };
const offset = Schema.optionalKey(nonnegative);
export const placeSliceBytes = 42_000;
export const maxProgramBytes = 8 * 1024 * 1024;
const absent = Schema.optionalKey(Schema.Never);
const search = Schema.NonEmptyString.check(Schema.isMaxLength(128), Schema.isTrimmed(), Schema.isPattern(/^[^\0\r\n]+$/));
const page = { ...address, path: codePath, digest: Schema.optionalKey(checkoutId), search: absent };
const continuation = Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThan(maxProgramBytes),
  Schema.isMultipleOf(placeSliceBytes));
export const placesInput = Schema.Union([
  Schema.Struct({ ...page, generation: absent, offset: Schema.optionalKey(Schema.Literal(0)) }),
  Schema.Struct({ ...page, generation: checkoutId, offset: continuation }),
  Schema.Struct({ ...address, search, offset, path: absent, generation: absent, digest: absent }),
]);
export const Places = Schema.Union([
  Schema.Struct({ state: Schema.Literals(['stale', 'unavailable']) }),
  Schema.Struct({ ...address, state: Schema.Literal('page'), generation: checkoutId, gzip: Schema.Boolean,
    offset: nonnegative, next: Schema.NullOr(nonnegative), data: Schema.NonEmptyString.check(Schema.isMaxLength(56000)) }),
  Schema.Struct({ ...address, state: Schema.Literal('search'), next: Schema.NullOr(nonnegative),
    hits: Schema.Array(Schema.Struct({
      path: codePath, digest: checkoutId, id: identifier, owner: Schema.String.check(Schema.isMaxLength(2048)),
      kind: identifier, name: identifier, line: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
    })).check(Schema.isMaxLength(40)),
    limitations: Schema.Array(identifier).check(Schema.isMaxLength(32)),
  }),
]);
