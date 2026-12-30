import * as Clock from 'effect/Clock';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as Option from 'effect/Option';
import * as Scope from 'effect/Scope';
import * as ScopedCache from 'effect/ScopedCache';
import { makeReads, workerReads, type ReadLimits } from './readLimits.ts';

export const retainedCheckouts = 2;

/** One file of a sample. The text is missing when the last read's stamp still holds and the engine has the file. */
export type SampleFile = { readonly path: string; readonly sha: string; readonly source?: string | Buffer | undefined };
type Sample<File extends SampleFile = SampleFile> = {
  readonly files: readonly File[]; readonly head?: string | undefined; readonly fingerprint: string;
};
type EngineInput = { readonly path: string; readonly source: string | Buffer | undefined; readonly pathRank?: number };
export type Coverage = {
  readonly filesListed: number; readonly filesIndexed: number; readonly filesPartial: number;
  readonly notRead?: readonly { readonly path: string }[];
};
export type Indexed = { readonly headCommit?: string | undefined; readonly coverage: Coverage; readonly partialPaths: readonly string[] };
type OutlinedFile = { readonly path: string; readonly digest: string; readonly language: string };
type OutlinedSymbol = { readonly path: string };
type Outline = { readonly files: readonly OutlinedFile[]; readonly symbols: readonly OutlinedSymbol[]; readonly partialPaths: readonly string[] };

/** What the last successful index or outline of a checkout left behind, along with the selector it was made for. */
export type Generation = {
  readonly checkout: { readonly root: string };
  readonly indexed: Indexed;
  readonly indexedAt: number;
  readonly generation: number;
  readonly fingerprint: string;
  readonly roster: ReadonlyMap<string, string>;
  readonly outline?: Omit<Outline, 'partialPaths'> & { readonly relations: readonly []; readonly imports: readonly []; readonly unresolved: readonly [] };
  /** The graph that the engine still holds beside an outline. */
  readonly graph?: Generation | undefined;
  readonly pending?: number;
  readonly indexedLanguages?: readonly string[];
  readonly stats?: { readonly nodes: number; readonly edges: number; readonly files: number; readonly lastUpdated: number };
};
export type Slot<Engine> = {
  readonly engine: Engine;
  readonly cancel: Effect.Effect<void>;
  readonly start: <A>(use: (engine: Engine) => A) => A;
  current?: Generation;
};

/** What this pool asks of the addon's `CodeEngine`. Each question asks its engine for more. */
export interface CodeEngine {
  index(files: readonly EngineInput[], head?: string): Promise<Indexed>;
  indexRetained(files: readonly EngineInput[], retained: readonly { readonly path: string; readonly digest: string; readonly pathRank: number }[],
    head?: string): Promise<Indexed>;
  outline(files: readonly EngineInput[], head?: string): Promise<Outline & { readonly coverage: Coverage }>;
  beginSample(): void;
  endSample(): void;
  cancel(): boolean;
  close(): void;
}

export function roster(snapshot: { readonly files: readonly { readonly path: string; readonly sha: string }[] }) {
  return new Map(snapshot.files.map(file => [file.path, file.sha]));
}

export function rankedSources<File extends { readonly path: string }>(files: Iterable<File>) {
  const sorted = [...files].sort((a, b) => a.path.localeCompare(b.path));
  let rank = 0;
  return sorted.map((file, index) => {
    if (index && sorted[index - 1]?.path.localeCompare(file.path)) rank++;
    return { ...file, pathRank: rank };
  });
}

const byPath = (a: { readonly path: string }, b: { readonly path: string }) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path));

/**
 * An outline of these files, in the order and with the counts of the engine. The
 * rows of one file depend on its path and text alone, so a file that the last
 * outline read keeps its rows.
 */
async function outlineFiles(engine: CodeEngine, { files, head }: Sample<SampleFile & { readonly size: number }>, last: Outline | undefined) {
  const digests = new Map(last?.files.map(({ path, digest }) => [path, digest]));
  const same = files.filter(({ path, sha }) => digests.get(path) === 'sha256:' + sha);
  // The engine refuses a list without any source it can parse, so it always gets one.
  const again = same.reduce<typeof same[number] | undefined>((least, file) => least && least.size <= file.size ? least : file, undefined);
  const kept = new Set(same.filter(file => file !== again).map(({ path }) => path));
  const read = await engine.outline(files.filter(({ path }) => !kept.has(path)).map(({ path, source }) => ({ path, source })), head);
  if (!last || !kept.size) return read;
  const merge = <Row extends { readonly path: string }>(before: readonly Row[], now: readonly Row[]) => [...before.filter(({ path }) => kept.has(path)), ...now].sort(byPath);
  const outlined = merge(last.files, read.files);
  const symbols = Map.groupBy([...last.symbols.filter(({ path }) => kept.has(path)), ...read.symbols], row => row.path);
  const partialPaths = merge(last.partialPaths.map(path => ({ path })), read.partialPaths.map(path => ({ path }))).map(({ path }) => path);
  return { files: outlined, symbols: outlined.flatMap(({ path }) => symbols.get(path) ?? []), partialPaths,
    coverage: { ...read.coverage, filesListed: files.length, filesIndexed: outlined.length, filesPartial: partialPaths.length } };
}

