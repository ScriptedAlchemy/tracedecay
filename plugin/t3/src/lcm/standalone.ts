import * as Data from 'effect/Data';
import * as Effect from 'effect/Effect';
import { planTextSummaries, type TextSummaryPlanInput, type TextSummarySource } from './plan.ts';
import { expansionBudget, recentGroups, scoreMatches, type SearchStatistics } from './read.ts';

export interface SummaryRef {
  readonly id: string;
  readonly revision: string;
}

export class SummaryInputError extends Data.TaggedError('SummaryInputError')<{
  readonly reason: 'invalid-input' | 'invalid-cursor' | 'stale';
}> {}

type PlanInput = Omit<TextSummaryPlanInput, 'sources'> & {
  readonly sources: readonly (SummaryRef & Omit<TextSummarySource, 'text'>)[];
};
type SearchInput = Omit<SearchStatistics, 'documents'> & {
  readonly documents: readonly (SummaryRef & SearchStatistics['documents'][number])[];
};
type Expansion = {
  readonly sources: readonly SummaryRef[];
  readonly budget: number;
  readonly offset?: number;
  readonly textOffset?: number;
};

function boundary(text: string, offset: number) {
  return (text.codePointAt(offset - 1) ?? 0) <= 0xffff;
}

// The caller binds this reader to one authorized conversation. A source id names
// a complete range or summary. The authority withholds deleted or stale lineage.
export function makeStandaloneSummaries<E>(
  readCurrent: (id: string) => Effect.Effect<{ readonly revision: string; readonly text: string } | null, E>,
) {
  const resolve = Effect.fn('TraceDecay.resolveSummarySource')(function* (ref: SummaryRef) {
    const current = yield* readCurrent(ref.id);
    return current?.revision === ref.revision ? current.text : null;
  });

  const plan = Effect.fn('TraceDecay.planTextSummaries')(function* (input: PlanInput) {
    if (!Number.isSafeInteger(input.fanIn) || input.fanIn < 2 ||
        !Number.isSafeInteger(input.maxBytes) || input.maxBytes < 1 ||
        !Number.isSafeInteger(input.maxSources) || input.maxSources < 1 ||
        input.rootDepths.some(depth => !Number.isSafeInteger(depth) || depth < 0))
      return yield* new SummaryInputError({ reason: 'invalid-input' });
    const sources: TextSummarySource[] = [];
    for (const ref of input.sources) {
      const text = yield* resolve(ref);
      if (text === null) return yield* new SummaryInputError({ reason: 'stale' });
      sources.push({ ...ref, text });
    }
    const result = planTextSummaries({ ...input, sources });
    if (!result) return yield* new SummaryInputError({ reason: 'invalid-input' });
    return result;
  });

  const search = Effect.fn('TraceDecay.searchSummaries')(function* (input: SearchInput) {
    const scores = scoreMatches(input);
    if (!scores) return yield* new SummaryInputError({ reason: 'invalid-input' });
    const hits: Array<SummaryRef & { score: number; text: string }> = [];
    for (const [index, ref] of input.documents.entries()) {
      const text = yield* resolve(ref);
      if (text !== null) hits.push({ id: ref.id, revision: ref.revision, score: scores[index]!, text });
    }
    return hits.sort((left, right) => right.score - left.score);
  });

  const expand = Effect.fn('TraceDecay.expandSummary')(function* ({
    sources, budget, offset = 0, textOffset = 0,
  }: Expansion) {
    if (!Number.isSafeInteger(budget) || budget < 2)
      return yield* new SummaryInputError({ reason: 'invalid-input' });
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > sources.length ||
        !Number.isSafeInteger(textOffset) || textOffset < 0 || (offset === sources.length && textOffset))
      return yield* new SummaryInputError({ reason: 'invalid-cursor' });
    const page: Array<{ ref: SummaryRef; text: string | null }> = [];
    const take = expansionBudget(budget);
    for (let i = offset; i < sources.length; i++) {
      const ref = sources[i]!;
      const text = yield* resolve(ref);
      if (text === null) {
        page.push({ ref, text: null });
        continue;
      }
      const start = i === offset ? textOffset : 0;
      if (start > text.length || !boundary(text, start))
        return yield* new SummaryInputError({ reason: 'invalid-cursor' });
      let end = start + take(text.length - start);
      if (!boundary(text, end)) end--;
      if (end > start || end === text.length) page.push({ ref, text: text.slice(start, end) });
      if (end < text.length) return { sources: page, nextOffset: i, nextTextOffset: end };
    }
    return { sources: page, nextOffset: null, nextTextOffset: null };
  });

  const handoff = Effect.fn('TraceDecay.summaryHandoff')(function* (
    groups: readonly (readonly SummaryRef[])[], limit: number,
  ) {
    if (!Number.isSafeInteger(limit) || limit < 1)
      return yield* new SummaryInputError({ reason: 'invalid-input' });
    const offers: Array<Array<{ ref: SummaryRef; text: string }>> = [];
    const order = recentGroups(groups.map(group => group.length), groups.length);
    for (const index of order) {
      const group = groups[index]!;
      const offer = [];
      for (const ref of group) {
        const text = yield* resolve(ref);
        if (text === null) break;
        offer.push({ ref, text });
      }
      if (offer.length === group.length) offers.push(offer);
      if (offers.length === limit) break;
    }
    return offers;
  });

  return { plan, search, expand, handoff };
}
