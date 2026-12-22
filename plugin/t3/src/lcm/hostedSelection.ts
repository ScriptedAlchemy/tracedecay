import type * as Effect from 'effect/Effect';
import { maxSingleStepSources, maxSummarySources, type SummaryCoverage } from './hostedDefinition.ts';
import { citationKey, digest, type readRunSources, type Source } from './hostedEvidence.ts';

type RunEvidence = NonNullable<Effect.Success<ReturnType<typeof readRunSources>>>;
type Citation = Source['citation'];
type Coverage = typeof SummaryCoverage.Type;

export function summaryExcerpt(text: string, end: number) {
  const split = end < text.length && (text.codePointAt(end - 1) ?? 0) > 0xffff;
  return text.slice(0, split ? end - 1 : end);
}

export const promptRow = ({ citation: { key, role, provenance }, text }: Source) => JSON.stringify({ key, role, provenance, text });
const promptBytes = (source: Source) => Buffer.byteLength(promptRow(source)) + 1;

function excerpt(source: Source, end: number): Source {
  const { citation } = source;
  if (end === citation.end) return source;
  const text = summaryExcerpt(source.text, end);
  const fields = { ...citation, end: text.length };
  return { citation: { ...fields, key: citationKey(fields) }, text };
}

function fit(source: Source, budget: number) {
  if (promptBytes(source) <= budget) return source;
  let low = 0;
  let high = source.citation.end;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (promptBytes(excerpt(source, middle)) <= budget) low = middle;
    else high = middle - 1;
  }
  const selected = excerpt(source, low);
  return selected.text.trim() ? selected : null;
}

// Reserve room for the initiating message and final answer, then take the most recent
// remaining complete messages that fit. The published order is always conversational.
export function selectSummarySources(current: RunEvidence, budget: number) {
  const start = current.sources[0];
  const end = current.sources.at(-1);
  if (!start || !end || start === end) return null;
  const startLimit = Math.max(Math.floor(budget / 2), budget - promptBytes(end));
  const selectedStart = fit(start, startLimit);
  if (!selectedStart) return null;
  const selectedEnd = fit(end, budget - promptBytes(selectedStart));
  if (!selectedEnd) return null;
  let remaining = budget - promptBytes(selectedStart) - promptBytes(selectedEnd);
  const middle: Source[] = [];
  for (const source of current.sources.slice(1, -1).reverse()) {
    if (middle.length === maxSingleStepSources - 2) break;
    const bytes = promptBytes(source);
    if (bytes > remaining) continue;
    middle.push(source);
    remaining -= bytes;
  }
  const sources = [selectedStart, ...middle.reverse(), selectedEnd] as const;
  return { sources, coverage: coverageFor(current, sources) };
}

// Keep the ordered interval intact when the user permits more than one request.
export function selectWorkflowSources(current: RunEvidence, perSourceBudget: number) {
  if (current.sources.length > maxSummarySources) return null;
  const sources = current.sources.map(source => fit(source, perSourceBudget));
  const [first, ...remaining] = sources;
  if (!first || !remaining.every(source => source !== null)) return null;
  const selected = [first, ...remaining] as const;
  return { sources: selected, coverage: coverageFor(current, selected) };
}

function coverageFor(current: RunEvidence, selected: readonly Source[]) {
  const full = new Map(current.sources.map(source => [source.citation.itemId, source]));
  return {
    omittedMessages: current.sources.length - selected.length,
    clippedMessages: selected.filter(source => source.citation.end !== full.get(source.citation.itemId)?.citation.end).length,
    excludedMessages: current.excludedMessages,
    otherItems: current.otherItems - selected.filter(source => source.citation.role === 'tool').length,
  };
}

// Earlier releases left out a tool result that quoted one of these markers.
const quotedMarker = /\[(?:redacted|omitted)\]/iu;

/**
 * Does a saved summary still describe its messages? Without `verbatim` an earlier release masked the text
 * before it hashed it, and that text cannot be rebuilt. A whole message may then differ only as often as the
 * record says it was masked. A clipped one may always differ, because its mask can lie past the cut.
 * The record does not say which messages were masked, so an edit of the same length can hide behind a mask.
 */
export function revalidateSummarySources(
  evidence: RunEvidence, citations: readonly Citation[], coverage: Coverage, verbatim: boolean,
) {
  const current = verbatim ? evidence : { ...evidence,
    sources: evidence.sources.filter(({ citation, text }) => citation.role !== 'tool' || !quotedMarker.test(text)) };
  const byItem = new Map(current.sources.map(source => [source.citation.itemId, source]));
  const sources: Source[] = [];
  let changed = 0, changedWhole = 0;
  for (const citation of citations) {
    const full = byItem.get(citation.itemId);
    if (!full || citation.end > full.citation.end || (sources.at(-1)?.citation.ordinal ?? -1) >= citation.ordinal) return null;
    const source = excerpt(full, citation.end);
    if (source.citation.digest !== citation.digest) {
      if (verbatim) return null;
      changed++;
      if (citation.end === full.citation.end) changedWhole++;
    }
    const saved = { ...source.citation, digest: citation.digest };
    if (citationKey(saved) !== citation.key || citationKey(citation) !== citation.key) return null;
    sources.push({ citation: { ...saved, key: citation.key }, text: source.text });
  }
  const { redactedMessages = 0 } = coverage;
  if (changedWhole > redactedMessages || changed < redactedMessages) return null;
  if (sources[0]?.citation.messageId !== current.sources[0]?.citation.messageId ||
      sources.at(-1)?.citation.messageId !== current.sources.at(-1)?.citation.messageId) return null;
  const liveCoverage: Coverage = { ...coverageFor(current, sources), ...(redactedMessages && { redactedMessages }) };
  if (digest(liveCoverage) !== digest(coverage)) return null;
  // A handoff needs every verified message, whole and from this thread's own user. The items
  // no summary can cite must all be work that `current.work` counts.
  const complete = !liveCoverage.omittedMessages && !liveCoverage.clippedMessages && !liveCoverage.redactedMessages &&
    sources.every(source => source.citation.role !== 'agent' && source.citation.role !== 'tool');
  return { sources, coverage: liveCoverage, handoff: complete ? current.work : null };
}
