import type * as Effect from 'effect/Effect';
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

/** The files a resolver reads to place `path`: its package, compiler settings, crate or module. */
export function manifestsFor(path: string, listed: ReadonlySet<string>): string[];

/** The files that can use one of `wanted`, and the ones that lead to it. */
export function usesOf(wanted: readonly Declaration[], context: Context & {
  readonly words: FoundWords;
  /** Refuses files that the caller will not read. */
  readonly keep: (path: string) => boolean;
  /** What the engine said about each file. Later searches add to it. */
  readonly leads?: Map<string, string>;
}): Effect.Effect<Found, SourceFailure | NodeJS.ErrnoException>;

/** Files that load the module of a declaration as a whole and never name it. */
export function loadersOf(row: Declaration, words: FoundWords, context: Context & {
  readonly tier: (path: string) => number;
}): Effect.Effect<string[], SourceFailure | NodeJS.ErrnoException>;