/** Node and the addon reject with Errors. Most of them have a `code`. */
export function drain<A>(work: (signal: AbortSignal) => A | PromiseLike<A>, cancel: Effect.Effect<void> = Effect.void) {
  return Effect.callback<A, NodeJS.ErrnoException>((resume, signal) => {
    const settled = Promise.resolve().then((): A | PromiseLike<A> => {
      signal.throwIfAborted();
      return work(signal);
    }).then(
      result => resume(Effect.succeed(result)),
      error => resume(Effect.fail(error)),
    );
    return Effect.ensuring(cancel, Effect.promise(() => settled));
  });
}

function openSlot<Engine extends CodeEngine>(open: (root: string) => Engine, root: string): Slot<Engine> {
  const engine = open(root);
  // One request per job. Closing right after an interruption must not repeat it.
  let cancelled = false;
  const cancel = Effect.sync(() => {
    if (cancelled) return;
    cancelled = true;
    engine.cancel();
  });
  const start = <A>(use: (engine: Engine) => A) => {
    cancelled = false;
    return use(engine);
  };
  return { engine, cancel, start };
}

type EngineOptions<Engine> = { readonly open: (root: string) => Engine; readonly capacity?: number };
export const makeCodeEngines = <Engine extends CodeEngine>({ open, capacity = retainedCheckouts }: EngineOptions<Engine>) => Effect.gen(function* () {
  const slots = yield* ScopedCache.makeWith({
    capacity,
    lookup: (root: string) => Effect.acquireRelease(Effect.sync(() => openSlot(open, root)),
      ({ engine, cancel }) => cancel.pipe(Effect.ensuring(Effect.sync(() => engine.close())))),
    timeToLive: exit => Exit.isSuccess(exit) ? Duration.infinity : Duration.zero,
  });
  const release = (root: string) => ScopedCache.invalidate(slots, root);
  const peek = (root: string) => Effect.map(ScopedCache.getOption(slots, root), Option.getOrUndefined);
  let generations = 0;
  // A graph of the files that an outline just answered from is no new generation.
  // Nor is the next graph of one question, which nobody has seen an answer from.
  const generation = (slot: Slot<Engine>, { fingerprint }: { readonly fingerprint: string }, further?: boolean) =>
    slot.current && (further || slot.current.fingerprint === fingerprint) ? slot.current.generation : ++generations;

  const retain = (root: string) => ScopedCache.get(slots, root);
  const runNative = <A>(slot: Slot<Engine>, use: (engine: Engine) => A | PromiseLike<A>) => drain(() => slot.start(use), slot.cancel);
  // An engine whose first index never published has nothing to keep.
  const releaseUnpublished = <A, E, R>(effect: Effect.Effect<A, E, R>, { root }: { readonly root: string }) => Effect.onError(effect, () => Effect.flatMap(peek(root), slot =>
    slot && !slot.current ? release(root) : Effect.void));
  // The engine keeps its last graph while an outline answers a search.
  const graphOf = ({ current }: Slot<Engine>) => current?.outline ? current.graph : current;
  const outline = Effect.fn('TraceDecay.outlineSample')(function* (
    checkout: Generation['checkout'], snapshot: Sample<SampleFile & { readonly size: number }>, selector: object | undefined,
  ) {
    const clock = yield* Clock.Clock;
    const slot = yield* retain(checkout.root);
    yield* runNative(slot, async engine => {
      const last = slot.current?.outline && { ...slot.current.outline, partialPaths: slot.current.indexed.partialPaths };
      const { files, symbols, coverage, partialPaths } = await outlineFiles(engine, snapshot, last);
      const indexedAt = clock.currentTimeMillisUnsafe(), graph = graphOf(slot);
      slot.current = { ...selector, checkout, outline: { files, symbols, relations: [], imports: [], unresolved: [] },
        graph, indexed: { headCommit: snapshot.head, coverage, partialPaths },
        indexedAt, generation: generation(slot, snapshot), fingerprint: snapshot.fingerprint, roster: roster(snapshot), pending: 0,
        indexedLanguages: [...new Set(files.map(file => file.language))].sort(),
        stats: { nodes: symbols.length, edges: 0, files: files.length, lastUpdated: indexedAt } };
    });
    return slot;
  }, releaseUnpublished);
  const index = Effect.fn('TraceDecay.indexSample')(function* (
    checkout: Generation['checkout'], snapshot: Sample, selector: object | undefined, further = false,
  ) {
    const clock = yield* Clock.Clock;
    const slot = yield* retain(checkout.root);
    const current = graphOf(slot);
    const changed: EngineInput[] = [], unchanged: { path: string; digest: string; pathRank: number }[] = [];
    const unread = new Set(current?.indexed.coverage.notRead?.map(file => file.path));
    for (const { path, source, sha, pathRank } of rankedSources(snapshot.files)) {
      if (!unread.has(path) && current?.roster.get(path) === sha) unchanged.push({ path, digest: 'sha256:' + sha, pathRank });
      else changed.push({ path, source, pathRank });
    }
    // Record the roster and selector together on native promotion. An
    // interruption waits for that settlement, so it sees both changes or neither.
    yield* runNative(slot, async engine => {
      const indexed = await (unchanged.length
        ? engine.indexRetained(changed, unchanged, snapshot.head)
        : engine.index(changed, snapshot.head));
      slot.current = { ...selector, checkout, indexed, indexedAt: clock.currentTimeMillisUnsafe(), generation: generation(slot, snapshot, further),
        fingerprint: snapshot.fingerprint, roster: roster(snapshot) };
    });
    return slot;
  }, releaseUnpublished);

  type RunNative = <A>(work: (engine: Engine) => A | PromiseLike<A>) => Effect.Effect<A, NodeJS.ErrnoException>;
  const temporary = <A, E, R>(root: string, use: (native: RunNative) => Effect.Effect<A, E, R>) => Effect.flatMap(peek(root), retained => {
    // An outline owns no sealed graph for beginSample to suspend.
    const graph = retained && graphOf(retained);
    const slot = graph ? retained : undefined;
    return Effect.acquireUseRelease(
      Effect.sync(() => {
        if (!slot) return openSlot(open, root);
        slot.engine.beginSample();
        return slot;
      }),
      sample => use(work => runNative(sample, work)),
      // Native work has settled even after an interruption, so the retained generation can return.
      ({ engine }) => !slot ? Effect.sync(() => engine.close()) : Effect.flatMap(peek(root), current =>
        current === slot ? Effect.sync(() => engine.endSample()) : Effect.void),
    );
  });

  return {
    runNative, index, outline, temporary, peek, release,
    releaseWhere: (predicate: (slot: Slot<Engine>) => boolean) => Effect.flatMap(ScopedCache.entries(slots), entries =>
      Effect.forEach(entries.filter(([, slot]) => predicate(slot)), ([root]) => release(root), { discard: true })),
  };
});

