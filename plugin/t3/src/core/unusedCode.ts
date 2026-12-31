// Reviews a checkout, or one file of it, for private functions and exports that nothing uses. Each file is read
// alone first, which leaves the declarations that their own file spells once. The word index and the imports of the
// checkout then rule out most of them, and Git's own search of all text has the last word. Whatever could not be
// read, or cannot be followed, keeps a declaration out of the answer: a missing hint costs less than a wrong one.
import { posix } from 'node:path';
import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import { argumentBatches, listNames } from './checkoutListing.ts';
import { rankedSources, type SampleFile } from './codeEngines.ts';
import { git } from './git.ts';
import { HostFiles } from './hostFiles.ts';
import { unusedExports, type RunNative, type UsesEngine } from './nameUses.ts';
import { maxSourceBytes } from './path.ts';
import type { ReaderEngine } from './readerEngine.ts';
import { sourceHost } from './sourceReader.ts';
import type { EditorDocuments } from './standaloneQuerySession.ts';
import { nameParts, openWords, walkNames, type WordAddon } from './wordIndex.ts';
import { discover, sample, source, testPath, type Hint, type openUses, type Own } from './workerSources.ts';

type ReviewEngine = UsesEngine & Pick<ReaderEngine, 'declarationNames' | 'index' | 'unused'>;
type Rows = NonNullable<Awaited<ReturnType<ReaderEngine['unused']>>['rows']>;
type Row = { readonly path: string; readonly name: string };
type Review = {
  readonly root: string; readonly path?: string | undefined; readonly limit: number; readonly identity: boolean;
  readonly uses: Effect.Success<ReturnType<typeof openUses>>; readonly native: RunNative<ReviewEngine>;
  /** What earlier requests found out about each file. */
  readonly reviewed: Map<string, Hint>;
  readonly api: WordAddon; readonly editorDocuments?: EditorDocuments | undefined; readonly own: Own; readonly asked: number;
};

/** How many files one Git command searches. Those that the word index left out are large. */
const mostSearched = { indexed: 500, large: 4 };
/** An index takes 512 files and 8 MiB. */
const mostIndexed = { files: 512, bytes: 8 * maxSourceBytes };
const noteLength = 2048;

/** How often each file spells each of these names as a whole word, in all text that Git shows or only in `batches` of files. */
const spellings = Effect.fn('TraceDecay.spellings')(function* (root: string, paths: readonly string[], names: readonly string[], batches?: readonly (readonly string[])[]) {
  const found = new Map(names.map(name => [name, new Map<string, number>()]));
  if (!found.size) return found;
  const grep = (match: readonly string[], patterns: readonly string[], options: readonly string[], paths: readonly string[]) =>
    git(root, ['--literal-pathspecs', 'grep', '--no-textconv', ...options, '--threads=4', '--no-color', '--no-line-number', '--no-column',
      '-I', '-z', '-o', ...match, '-f', '-', '--', ...paths], { patterns });
  // At each match, Git searches the rest of the file again for every other pattern. One pattern reads a file once.
  // `-w` would drop a word that begins with another name, so the pattern has its own edges. Candidates are ASCII words.
  const word = `(?<![A-Za-z0-9_])(?:${[...found.keys()].join('|')})(?![A-Za-z0-9_])`;
  const count = (options: readonly string[], paths: readonly string[] = []) => grep(['-P'], [word], options, paths).pipe(
    // Git can be built without these patterns.
    Effect.catchIf(error => error.code === 128 && !!error.stderr?.includes('USE_LIBPCRE'), () => grep(['-w', '-F'], [...found.keys()], options, paths)),
    Effect.map(output => {
      for (const line of output.split('\n')) {
        const end = line.indexOf('\0'), files = found.get(line.slice(end + 1)), path = line.slice(0, end);
        files?.set(path, (files.get(path) ?? 0) + 1);
      }
    }),
    Effect.catchIf(error => error.code === 1, () => Effect.void));
  const untracked = ['--untracked', '--exclude-standard'];
  const each = (batches: readonly (readonly string[])[]) => Effect.forEach(batches, batch => count(untracked, batch), { concurrency: 2, discard: true });
  if (batches) yield* each(batches);
  else if (yield* HostFiles) {
    const { others } = yield* listNames(root, paths);
    yield* count([]);
    yield* each(argumentBatches(others));
  } else yield* count(untracked);
  return found;
});

const total = (files: ReadonlyMap<string, number> | undefined) => files?.values().reduce((sum, count) => sum + count, 0) ?? 0;

