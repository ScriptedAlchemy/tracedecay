import { citationKey, type Source } from './turnEvidence.ts';
import { maxSummarySources } from './projectDefinition.ts';

const splitsPair = (text: string, at: number) => at > 0 && at < text.length && (text.codePointAt(at - 1) ?? 0) > 0xffff;
export function summaryExcerpt(text: string, end: number) {
  return text.slice(0, splitsPair(text, end) ? end - 1 : end);
}

/** The parts of the whole message that the model is given, each with its place in that message. */
export function visibleParts({ citation: { end, tailStart }, text }: Source) {
  const opening = { offset: 0, text: text.slice(0, end) };
  return tailStart === undefined ? [opening] : [opening, { offset: tailStart, text: text.slice(tailStart) }];
}
/** The range of the message that the model is not given. */
export const omittedRange = ({ citation: { end, tailStart }, text }: Source) =>
  end < text.length ? { start: end, end: tailStart ?? text.length } : undefined;

/** A message as the prompt holds it. The gap is a field of its own, so no message text can pass for one. */
export function promptMessage(source: Source, number: number) {
  const { role } = source.citation;
  const omitted = omittedRange(source);
  if (!omitted) return { number, role, text: source.text };
  const [opening, closing] = visibleParts(source);
  return { number, role, opening: opening!.text, omittedCharacters: omitted.end - omitted.start, closing: closing?.text ?? '' };
}
const promptBytes = (source: Source) => Buffer.byteLength(JSON.stringify(promptMessage(source, 99))) + 1;

/** The first and last characters of a message, `kept` in all. Conclusions and open questions usually come last. */
function cut({ citation, text }: Source, kept: number): Source {
  const tailStart = text.length - Math.floor(kept / 2);
  return { text, citation: { ...citation, end: summaryExcerpt(text, Math.ceil(kept / 2)).length,
    tailStart: splitsPair(text, tailStart) ? tailStart + 1 : tailStart } };
}

const withKey = ({ citation, text }: Source): Source => ({ text, citation: { ...citation, key: citationKey(citation) } });

function fit(source: Source, budget: number) {
  if (promptBytes(source) <= budget) return source;
  let low = 0;
  let high = source.text.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (promptBytes(cut(source, middle)) <= budget) low = middle;
    else high = middle - 1;
  }
  const selected = withKey(cut(source, low));
  return selected.citation.end > 0 && visibleParts(selected).some(part => part.text.trim()) ? selected : null;
}

// Reserve room for the initiating message and final answer, then take the most recent
// remaining complete messages that fit. The published order is always conversational.
// `current` holds whole messages.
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

/** Below this, less text saves no time worth having, and a cut would leave only scraps of each message. */
const minHalvedBytes = 1_000;
/** The same messages in half the bytes, cut again from the whole text. */
export function halveSummarySources(sources: readonly Source[]) {
  const whole = sources.map(({ citation: { tailStart: _tail, ...citation }, text }) =>
    withKey({ text, citation: { ...citation, end: text.length } }));
  const sent = sources.reduce((sum, source) => sum + promptBytes(source), 0);
  return selectSummarySources(whole, Math.max(minHalvedBytes, Math.floor(sent / 2))) ?? sources;
}
