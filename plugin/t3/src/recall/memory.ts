export interface RecallCandidate {
  readonly queryCoverage: number;
  readonly factCoverage: number;
  readonly matches: number;
  readonly longCjkMatch: boolean;
  readonly restated: boolean;
}

export interface CurationCandidate {
  readonly protected: boolean;
  readonly verifiedSources: number;
  readonly citedSources: number;
  readonly helpful: number;
  readonly unhelpful: number;
  readonly irrelevant: number;
}

/** Only bounded statistics cross this boundary. The caller keeps identities, citations and fact bodies. */
export type MemoryOperation =
  | { readonly operation: 'recall'; readonly candidates: readonly RecallCandidate[] }
  | { readonly operation: 'curation'; readonly candidates: readonly CurationCandidate[] };

export interface MemoryDecision {
  /** Position of the candidate in the caller's own array. */
  readonly index: number;
  /** Whether the candidate may be selected. Every other row is context only. */
  readonly eligible: boolean;
}

const MIN_MATCHED_TERMS = 3;
const MIN_RELEVANCE = 0.3;
const MIN_QUERY_COVERAGE = 0.028;

/**
 * Orders one batch and marks which candidates pass policy. The result is a permutation of the
 * candidate indices, so a caller can check it without seeing any candidate content.
 */
export function planMemory(operation: MemoryOperation): MemoryDecision[] {
  if (operation.operation === 'recall') {
    return operation.candidates
      .map((candidate, index) => {
        const relevance = Math.max(candidate.queryCoverage, candidate.factCoverage);
        const eligible = !candidate.restated &&
          (candidate.matches >= MIN_MATCHED_TERMS || candidate.longCjkMatch) &&
          relevance >= MIN_RELEVANCE && candidate.queryCoverage >= MIN_QUERY_COVERAGE;
        return { index, eligible, relevance };
      })
      // Equal relevance keeps the caller's trust and recency order.
      .sort((left, right) => right.relevance - left.relevance)
      .map(({ index, eligible }) => ({ index, eligible }));
  }
  return operation.candidates
    .map((candidate, index) => ({
      index,
      // A neighbor, an unverified citation or positive operator feedback withholds a destructive
      // recommendation. Feedback never recommends one: votes cannot establish that a fact is false.
      eligible: !candidate.protected && candidate.verifiedSources === candidate.citedSources &&
        candidate.helpful <= candidate.unhelpful,
      priority: candidate.unhelpful - candidate.helpful,
    }))
    .sort((left, right) =>
      Number(right.eligible) - Number(left.eligible) || right.priority - left.priority)
    .map(({ index, eligible }) => ({ index, eligible }));
}

export type Verdict = 'helpful' | 'unhelpful' | 'irrelevant' | null;

/** Indices of single-verdict decisions that curation recommends reviewing, in plan order. */
export function reviewVerdicts(verdicts: readonly Verdict[]) {
  return planMemory({ operation: 'curation', candidates: verdicts.map(verdict => ({
    protected: false, verifiedSources: 1, citedSources: 1,
    helpful: Number(verdict === 'helpful'), unhelpful: Number(verdict === 'unhelpful'),
    irrelevant: Number(verdict === 'irrelevant'),
  })) }).flatMap(({ index, eligible }) => eligible && verdicts[index] === 'unhelpful' ? [index] : []);
}
