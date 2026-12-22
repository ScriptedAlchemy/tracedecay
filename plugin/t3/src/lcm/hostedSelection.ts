import type * as Effect from 'effect/Effect';
import { maxSingleStepSources, maxSummarySources } from './hostedDefinition.ts';
import { planHostedSummary, workflowSourceBytes } from './hostedWorkflow.ts';
import { citationKey, digest, type readRunSources, type Source } from './hostedEvidence.ts';

type RunEvidence = NonNullable<Effect.Success<ReturnType<typeof readRunSources>>>;
type Citation = Source['citation'];

export function summaryExcerpt(text: string, end: number) {
  const split = end < text.length && (text.codePointAt(end - 1) ?? 0) > 0xffff;
  return text.slice(0, split ? end - 1 : end);
}

export const promptRow = ({ citation: { key, role, provenance }, text }: Source) => JSON.stringify({ key, role, provenance, text });
const promptBytes = (source: Source) => Buffer.byteLength(promptRow(source)) + 1;

function excerpt(source: Source, end: number): Source {
  if (end === source.text.length) return source;
  const text = summaryExcerpt(source.text, end);
  const fields = { ...source.citation, end: text.length };
  return { citation: { ...fields, key: citationKey(fields) }, text };
}

function fit(source: Source, budget: number) {
  if (promptBytes(source) <= budget) return source;
  let low = 0;
  let high = source.text.length;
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

// Keep the whole run when it fits the permitted requests. Otherwise keep the initiating message
// and final answer, then the newest messages, then the newest tool results. Coverage counts the rest.
export function selectWorkflowSources(current: RunEvidence, promptLimit: number) {
  const start = current.sources[0];
  const end = current.sources.at(-1);
  if (!start || !end || start === end) return null;
  const budget = workflowSourceBytes(promptLimit);
  const newest = current.sources.slice(1, -1).reverse();
  const isTool = ({ citation }: Source) => citation.role === 'tool';
  const ranked = [start, end, ...newest.filter(source => !isTool(source)), ...newest.filter(isTool)]
    .slice(0, maxSummarySources).map(source => fit(source, budget));
  if (!ranked[0] || !ranked[1]) return null;
  const eligible = ranked.filter(source => source !== null);
  for (let count = eligible.length; count >= 2; count--) {
    const [first, ...rest] = eligible.slice(0, count).sort((a, b) => a.citation.ordinal - b.citation.ordinal);
    if (!first) return null;
    const sources = [first, ...rest] as const;
    if (planHostedSummary(sources.map(promptRow), sources.map(({ citation }) => citation.role), promptLimit))
      return { sources, coverage: coverageFor(current, sources) };
  }
  return null;
}

function coverageFor(current: RunEvidence, selected: readonly Source[]) {
  const full = new Map(current.sources.map(source => [source.citation.itemId, source.text.length]));
  return {
    omittedMessages: current.sources.length - selected.length,
    clippedMessages: selected.filter(source => source.text.length !== full.get(source.citation.itemId)).length,
    excludedMessages: current.excludedMessages,
    otherItems: current.otherItems - selected.filter(source => source.citation.role === 'tool').length,
  };
}

export function revalidateSummarySources(
  current: RunEvidence, citations: readonly Citation[], coverage: ReturnType<typeof coverageFor>,
) {
  const byItem = new Map(current.sources.map(source => [source.citation.itemId, source]));
  const sources: Source[] = [];
  for (const citation of citations) {
    const full = byItem.get(citation.itemId);
    if (!full || citation.end > full.text.length || (sources.at(-1)?.citation.ordinal ?? -1) >= citation.ordinal) return null;
    const source = excerpt(full, citation.end);
    if (source.citation.key !== citation.key || citationKey(citation) !== citation.key) return null;
    sources.push(source);
  }
  if (sources[0]?.citation.messageId !== current.sources[0]?.citation.messageId ||
      sources.at(-1)?.citation.messageId !== current.sources.at(-1)?.citation.messageId) return null;
  const liveCoverage = coverageFor(current, sources);
  if (digest(liveCoverage) !== digest(coverage)) return null;
  // A handoff needs every verified message, whole and from this thread's own user. The items
  // no summary can cite must all be work that `current.work` counts.
  const complete = !liveCoverage.omittedMessages && !liveCoverage.clippedMessages &&
    sources.every(source => source.citation.role !== 'agent' && source.citation.role !== 'tool');
  return { sources, coverage: liveCoverage, handoff: complete ? current.work : null };
}
