// Reviews a checkout, or one file of it, for private functions and exports that nothing uses. Each file is read
// alone first, which leaves the declarations that their own file spells once. The word index and the imports of the
// checkout then rule out most of them, and Git's own search of all text has the last word. Whatever could not be
// read, or cannot be followed, keeps a declaration out of the answer: a missing hint costs less than a wrong one.
import { lstat, realpath } from 'node:fs/promises';
import { join, posix, relative, sep } from 'node:path';
import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import { argumentBatches, listNames } from './checkoutListing.ts';
import { rankedSources, type SampleFile } from './codeEngines.ts';
import { git } from './git.ts';
import { HostFiles } from './hostFiles.ts';
import type { RunNative } from './nameUses.ts';
import { maxSourceBytes } from './path.ts';
import type { ReaderEngine } from './readerEngine.ts';
import { sourceHost } from './sourceReader.ts';
import type { EditorDocuments } from './standaloneQuerySession.ts';
import { longestWord, nameParts, openWords, type WordAddon } from './wordIndex.ts';
import { discover, sample, source, testPath, type Hint, type openUses, type Own } from './workerSources.ts';

type ReviewEngine = Pick<ReaderEngine, 'declarationNames' | 'index' | 'texts' | 'unused' | 'unusedExports'>;
type Rows = NonNullable<Awaited<ReturnType<ReaderEngine['unused']>>['rows']>;
type Row = { readonly path: string; readonly name: string };
type Review = {
  readonly root: string; readonly path?: string | undefined; readonly limit: number; readonly identity: boolean;
  readonly uses: Effect.Success<ReturnType<typeof openUses>>; readonly native: RunNative<ReviewEngine>;
  /** What earlier requests found out about each file. */
  readonly reviewed: Map<string, Hint>;
  readonly api: WordAddon; readonly editorDocuments?: EditorDocuments | undefined; readonly own: Own; readonly asked: number;
};

/** What one Git command searches. The files that the word index left out can be large. */
const mostSearched = { files: 500, bytes: 32 * maxSourceBytes };
/** Files to search, and the only names that they can hold. */
type Batch = { readonly paths: readonly string[]; readonly names?: readonly string[] };
/** An index takes 512 files and 8 MiB, and gives 200 rows at once. */
const mostIndexed = { files: 512, bytes: 8 * maxSourceBytes, rows: 200 };
/** Git needs 4 seconds for all files of a very large checkout, and more on a busy machine. */
const searchMs = 10_000;
const noteLength = 2048;
/** Git refuses a pattern of more than 64 KiB, in which a letter takes two bytes and each name at most ten more. */
const patternBytes = 48 * 1024;
/** What says which packages a file can import. */
const manifest = /(?:^|\/)(?:package\.json|Cargo\.toml|go\.mod)$/;
/** These can import a module in ways that no parser here follows. */
const unparsed = /\.(?:vue|astro|svelte|mdx|html?|ipynb)$/i;
const locked = /(?:[-.]lock|shrinkwrap)\.[^/]+$/i;
/** These can give a module another name, or name modules for a tool to load. */
const setting = (path: string) => /\.(?:jsonc?|ya?ml|toml)$|(?:conf(?:ig)?s?|(?:^|[/._-])(?:alias(?:es)?|rc|knexfile|data-?source|webpack|rspack|rsbuild|vite|vitest|rollup|esbuild|babel|metro|jest))[._-][^/]*$|(?:^|\/)\.\w+rc\b[^/]*$|(?:^|\/)(?:configs?\/[^/]+|(?:build|gulpfile|gruntfile)\b[^/]*)\.[cm]?[jt]s$/i.test(path) &&
  !locked.test(path) && !/\.(?:rs|go|java|kt|swift|c|cc|cpp|h|hpp|cs|rb|php)$/i.test(path);
