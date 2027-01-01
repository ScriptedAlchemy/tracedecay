// The addon's word index tells which files of a checkout hold a name. It reads
// a file once, and again only after it changed, so a question about names never
// scans the checkout. It cannot tell a declaration from a use: its answers only
// choose the files that the engine then parses.
import { lstatSync } from 'node:fs';
import { lstat, stat } from 'node:fs/promises';
import { join, posix } from 'node:path';
import * as Cause from 'effect/Cause';
import * as Clock from 'effect/Clock';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import { drain, retainedCheckouts } from './codeEngines.ts';
import { git, gitCommand, gitLines } from './git.ts';
import { stampHolds } from './heldStamps.ts';
import { queryFailure } from './queryFailure.ts';
import { hostSourceBatches, localStamps, sourceHost } from './sourceReader.ts';
import type { SourceHost } from './hostFiles.ts';
import { readerIdleTime } from './standaloneQuerySession.ts';
import { searchFits } from './walkTime.ts';

/** The unsaved text of open files. Null hides a file that the read policy refuses. */
type OpenTexts = ReadonlyMap<string, { readonly text: string } | null>;

/** The words of one list of files. Each number that says which file is a place in that list. */
export interface AddonWords {
  readonly pending: number;
  /** Files read for this view, those of them read from Git's objects, and the memory of the whole index. */
  readonly changed: number;
  readonly fromGit: number;
  readonly bytes: number;
  leftOut(): Uint32Array;
  data(): ArrayLike<number>;
  links(): ArrayLike<number>;
  sizes(): ArrayLike<number>;
  rank(parts: readonly string[]): {
    readonly files: ArrayLike<number>; readonly scores: ArrayLike<number>; readonly declared: ArrayLike<number>; readonly every: ArrayLike<number>;
  };
  holdingParts(parts: readonly string[]): ArrayLike<number>;
  holders(names: readonly string[]): readonly { readonly files: Uint32Array; readonly evidence: Uint8Array }[];
  mentions(names: readonly string[]): readonly { readonly files: Uint32Array; readonly evidence: Uint8Array }[];
}
interface AddonIndex {
  refresh(
    root: string, paths: readonly string[], ticket: number, buffers?: readonly { readonly path: string; readonly text: string }[],
    budgetMs?: number, git?: Effect.Success<ReturnType<typeof gitIndex>>, files?: readonly WordSource[],
  ): Promise<AddonWords>;
  cancel(ticket: number): void;
  clear(): void;
}
/** The part of the addon that knows words. */
export type WordAddon = { readonly WordIndex: new () => AddonIndex };
/** A file whose words T3 sent, or that the index still has. `stamp` is the local one from just before T3 read it. */
type WordSource = {
  readonly path: string; readonly size: number; readonly missing: boolean; readonly bytes?: Buffer; readonly version?: string;
  readonly stamp?: string | null | undefined;
};

let shared: AddonIndex | undefined, idle: NodeJS.Timeout | undefined, tickets = 0;
/** How many files of each checkout the index has read. */
const known = new Map<string, number>();
// Windows scans each file that a program opens. From this many new files on, asking Git costs less.
const manyFiles = process.platform === 'win32' ? 1024 : Infinity;

/** One index serves every reader and checkout of this process. It gives its memory back when nobody asks. */
export function wordIndex({ WordIndex }: WordAddon) {
  clearTimeout(idle);
  idle = setTimeout(() => {
    shared?.clear();
    held.clear();
    answers.clear();
    known.clear();
  }, Duration.toMillis(readerIdleTime)).unref();
  return shared ??= new WordIndex();
}

export const nameParts = (text: string) => text.split(/[^\w$\u0080-\uffff]+/).filter(Boolean);
/** The identifiers in a text, or its parts between other characters. */
export const wordParts = (text: string) => nameParts(text.toLowerCase());

/**
 * What the addon needs to read unchanged files from Git's objects, or undefined.
 * The index file's time comes first, so entries can only be newer than it says.
 */
