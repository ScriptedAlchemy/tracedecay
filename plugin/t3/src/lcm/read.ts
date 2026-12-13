export interface SearchStatistics {
  readonly weights: readonly number[];
  readonly averageChars: number;
  readonly documents: readonly {
    readonly chars: number;
    readonly frequencies: readonly number[];
  }[];
}

// All pages of a cursor use the same authorized corpus and BM25 statistics.
export function scoreMatches({ weights, averageChars, documents }: SearchStatistics) {
  if (!Number.isSafeInteger(averageChars) || averageChars < 1 ||
      weights.some(weight => weight < 0 || !Number.isFinite(weight))) return undefined;
  const scores: number[] = [];
  for (const { chars, frequencies } of documents) {
    if (frequencies.length !== weights.length || !Number.isSafeInteger(chars) || chars < 0 ||
        frequencies.some(count => !Number.isSafeInteger(count) || count < 0)) return undefined;
    const norm = 1.2 * (1 - 0.75 + (0.75 * chars) / averageChars);
    const score = frequencies.reduce((sum, count, i) =>
      sum + (weights[i]! * count * 2.2) / (count + norm), 0);
    if (!Number.isFinite(score) || score < 0) return undefined;
    scores.push(score);
  }
  return scores;
}

export function expansionBudget(remaining: number) {
  return (length: number | null) => {
    const take = Math.min(remaining, length ?? 0);
    remaining -= take;
    return take;
  };
}

// A split source must travel as one offer, including its final fragment.
export function* recentGroups(groupSizes: readonly number[], limit: number) {
  for (let i = groupSizes.length - 1; i >= 0 && limit > 0; i--) {
    if (!groupSizes[i]) continue;
    yield i;
    limit--;
  }
}
