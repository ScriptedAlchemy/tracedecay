// The word index knows every file of the checkout that holds a name, and the
// engine knows what a file leads to. Together they choose the files that can use
// a declaration. The engine still resolves every use before it becomes an edge.
import { posix } from 'node:path';
import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import type { SourceFailure } from './sourceReader.ts';
import type { Declaration, FoundWords } from './workerSources.ts';

/** What a search of the engine has been told so far, one row for each fact. */
type Facts = readonly (readonly string[])[];
/** What the engine has to know before a search can go on. */
type Asked = {
  readonly paths: readonly string[]; readonly words: readonly string[];
  readonly ahead: readonly string[]; readonly files: readonly string[];
};
type Found = { readonly files: string[]; readonly direct: string[]; readonly support: string[] };

/** What these searches ask of the addon's `CodeEngine`. */
export interface UsesEngine {
  /** Either what was found, or what is `asked`. */
  users(facts: Facts): Promise<Found & { readonly asked?: Asked }>;
  loaders(facts: Facts, searched: boolean): Promise<Found & { readonly asked?: Asked }>;
  /** The exports that are settled, each as its path, its name, its state and the files that spell it and cannot reach it. */
  unusedExports(facts: Facts): Promise<{ readonly asked?: Asked; readonly settled: string[][] }>;
  /** The leads of each file as one text, in the order of the files. */
  leads(files: readonly (readonly [path: string, text: string])[], name?: string): Promise<string[]>;
}
/** Runs one call of an engine. */
export type RunNative<Engine> = <A>(work: (engine: Engine) => A | PromiseLike<A>) => Effect.Effect<A, NodeJS.ErrnoException>;

type Context = {
  readonly listed: ReadonlySet<string>;
  /** A file's text, or nothing for one that cannot be read. */
  readonly read: (path: string) => Effect.Effect<string | undefined, SourceFailure>;
  readonly prepare: (paths: readonly string[]) => Effect.Effect<void, SourceFailure>;
  readonly native: RunNative<UsesEngine>;
};

type Inquiry = Context & {
  readonly words: FoundWords;
  readonly keep: (path: string) => boolean;
  readonly leads?: Map<string, string> | undefined;
  readonly name?: string;
};

const scriptFamily = /\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/i;

/** Every folder from the file's own up to the root, nearest first. */
function* foldersAbove(path: string) {
  for (let dir = posix.dirname(path); ; dir = posix.dirname(dir)) {
    yield dir === '.' ? '' : dir + '/';
    if (dir === '.' || dir === '/') return;
  }
}
const nearest = (path: string, name: string, listed: ReadonlySet<string>) => foldersAbove(path).map(dir => dir + name).find(file => listed.has(file));

/** The files a resolver reads to place `path`: its package, compiler settings, crate or module. */
export function manifestsFor(path: string, listed: ReadonlySet<string>): string[] {
  if (path.endsWith('.go')) {
    const manifest = nearest(path, 'go.mod', listed);
    return manifest ? [manifest] : [];
  }
  if (path.endsWith('.rs')) {
    const manifest = nearest(path, 'Cargo.toml', listed);
    if (!manifest) return [];
    const crate = manifest.slice(0, -'Cargo.toml'.length);
    return [manifest, crate + 'src/lib.rs', crate + 'src/main.rs'].filter(file => listed.has(file));
  }
  if (!scriptFamily.test(path)) return [];
  return [...foldersAbove(path)].flatMap(dir => ['package.json', 'tsconfig.json', 'tsconfig.base.json', 'jsconfig.json']
    .map(name => dir + name)).filter(file => listed.has(file));
}

const declared = ({ path, name, kind = '', visibility = '', qualifiedName = '' }: Declaration) => ['wanted', path, name, kind, visibility, qualifiedName];

/**
 * Adds everything that a search of the engine asked for: which paths the checkout lists, which files hold a word
 * and what a file leads to. `read` returns a file's text, `keep` refuses files the caller will not read, and `leads`
 * holds what the engine said about each file.
 */