export const gitIndex = Effect.fn('TraceDecay.gitIndex')(function* (root: string, paths: readonly string[]) {
  const [path] = gitLines(yield* git(root, ['rev-parse', '--path-format=absolute', '--git-path', 'index'], { requireUtf8: true }));
  const { mtimeMs } = yield* Effect.tryPromise(() => stat(path!)); // Git names the file or fails.
  // An edited .gitattributes says nothing about files that were written before.
  const attributes = (from: readonly string[]) => git(root, ['check-attr', ...from, '--stdin', '-z', 'filter', 'ident', 'working-tree-encoding'],
    { patterns: [[...paths, ''].join('\0')], personal: true });
  const [entries, replaced, ...rules] = yield* Effect.all([
    git(root, ['ls-files', '--stage', '--debug', '-z']),
    git(root, ['for-each-ref', '--count=1', 'refs/replace/']),
    attributes([]), attributes(['--cached'])], { concurrency: 4 });
  if (replaced) return;
  const converted = new Set<string>();
  for (const rule of rules) {
    const fields = rule.split('\0');
    // Three fields for each rule: the file, the attribute and its value.
    for (let i = 0; i + 2 < fields.length; i += 3) if (!['unspecified', 'unset'].includes(fields[i + 2]!)) converted.add(fields[i]!);
  }
  const { program, args, env } = gitCommand();
  // Git before 2.44 does not know GIT_NO_LAZY_FETCH. No transport has this name, so it cannot fetch either.
  return { program, args: [...args, 'cat-file', '--batch'], env: { ...env, GIT_ALLOW_PROTOCOL: 'none' }, entries,
    // A kernel can stamp two changes up to 10 ms apart with the same time.
    before: Math.floor(mtimeMs) - 100, converted: [...converted] };
}, Effect.orElseSucceed(() => undefined));

/** Fails for an index that lacks files. The next question reads the rest, unless T3's limits never let one finish. */
export const wholeIndex = <Words extends { readonly pending: number; readonly stuck: boolean }>(words: Words) => !words.pending ? Effect.succeed(words) :
  Effect.fail(words.stuck ? queryFailure('limit') : new Cause.TimeoutError('The word index is not complete'));

/** Brings the index up to date with these files and answers about them. */
export const openWords = Effect.fn('TraceDecay.openWords')(function* (
  api: WordAddon, root: string, names: Iterable<string>, documents: OpenTexts | undefined, budget: number | undefined, many = manyFiles,
) {
  const index = wordIndex(api), requested = [...names], ticket = tickets = (tickets + 1) % 2 ** 32;
  const buffers: { path: string; text: string }[] = [], sources: string[] = [];
  for (const path of requested) {
    const document = documents?.get(path);
    if (document) {
      // The editor replaces the addon's row. T3 must send the text again when it closes.
      held.get(root)?.versions.delete(path);
      buffers.push({ path, text: document.text });
    } else sources.push(path);
  }
  const started = yield* Clock.currentTimeMillis;
  const hosted = yield* readWordSources(root, sources, budget && started + budget);
  const supplied = hosted && new Set(hosted.files.map(file => file.path));
  // The view numbers its files by their place in this list, so every number it gives has a path here.
  const paths = supplied ? requested.filter(path => supplied.has(path) || documents?.get(path)) : requested;
  let fromGit: Effect.Success<ReturnType<typeof gitIndex>>, left = budget;
  if (!hosted && budget !== 0 && paths.length - (known.get(root) ?? 0) >= many) {
    fromGit = yield* gitIndex(root, paths).pipe(Effect.timeoutOrElse({
      duration: Math.min(2000, budget ?? 2000), orElse: () => Effect.succeed(undefined),
    }));
    if (budget !== undefined) left = Math.max(0, Math.round(budget - ((yield* Clock.currentTimeMillis) - started)));
  }
  // The budget is for reading. What T3 already sent is always indexed, or the next question would ask for it again.
  const view = yield* drain(() => index.refresh(root, paths, ticket, buffers, hosted ? undefined : left, fromGit, hosted?.files),
    Effect.sync(() => index.cancel(ticket)));
  hosted?.keep();
  if (!hosted) known.set(root, Math.max(known.get(root) ?? 0, paths.length - view.pending));
  const leftOut = Array.from(view.leftOut(), at => paths[at]!);
  // T3 refuses the folder of a submodule like a file that it withholds.
  const folders = new Set(hosted ? yield* Effect.filter(leftOut, path =>
    Effect.promise(() => lstat(join(root, path)).then(entry => entry.isDirectory(), () => false)), { concurrency: 16 }) : []);
  /** One answer for each name. */
  const byPath = (rows: ReturnType<AddonWords['holders']>) => rows.map(({ files, evidence }) => new Map(Array.from(files, (at, i) => [paths[at]!, evidence[i]!])));
  const holders = (names: readonly string[]) => byPath(view.holders(names.map(name => name.startsWith(packageText) ? longestWord(posix.basename(name)) : name)));
  return {
    /** How many files there was no time for. */
    pending: view.pending + (hosted?.pending ?? 0),
    /** Whether asking again cannot complete the index either. */
    stuck: hosted?.stuck ?? false,
    /** Files that are too large, cannot be read or found no room in the index. */
    leftOut: leftOut.filter(path => !folders.has(path)),
    /** Files with NUL bytes, whose words are not known. */
    data: Array.from(view.data(), at => paths[at]!),
    /** Links, and the folders of submodules. */
    links: [...Array.from(view.links(), at => paths[at]!), ...folders],
    /** The size of each file in bytes. */
    sizes: () => new Map(Array.from(view.sizes(), (size, at) => [paths[at]!, size])),
    /** For each file, the best score of an identifier and of a name that seems declared there, on the scale of `nameScorer`, and whether it holds every part. */
    rank(parts: readonly string[]) {
      const { files, scores, declared, every } = view.rank(parts);
      return new Map(Array.from(files, (at, i) => [paths[at]!, { score: scores[i]!, declared: declared[i]!, every: every[i] === 1 }]));
    },
    /** The files that hold each part in some identifier. */
    every: (parts: readonly string[]) => new Set(Array.from(view.holdingParts(parts), at => paths[at]!)),
    /** For each name, the files that hold it, with 4 where a keyword declares it, 2 for a member or a variable and 1 in the title of a test. */
    holders,
    /** The same for the files of a question about uses, where T3 can answer instead. */
    find: (names: readonly string[]) => Effect.succeed(holders(names)),
    /** For each name of ASCII letters, digits and `_`, the files where Git finds a word. The index takes a letter beyond ASCII for part of one and Git does not. */
    mentions: (names: readonly string[]) => byPath(view.mentions(names)),
    /** Whether the answer for these names takes no search. */
    known: () => true,
    /** Files whose first lines say that they are generated. */
    generated: () => new Set(holders(['generated header'])[0]!.keys()),
    /** How many Rust files seem to declare a function or type of this name. */
    rustDeclarations: (name: string) => Effect.succeed(
      [...holders([name])[0]!].filter(([path, evidence]) => evidence & 4 && path.endsWith('.rs')).length),
  };
});
/** What the index knows about a list of files. */
export type Words = Effect.Success<ReturnType<typeof openWords>>;

