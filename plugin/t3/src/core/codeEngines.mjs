import * as Clock from 'effect/Clock';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as Option from 'effect/Option';
import * as Scope from 'effect/Scope';
import * as ScopedCache from 'effect/ScopedCache';
import { makeReads, workerReads } from './readLimits.ts';

export const retainedCheckouts = 2;

export function roster(snapshot) {
  return new Map(snapshot.files.map(file => [file.path, file.sha]));
}

export function rankedSources(files) {
  const sorted = [...files].sort((a, b) => a.path.localeCompare(b.path));
  let rank = 0;
  return sorted.map((file, index) => {
    if (index && sorted[index - 1].path.localeCompare(file.path)) rank++;
    return { ...file, pathRank: rank };
  });
}

/** What the engine counted in a generation, for the reports about it. */
export function generationCensus({ nodes, edges, files, indexedLanguages, pending }, lastUpdated) {
  return { stats: { nodes, edges, files, lastUpdated }, indexedLanguages, pending };
}

/** The files that the engine has to read, and those it can take from the generation in `current`. */
function shareSources(files, current) {
  const changed = [], unchanged = [];
  const unread = new Set(current?.indexed.coverage.notRead?.map(file => file.path));
  for (const { path, source, sha, pathRank } of rankedSources(files)) {
    if (!unread.has(path) && current?.roster.get(path) === sha) unchanged.push({ path, digest: 'sha256:' + sha, pathRank });
    else changed.push({ path, source, pathRank });
  }
  return { changed, unchanged };
}

export function drain(work, cancel = Effect.void) {
  return Effect.callback((resume, signal) => {
    const settled = Promise.resolve().then(() => {
      signal.throwIfAborted();
      return work(signal);
    }).then(
      result => resume(Effect.succeed(result)),
      error => resume(Effect.fail(error)),
    );
    return Effect.ensuring(cancel, Effect.promise(() => settled));
  });
}

function openSlot(open, root) {
  const engine = open(root);
  // One request per job. Closing right after an interruption must not repeat it.
  let cancelled = false;
  const cancel = Effect.sync(() => {
    if (cancelled) return;
    cancelled = true;
    engine.cancel();
  });
  const start = use => {
    cancelled = false;
    return use(engine);
  };
  return { engine, cancel, start };
}

export const makeCodeEngines = ({ open, capacity = retainedCheckouts }) => Effect.gen(function* () {
  const slots = yield* ScopedCache.makeWith({
    capacity,
    lookup: root => Effect.acquireRelease(Effect.sync(() => openSlot(open, root)),
      ({ engine, cancel }) => cancel.pipe(Effect.ensuring(Effect.sync(() => engine.close())))),
    timeToLive: exit => Exit.isSuccess(exit) ? Duration.infinity : Duration.zero,
  });
  const release = root => ScopedCache.invalidate(slots, root);
  const peek = root => Effect.map(ScopedCache.getOption(slots, root), Option.getOrUndefined);
  let generations = 0;
  // A graph of the files that an outline just answered from is no new generation.
  // Nor is the next graph of one question, which nobody has seen an answer from.
  const generation = (slot, { fingerprint }, further) =>
    slot.current && (further || slot.current.fingerprint === fingerprint) ? slot.current.generation : ++generations;

  const retain = root => ScopedCache.get(slots, root);
  const runNative = (slot, use) => drain(() => slot.start(use), slot.cancel);
  // An engine whose first index never published has nothing to keep.
  const releaseUnpublished = (effect, { root }) => Effect.onError(effect, () => Effect.flatMap(peek(root), slot =>
    slot && !slot.current ? release(root) : Effect.void));
  // The engine keeps its last graph while an outline answers a search.
  const graphOf = ({ current }) => current?.outline ? current.graph : current;
  const outline = Effect.fn('TraceDecay.outlineSample')(function* (checkout, snapshot, selector) {
    const clock = yield* Clock.Clock;
    const slot = yield* retain(checkout.root);
    // It extends what the last question saw, an outline or a graph.
    const { changed, unchanged } = shareSources(snapshot.files, slot.current);
    yield* runNative(slot, async engine => {
      const { summary, coverage, partialPaths } = await engine.outline(changed, unchanged, snapshot.head);
      const indexedAt = clock.currentTimeMillisUnsafe();
      slot.current = { ...selector, checkout, outline: true, graph: graphOf(slot), indexed: { headCommit: snapshot.head, coverage, partialPaths },
        indexedAt, generation: generation(slot, snapshot), fingerprint: snapshot.fingerprint, roster: roster(snapshot),
        ...generationCensus(summary, indexedAt) };
    });
    return slot;
  }, releaseUnpublished);
  const index = Effect.fn('TraceDecay.indexSample')(function* (checkout, snapshot, selector, further = false) {
    const clock = yield* Clock.Clock;
    const slot = yield* retain(checkout.root);
    const { changed, unchanged } = shareSources(snapshot.files, graphOf(slot));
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

  const temporary = (root, use) => Effect.flatMap(peek(root), retained => {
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
    releaseWhere: predicate => Effect.flatMap(ScopedCache.entries(slots), entries =>
      Effect.forEach(entries.filter(([, slot]) => predicate(slot)), ([root]) => release(root), { discard: true })),
  };
});

export function ownCodeEngines({ limits = workerReads, ...options }) {
  const reads = makeReads(limits);
  const scope = Effect.runSync(Scope.make());
  const engines = Effect.runSync(Scope.provide(makeCodeEngines(options), scope));
  const stop = new AbortController();
  const { signal } = stop;
  let closing;
  const read = (request, absent) => Effect.suspend(() => {
    if (signal.aborted) return Effect.fail(signal.reason);
    const admitted = reads.exclusive(request).pipe(Effect.catchTag('ReaderBusy', () => Effect.sync(absent)));
    return Effect.acquireUseRelease(Effect.forkIn(admitted, scope), Fiber.join, Fiber.interrupt);
  });
  const within = effect => reads.within('read', effect);
  const run = async effect => {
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
    start: effect => Effect.runPromiseExit(Effect.forkIn(effect, scope).pipe(Effect.flatMap(Fiber.join)))
      .then(exit => Exit.isSuccess(exit) ? exit.value : null),
    close() {
      stop.abort();
      return closing ??= Effect.runPromise(Scope.close(scope, Exit.void));
    },
  };
}