/** These can give the folder of a Python package another name. */
const pythonSetup = /(?:^|\/)(?:setup\.(?:py|cfg)|pyproject\.toml)$/;
/** What a setting spells that gives names to modules. A name such as `@/` has no word to look for. */
const aliasWords = ['paths', 'baseUrl', 'alias', 'imports', 'moduleNameMapper', 'modules', 'modulePaths', 'moduleDirectories', 'root'];
/** Keys whose folders and patterns a tool loads by itself, see `unused_settings.blood`. */
const loadedWords = ['schema', 'schemas', 'entities', 'migrations', 'subscribers', 'models', 'dirs', 'loaders', 'resolvers', 'commands', 'jobs', 'tasks', 'functions', 'plugins', 'routes'];
/** These can name a module by its path, or a Python one with dots. */
const commanding = /\.(?:jsonc?|ya?ml|toml|ini|cfg|conf|env|sh|bash|zsh)$|(?:^|\/)(?:\.env[^/]*|[^/]*Dockerfile[^/]*|Procfile|Makefile|justfile)$/i;
/** What an import calls the module of a file. */
const moduleName = (path: string) => posix.basename(path.replace(/\/mod\.rs$/, '').replace(/\.[^./]+$/, '').replace(/\.(?:ios|android|native|web)$/, '').replace(/\/(?:index|__init__)$/, ''));
/** Whether a page has a path that ends in this module, or a notebook its name. */
const spellsModule = (name: string, text: string, path: string) => new RegExp(path.endsWith('.ipynb') ? `\\b${RegExp.escape(name)}\\b` :
  `[/"'\`=]${RegExp.escape(name)}(?:\\.\\w+)*["'\`?#\\s>]`).test(text);
