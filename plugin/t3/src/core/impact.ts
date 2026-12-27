import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { sha256Hex as sha } from './hex.ts';
import { relativePath as path } from './path.ts';

const revision = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }));
export const ImpactQuery = Schema.Struct({
  path, symbol: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(256))),
});
const entry = Schema.Struct({ path, sha256: Schema.optionalKey(sha), name: Schema.String, line: Schema.Int.check(Schema.isGreaterThan(0)) });
const coverage = Schema.Struct({
  state: Schema.Literal('partial'), scope: Schema.Literal('supplied_files'),
  relationSemantics: Schema.Literal('static_candidates'),
  filesListed: Schema.Int, filesIndexed: Schema.Int, filesPartial: Schema.Int,
  filesUnsupported: Schema.Int, edgeAbstentions: Schema.Int,
  testProviderState: Schema.String, testAttributionLimited: Schema.Boolean, resultLimitReached: Schema.Boolean,
});
export const Analysis = Schema.Union([
  Schema.Struct({ state: Schema.Literals(['missing', 'unavailable', 'invalid-path', 'unindexed', 'changed']) }),
  Schema.Struct({
    state: Schema.Literal('ready'), path, worktree: sha, digest: sha, sourceDigest: Schema.String,
    generation: Schema.String, head: Schema.NullOr(Schema.String), reused: Schema.Boolean,
    selection: Schema.Literals(['file', 'symbol', 'symbol_not_found', 'symbol_ambiguous']),
    symbols: Schema.Array(Schema.Struct({ ...entry.fields, qualifiedName: Schema.optionalKey(Schema.String) })),
    callers: Schema.Array(entry), tests: Schema.Array(entry),
    importers: Schema.optionalKey(Schema.Array(Schema.Struct({
      path, sha256: sha, line: Schema.Int.check(Schema.isGreaterThan(0)),
    }))),
    coverage, omitted: Schema.Int,
  }),
]);
const citation = {
  path, worktree: sha, digest: sha,
  note: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(768), Schema.makeFilter(value => !!value.trim())),
};
export const Decision = Schema.Struct({
  ...citation, threadId: Schema.NullOr(Schema.String), authoredAt: Schema.String, revision,
  checkoutRevision: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
});
export type Decision = typeof Decision.Type;
export const maxCitedFiles = 8;
export const CitedPaths = Schema.Array(path).check(Schema.isBetweenLength(1, maxCitedFiles));
/**
 * The current digest of each cited file that an analysis would answer for. The others are left out. An analysis gives a
 * generated Go or Rust file the digest of its `manifest`, so saved citations can hold that one.
 */
const CitedFile = Schema.Struct({ path, digest: sha, manifest: Schema.optionalKey(sha) });
export const CitedFiles = Schema.Struct({ state: Schema.Literal('cited-files'), worktree: sha, files: Schema.Array(CitedFile) });
export const RememberInput = Schema.Struct({ ...citation, projectRevision: revision });
export const FeedbackVerdict = Schema.Literals(['helpful', 'unhelpful', 'irrelevant']);
export const CitationSource = Schema.Literals(['matching', 'changed', 'other-worktree', 'unavailable']);

// A saved decision cites one checkout's bytes. It matches only that checkout's current file.
export function citationSource(
  item: Pick<Decision, 'worktree' | 'digest'>, current: { readonly worktree: string; readonly digest: string } | null,
): typeof CitationSource.Type {
  if (!current) return 'unavailable';
  if (item.worktree !== current.worktree) return 'other-worktree';
  return item.digest === current.digest ? 'matching' : 'changed';
}

export const ImpactResult = Schema.Struct({
  analysis: Analysis, projectRevision: revision, more: Schema.Boolean,
  decisions: Schema.Array(Schema.Struct({ ...Decision.fields, source: CitationSource })),
});

export function makeImpact<E>(mode: 'hosted' | 'standalone', invalidRecord: () => E) {
  const namespace = mode === 'hosted' ? 'tracedecay' : 'tracedecay/standalone';
  class CodeAnalysis extends Context.Service<CodeAnalysis, {
    read: (input: typeof ImpactQuery.Type) => Effect.Effect<typeof Analysis.Type>;
  }>()(`${namespace}/CodeAnalysis`) {}

  class DecisionHistory extends Context.Service<DecisionHistory, {
    read: (path: string) => Effect.Effect<{
      revision: number; items: readonly Decision[]; more: boolean;
    }, E>;
  }>()(`${namespace}/DecisionHistory`) {}

  const inspect = Effect.fn('TraceDecay.inspect')(function* (input: typeof ImpactQuery.Type) {
    const analysis = yield* (yield* CodeAnalysis).read(input);
    const page = yield* (yield* DecisionHistory).read(input.path);
    if (page.items.some(item => item.path !== input.path || item.revision < 1 || item.revision > page.revision))
      return yield* Effect.fail(invalidRecord());
    const current = analysis.state === 'ready' ? analysis : null;
    return {
      analysis, projectRevision: page.revision, more: page.more,
      decisions: page.items.map(item => ({ ...item, source: citationSource(item, current) })),
    } satisfies typeof ImpactResult.Type;
  });

  return { CodeAnalysis, DecisionHistory, inspect };
}