/** Files with `export * from`, and files that can pass on a whole module of this name. The addon's index has both as words. */
export const starExport = 'export *';
const wholeModule = 'whole module ';
/** Files that can import from the package of this name. T3 looks for the start of a quoted path, and the index for the longest word. */
const packageText = 'package/';
const special = (name: string) => name === starExport || name.startsWith(wholeModule) || name.startsWith(packageText);
/**
 * What T3 looks for in one line in place of a word of the index. T3 ends a term where a word ends, so one term covers
 * a module's name before a quote, an extension or `/index`. It also finds longer paths, which their text rules out.
 */
const termsOf = (name: string) => name.startsWith(wholeModule) ? [['* as', 'from', name.slice(wholeModule.length)]] :
  name.startsWith(packageText) ? ['"', "'"].map(quote => [quote + name.slice(packageText.length)]) : [[name]];
const searchable = (text: string) => text.length <= 256 && /[^\t ]/.test(text) && !/[\0\r\n]/.test(text);
export const longestWord = (text: string) => text.split(/[^\w$]+/).reduce((a, b) => b.length > a.length ? b : a);
const mostTerms = 32;

/**
 * What T3 said about the tracked files of each checkout, and the stamp that each had before T3 searched for the first
 * of these names. T3 needs seconds to search a large checkout. For a file that still has its stamp, what it said still holds.
 */
