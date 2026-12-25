import * as Schema from 'effect/Schema';
import type { Decision } from '../core/impact.ts';
import { scoreMatches } from '../lcm/read.ts';

export function terms(text: string) {
  return text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
}

export function queryTokens(query: string) {
  return [...new Set(terms(query))].sort();
}

const encoder = new TextEncoder();
export const DecisionQuery = Schema.String.check(Schema.isMaxLength(4096), Schema.makeFilter(value => {
  const count = queryTokens(value).length;
  return count > 0 && count <= 64 && encoder.encode(value).length <= 4096;
}));

export function decisionCandidates<Item extends Pick<Decision, 'note' | 'path' | 'authoredAt'>>(tokens: readonly string[], decisions: readonly Item[]) {
  const documents = decisions.map(({ note, path }) => {
    const text = note + ' ' + path;
    const counts = new Map<string, number>();
    for (const term of terms(text)) counts.set(term, (counts.get(term) ?? 0) + 1);
    const frequencies = tokens.map(token => counts.get(token) ?? 0);
    const overlap = frequencies.filter(Boolean).length;
    return { chars: text.length, frequencies, overlap, jaccard: overlap / (tokens.length + counts.size - overlap) };
  });
  if (!documents.length) return [];
  const weights = tokens.map((_, index) => {
    const hits = documents.filter(doc => doc.frequencies[index]).length;
    return Math.log((documents.length + 1) / (hits + 0.5));
  });
  const averageChars = Math.round(documents.reduce((sum, doc) => sum + doc.chars, 0) / documents.length);
  const relevance = scoreMatches({ weights, averageChars, documents });
  if (!relevance) return;
  const max = Math.max(...relevance);
  return documents.flatMap(({ overlap, jaccard }, index) => {
    if (!overlap) return [];
    const decision = decisions[index]!;
    return [{
      decision,
      candidate: {
        content: decision.note, entities: [decision.path], updatedAt: Date.parse(decision.authoredAt),
        trust: 1, retrievalCount: 0, jaccard,
        fts: relevance[index]! / max * (0.5 + 0.5 * overlap / tokens.length),
      },
    }];
  });
}