/** What the engine follows in a manifest or the setting of a compiler, or what only lists files there. */
const followed = ['main', 'module', 'types', 'typings', 'browser', 'react-native', 'source', 'bin', 'exports', 'typesVersions', 'publishConfig', 'files', 'sideEffects', 'include', 'exclude'];
/** The text of a setting without what the engine follows. One with comments stays whole. */
function unfollowed(path: string, text: string) {
  if (!/(?:^|\/)(?:package|[jt]sconfig[^/]*)\.json$/.test(path)) return text;
  try {
    const { compilerOptions, ...rest }: { compilerOptions?: object } & Record<string, unknown> = JSON.parse(text);
    return JSON.stringify([{ ...rest, ...Object.fromEntries(followed.map(key => [key, undefined])) }, { ...compilerOptions, paths: undefined }]);
  } catch { return text; }
}
/** Whether a setting or a command names this file, by the end of its path or as a Python module. A built file goes by the name of its source. */
function commands(text: string, path: string) {
  const module = moduleName(path), folder = posix.basename(posix.dirname(path.replace(/\/index\.[^/]+$/, ''))), name = RegExp.escape(module);
  if (path.endsWith('.py')) return new RegExp(folder === '.' ? `(?<![\\w./-])${name}(?:\\.py\\b|:\\w)|-m\\s+${name}(?!\\w)` : `(?<!\\w)${RegExp.escape(folder)}[./]${name}(?!\\w)`).test(text);
  return text.matchAll(new RegExp(`(?<![\\w-])${name}(?:/index)?(?:\\.(?:ios|android|native|web))?(\\.[cm]?[jt]sx?)?(?![\\w./-])`, 'g')).some(({ index, 1: ending }) => {
    // Names of folders are short, and a minified text is not.
    const before = /([^/\s"'`]*)\/$/.exec(text.slice(Math.max(0, index - 128), index))?.[1];
    return before === undefined ? !!ending : before === folder || /^\.{0,2}$|^(?:dist|build|lib|out|esm|cjs)$|[${}]/.test(before);
  });
}
/** A pattern for any of these names. Those that begin alike share that part, because Git compares each word with every branch. */
function anyName(names: readonly string[]): string {
  const next = [...Map.groupBy(names.filter(Boolean), name => String.fromCodePoint(name.codePointAt(0)!))].map(([first, names]) =>
    (/\w/.test(first) ? first : RegExp.escape(first)) + anyName(names.map(name => name.slice(first.length))));
  const ends = names.includes('');
  return next.length > 1 || (ends && next.length) ? `(?:${next.join('|')})${ends ? '?' : ''}` : next.join('');
}
/** Every file that Git shows. */
const everyFile: Batch = { paths: [] };
/** What an import of a script has around the name of a module. */
const quoted = ['(?<=["\'`/])', '(?=(?:\\.\\w+)*["\'`?#])'] as const;
/**
 * How often each file spells each of these names as a whole word, in all text that Git shows or only in `batches`.
 * `options` say which text of those files counts, and `edges` what stands around a name.
 */
const spellings = Effect.fn('TraceDecay.spellings')(function* (root: string, paths: readonly string[], names: readonly string[], batches?: readonly Batch[],
  { options = ['--untracked', '--exclude-standard'], edges = ['(?<![A-Za-z0-9_])', '(?![A-Za-z0-9_])'] }: { readonly options?: readonly string[]; readonly edges?: readonly [string, string] } = {},
) {
  const found = new Map(names.map(name => [name, new Map<string, number>()]));
  if (!found.size) return found;
  const grep = (match: readonly string[], patterns: readonly string[], options: readonly string[], paths: readonly string[]) =>
    git(root, ['--literal-pathspecs', 'grep', '--no-textconv', ...options, '--threads=4', '--no-color', '--no-line-number', '--no-column',
      '-I', '-z', '-o', ...match, '-f', '-', '--', ...paths], { patterns, timeoutMs: searchMs });
  // At each match, Git searches the rest of the file again for every other pattern. One pattern reads a file once.
  // `-w` would drop a word that begins with another name.
  const split = (names: readonly string[]) => {
    const parts: string[][] = [];
    let size = Infinity;
    for (const name of names.toSorted()) {
      const more = 2 * Buffer.byteLength(name) + 10;
      if (size + more > patternBytes) { parts.push([]); size = 0; }
      parts.at(-1)!.push(name);
      size += more;
    }
    return parts;
  };
  const parts = split([...found.keys()]);
  const count = (options: readonly string[], batches: readonly Batch[]) => Effect.forEach(batches.flatMap(({ paths, names }) => (names ? split(names) : parts).map(names => ({ paths, names }))), ({ paths, names }) => grep(['-P'], [edges[0] + anyName(names) + edges[1]], options, paths).pipe(
    // Git can be built without these patterns.
    Effect.catchIf(error => error.code === 128 && !!error.stderr?.includes('USE_LIBPCRE'), () => grep(['-w', '-F'], names, options, paths)),
    Effect.map(output => {
      for (const line of output.split('\n')) {
        const end = line.indexOf('\0'), files = found.get(line.slice(end + 1)), path = line.slice(0, end);
        files?.set(path, (files.get(path) ?? 0) + 1);
      }
    }),
    Effect.catchIf(error => error.code === 1, () => Effect.void)), { concurrency: 2, discard: true });
  if (batches) yield* count(options, batches);
  else if (yield* HostFiles) {
    const { others } = yield* listNames(root, paths);
    yield* count([], [everyFile]);
    yield* count(options, argumentBatches(others).map(paths => ({ paths })));
  } else yield* count(options, [everyFile]);
  return found;
});

/**
 * Which of these names and modules stand in code that the checkout does not hold: tracked files that a sparse checkout
 * leaves out, whose text Git still has, and submodules. Each comes with the file. `unsearched` are those that Git could not search.
 */
const beyond = Effect.fn('TraceDecay.beyondCheckout')(function* (root: string, submodules: readonly string[], names: readonly string[], modules: readonly string[], budget: number | undefined) {
  const spelled = new Map<string, string>(), imported = new Map<string, string>(), unsearched: string[] = [];
  // Only scripts quote what they import.
  const inQuotes = modules.filter(path => /\.[cm]?[jt]sx?$/.test(path)).map(moduleName), asWords = modules.filter(path => !/\.[cm]?[jt]sx?$/.test(path)).map(moduleName);
  const look = Effect.fnUntraced(function* (folder: string, batches: readonly Batch[], options?: readonly string[]) {
    const read = (names: readonly string[], more: { readonly edges?: readonly [string, string] } = {}) => Effect.map(spellings(join(root, folder), [], [...new Set(names)].filter(Boolean), batches, { ...more, ...(options && { options }) }),
      found => [...found].flatMap(([name, files]) => files.size ? [[name, posix.join(folder, first(files))] as const] : []));
    for (const [name, file] of yield* read(names)) spelled.set(name, file);
    for (const [name, file] of [...yield* read(inQuotes, { edges: quoted }), ...yield* read(asWords)]) imported.set(name, file);
  });
  const left = (yield* git(root, ['ls-files', '-t', '-z'])).split('\0').filter(row => row.startsWith('S ')).map(row => row.slice(2));
  const places = [...left.length ? [{ name: count(left.length, 'file') + ' of a sparse checkout', look: look('', inBatches(left), ['--cached']) }] : [],
    ...submodules.map(path => ({ name: path, look: Effect.andThen(Effect.tryPromise(() => lstat(join(root, path, '.git'))), look(path, [everyFile])) }))];
  for (const { name, look } of places) {
    const searched = budget === undefined ? look : Effect.timeout(look, budget);
    if ((yield* Effect.result(searched))._tag === 'Failure') unsearched.push(name);
  }
  return { spelled, imported, unsearched };
});

const first = (files: ReadonlyMap<string, unknown>) => files.keys().next().value!;
const sum = (counts: ReadonlyMap<string, number>) => counts.values().reduce((sum, count) => sum + count, 0);

/** Of these names, the ones that all Git-visible text spells once as a whole word. */
export const spelledOnce = Effect.fn('TraceDecay.spelledOnce')(function* (root: string, paths: readonly string[], names: readonly string[]) {
  const found = yield* spellings(root, paths, names);
  return names.filter(name => sum(found.get(name)!) === 1);
});

const chunks = <Row>(rows: readonly Row[], size: number) => Array.from({ length: Math.ceil(rows.length / size) }, (_, at) => rows.slice(at * size, (at + 1) * size));
const inBatches = (paths: readonly string[]): Batch[] => chunks(paths, mostSearched.files).flatMap(argumentBatches).map(paths => ({ paths }));

/** The same for files of any size. */
const bySize = Effect.fnUntraced(function* (root: string, paths: readonly string[]) {
  const sizes = yield* Effect.forEach(paths, path => Effect.promise(() => lstat(join(root, path)).then(file => file.size, () => 0)), { concurrency: 16 });
  const batches: string[][] = [];
  let bytes = Infinity;
  for (const [at, path] of paths.entries()) {
    if (bytes + sizes[at]! > mostSearched.bytes) { batches.push([]); bytes = 0; }
    batches.at(-1)!.push(path);
    bytes += sizes[at]!;
  }
  return batches.flatMap(inBatches);
});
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

function joined(pages: readonly Rows[], more: boolean): Rows {
  return { nodes: pages.flatMap(page => page.nodes), files: pages.flatMap(page => page.files), sourceDigests: pages.flatMap(page => page.sourceDigests),
    resultLimitReached: more || pages.some(page => page.resultLimitReached) };
}

/** Each file with its count, most first. */
const mostFirst = (counts: ReadonlyMap<string, number>) => [...counts].sort(([a, one], [b, other]) => other - one || (a < b ? -1 : 1)).map(([file, count]) => `${file} (${count})`);

/** A manifest, or nothing when it is no JSON. */
function parsed(text: string): { readonly name?: string; readonly private?: boolean; readonly exports?: unknown; readonly publishConfig?: { readonly exports?: unknown } } | undefined {
  try { return JSON.parse(text) ?? undefined; } catch { return undefined; }
}

/** What to say about an answer with only these rows of a review. `path` is the file that was asked for. */
export function shownNotes({ rows, over, uncounted, published }: Pick<Effect.Success<ReturnType<typeof reviewUnused>>, 'rows' | 'over' | 'uncounted' | 'published'>, nodes: Rows['nodes'], path?: string) {
  const left = new Map(over), notes: string[] = [];
  for (const { path } of rows.nodes.slice(nodes.length)) left.set(path, (left.get(path) ?? 0) + 1);
  const all = sum(left);
  if (all) notes.push(path ? `${count(all, 'more hint')} did not fit in this answer.` : listed(`${uncounted ? 'At least ' : ''}${count(all, 'more hint')} did not fit in this answer. ` +
    'To see those of one file, ask with its `filePath`: ', mostFirst(left), 1024));
  const packages = [...new Set(nodes.flatMap(node => published.get(node.path) && node.isExported ? [published.get(node.path)!] : []))].sort();
  if (packages.length) notes.push(listed('Reported exports of these packages can be imported from outside this checkout, because they are not private and have no `exports`: ', packages, 1024));
  return notes;
}

export const reviewUnused = Effect.fn('TraceDecay.reviewUnused')(function* (
  { root, path, limit, identity, uses, native, reviewed, api, editorDocuments, own, asked }: Review,
) {
  const hosted = !!(yield* sourceHost(root)), { tier } = uses;
  // T3 limits the time and the reads of one question. What it read stays for the next one.
  const left = (by: number) => hosted ? Effect.map(Clock.currentTimeMillis, now => Math.max(0, asked + by - now)) : Effect.succeed(undefined);
  const known = new Map<string, Hint>();
  const whole = (path: string) => { const file = known.get(path); return !!file?.functions && !file.partial; };

  // A project's own code comes first, because a hosted question can run out of time.
  const order = (path: string) => tier(path) * 2 + Number(testPath(path));
  const all = [...uses.listed].filter(source), sources = all.filter(uses.keep).sort((a, b) => order(a) - order(b));
  // The imports of every file say who can use an export, so a review of one file reads them all too.
  const paths = [...new Set([...path ? [path] : [], ...[...uses.listed].filter(name => manifest.test(name) && tier(name) < 2), ...sources])], clock = yield* Clock.Clock;
  const scan = yield* discover(root, paths, reviewed, editorDocuments, files => native(engine => engine.declarationNames(files, true)), reviewed,
    hosted ? () => clock.currentTimeMillisUnsafe() - asked > sample.scanMs : undefined, undefined, own,
    // A review keeps names and imports, not text, so it is no sample that has to stay small.
    { files: Infinity, bytes: Infinity });
  for (const [path, file] of scan.files) known.set(path, file);
  const unread = scan.stopped ? paths.length - known.size - scan.failed - scan.missing.length : 0;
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

  const holders = yield* words.find([...functions, ...exports].map(row => row.name));
  const lone = functions.filter((row, at) => holders[at]!.keys().every(path => path === row.path));
  // Git has the last word on every file that can hold one of the names. That includes files that the index left out.
  // Opening each file of a large checkout takes Git longer than one command may. Only a file that is known not to
  // reach a declaration may spell its name.
  const text = !hosted || lone.length || exports.length ? yield* uses.everyWord(yield* left(sample.wordMs)) : words;
  const waiting = Math.max(unread, words.pending, text.pending);
  // An import through a link leads to its target. One that leaves the checkout has none.
  const top = exports.length ? yield* Effect.promise(() => realpath(root)) : root;
  const links = yield* Effect.forEach(exports.length ? text.links.filter(path => !uses.submodules.includes(path)) : [], path => Effect.promise(() =>
    realpath(join(root, path)).then(target => relative(top, target).split(sep).join('/'), () => '')).pipe(Effect.map(target => ['link', path, target.startsWith('../') || posix.isAbsolute(target) ? '' : target])), { concurrency: 16 });
  // A file that is not read yet can import any module and use every export of it.
  const settle = (rows: readonly (readonly string[])[]) => waiting || !exports.length ? Effect.succeed([]) : native(engine => engine.unusedExports([
    ['listed', ...uses.listed], ...known.values().filter(file => file.leads !== undefined).map(file => ['leads', file.path, file.leads!]), ...links, ...rows]));
  const sought = (yield* settle([]))[0]?.slice(1) ?? [];
  const settings = [...new Set((exports.length ? yield* text.find([...loadedWords, ...sought.length ? [...sought.map(longestWord).filter(Boolean), ...aliasWords] : []]) : []).flatMap(files => [...files.keys()]).filter(setting).concat(exports.length ? [...uses.listed].filter(path => pythonSetup.test(path)) : []))].filter(path => tier(path) < 2);
  yield* uses.prepare(settings);
  const settled = yield* settle([...yield* Effect.forEach(settings, path => Effect.map(uses.read(path), text => ['setting', path, text ?? ''])),
    ...exports.map(({ path, name }, at) => ['wanted', path, name, ...holders[functions.length + at]!.keys()])]);
  const unplaced = Map.groupBy(settled.slice(1).filter(row => row[0] === ''), row => row[2]!);
  const alone = new Set<string>(), causes = new Map<string, number>(), apart = new Map<string, { harmless: ReadonlySet<string>; ways: readonly string[] }>(), hints = [...lone];
  for (const [path, name, state, ...files] of settled.filter(row => row[0])) {
    if (state === 'alone') alone.add(path!);
    if (state === 'whole') causes.set(files[0]!, (causes.get(files[0]!) ?? 0) + 1);
    if (state !== 'unused') continue;
    const end = files.indexOf('');
    apart.set(path + '\n' + name, { harmless: new Set(files.slice(end + 1).filter(whole)), ways: files.slice(0, end) });
    hints.push({ path: path!, name: name! });
  }

  const hinted = [...new Set(hints.map(row => row.name))], doubtful = new Map<string, string>();
  // The index knows most of the files that spell a name, so Git is only asked about a name that still has a chance.
  const exact = 'mentions' in text, holding = new Map((exact ? text.mentions(hinted) : yield* text.find(hinted)).map((files, at) => [hinted[at]!, files]));
  const open = hints.filter(({ path, name }) => {
    const exported = apart.get(path + '\n' + name);
    const other = exact && holding.get(name)!.keys().find(other => other !== path && !exported?.harmless.has(other));
    if (other && exported && !waiting) doubtful.set(name, other);
    return !other;
  });
  const names = [...new Set(open.map(row => row.name))], spelling = new Map<string, string[]>();
  for (const name of names) for (const file of holding.get(name)!.keys()) spelling.get(file)?.push(name) ?? spelling.set(file, [name]);
  const spelled = yield* spellings(root, path ? [path] : [], names, text.pending ? undefined :
    [...inBatches([...spelling.keys()]).map(({ paths }) => ({ paths, names: [...new Set(paths.flatMap(path => spelling.get(path)!))] })), ...yield* bySize(root, text.leftOut)]);
  // Nobody parses the imports of a page, a notebook or a source that the index left out. One that never spells a module
  // cannot import it, but `.` in a page beside an index file can.
  const reachable = open.flatMap(({ path, name }) => { const exported = apart.get(path + '\n' + name); return exported ? [{ name, ...exported }] : []; });
  const ways = [...new Set(reachable.flatMap(({ ways }) => ways))], modules = [...new Set(ways.map(moduleName))];
  const away = names.length ? yield* beyond(root, uses.submodules, names, ways, yield* left(sample.wordMs)) : undefined;
  // A broken script still says what it quotes. Python, Rust and Go do not quote what they import.
  const large = [...known.values().filter(file => file.partial && /\.(?:py|rs|go)$/.test(file.path)).map(file => file.path),
    ...text.leftOut.filter(name => /\.(?:[cm]?[jt]sx?|py|rs|go)$/.test(name) || unparsed.test(name))].filter(name => tier(name) < 2);
  const inPages = new Map<string, string>(), commanded = new Map<string, string>();
  for (const [at, files] of (waiting || !modules.length ? [] : yield* text.find(modules.map(longestWord))).entries()) {
    const paths = [...files.keys()].filter(path => unparsed.test(path) && tier(path) < 2);
    yield* uses.prepare(paths);
    for (const path of paths) if (spellsModule(modules[at]!, (yield* uses.read(path)) ?? '', path)) { inPages.set(modules[at]!, path); break; }
    const named = ways.filter(path => moduleName(path) === modules[at]), orders = [...files.keys()].filter(path => commanding.test(path) && !locked.test(path) && tier(path) < 2);
    yield* uses.prepare(orders);
    for (const path of orders) {
      const text = unfollowed(path, (yield* uses.read(path)) ?? '');
      for (const way of named) if (!commanded.has(way) && commands(text, way)) commanded.set(way, path);
    }
  }
  const inLarge = large.length ? yield* spellings(root, [], [...new Set(modules.map(longestWord))].filter(name => /^\w+$/.test(name)), yield* bySize(root, large)) : undefined;
  /** The file whose text can lead to this one in a way that nobody follows. */
  const hidden = (path: string) => {
    const module = moduleName(path), word = longestWord(module), holders = inLarge && (inLarge.get(word) ?? new Map([[large[0]!, 1]]));
    return inPages.get(module) ?? commanded.get(path) ?? away?.imported.get(module) ?? (holders?.size ? first(holders) : undefined) ??
      (/(?:^|\/)index\.[^/]+$/.test(path) ? [...uses.listed].find(name => unparsed.test(name) && name.startsWith(path.slice(0, path.lastIndexOf('/') + 1))) : undefined);
  };
  // A file that spells a name in a text can hand that text to whatever loads the module.
  const namesakes = [...new Set(reachable.flatMap(({ name, harmless }) => [...spelled.get(name)!.keys()].filter(path => harmless.has(path))))];
  const quotes = new Map<string, string>();
  yield* uses.prepare(namesakes);
  for (const paths of waiting ? [] : chunks(namesakes, 64)) {
    const files = yield* Effect.forEach(paths, path => Effect.map(uses.read(path), text => [path, String(text ?? '')] as const));
    // One that cannot be read any more keeps the name.
    for (const [at, words] of (yield* native(engine => engine.texts(files))).entries()) if (files[at]![1]) quotes.set(paths[at]!, words);
  }
  const quoting = (name: string, path: string) => new RegExp(`(?<!\\w)${RegExp.escape(name)}(?!\\w)`).test(quotes.get(path) ?? name);
  const kept = new Map<string, string[]>();
  for (const { path, name } of open) {
    const files = spelled.get(name), exported = apart.get(path + '\n' + name);
    if (files?.get(path) !== 1 || (exported && waiting)) continue;
    const text = away?.spelled.get(name) ?? exported?.ways.map(hidden).find(Boolean) ??
      files.keys().find(other => other !== path && !(exported?.harmless.has(other) && !quoting(name, other)));
    if (text) { if (exported) doubtful.set(name, text); continue; }
    kept.set(path, [...kept.get(path) ?? [], name]);
  }

  // The answer comes from a graph of only the files that hold a hint. It knows tests, marks and escaped names.
  const files: (SampleFile & { readonly size: number })[] = [], pages: Rows[] = [], lost = new Set<string>();
  const ranked = rankedSources([...path ? new Set([path, ...kept.keys()]) : kept.keys()].map(path => ({ path })));
  const over = new Map<string, number>();
  let shown = 0, at = 0;
  // The rest is only counted. In T3 there can be no time for that.
  while (at < ranked.length && (shown < limit || (yield* left(sample.scanMs)) !== 0)) {
    const chunk: { path: string; source: string; pathRank: number }[] = [];
    let bytes = 0;
    yield* uses.prepare(ranked.slice(at, at + mostIndexed.files).map(file => file.path));
    for (; at < ranked.length && chunk.length < mostIndexed.files; at++) {
      const { path, pathRank } = ranked[at]!, file = yield* uses.load(path);
      if (!file?.source || file.sha !== known.get(path)?.sha) {
        // A file that changed since it was listed can hold other names now.
        if (known.has(path)) return yield* Effect.fail(Object.assign(new Error('Checkout changed during a review'), { code: 'ESTALE' }));
        lost.add(path);
        continue;
      }
      if (bytes + file.size > mostIndexed.bytes) break;
      bytes += file.size;
      files.push(file);
      chunk.push({ path, source: String(file.source), pathRank });
    }
    if (!chunk.length) break;
    const { coverage, partialPaths } = yield* native(engine => engine.index(chunk, uses.head));
    const gaps = [...partialPaths, ...coverage.notRead.map(file => file.path)];
    for (const path of gaps) lost.add(path);
    const wanted = chunk.flatMap(({ path }) => (kept.get(path) ?? []).map(name => [path, name] as const));
    for (const names of chunks(wanted, mostIndexed.rows)) {
      const page = yield* native(engine => engine.unused(names, mostIndexed.rows, { identity }));
      if (page.withheld) for (const [path] of names) lost.add(path);
      if (!page.rows) continue;
      const nodes = page.rows.nodes.slice(0, limit - shown);
      for (const { path } of page.rows.nodes.slice(nodes.length)) over.set(path, (over.get(path) ?? 0) + 1);
      if (nodes.length) pages.push({ ...page.rows, nodes });
      shown += nodes.length;
    }
  }

  const { failed } = scan;
  const partial = [...new Set([...known.values().filter(file => source(file.path) && (!file.functions || file.partial)).map(file => file.path), ...lost])].sort();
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
    if (partial.length) notes.push(listed(`${count(partial.length, 'file was', 'files were')} not read completely, so nothing in ${partial.length === 1 ? 'it' : 'them'} ` +
      'was reviewed and a name that stands there is not reported: ', partial, 512));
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
  if (waiting) notes.push(`${count(waiting, 'source file')} ${waiting === 1 ? 'has' : 'have'} not been read yet, so no export was reviewed. ` +
    (words.stuck ? 'One question cannot read more.' : 'Ask again to include them.'));
  const unknown = [...unplaced].map(([module, rows]) => ({ module, rows: rows.map(row => ({ file: row[1]!, files: Number(row[3]) })).sort((a, b) => b.files - a.files) }))
    .map(({ module, rows }) => ({ module, ...rows[0]! })).sort((a, b) => b.files - a.files);
  if (unknown.length) notes.push(listed('These imports could not be placed, so the exports they could mean were kept: ',
    unknown.map(({ module, file, files }) => `\`${module}\` in ${file} (${count(files, 'file')})`), 1024));
  if (failed) notes.push(`${count(failed, 'file')} could not be read. A name that stands there is not reported.`);
  if (away?.unsearched.length) notes.push(listed('Code in these places could not be searched and can use what is reported: ', away.unsearched, 512));
  if (doubtful.size) notes.push(listed(`${count(doubtful.size, 'export')} had no import that leads to a use, but text that was not followed spells the name or the module: `,
    [...doubtful].sort(([a], [b]) => a < b ? -1 : 1).map(([name, file]) => `${name} (${file})`), 1024));
  if (causes.size) {
    const all = sum(causes), offered = causes.get('.');
    causes.delete('.');
    const start = `${count(all, 'export')} without a use by name ${all === 1 ? 'was' : 'were'} kept, because something takes, loads or offers the whole module.` + (offered ? ` Packages offer ${offered} of them.` : '');
    notes.push(causes.size ? listed(`${start} These files keep ${offered ? 'the others' : 'them'}: `, mostFirst(causes), 1024) : start);
  }
  const read = [...known.values()];
  // Without an entry that a package names for it, any of its files can be imported.
  const published = new Map<string, string>();
  for (const { path, isExported } of pages.flatMap(page => page.nodes)) {
    if (!isExported || published.has(path) || !/\.[cm]?[jt]sx?$/.test(path)) continue;
    for (let folder = posix.dirname(path); ; folder = posix.dirname(folder)) {
      const manifest = parsed(uses.listed.has(posix.join(folder, 'package.json')) ? (yield* uses.read(posix.join(folder, 'package.json'))) ?? '' : '');
      if (manifest?.name && !manifest.private && !manifest.exports && !manifest.publishConfig?.exports) published.set(path, manifest.name);
      if (manifest?.name || manifest?.private || folder === '.') break;
    }
  }
  return { rows: joined(pages, at < ranked.length || over.size > 0), over, uncounted: at < ranked.length, published, files, notes, failed: failed + partial.length, partial: partial.length,
    indexed: read.length - partial.length, languages: [...new Set(read.map(file => file.language).filter(language => language !== undefined))].sort() };
});

export const reviewLimitations = [
  'Hints are private functions, private Java methods, and exports of JavaScript, TypeScript, Python, Go and Rust modules. ' +
    'Names use ASCII letters, digits or _ and start with a letter or _ (128 characters max). Skips tests, main, init, test_*, __*__, and functions, methods or exports with a decorator, ' +
    'an attribute or a startup hook through which other code can call them.',
  'A private function has one whole-word match in all Git-visible text. An export has no other match in its own file or in any file that can reach it, something that is no test imports its file, ' +
    'and each import of that file spells what it takes. ' +
    'Comments, strings, namesakes and self-calls can hide unused code.',
  'The value of a constant, a static block of a class or a Go var can do something when its module loads, like `export const a = register(b)`. Removing the declaration removes that too.',
  'Code outside this checkout can use an export. Dynamic entrypoints, paths that code computes and concurrent edits can be missed. Empty results do not prove that everything is used.',
];
