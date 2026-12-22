import {
  credentialRules, documentAllowlists, type CredentialRule, type RuleAllowlist, type RuleRegex,
} from './credentialRules.ts';

// The JavaScript engine for the rules `tracedecay-privacy` compiles. Hooks and
// local history need it because they run without the native addon. Matching,
// precedence and markers follow `rules.rs`, `detect.rs` and `detector_kernel.rs`.
// Nothing here logs, returns or throws matched text.
const markers = {
  private_key: [4, '[TraceDecay redacted: private key]'],
  bearer_token: [3, '[TraceDecay redacted: bearer token]'],
  credential_assignment: [3, '[TraceDecay redacted: credential assignment]'],
  known_credential: [2, '[TraceDecay redacted: exact credential]'],
  high_entropy: [1, '[TraceDecay redacted: high-entropy token]'],
} as const;
export type CredentialKind = keyof typeof markers;
type Kind = CredentialKind;
type Finding = { readonly start: number; readonly end: number; readonly kind: Kind };

const compiled = new Map<RuleRegex, RegExp>();
function regexFor(rule: RuleRegex) {
  let regex = compiled.get(rule);
  if (!regex) compiled.set(rule, regex = new RegExp(rule[0], rule[1] + 'dg'));
  return regex;
}
const matches = (rule: RuleRegex, text: string) => text.search(regexFor(rule)) >= 0;

function entropy(token: string) {
  const counts = new Map<string, number>();
  for (const character of token) counts.set(character, (counts.get(character) ?? 0) + 1);
  let bits = 0;
  for (const count of counts.values()) bits -= count / token.length * Math.log2(count / token.length);
  return bits;
}

function excuses(allowlist: RuleAllowlist, text: string, start: number, match: string, secret: string) {
  const { every, target, regexes, stopwords } = allowlist;
  const subject = target === 'match' ? match : target === 'line'
    ? text.slice(text.lastIndexOf('\n', start - 1) + 1).split('\n', 1)[0]! : secret;
  const regexHit = regexes.some(regex => matches(regex, subject));
  const lower = secret.toLowerCase();
  const wordHit = stopwords.some(word => lower.includes(word));
  return every ? (!regexes.length || regexHit) && (!stopwords.length || wordHit) : regexHit || wordHit;
}

// Sentry's old token is indistinguishable from a digest. A JSON field that
// names a checksum is not a credential.
const checksumField = (match: string) => /^[\w.-]*_?sha256"\s*:\s*"/iu.test(match) &&
  !/auth|credential|key|pass|secret|token/iu.test(match);

