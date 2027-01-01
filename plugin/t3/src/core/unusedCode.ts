// Reviews a checkout, or one file of it, for private functions and exports that nothing uses. Each file is read
// alone first, which leaves the declarations that their own file spells once. The word index and the imports of the
// checkout then rule out most of them, and Git's own search of all text has the last word. Whatever could not be
// read, or cannot be followed, keeps a declaration out of the answer: a missing hint costs less than a wrong one.
import { lstatSync } from 'node:fs';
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

type ReviewEngine = Pick<ReaderEngine, 'declarationNames' | 'index' | 'unused' | 'unusedExports'>;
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
/** Files to search, and the only names that they can hold. Git takes a file with a NUL byte for text only when it is `whole`. */
type Batch = { readonly paths: readonly string[]; readonly names?: readonly string[]; readonly whole?: boolean };
/** An index takes 512 files and 8 MiB, and gives 200 rows at once. */
const mostIndexed = { files: 512, bytes: 8 * maxSourceBytes, rows: 200 };
/** Git needs 4 seconds for all files of a very large checkout, and more on a busy machine. */
const searchMs = 10_000;
const noteLength = 2048;
/** Git refuses a pattern of more than 64 KiB, in which a letter takes two bytes and each name at most ten more. */
const patternBytes = 48 * 1024;
/** What says which packages a file can import. */
const manifest = /(?:^|\/)(?:package\.json|Cargo\.toml|go\.mod)$/;
/** Pages and notebooks, which can import a module in ways that no parser here follows. */
const unparsed = /\.(?:vue|astro|svelte|mdx|html?|ipynb)$/i;
/** Code whose imports the engine follows. */
const parsedCode = /\.(?:[cm]?[jt]sx?|py|rs|go)$/i, scriptCode = /\.[cm]?[jt]s$/;
/** Text that no tool takes for code: lock files, styles, pictures and tables. */
const inert = /(?:[-.]lock|shrinkwrap)\.[^/]+$|\.(?:map|css|s[ac]ss|less|svg|csv|tsv|snap|po|sum)$/i;
/** These can give a module another name, or name modules for a tool to load. */
const setting = (path: string) => /\.(?:jsonc?|ya?ml|toml)$|(?:conf(?:ig)?s?|(?:^|[/._-])(?:alias(?:es)?|rc|knexfile|data-?source|webpack|rspack|rsbuild|vite|vitest|rollup|esbuild|babel|metro|jest))[._-][^/]*$|(?:^|\/)\.\w+rc\b[^/]*$|(?:^|\/)(?:configs?\/[^/]+|(?:build|gulpfile|gruntfile)\b[^/]*)\.[cm]?[jt]s$/i.test(path) &&
  !inert.test(path) && !/\.(?:rs|go|java|kt|swift|c|cc|cpp|h|hpp|cs|rb|php)$/i.test(path);
/** These can give the folder of a Python package another name. */
const pythonSetup = /(?:^|\/)(?:setup\.(?:py|cfg)|pyproject\.toml)$/;
/** What a setting spells that gives names to modules. A name such as `@/` has no word to look for. */
const aliasWords = ['paths', 'baseUrl', 'alias', 'imports', 'moduleNameMapper', 'modules', 'modulePaths', 'moduleDirectories', 'root'];
/** Keys whose folders and patterns a tool loads by itself, see `unused_settings.blood`. */
const loadedWords = ['schema', 'schemas', 'documents', 'entities', 'migrations', 'subscribers', 'models', 'dirs', 'loaders', 'resolvers', 'commands', 'jobs', 'tasks', 'functions', 'plugins', 'routes'];
/** What an import calls the module of a file. `./button` can mean `button.ios.ts`, see `plain_form` in `unused_exports.blood`. */
const moduleName = (path: string) => posix.basename(path.replace(/\/mod\.rs$/, '').replace(/\.[^./]+$/, '')
  .replace(/\.(?:ios|android|native|web|macos|windows|desktop|mobile|browser|node|server|client)$/, '').replace(/\/(?:index|__init__)$/, ''));
/** What the engine follows in a manifest or the setting of a compiler, or what only lists files there. */
const followed = ['main', 'module', 'types', 'typings', 'browser', 'react-native', 'source', 'bin', 'exports', 'typesVersions', 'publishConfig', 'files', 'sideEffects', 'include', 'exclude',
  'dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies', 'workspaces', 'imports'];
