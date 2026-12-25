import type * as Effect from 'effect/Effect';
import { maxSingleStepSources, maxSummarySources, type HostedSummaryRecord } from './hostedDefinition.ts';
import { planHostedSummary, workflowSourceBytes } from './hostedWorkflow.ts';
import { citationKey, digest, type readRunSources, type Source } from './hostedEvidence.ts';

type RunEvidence = NonNullable<Effect.Success<ReturnType<typeof readRunSources>>>;
type SavedSources = Pick<typeof HostedSummaryRecord.Type, 'sources' | 'coverage' | 'verbatim' | 'citationFormat'>;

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
  const full = new Map(current.sources.map(source => [source.citation.itemId, source]));
  return {
    omittedMessages: current.sources.length - selected.length,
    clippedMessages: selected.filter(source => source.citation.end !== full.get(source.citation.itemId)?.citation.end).length,
    excludedMessages: current.excludedMessages,
    // Every tool result here is eligible. One that was left out counts as omitted instead.
    otherItems: current.otherItems - current.sources.filter(source => source.citation.role === 'tool').length,
  };
}

// Earlier releases left out a tool result that quoted one of these markers.
const quotedMarker = /\[(?:redacted|omitted)\]/iu;

/** The source as releases through 1.0.0-beta.143 read it, with CRLF and CR replaced by LF. */
function lineFeedSource(source: Source): Source {
  if (!source.text.includes('\r')) return source;
  const text = source.text.replace(/\r\n?/g, '\n');
  const fields = { ...source.citation, digest: digest(text), end: text.length };
  return { citation: { ...fields, key: citationKey(fields) }, text };
}

/** The part of the held text that became the first `end` characters of its LF form. */
function heldExcerpt(text: string, end: number) {
  let heldEnd = 0;
  for (let index = 0; index < end; index++) heldEnd += text.startsWith('\r\n', heldEnd) ? 2 : 1;
  return text.slice(0, heldEnd);
}

/**
 * Does a saved summary still describe its messages? `sources` carry the text the model was given, so an
 * unfinished plan sends the prompts it was measured for. `excerpts` carry the same spans of the held text.
 *
 * Without `citationFormat` the digests and offsets describe the LF form of each message. That form is
 * checked, sliced and sent. The digest cannot show an edit that changed only line endings.
 */
export function revalidateSummarySources(
  evidence: RunEvidence, { sources: citations, coverage, verbatim, citationFormat }: SavedSources,
) {
  const eligible = verbatim ? evidence.sources
    : evidence.sources.filter(({ citation, text }) => citation.role !== 'tool' || !quotedMarker.test(text));
  const current = { ...evidence, sources: citationFormat === 'raw' ? eligible : eligible.map(lineFeedSource) };
  const byItem = new Map(current.sources.map(source => [source.citation.itemId, source]));
  const heldTexts = new Map(eligible.map(({ citation, text }) => [citation.itemId, text]));
  const sources: Source[] = [];
  const excerpts: Source[] = [];
  for (const saved of citations) {
    const full = byItem.get(saved.itemId);
    const held = heldTexts.get(saved.itemId);
    if (!full || held === undefined || saved.end > full.citation.end ||
        (sources.at(-1)?.citation.ordinal ?? -1) >= saved.ordinal) return null;
    if (full.citation.digest !== saved.digest) return null;
    const { citation, text } = excerpt(full, saved.end);
    if (citation.key !== saved.key || citationKey(saved) !== saved.key) return null;
    sources.push({ citation, text });
    excerpts.push({ citation, text: citationFormat === 'raw' ? text : heldExcerpt(held, text.length) });
  }
  if (sources[0]?.citation.messageId !== current.sources[0]?.citation.messageId ||
      sources.at(-1)?.citation.messageId !== current.sources.at(-1)?.citation.messageId) return null;
  const liveCoverage = coverageFor(current, sources);
  // Summaries saved before this count was corrected also counted an omitted tool result as another
  // item. They stay valid: the saved numbers identify the summary and readers show the live ones.
  const savedCoverage = { ...liveCoverage, otherItems: liveCoverage.otherItems +
    current.sources.filter(source => source.citation.role === 'tool').length - sources.filter(source => source.citation.role === 'tool').length };
  if (![liveCoverage, savedCoverage].some(counts => digest(counts) === digest(coverage))) return null;
  // A handoff needs every verified message, whole and from this thread's own user. The items
  // no summary can cite must all be work that `current.work` counts.
  const complete = !liveCoverage.omittedMessages && !liveCoverage.clippedMessages &&
    sources.every(source => source.citation.role !== 'agent' && source.citation.role !== 'tool');
  return { sources, excerpts, coverage, liveCoverage, handoff: complete ? current.work : null };
}