const typeName = /^(?:string|number|boolean|bigint|symbol|object|unknown|undefined|null|none|never|void|true|false|any|str|bool|char|bytes|[iu](?:8|16|32|64|128|size)|f(?:32|64)|&(?:'\w+ |mut )?(?:[a-z]\w*)?)$/iu;
const placeholder = /^(?:\$\{?\{?[ \w.]+\}?\}?|<[^<>]*>|\*+|x+|\.{3,}|…)$/iu;
const lookup = /^(?:[A-Za-z_$][\w$]*\??\.)+([A-Za-z_$][\w$]*)$/u;

// A type, a placeholder, or an expression that reads the value from elsewhere
// carries no credential bytes. A literal inside a call still counts as one.
function readsElsewhere(key: string, value: string, rest: string) {
  if (typeName.test(value) || placeholder.test(value) || value === key) return true;
  const member = lookup.exec(value)?.[1];
  if (member !== undefined && (sensitiveKey(member) || /^(?:process\.env|import\.meta\.env|env|os\.environ)\./u.test(value)))
    return true;
  const call = rest.trim().replace(/[;,}\s]+$/u, '');
  return /^(?:await |new )?[\w$.:<>&?[\]]+\([\w$.:<>&*?, ()[\]+-]*\)[\w$.()?]*$/u.test(call);
}

function assignmentEnd(text: string, key: string, start: number, minimum: number) {
  if (text[start] === '=' || text[start] === '>') return;
  let line = start;
  while (line < text.length && text[line] !== '\n' && text[line] !== '\r') line++;
  const quote = /["'`]/u.test(text[start] ?? '') ? text[start] : undefined;
  let end = quote ? start + 1 : start;
  const content = end;
  for (; end < line; end++) {
    if (quote ? text[end] === quote : /[\s,;}\])"'`({[]/u.test(text[end]!)) break;
    if (quote && text[end] === '\\') end++;
  }
  end = Math.min(end, line);
  const value = text.slice(content, end);
  if (readsElsewhere(key, value, quote ? value : text.slice(start, line))) return;
  // A wrapper such as `Some("secret")` is not a plain value. Its literal ends
  // somewhere on this line, so remove the rest of the line.
  if (!quote && /["'`({[]/u.test(text[end] ?? '')) return /["'`\d]/u.test(text.slice(end, line)) ? line : undefined;
  return value.length < minimum ? undefined : end + (quote && text[end] === quote ? 1 : 0);
}

const assignments = credentialRules.filter(rule => rule.assignmentMinLength !== undefined);
// `DB_PASSWORD`, `refreshToken` and `"client_secret"` name the same credentials
// as the shared assignment rule. Ask that rule about the key's separated words.
const sensitiveKey = (key: string) => {
  const words = key.replace(/([a-z\d])(?=[A-Z])|([A-Z])(?=[A-Z][a-z])/gu, '$1$2 ').replace(/[_.-]+/gu, ' ').trim();
  return assignments.some(rule => matches(rule.regex, words + '='));
};
const field = /(["'`]?)\b([A-Za-z_][\w.-]{0,79})[ \t]*\1[ \t]*(?::=|=>|[:=])[ \t]*/gu;

function* fields(text: string): Generator<Finding> {
  const minimum = Math.min(...assignments.map(rule => rule.assignmentMinLength!));
  for (const match of text.matchAll(field)) {
    const key = match[2]!;
    const start = match.index + match[0].length;
    // Without a quoted value only an environment entry is certain to be data.
    if (!/["'`]/u.test(text[start] ?? '') && !/^[A-Z][A-Z\d_]*=$/u.test(match[0]) && !match[1]) continue;
    if (!sensitiveKey(key)) continue;
    const end = assignmentEnd(text, key, start, minimum);
    if (end !== undefined) yield { start: match.index, end, kind: 'credential_assignment' };
  }
}

function* ruleFindings(rule: CredentialRule, text: string): Generator<Finding> {
  const kind = rule.kind as Kind;
  for (const match of text.matchAll(regexFor(rule.regex))) {
    const start = match.index;
    if (rule.assignmentMinLength !== undefined) {
      const key = match[0].replace(/[ \t]*[:=][ \t]*$/u, '');
      const end = assignmentEnd(text, key, start + match[0].length, rule.assignmentMinLength);
      if (end !== undefined) yield { start, end, kind };
      continue;
    }
    const secret = (rule.secretGroup === undefined ? match.slice(1).find(Boolean) : match[rule.secretGroup]) ?? match[0];
    if (rule.entropy !== undefined && entropy(secret) <= rule.entropy) continue;
    if (rule.id === 'sentry-access-token' && checksumField(match[0])) continue;
    const lists = rule.documentAllowlist ? [...rule.allowlists, ...documentAllowlists] : rule.allowlists;
    if (lists.some(list => excuses(list, text, start, match[0], secret))) continue;
    yield { start, end: start + match[0].length, kind };
  }
}

// Paths, slugs and identifiers join words into one long token. Random text
// almost never splits into whole words, short numbers and hexadecimal runs.
const named = (token: string) => !token.includes('+') && token.split(/[/_=-]+/u).every(part =>
  /^(?:[a-f\d]*|[A-Za-z]{0,3}\d{0,6}[a-z]?|(?:[A-Z]*[a-z]{2,}|[A-Z]+)(?:[A-Z]{1,3}[a-z]{2,})*(?:[A-Z]?\d{1,4})?)$/u.test(part));

function* entropyFindings(text: string): Generator<Finding> {
  for (const { 0: token, index: start } of text.matchAll(/[A-Za-z\d+/=_-]{36,}/gu)) {
    if (/^[\da-f]+$/iu.test(token) || !/[A-Za-z]/u.test(token) || !/\d/u.test(token)) continue;
    // Integrity and key fingerprints are public digests.
    if (/^sha(?:256|384|512)-/u.test(token) || /SHA256:$/u.test(text.slice(Math.max(0, start - 7), start))) continue;
    if (entropy(token) >= 4.2 && !named(token)) yield { start, end: start + token.length, kind: 'high_entropy' };
  }
}

function* candidates(text: string, wrapped = false): Generator<Finding> {
  const lower = text.toLowerCase();
  for (const rule of credentialRules) {
    if (wrapped && rule.kind !== 'known_credential') continue;
    if (!rule.keywords.length || rule.keywords.some(word => lower.includes(word))) yield* ruleFindings(rule, text);
  }
}

// A terminal or an editor can wrap a token across lines. Rejoin the lines and
// keep only a match that crosses a join into text that still looks random.
function* wrappedFindings(text: string): Generator<Finding> {
  const joins: { at: number; offset: number }[] = [];
  let offset = 0;
  const joined = text.replace(/(?<=[\w+/=-]{8})\\?\r?\n[ \t>|]*(?=[\w+/=-]{4})/gu, (gap, at: number) => {
    offset += gap.length;
    joins.push({ at: at + gap.length - offset, offset });
    return '';
  });
  if (!joins.length) return;
  for (const { start, end, kind } of candidates(joined, true)) {
    const crossed = joins.filter(join => join.at > start && join.at < end);
    const last = crossed.at(-1);
    if (!last || !/\d|[a-z][A-Z]/u.test(joined.slice(last.at, end))) continue;
    const before = joins.findLast(join => join.at <= start)?.offset ?? 0;
    yield { start: start + before, end: end + last.offset, kind };
  }
}

function findings(text: string) {
  const found = [...candidates(text), ...fields(text), ...wrappedFindings(text)];
  // Escaped text hides a word boundary or a delimiter. Blank each escape at
  // its own length so every offset still names the original text.
  const plain = text.replace(/\\[nrt]|%20|\\(?=["'])/gu, escape => ' '.repeat(escape.length));
  if (plain !== text) found.push(...candidates(plain), ...fields(plain));
  found.push(...entropyFindings(plain));
  return found.sort((a, b) => a.start - b.start || markers[b.kind][0] - markers[a.kind][0] || b.end - a.end);
}

/** One replaced range of the original text. */
export type Redaction = { readonly start: number; readonly end: number; readonly marker: string };

/** Applies ranges that lie inside `text`. */
export function applyRedactions(text: string, redactions: readonly Redaction[]) {
  let result = '';
  let cursor = 0;
  for (const { start, end, marker } of redactions) {
    result += text.slice(cursor, start) + marker;
    cursor = end;
  }
  return result + text.slice(cursor);
}

// A position inside a marker names the edge of the range that the marker replaced.
function originalOffset(redactions: readonly Redaction[], at: number, edge: 'start' | 'end') {
  let shift = 0;
  for (const redaction of redactions) {
    const start = redaction.start - shift;
    if (at <= start) break;
    if (at < start + redaction.marker.length) return redaction[edge];
    shift += redaction.end - redaction.start - redaction.marker.length;
  }
  return at + shift;
}

/** Replaces each credential with a marker and names the exact ranges of `text` that were
 * replaced, in order. The redacted text contains no further match. */
export function redactWithRanges(text: string): { readonly text: string; readonly redactions: readonly Redaction[] } {
  let redactions: Redaction[] = [];
  let safe = text;
  for (let pass = 0; pass < 4; pass++) {
    const merged: Finding[] = [];
    for (const finding of findings(safe)) {
      const previous = merged.at(-1);
      if (!previous || finding.start >= previous.end) merged.push(finding);
      else merged[merged.length - 1] = {
        start: previous.start, end: Math.max(previous.end, finding.end),
        kind: markers[finding.kind][0] > markers[previous.kind][0] ? finding.kind : previous.kind,
      };
    }
    if (!merged.length) break;
    const found = merged.map(({ start, end, kind }) => ({
      start: originalOffset(redactions, start, 'start'), end: originalOffset(redactions, end, 'end'), marker: markers[kind][1],
    }));
    const kept = redactions.filter(old => !found.some(({ start, end }) => old.start < end && old.end > start));
    redactions = [...kept, ...found].sort((a, b) => a.start - b.start);
    safe = applyRedactions(text, redactions);
  }
  return { text: safe, redactions };
}

export const redactCredentials = (text: string) => redactWithRanges(text).text;

const kindOf = new Map(Object.entries(markers).map(([kind, [, marker]]) => [marker as string, kind as CredentialKind]));

/** The text with each credential replaced by a marker, and the kinds replaced. */
export function inspectCredentials(text: string): { readonly text: string; readonly kinds: ReadonlySet<CredentialKind> } {
  const { text: safe, redactions } = redactWithRanges(text);
  return { text: safe, kinds: new Set(redactions.map(({ marker }) => kindOf.get(marker)!)) };
}

const marker = new RegExp(Object.values(markers).map(([, text]) => text.replace(/[[\]]/gu, '\\$&')).join('|'), 'u');
export const hasRedaction = (text: string) => marker.test(text);