const answers = new Map<string, {
  readonly stamps: ReadonlyMap<string, string | null>; readonly since: number; readonly unsearched: Set<string>; readonly found: ReadonlyMap<string, Set<string>>;
}>();
/** A host that can search. */
type SearchHost = Extract<SourceHost, { readonly searched: object }>;
// So many changes can be another branch, and one search costs less than reading them.
const mostChanged = 256;
/** A deleted file that is still deleted did not change. A checkout can lack thousands of its tracked files. */
const gone = (path: string) => {
  try { return !lstatSync(path, { throwIfNoEntry: false }); } catch { return false; }
};
const recall = Effect.fnUntraced(function* ({ root, searched }: SearchHost) {
  const now = yield* Clock.currentTimeMillis;
  // Without these names nothing is kept, and T3 searches again next time.
  const paths = (yield* git(root, ['ls-files', '-z']).pipe(Effect.orElseSucceed(() => ''))).split('\0').filter(Boolean);
  const last = answers.get(root), stamps = (yield* localStamps(root, paths)).map((stamp, at) => stamp ?? (gone(join(root, paths[at]!)) ? 'gone' : null)); // One stamp for each path.
  // A folder that T3 stops excluding shows up in a new search only.
  if (last && paths.length && now - last.since < Duration.toMillis(readerIdleTime)) {
    const changed = paths.filter((path, at) => !last.unsearched.has(path) && !stampHolds(last.stamps.get(path), stamps[at]));
    if (changed.length <= mostChanged) {
      for (const path of changed) last.unsearched.add(path);
      // Whoever reads this question's answers already holds these two.
      for (const path of last.unsearched) searched.unsearched.add(path);
      for (const [name, found] of last.found) searched.found.set(name, found);
      Object.assign(searched, { stamps: last.stamps, since: last.since });
      return;
    }
  }
  answers.delete(root);
  // A file without a stamp counts as changed in the next question.
  Object.assign(searched, { stamps: new Map(paths.map((path, at) => [path, stamps[at] ?? null])), since: now });
});

/**
 * Asks T3 for the names that nobody has asked for. False when T3 cannot answer for all of its files.
 * T3 finishes each search that it starts, and the reply has to wait for that. So none starts that would end too late.
 */
const askHost = Effect.fnUntraced(function* (host: SearchHost, names: readonly string[], budget: number | undefined, ahead?: readonly string[]) {
  const { root, search, searched } = host, asked = yield* Clock.currentTimeMillis;
  if (!searched.stamps && !searched.failed) yield* recall(host);
  const found = new Map(names.filter(name => !searched.found.has(name)).map(name => [name, new Set<string>()]));
  const terms = [...found].flatMap(([name, paths]) => termsOf(name).map(term => ({ term, paths })));
  // If one walk reached several hops, fill spare slots with the next
  // names. No extra scan or invalid search term may come from a hint.
  if (ahead && terms.length && terms.length < mostTerms) {
    for (const name of ahead) {
      if (searched.found.has(name) || found.has(name) || special(name) || !searchable(name)) continue;
      const paths = new Set<string>();
      found.set(name, paths);
      terms.push({ term: [name], paths });
      if (terms.length === mostTerms) break;
    }
  }
  if (!terms.every(({ term }) => term.every(searchable))) searched.failed = true;
  const ask = Effect.gen(function* () {
    for (let at = 0; !searched.failed && at < terms.length; at += mostTerms) {
      const batch = terms.slice(at, at + mostTerms), began = yield* Clock.currentTimeMillis;
      if (!searchFits(began, asked, searched.took ?? 0, budget)) return yield* Effect.fail(new Cause.TimeoutError('No time for another search'));
      const reply = yield* search(batch.map(({ term }) => term));
      searched.took = (yield* Clock.currentTimeMillis) - began;
      if (!reply) searched.failed = true;
      reply?.unsearched.forEach(path => searched.unsearched.add(path));
      reply?.found.forEach((held, i) => held.forEach(path => batch[i]!.paths.add(path))); // One set for each term.
    }
    if (searched.failed) return;
    for (const [name, paths] of found) searched.found.set(name, paths);
    const { stamps, since, unsearched } = searched;
    answers.delete(root);
    answers.set(root, { stamps: stamps!, since: since!, unsearched, found: searched.found }); // `recall` has set both.
    if (answers.size > retainedCheckouts) answers.delete(answers.keys().next().value!); // The oldest of several.
  });
  if (budget === undefined) yield* ask;
  else if (Option.isNone(yield* Effect.timeoutOption(ask, budget))) searched.failed = true;
  return !searched.failed;
});

/**
 * Of these files, those whose words can matter to a question about whole names: the ones T3 names for every part of
 * one of them, and the ones that it did not search. All of them without that search.
 */