/** Of these names, the ones that all Git-visible text spells once as a whole word. */
export const spelledOnce = Effect.fn('TraceDecay.spelledOnce')(function* (root: string, paths: readonly string[], names: readonly string[]) {
  const found = yield* spellings(root, paths, names);
  return names.filter(name => total(found.get(name)) === 1);
});

const chunks = <Row>(rows: readonly Row[], size: number) => Array.from({ length: Math.ceil(rows.length / size) }, (_, at) => rows.slice(at * size, (at + 1) * size));
const count = (number: number, one: string, more = one + 's') => `${number} ${number === 1 ? one : more}`;
const stem = (path: string) => posix.basename(path).replace(/\.[^.]*$/, '');

/** As many of these paths as one note holds, and how many it leaves out. */
function listed(start: string, paths: readonly string[], room = noteLength) {
  let text = start;
  for (const [at, path] of paths.entries()) {
    const next = (at ? ', ' : '') + path, left = paths.length - at - 1, rest = left ? `, … and ${left} more.` : '.';
    if (text.length + next.length + rest.length > room) return `${text}${at ? ', … and' : ''} ${paths.length - at} more.`;
    text += next;
  }
  return text + '.';
}

/** The rows of several indexes as one page of at most `limit` declarations. */
function joined(pages: readonly Rows[], more: boolean): Rows {
  return { nodes: pages.flatMap(page => page.nodes), files: pages.flatMap(page => page.files), sourceDigests: pages.flatMap(page => page.sourceDigests),
    resultLimitReached: more || pages.some(page => page.resultLimitReached) };
}

