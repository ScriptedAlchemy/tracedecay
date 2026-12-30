import * as Schema from 'effect/Schema';
import type { Decision } from '../core/impact.ts';
import { scoreMatches } from '../lcm/read.ts';

const termPattern = /[\p{L}\p{N}_]+/gu;
export function terms(text: string) {
  return text.toLowerCase().match(termPattern) ?? [];
}

const cjkRun = /([\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}]+)/u;
export const isCjk = (term: string) => cjkRun.test(term);
/**
 * Terms with every Chinese or Japanese run cut into overlapping pairs. Those languages put no space between
 * words, so a word inside a run would otherwise never match.
 */
export function wordTerms(text: string) {
  return terms(text).flatMap(term => term.split(cjkRun).flatMap(part => {
    const characters = [...part];
    return characters.length < 3 || !isCjk(part) ? part || [] : characters.slice(1).map((character, index) => characters[index] + character);
  }));
}
/** What `wordTerms` of a query can match. A query of one character has no pair, so those are listed too. */
export const indexTerms = (text: string) => wordTerms(text).flatMap(term => isCjk(term) ? [term, ...new Set(term)] : term);

export function queryTokens(query: string) {
  return [...new Set(terms(query))].sort();
}

const encoder = new TextEncoder();
export const DecisionQuery = Schema.String.annotate({
  description: 'Use 1 to 64 distinct terms and at most 4096 UTF-8 bytes. Terms are runs of letters, numbers or underscores, ignoring case.',
}).check(Schema.isBetweenLength(1, 4096), Schema.makeFilter(value => {
  const count = queryTokens(value).length;
  return count > 0 && count <= 64 && encoder.encode(value).length <= 4096;
}, { toJsonSchema: () => [{ pattern: termPattern.source }, true] }));

export function decisionCandidates<Item extends Pick<Decision, 'note' | 'path' | 'authoredAt'>>(
  tokens: readonly string[], decisions: readonly Item[], index: (text: string) => readonly string[] = terms,
) {
  const documents = decisions.map(({ note, path }) => {
    const text = note + ' ' + path;
    const counts = new Map<string, number>();
    for (const term of index(text)) counts.set(term, (counts.get(term) ?? 0) + 1);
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