export const canHold = Effect.fn('TraceDecay.canHold')(function* (
  root: string, names: readonly string[], paths: ReadonlySet<string>, documents: OpenTexts | undefined, budget: number | undefined,
  tracked: ReadonlySet<string>,
) {
  const host = yield* sourceHost(root);
  if (!host?.search) return paths;
  const parts = names.map(nameParts).filter(parts => parts.length);
  if (!(yield* askHost(host, [...new Set(parts.flat())], budget))) return paths;
  const { found, unsearched } = host.searched;
  return new Set([...paths].filter(path => !tracked.has(path) || unsearched.has(path) || documents?.has(path) ||
    parts.some(parts => parts.every(part => found.get(part)!.has(path))))); // T3 was just asked for every part.
});

/** Asks for these names while the checkout is still being listed. */
export const searchAhead = Effect.fn('TraceDecay.searchAhead')(function* (root: string, names: readonly string[], budget: number | undefined) {
  const host = yield* sourceHost(root);
  if (host?.search && names.length) yield* askHost(host, names, budget);
});
/** What every question about the uses of this declaration looks for. */
export const walkNames = ({ name, path }: { readonly name?: string | undefined; readonly path: string }) => {
  const module = posix.basename(path.replace(/\.[^./]+$/, '').replace(/\/(?:index|__init__|mod)$/, ''));
  return [starExport, name, wholeModule + module, longestWord(module)].filter((word): word is string => !!word);
};

/**
 * The words of these files for a question about uses. T3 can search the `tracked` files as Git stored them, and
 * then the index only reads the others: edited, untracked, linked and unsaved ones. Without that search it reads all.
 * A file that is found can hold the name, and only its text shows whether it does. `unread` are files whose text T3 refused.
 */
export const findWords = Effect.fn('TraceDecay.findWords')(function* (
  api: WordAddon, root: string, names: Iterable<string>, documents: OpenTexts | undefined, budget: number | undefined,
  { tracked, unread, deferSearch }: { readonly tracked: ReadonlySet<string>; readonly unread: ReadonlySet<string>; readonly deferSearch?: boolean },
) {
  const host = yield* sourceHost(root), started = yield* Clock.currentTimeMillis;
  const left = Effect.map(Clock.currentTimeMillis, now => budget === undefined ? undefined : Math.max(0, budget - (now - started)));
  const open = (paths: Iterable<string>) => Effect.flatMap(left, left => openWords(api, root, paths, documents, left));
  if (!host?.search) return yield* open(names);
  const { found, unsearched } = host.searched, requested = new Set(names);
  // The first `look` below sets all three before anyone reads them.
  let view!: Words, local!: ReadonlySet<string>, known: number | undefined;
  const look = Effect.fnUntraced(function* (names: readonly string[], ahead?: readonly string[]) {
    const searched = yield* askHost(host, names, yield* left, ahead), now = searched ? unsearched.size : Infinity;
    if (known === now) return view;
    local = new Set(searched ? [...requested].filter(path => !tracked.has(path) || unsearched.has(path) || documents?.has(path)) : requested);
    view = yield* open([...local]);
    known = now;
    return view;
  });
  // Another search can name more files to read, and there can be no time for them.
  const complete = (names: readonly string[], ahead?: readonly string[]) => Effect.flatMap(look(names, ahead), wholeIndex);
  // A walk asks for star exports with its first batch. Its first lookup
  // refreshes the local view if T3 names additional unsearched files.
  yield* look(found.size || deferSearch ? [] : [starExport]);
  // T3 has answered for a name before anyone asks for its files.
  const byHost = (name: string) => known === Infinity ? [] : [...found.get(name)!].filter(path => requested.has(path) && !local.has(path));
  return {
    get pending() { return view.pending; },
    get stuck() { return view.stuck; },
    /** Whether T3 searched. It says nothing about files that are not plain text. */
    get searched() { return known !== Infinity; },
    get leftOut() { return [...new Set([...view.leftOut, ...[...unread].filter(path => requested.has(path))])]; },
    get data() { return view.data; },
    get links() { return view.links; },
    known: (names: readonly string[]) => known === Infinity || names.every(name => found.has(name)),
    find: (names: readonly string[], ahead?: readonly string[]) => Effect.map(complete(names, ahead), view => names.map((name): ReadonlyMap<string, number> | ReadonlySet<string> => {
      if (known === Infinity) return view.holders([name])[0]!;
      // The index takes letters beyond ASCII for part of a word and T3 does not, so take every word with the name in it.
      const parts = name.toLowerCase().split(/[^\w\u0080-\uffff]+/).filter(Boolean);
      const own = special(name) ? view.holders([name])[0]!.keys() : parts.length ? view.every(parts) : local;
      return new Set([...own, ...byHost(name)]);
    })),
    rustDeclarations: (name: string) => complete(['fn ' + name]).pipe(
      Effect.flatMap(view => view.rustDeclarations(name)),
      Effect.map(count => count + byHost('fn ' + name).filter(path => path.endsWith('.rs')).length),
      // Without a count, no call is taken for one of this method.
      Effect.orElseSucceed(() => Infinity)),
  };
});