export const reviewUnused = Effect.fn('TraceDecay.reviewUnused')(function* (
  { root, path, limit, identity, uses, native, reviewed, api, editorDocuments, own, asked }: Review,
) {
  const hosted = !!(yield* sourceHost(root)), { tier } = uses;
  // T3 limits the time and the reads of one question. What it read stays for the next one.
  const left = (by: number) => hosted ? Effect.map(Clock.currentTimeMillis, now => Math.max(0, asked + by - now)) : Effect.succeed(undefined);
  const known = new Map<string, Hint>(), leads = new Map<string, string>();
  const look = Effect.fnUntraced(function* (paths: readonly string[], by?: number) {
    const fresh = paths.filter(path => source(path) && !known.has(path)), clock = yield* Clock.Clock;
    if (!fresh.length) return undefined;
    const enough = by === undefined ? undefined : () => clock.currentTimeMillisUnsafe() - asked > by;
    const found = yield* discover(root, fresh, reviewed, editorDocuments, files => native(engine => engine.declarationNames(files, true)),
      reviewed, enough, undefined, own);
    for (const [path, file] of found.files) {
      known.set(path, file);
      if (file.leads !== undefined) leads.set(path, file.leads);
    }
    return found;
  });
  const whole = (path: string) => { const file = known.get(path); return !!file?.functions && !file.partial; };

  // A project's own code comes first, because a hosted question can run out of time.
  const order = (path: string) => tier(path) * 2 + Number(testPath(path));
  const all = [...uses.listed].filter(source), sources = all.filter(uses.keep).sort((a, b) => order(a) - order(b));
  const scan = yield* look(path ? [path] : sources, hosted ? sample.scanMs : undefined);
  // A file that nothing tried to read says nothing about its declarations. One that failed is a gap.
  const unread = path ? 0 : scan?.stopped || scan?.limited ? sources.length - known.size - scan.failed : 0;
  // T3 looks for a few names at once. For those of a whole project the index reads the files, like a search.
  const words = path ? yield* uses.sourceWords() : yield* openWords(api, root, sources, editorDocuments, yield* left(sample.wordMs));
  // Some generated files only say so in their first lines.
  const headed = 'generated' in words ? words.generated() : undefined, generated = (path: string) => tier(path) === 1 || !!headed?.has(path);
  const reviewable = (path ? [path] : sources).filter(name => whole(name) && !known.get(name)!.test && (path || !generated(name)));
  const functions: Row[] = [], exports: Row[] = [];
  for (const path of reviewable) {
    for (const name of known.get(path)!.functions!) functions.push({ path, name });
    for (const name of known.get(path)!.exports ?? []) exports.push({ path, name });
  }

  const waiting = Math.max(unread, words.pending);
  const holders = yield* words.find(functions.map(row => row.name));
  const lone = functions.filter((row, at) => holders[at]!.keys().every(path => path === row.path));
  // A file whose words are not known yet can hold a whole module and use every export without a name.
  const { settled, open } = words.pending ? { settled: [], open: exports } : yield* unusedExports(exports, { ...uses, words, native, leads, look: paths => Effect.asVoid(look(paths)) },
    hosted ? asked + sample.wordMs : undefined);
  const alone = new Set<string>(), apart = new Map<string, ReadonlySet<string>>(), hints = [...lone];
  for (const [path, name, state, ...others] of settled) {
    if (state === 'alone') alone.add(path!);
    if (state !== 'unused') continue;
    apart.set(path + '\n' + name, new Set(others.filter(whole)));
    hints.push({ path: path!, name: name! });
  }

  // Git has the last word on every file that can hold one of the names. That includes files that the index left out.
  // Opening each file of a large checkout takes Git longer than one command may. Only a file that is known not to
  // reach a declaration may spell its name.
  const names = [...new Set(hints.map(row => row.name))];
  const text = !hosted || names.length ? yield* uses.everyWord(yield* left(sample.wordMs)) : words;
  // The index takes a letter beyond ASCII for part of a word and Git does not, so any word with the name in it counts.
  const holding = 'rank' in text ? names.length ? [text.rank(names.map(name => name.toLowerCase()))] : [] : yield* text.find(names);
  const within = [...new Set(holding.flatMap(files => [...files.keys()]))];
  const spelled = yield* spellings(root, path ? [path] : [], names, text.pending ? undefined :
    [...chunks(within, mostSearched.indexed).flatMap(argumentBatches), ...chunks(text.leftOut, mostSearched.large)]);
  // The same goes for a source that the index left out. One that never spells the module cannot import it.
  const blind = words.leftOut.filter(source), modules = new Map(hints.filter(row => apart.has(row.path + '\n' + row.name)).map(({ path }) => [path, walkNames({ path }).at(-1)!]));
  const importable = blind.length ? yield* spellings(root, [], [...new Set(modules.values())].filter(name => /^\w+$/.test(name)), chunks(blind, mostSearched.large)) : undefined;
  const hidden = (path: string) => !!importable && modules.has(path) && importable.get(modules.get(path)!)?.size !== 0;
  const doubtful = new Set<string>(), kept = new Map<string, string[]>();
  for (const { path, name } of hints) {
    const files = spelled.get(name), harmless = apart.get(path + '\n' + name);
    if (files?.get(path) !== 1) continue;
    if ((harmless && hidden(path)) || !files.keys().every(other => other === path || harmless?.has(other))) { if (harmless) doubtful.add(name); continue; }
    kept.set(path, [...kept.get(path) ?? [], name]);
  }

  // The answer comes from a graph of only the files that hold a hint. It knows tests, marks and escaped names.
  const files: (SampleFile & { readonly size: number })[] = [], pages: Rows[] = [], lost = new Set<string>();
  const ranked = rankedSources([...path ? new Set([path, ...kept.keys()]) : kept.keys()].map(path => ({ path })));
  let shown = 0, at = 0;
  while (at < ranked.length && shown < limit) {
    const chunk: { path: string; source: string; pathRank: number }[] = [];
    let bytes = 0, wanted = 0;
    yield* uses.prepare(ranked.slice(at, at + mostIndexed.files).map(file => file.path));
    for (; at < ranked.length && chunk.length < mostIndexed.files && wanted < 2 * limit; at++) {
      const { path, pathRank } = ranked[at]!, file = yield* uses.load(path);
      if (!file?.source || file.sha !== known.get(path)?.sha) {
        // A file that changed since it was listed can hold other names now.
        if (known.has(path)) return yield* Effect.fail(Object.assign(new Error('Checkout changed during a review'), { code: 'ESTALE' }));
        lost.add(path);
        continue;
      }
      if (bytes + file.size > mostIndexed.bytes) break;
      bytes += file.size;
      wanted += kept.get(path)?.length ?? 0;
      files.push(file);
      chunk.push({ path, source: String(file.source), pathRank });
    }
    if (!chunk.length) break;
    const { coverage, partialPaths } = yield* native(engine => engine.index(chunk, uses.head));
    const gaps = [...partialPaths, ...coverage.notRead.map(file => file.path)];
    for (const path of gaps) lost.add(path);
    const page = yield* native(engine => engine.unused(chunk.flatMap(({ path }) => (kept.get(path) ?? []).map(name => [path, name] as const)), limit - shown, { identity }));
    if (page.withheld) for (const { path } of chunk) if (kept.has(path)) lost.add(path);
    if (page.rows) { pages.push(page.rows); shown += page.rows.nodes.length; }
  }

  const failed = path ? Number(!known.has(path)) : (scan?.failed ?? 0);
  const partial = [...new Set([...known.values().filter(file => !file.functions || file.partial).map(file => file.path), ...lost])].sort();
  const notes: string[] = [];
  if (path) {
    if (!whole(path) || lost.has(path)) notes.push('No hints were evaluated because complete extraction of this file could not be verified.');
    else if (known.get(path)!.test) notes.push('This file holds tests, which their runner finds by itself. It was not reviewed.');
    if (alone.size) notes.push('Nothing imports this file, so its exports were not reviewed. Its private functions were.');
  } else {
    const made = sources.filter(generated).length, vendored = all.length - sources.length;
    const tests = known.values().filter(file => file.test && !generated(file.path)).toArray().length;
    const skipped = [tests && count(tests, 'test file'), made && count(made, 'generated file'), vendored && count(vendored, 'vendored file')].filter(Boolean);
    notes.push(`Reviewed ${reviewable.length} of ${count(all.length, 'source file')}.` + (skipped.length ? ` Skipped ${skipped.join(', ')}.` : ''));
    if (waiting) notes.push(`${count(waiting, 'source file')} ${waiting === 1 ? 'has' : 'have'} not been read yet. ` +
      (words.stuck || scan?.limited ? 'One question cannot read more.' : 'Ask again to include them.'));
    if (partial.length) notes.push(listed(`${count(partial.length, 'file was', 'files were')} not read completely, so nothing in ${partial.length === 1 ? 'it' : 'them'} ` +
      'was reviewed and a name that stands there is not reported: ', partial, 512));
    if (failed) notes.push(`${count(failed, 'source file')} could not be read. A name that stands there is not reported.`);
    // While files are still unread, one of them can hold the import.
    if (alone.size && !waiting) {
      const parts = new Map([...alone].map(path => [path, nameParts(stem(path))])), every = [...new Set([...parts.values()].flat())];
      const holders = new Map((yield* (hosted ? words : text).find(every)).map((files, at) => [every[at]!, files]));
      // Many files of one kind in a folder say less than a few in another.
      const beside = Map.groupBy(alone, path => posix.dirname(path)), crowd = (path: string) => beside.get(posix.dirname(path))!.length;
      const unnamed = (path: string) => {
        const [first, ...rest] = parts.get(path)!.map(part => holders.get(part)!);
        return !first?.keys().some(other => other !== path && rest.every(files => files.has(other)));
      };
      const paths = [...alone].sort((a, b) => Number(unnamed(b)) - Number(unnamed(a)) || crowd(a) - crowd(b) || (a < b ? -1 : 1));
      notes.push(listed(alone.size === 1 ? 'Nothing imports this file, so its exports were not reviewed: ' :
        `Nothing imports these ${alone.size} files, so their exports were not reviewed: `, paths));
    }
  }
  if (open.length) notes.push(`There was no time to follow ${count(open.length, 'export')}. Ask again to include ${open.length === 1 ? 'it' : 'them'}.`);
  if (doubtful.size) notes.push(listed(`${count(doubtful.size, 'export')} had no import that leads to a use, but text that was not followed spells the name or the module: `,
    [...doubtful].sort(), 512));
  const read = [...known.values()];
  return { rows: joined(pages, at < ranked.length), files, notes, failed: failed + partial.length, partial: partial.length,
    indexed: read.length - partial.length, languages: [...new Set(read.map(file => file.language).filter(language => language !== undefined))].sort() };
});

/** What each answer has to say about its hints. */
export const reviewLimitations = [
  'Hints are private functions, private Java methods, and exports of JavaScript, TypeScript, Python, Go and Rust modules. ' +
    'Names use ASCII letters, digits or _ and start with a letter or _ (128 characters max). Skips tests, main, init, test_*, __*__, and functions, methods or exports with a decorator, ' +
    'an attribute or a startup hook through which other code can call them.',
  'A private function has one whole-word match in all Git-visible text. An export has no other match in its own file or in any file that can reach it, and something that is no test imports its file. ' +
    'Exports that a file without importers passes on, or whose module is used as one value, are not reported. ' +
    'Comments, strings, namesakes and self-calls can hide unused code.',
  'Code outside this checkout can use an export. Dynamic entrypoints and concurrent edits can be missed. Empty results do not prove that everything is used.',
];
