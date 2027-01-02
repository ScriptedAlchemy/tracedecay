import { indexTerms, wordTerms } from '../recall/rank.ts';

/** Provenance is stronger than the conversation role: tasks and agent messages can have the user role. */
export function personTyped(message: { readonly role: string; readonly createdBy?: string; readonly creationSource?: string;
  readonly senderThreadId?: unknown; readonly linkedSender?: unknown }): boolean {
  return message.role === 'user' && message.createdBy === 'user' &&
    (message.creationSource === 'web' || message.creationSource === 'mobile') &&
    message.senderThreadId === undefined && message.linkedSender === undefined;
}

const fold = (text: string) => text.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
const english = /^[a-z]+$/;
const forms = (word: string): readonly string[] => {
  if (word.length < 4 || !english.test(word)) return [word];
  const stem = word.replace(/(?:ing|ed|s)$/u, '');
  const extra = word.endsWith('ies') ? [word.slice(0, -3) + 'y']
    : /(?:[cs]hes|xes|sses)$/u.test(word) ? [word.slice(0, -2)] : [];
  if (/(?:ing|ed)$/u.test(word) && stem.length >= 3) {
    extra.push(stem + 'e');
    if (/(.)\1$/u.test(stem) && stem.length >= 4) extra.push(stem.slice(0, -1));
  }
  // Informal `breakin` / `workin`: require a stem long enough not to split `in`, `pin` or `gain`.
  if (word.endsWith('in') && word.length >= 6) extra.push(word.slice(0, -2));
  return [word, ...(stem.length >= 3 && stem !== word ? [stem] : []), ...extra];
};

/** One insertion, deletion, substitution or adjacent transposition. */
function near(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  let first = 0;
  while (first < a.length && first < b.length && a[first] === b[first]) first++;
  const x = a.slice(first), y = b.slice(first);
  if (x.length !== y.length) return x.length > y.length ? x.slice(1) === y : x === y.slice(1);
  return x.slice(1) === y.slice(1) || (x[0] === y[1] && x[1] === y[0] && x.slice(2) === y.slice(2));
}

// Keep paraphrase rules explicit. A near spelling is evidence of word similarity, not a semantic match.
const permission = new Set(['allow', 'permit', 'tolerate']);

export function personMatcher(query: string) {
  const parts = [...fold(query).matchAll(/"([^"]+)"|([^"\s]+)/gu)];
  const quotes = parts.flatMap(([, quoted]) => quoted ? [quoted.trim()] : []);
  const wanted = [...new Set(parts.flatMap(([, , word]) => word ? wordTerms(word) : []))];
  if (wanted.length > 12 || (!wanted.length && !quotes.length) || quotes.some(quote => !quote)) return;
  return (text: string): 'literal' | 'related' | undefined => {
    const folded = fold(text);
    if (!quotes.every(quote => folded.includes(quote))) return;
    const words = new Set(indexTerms(folded));
    const missing = wanted.filter(word => !words.has(word));
    if (!missing.length) return 'literal';
    const alternatives = new Set([...words].filter(word => english.test(word) && word.length <= 40).flatMap(forms));
    return missing.every(term => english.test(term) && term.length <= 32 && forms(term).some(form => {
      if (alternatives.has(form) || (permission.has(form) && [...permission].some(word => alternatives.has(word)))) return true;
      return form === term && form.length >= (wanted.length > 1 ? 4 : 6) && [...words].some(word =>
        english.test(word) && word.length >= 3 && near(form, word));
    })) ? 'related' : undefined;
  };
}
