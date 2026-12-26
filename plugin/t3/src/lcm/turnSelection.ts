import { citationKey, type Source } from './turnEvidence.ts';
import { maxSummarySources } from './projectDefinition.ts';

export function summaryExcerpt(text: string, end: number) {
  const split = end < text.length && (text.codePointAt(end - 1) ?? 0) > 0xffff;
  return text.slice(0, split ? end - 1 : end);
}

const promptRow = ({ citation: { key, role, provenance }, text }: Source) => JSON.stringify({ key, role, provenance, text });
const promptBytes = (source: Source) => Buffer.byteLength(promptRow(source)) + 1;

/** The first `end` characters of a source, under the key of that shorter excerpt. */
export function excerpt(source: Source, end: number): Source {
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
export function selectSummarySources(current: readonly Source[], budget: number) {
  const start = current[0];
  const end = current.at(-1);
  if (!start || !end || start === end) return null;
  const startLimit = Math.max(Math.floor(budget / 2), budget - promptBytes(end));
  const selectedStart = fit(start, startLimit);
  if (!selectedStart) return null;
  const selectedEnd = fit(end, budget - promptBytes(selectedStart));
  if (!selectedEnd) return null;
  let remaining = budget - promptBytes(selectedStart) - promptBytes(selectedEnd);
  const middle: Source[] = [];
  for (const source of current.slice(1, -1).reverse()) {
    if (middle.length === maxSummarySources - 2) break;
    const bytes = promptBytes(source);
    if (bytes > remaining) continue;
    middle.push(source);
    remaining -= bytes;
  }
  return [selectedStart, ...middle.reverse(), selectedEnd] as const;
}