/**
 * For each hosted checkout, the files whose words the index has: the version T3 gave, the local stamp from just before
 * T3 read the file, and the last refresh that listed it. A file that still has its stamp needs no read, so each
 * question goes on where the last one stopped.
 */
const held = new Map<string, { readonly versions: Map<string, HeldSource>; turn: number; idle: number }>();
type HeldSource = WordSource & { readonly version: string; readonly host: SourceHost; readonly turn: number };
// The addon keeps 16 checkouts, and forgets a file that 32 refreshes in a row did not list.
const heldCheckouts = 8, heldTurns = 31;
// T3 limits the reads and bytes of one question. The files of the answer still have to be read and checked.
const reserve = { reads: 64, bytes: 8 * 1024 * 1024 }, batchFiles = 32;
export const readWordSources = Effect.fnUntraced(function* (root: string, paths: readonly string[], until: number | undefined, retain = true) {
  const host = yield* sourceHost(root);
  if (!host) return undefined;
  const entry = retain && held.get(root) || { versions: new Map<string, HeldSource>(), turn: 0, idle: 0 }, { versions } = entry, turn = entry.turn++;
  const files: WordSource[] = [], wanted: string[] = [], read = new Map<string, string | null | undefined>();
  // T3 sends no text for a version that it is told, so what the addon forgot must be forgotten here too.
  for (const [path, file] of versions) if (turn - file.turn >= heldTurns) versions.delete(path);
  const known = paths.filter(path => versions.has(path)), stamps = yield* localStamps(root, known);
  const same = new Set(known.filter((path, at) => versions.get(path).host === host || stampHolds(versions.get(path).stamp, stamps[at])));
  for (const path of paths) same.has(path) ? files.push(versions.get(path)) : wanted.push(path);
  const left = () => host.left?.() ?? { reads: Infinity, bytes: Infinity };
  for (let at = 0; at < wanted.length && left().reads > reserve.reads && left().bytes > reserve.bytes; at += batchFiles) {
    if (until !== undefined && (yield* Clock.currentTimeMillis) >= until) break;
    const batch = wanted.slice(at, at + batchFiles), before = yield* localStamps(root, batch);
    batch.forEach((path, i) => read.set(path, before[i]));
    yield* hostSourceBatches(host, batch.map(path => ({ path, stamp: versions.get(path)?.version })), (path, row) => Effect.sync(() => {
      // T3 had no bytes left for this file. It stays pending.
      if (row.state === 'oversized' && row.reason === 'budget') return;
      const last = versions.get(path);
      files.push(row.state === 'unchanged' && last?.size === row.size ? { ...last, stamp: read.get(path) } :
        row.state === 'read' ? { path, size: row.size, bytes: Buffer.from(row.bytes), version: row.version, missing: false, stamp: read.get(path) } :
        { path, size: Math.min('size' in row ? row.size : 0, 0xffffffff), missing: row.state === 'missing' });
    }));
  }
  /** Call this once the index has the words of `files`. */
  const keep = () => {
    for (const { path, size, version, stamp } of files) {
      if (version) versions.set(path, { path, size, version, missing: false, stamp, host, turn });
      else versions.delete(path);
    }
    held.delete(root);
    held.set(root, entry);
    if (held.size > heldCheckouts) held.delete(held.keys().next().value!); // The oldest of several.
  };
  // On a file system without lasting stamps nothing is kept. A file that was just written has none for two seconds,
  // so only the third question in a row that ends like this gives up.
  const pending = paths.length - files.length;
  entry.idle = pending && read.size && !files.some(file => read.get(file.path)) ? entry.idle + 1 : 0;
  return { files, pending, stuck: entry.idle > 2, keep };
});