export function ownCodeEngines<Engine extends CodeEngine>({ limits = workerReads, ...options }: EngineOptions<Engine> & { readonly limits?: ReadLimits | undefined }) {
  const reads = makeReads(limits);
  const scope = Effect.runSync(Scope.make());
  const engines = Effect.runSync(Scope.provide(makeCodeEngines(options), scope));
  const stop = new AbortController();
  const { signal } = stop;
  let closing: Promise<void> | undefined;
  const read = <A, E, B>(request: Effect.Effect<A, E>, absent: () => B): Effect.Effect<A | B, E | DOMException> => Effect.suspend(() => {
    if (signal.aborted) return Effect.fail(signal.reason);
    const admitted = reads.exclusive(request).pipe(Effect.catchTag('ReaderBusy', () => Effect.sync(absent)));
    return Effect.acquireUseRelease(Effect.forkIn(admitted, scope), Fiber.join, Fiber.interrupt);
  });
  const within = <A, E>(effect: Effect.Effect<A, E>) => reads.within('read', effect);
  const run = async <A, E>(effect: Effect.Effect<A, E>) => {
    signal.throwIfAborted();
    try {
      return await Effect.runPromise(within(effect));
    } catch (error) {
      signal.throwIfAborted();
      throw error;
    }
  };
  return {
    engines, read, within, run, signal,
    start: <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromiseExit(Effect.forkIn(effect, scope).pipe(Effect.flatMap(Fiber.join)))
      .then(exit => Exit.isSuccess(exit) ? exit.value : null),
    close() {
      stop.abort();
      return closing ??= Effect.runPromise(Scope.close(scope, Exit.void));
    },
  };
}