const tell = Effect.fn('TraceDecay.tell')(function* (
  facts: string[][], asked: Asked, { listed, words, read, prepare, keep, native, leads = new Map<string, string>(), name }: Inquiry,
) {
  for (const path of asked.paths) facts.push(listed.has(path) ? ['path', path, 'listed'] : ['path', path]);
  if (asked.words.length) {
    // Later lookups of the words ahead ask T3 nothing. Each of its searches takes seconds on a large checkout.
    const wanted = words.known(asked.words) ? asked.words : [...new Set([...asked.words, ...asked.ahead])];
    // The word index returns one entry for each requested word, in order.
    for (const [i, files] of (yield* words.find(wanted)).entries()) facts.push(['word', wanted[i]!, ...files.keys().filter(keep)]);
  }
  if (!asked.files.length) return;
  const fresh = asked.files.filter(path => !leads.has(path));
  yield* prepare(fresh);
  const texts: [path: string, text: string][] = [];
  for (const path of fresh) texts.push([path, (yield* read(path)) ?? '']);
  // The engine returns one leads entry per input file, in order.
  for (const [i, text] of (yield* native(engine => engine.leads(texts, name))).entries()) leads.set(fresh[i]!, text);
  for (const path of asked.files) facts.push(['leads', path, leads.get(path)!]);
});

/** Repeats a search until it has all that it asked for. */
const inquire = Effect.fn('TraceDecay.inquire')(function* (
  facts: string[][], search: (facts: Facts) => (engine: UsesEngine) => Promise<Found & { readonly asked?: Asked }>, inquiry: Inquiry,
) {
  const context = { ...inquiry, leads: inquiry.leads ?? new Map<string, string>() };
  for (;;) {
    const { asked, ...found } = yield* context.native(search(facts));
    if (!asked) return found;
    yield* tell(facts, asked, context);
  }
});

/**
 * Which of these exports nothing can use. One search takes all of them, and what is settled leaves it. `look` reads
 * the leads that a review needs, and `until` ends a search that has no more time, with the exports that are `open`.
 */
export const unusedExports = Effect.fn('TraceDecay.unusedExports')(function* (
  wanted: readonly Declaration[], { look, ...context }: Inquiry & { readonly leads: Map<string, string>;
    readonly look: (paths: readonly string[]) => Effect.Effect<void, SourceFailure> }, until?: number,
) {
  const facts: string[][] = [], settled: string[][] = [];
  let open = wanted;
  while (open.length) {
    const found = yield* context.native(engine => engine.unusedExports([...open.map(row => declared({ ...row, visibility: 'public' })), ...facts]));
    settled.push(...found.settled);
    const done = new Set(found.settled.map(([path, name]) => path + '\n' + name));
    open = open.filter(row => !done.has(row.path + '\n' + row.name));
    if (!found.asked || (until !== undefined && (yield* Clock.currentTimeMillis) >= until)) break;
    yield* look(found.asked.files);
    yield* tell(facts, found.asked, context);
  }
  return { settled, open };
});

/** The files that can use one of `wanted`, and the ones that lead to it. */
export const usesOf = Effect.fn('TraceDecay.usesOf')(function* (wanted: readonly Declaration[], context: Inquiry) {
  return yield* inquire(wanted.map(declared), facts => engine => engine.users(facts), context);
});

/** Files that load the module of a declaration as a whole and never name it. */
export const loadersOf = Effect.fn('TraceDecay.loadersOf')(function* (
  row: Declaration, words: FoundWords, { tier, native, ...context }: Context & { readonly tier: (path: string) => number },
) {
  const { files } = yield* inquire([declared(row)], facts => engine => engine.loaders(facts, 'searched' in words && words.searched === true),
    { ...context, native, words, keep: path => tier(path) < 2, leads: undefined, name: row.name });
  return files;
});
