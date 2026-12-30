import type * as Effect from 'effect/Effect';
import type { SourceFailure } from './sourceReader.ts';
import type { Declaration, FoundWords } from './workerSources.ts';

/** The files a resolver reads to place `path`: its package, compiler settings, crate or module. */
export function manifestsFor(path: string, listed: ReadonlySet<string>): string[];

/** The files that can use one of `wanted`, and the ones that lead to it. */
export function usesOf(wanted: readonly Declaration[], context: {
  readonly listed: ReadonlySet<string>;
  readonly words: FoundWords;
  /** A file's text, or nothing for one that cannot be read. */
  readonly read: (path: string) => Effect.Effect<string | undefined, SourceFailure>;
  readonly prepare?: (paths: readonly string[]) => Effect.Effect<void, SourceFailure>;
  /** Refuses files that the caller will not read. */
  readonly keep: (path: string) => boolean;
}): Effect.Effect<{ readonly files: string[]; readonly direct: ReadonlySet<string>; readonly support: string[] }, SourceFailure>;