/** The text of a setting without what the engine follows. One with comments stays whole. */
function unfollowed(path: string, text: string) {
  if (!/(?:^|\/)(?:package|[jt]sconfig[^/]*)\.json$/.test(path)) return text;
  try {
    const { compilerOptions, ...rest }: { compilerOptions?: { plugins?: unknown } } & Record<string, unknown> = JSON.parse(text);
    return JSON.stringify([{ ...rest, ...Object.fromEntries(followed.map(key => [key, undefined])) }, compilerOptions?.plugins]);
  } catch { return text; }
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
  const grep = (match: readonly string[], patterns: readonly string[], options: readonly string[], { paths, whole }: Batch) =>
    git(root, ['--literal-pathspecs', 'grep', '--no-textconv', ...options, '--threads=4', '--no-color', '--no-line-number', '--no-column',
      whole ? '-a' : '-I', '-z', '-o', ...match, '-f', '-', '--', ...paths], { patterns, timeoutMs: searchMs });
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
  const count = (options: readonly string[], batches: readonly Batch[]) => Effect.forEach(batches.flatMap(batch => (batch.names ? split(batch.names) : parts).map(names => ({ batch, names }))), ({ batch, names }) => grep(['-P'], [edges[0] + anyName(names) + edges[1]], options, batch).pipe(
    // Git can be built without these patterns.
    Effect.catchIf(error => error.code === 128 && !!error.stderr?.includes('USE_LIBPCRE'), () => grep(['-w', '-F'], names, options, batch)),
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
 * leaves out, whose text Git still has, submodules, and repositories in `folders` of this one. Each module comes with the file.
 * `absent` are submodules that are not checked out, and `failed` are places that Git could not search.
 */
const beyond = Effect.fn('TraceDecay.beyondCheckout')(function* (root: string, folders: readonly string[], names: readonly string[], modules: readonly string[], budget: number | undefined) {
  const spelled = new Set<string>(), imported = new Map<string, string>(), absent: string[] = [], failed: string[] = [];
  // Only scripts quote what they import.
  const inQuotes = modules.filter(path => /\.[cm]?[jt]sx?$/.test(path)).map(moduleName), asWords = modules.filter(path => !/\.[cm]?[jt]sx?$/.test(path)).map(moduleName);
  const look = Effect.fnUntraced(function* (folder: string, batches: readonly Batch[], options?: readonly string[]) {
    const read = (names: readonly string[], more: { readonly edges?: readonly [string, string] } = {}) => Effect.map(spellings(join(root, folder), [], [...new Set(names)].filter(Boolean), batches, { ...more, ...(options && { options }) }),
      found => [...found].flatMap(([name, files]) => files.size ? [[name, posix.join(folder, first(files))] as const] : []));
    for (const [name] of yield* read(names)) spelled.add(name);
    for (const [name, file] of [...yield* read(inQuotes, { edges: quoted }), ...yield* read(asWords)]) imported.set(name, file);
  });
  const left = (yield* git(root, ['ls-files', '-t', '-z'])).split('\0').filter(row => row.startsWith('S ')).map(row => row.slice(2));
  // Another worktree of this repository only holds copies of this one.
  const home = (path: string) => git(join(root, path), ['rev-parse', '--path-format=absolute', '--git-common-dir']), own = yield* home('');
  const others = yield* Effect.filter(folders, path => Effect.map(Effect.orElseSucceed(home(path), () => ''), other => other !== own || !lstatSync(join(root, path, '.git'), { throwIfNoEntry: false })));
  const places = [...left.length ? [{ name: count(left.length, 'file') + ' of a sparse checkout', look: look('', inBatches(left), ['--cached']) }] : [],
    ...others.map(path => ({ name: path, look: look(path, [everyFile]) }))];
  for (const { name, look } of places) {
    if (folders.includes(name) && !lstatSync(join(root, name, '.git'), { throwIfNoEntry: false })) { absent.push(name); continue; }
    const searched = budget === undefined ? look : Effect.timeout(look, budget);
    if ((yield* Effect.result(searched))._tag === 'Failure') failed.push(name);
  }
  return { spelled, imported, absent, failed };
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

  // A name that stands anywhere else can have a use there. The index knows most of the files that spell one.
  const lone = (rows: readonly Row[], holders: readonly { keys(): MapIterator<string> | SetIterator<string> }[]) => rows.filter((row, at) => holders[at]!.keys().every(path => path === row.path));
  const named = (rows: readonly Row[]) => rows.map(row => row.name);
  const ownFunctions = lone(functions, yield* words.find(named(functions))), ownExports = lone(exports, yield* words.find(named(exports)));
  // Git has the last word on every file that can hold one of the names. That includes files that the index left out.
  // Opening each file of a large checkout takes Git longer than one command may.
  const text = !hosted || ownFunctions.length || ownExports.length ? yield* uses.everyWord(yield* left(sample.wordMs)) : words;
  const waiting = Math.max(unread, words.pending, text.pending);
  const only = (rows: readonly Row[]) => 'mentions' in text ? lone(rows, text.mentions(named(rows))) : rows;
  const hints = [...only(ownFunctions)], wanted = waiting ? [] : only(ownExports);

  // An import through a link leads to its target. One that leaves the checkout has none.
  const following = !waiting && exports.length > 0, top = following ? yield* Effect.promise(() => realpath(root)) : root;
  const links = yield* Effect.forEach(following ? text.links.filter(path => !uses.submodules.includes(path)) : [], path => Effect.promise(() =>
    realpath(join(root, path)).then(target => relative(top, target).split(sep).join('/'), () => '')).pipe(Effect.map(target => ['link', path, target.startsWith('../') || posix.isAbsolute(target) ? '' : target])), { concurrency: 16 });
  const holding = Effect.fnUntraced(function* (words: readonly string[]) { return new Set((yield* text.find(words)).flatMap(files => [...files.keys()])); });
  const near = [...uses.listed].filter(path => tier(path) < 2);
  const telling = following ? yield* holding([...loadedWords, ...aliasWords]) : undefined, aliasing = following ? yield* holding(['alias', 'aliases']) : undefined;
  const settings = new Set(telling && near.filter(path => scriptCode.test(path) ? setting(path) : (setting(path) && telling.has(path)) || pythonSetup.test(path)));
  const code = new Set(near.filter(path => scriptCode.test(path) && !testPath(path) && aliasing?.has(path) && !settings.has(path)));
  // Either can take its aliases from a file beside it.
  for (const from of [settings, code]) for (const path of [...from]) for (const [, module] of (known.get(path)?.leads ?? '').matchAll(/^\.\/(\S+)$/gm)) {
    const file = ['', '.js', '.ts', '.mjs', '.cjs', '/index.js', '/index.ts'].map(ending => module + ending).find(name => uses.listed.has(name) && scriptCode.test(name));
    if (file && !settings.has(file)) from.add(file);
  }
  const rowsOf = Effect.fnUntraced(function* (kind: string, paths: readonly string[]) {
    yield* uses.prepare(paths);
    return yield* Effect.forEach(paths, path => Effect.map(uses.read(path), text => [kind, path, kind === 'text' ? unfollowed(path, text ?? '') : text ?? '']));
  });
  // A file that is not read yet can import any module and use every export of it.
  const facts = following ? [['listed', ...uses.listed], ...known.values().filter(file => file.leads !== undefined).map(file => ['leads', file.path, file.leads!]), ...links, ...yield* rowsOf('setting', [...settings])] : [];
  const settle = (rows: readonly (readonly string[])[]) => native(engine => engine.unusedExports([...facts, ...rows]));
  const asWanted = (rows: readonly Row[]) => rows.map(({ path, name }) => ['wanted', path, name]);
  let settled = following ? yield* settle([['reviewed', ...new Set(exports.map(row => row.path))], ...asWanted(wanted)]) : [];
  /** The nearest manifest that says something about the package of a file. */
  const packageOf = Effect.fnUntraced(function* (path: string) {
    for (let folder = posix.dirname(path); ; folder = posix.dirname(folder)) {
      const file = posix.join(folder, 'package.json'), manifest = parsed(uses.listed.has(file) ? (yield* uses.read(file)) ?? '' : '');
      if (manifest?.name || manifest?.private || folder === '.') return manifest;
    }
  });
  const free = settled.filter(row => row[2] === 'unused');
  if (free.length) {
    // Other code and texts only matter now. Only a text that spells a part of the name of a module or of its package can lead there.
    const ways = [...new Set(free.flatMap(row => row.slice(3)))], packages = yield* Effect.forEach(ways, packageOf);
    const spelling = yield* holding([...new Set([...ways.map(moduleName), ...packages.map(manifest => manifest?.name ?? '')].map(longestWord).filter(Boolean))]);
    // A page beside an index file can import it as `.`.
    const folders = ways.filter(path => /(?:^|\/)index\.[^/]+$/.test(path)).map(path => path.slice(0, path.lastIndexOf('/') + 1));
    const texts = near.filter(path => !parsedCode.test(path) && !inert.test(path) && (spelling.has(path) || (unparsed.test(path) && folders.some(folder => path.startsWith(folder)))));
    // One that nobody could read can name them all.
    const every = ways.map(path => `"/${path}"`).join(' '), told = (yield* rowsOf('text', texts)).map(row => row[2] || uses.missing.has(row[1]!) ? row : ['text', row[1]!, every]);
    settled = [...settled.filter(row => row[0] && row[2] !== 'unused'), ...yield* settle([...yield* rowsOf('code', [...code]), ...told, ...asWanted(free.map(([path, name]) => ({ path: path!, name: name! })))])];
  }
  const unplaced = Map.groupBy(settled.filter(row => row[0] === ''), row => row[2]!);
  /** The files through which others can reach each export that nothing takes. */
  const reachable = new Map<string, readonly string[]>(), alone = new Set<string>(), causes = new Map<string, number>();
  for (const [path, name, state, ...files] of settled.filter(row => row[0])) {
    if (state === 'alone') alone.add(path!);
    if (state === 'whole') causes.set(files[0]!, (causes.get(files[0]!) ?? 0) + 1);
    if (state !== 'unused') continue;
    reachable.set(path + '\n' + name, files);
    hints.push({ path: path!, name: name! });
  }

  /** The names that the index found in each file. */
  const names = [...new Set(named(hints))], spelling = new Map(hints.map(({ path }) => [path, new Set<string>()]));
  for (const { path, name } of hints) spelling.get(path)!.add(name);
  for (const [at, files] of (yield* text.find(names)).entries()) for (const path of files.keys()) spelling.get(path)?.add(names[at]!) ?? spelling.set(path, new Set([names[at]!]));
  // The index does not know the words of a source with a NUL byte.
  const unindexed = [...text.data.filter(source), ...text.leftOut];
  const spelled = yield* spellings(root, path ? [path] : [], names, text.pending ? undefined : [
    ...inBatches([...spelling.keys()]).map(({ paths }) => ({ paths, names: [...new Set(paths.flatMap(path => [...spelling.get(path)!]))] })),
    ...(yield* bySize(root, unindexed.filter(source))).map(batch => ({ ...batch, whole: true })),
    ...yield* bySize(root, unindexed.filter(path => !source(path)))]);
  const ways = [...new Set([...reachable.values()].flat())], modules = [...new Set(ways.map(moduleName))];
  const away = names.length ? yield* beyond(root, [...uses.submodules, ...uses.nested], names, ways, yield* left(sample.wordMs)) : undefined;
  // Nobody parses the imports of a source or a page that the index left out. A broken script still says what it quotes.
  // Python, Rust and Go do not quote what they import.
  const large = [...known.values().filter(file => file.partial && /\.(?:py|rs|go)$/.test(file.path)).map(file => file.path),
    ...text.leftOut.filter(name => parsedCode.test(name) || unparsed.test(name))].filter(name => tier(name) < 2);
  const inLarge = large.length ? yield* spellings(root, [], [...new Set(modules.map(longestWord))].filter(name => /^\w+$/.test(name)), yield* bySize(root, large)) : undefined;
  /** The file whose text can lead to this one in a way that nobody follows. */
  const hidden = (path: string) => {
    const module = moduleName(path), word = longestWord(module), holders = inLarge && (inLarge.get(word) ?? new Map([[large[0]!, 1]]));
    return away?.imported.get(module) ?? (holders?.size ? first(holders) : undefined);
  };
  const kept = new Map<string, string[]>();
  for (const { path, name } of hints) {
    const files = spelled.get(name)!;
    if (files.size > 1 || files.get(path) !== 1 || away?.spelled.has(name) || away?.failed.length) continue;
    const text = reachable.get(path + '\n' + name)?.map(hidden).find(Boolean);
    if (text) causes.set(text, (causes.get(text) ?? 0) + 1);
    else kept.set(path, [...kept.get(path) ?? [], name]);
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
  if (away?.failed.length) notes.push(listed('Nothing is reported, because Git could not search these places and the names can stand there: ', away.failed, 512));
  if (away?.absent.length) notes.push(listed('Code in these places could not be searched and can use what is reported: ', away.absent, 512));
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
    const manifest = yield* packageOf(path);
    if (manifest?.name && !manifest.private && !manifest.exports && !manifest.publishConfig?.exports) published.set(path, manifest.name);
  }
  return { rows: joined(pages, at < ranked.length || over.size > 0), over, uncounted: at < ranked.length, published, files, notes, failed: failed + partial.length, partial: partial.length,
    indexed: read.length - partial.length, languages: [...new Set(read.map(file => file.language).filter(language => language !== undefined))].sort() };
});

export const reviewLimitations = [
  'Hints are private functions, private Java methods, and exports of JavaScript, TypeScript, Python, Go and Rust modules. ' +
    'Names use ASCII letters, digits or _ and start with a letter or _ (128 characters max). Skips tests, main, init, test_*, __*__, and functions, methods or exports with a decorator, ' +
    'an attribute or a startup hook through which other code can call them.',
  'The name of each hint has one whole-word match in all Git-visible text. For an export, something that is no test also imports its file, and nothing takes or loads that file as a whole. ' +
    'Comments, strings, namesakes and self-calls can hide unused code.',
  'The value of a constant, a static block of a class or a Go var can do something when its module loads, like `export const a = register(b)`. Removing the declaration removes that too.',
  'Code outside this checkout can use an export. Dynamic entrypoints, paths that code computes and concurrent edits can be missed. Empty results do not prove that everything is used.',
];
