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
  let generation = 0;

  const retain = root => ScopedCache.get(slots, root);
  const runNative = (slot, use) => drain(() => slot.start(use), slot.cancel);
  // An engine whose first index never published has nothing to keep.
  const releaseUnpublished = (effect, { root }) => Effect.onError(effect, () => Effect.flatMap(peek(root), slot =>
    slot && !slot.current ? release(root) : Effect.void));
  const indexDirectory = Effect.fn('TraceDecay.indexDirectory')(function* (checkout, snapshot) {
    const slot = yield* retain(checkout.root);
    const { files, head, fingerprint, declarations, listed, failed, oversized, limited } = snapshot;
    const indexedAt = yield* Clock.currentTimeMillis;
    const supported = files.filter(file => file.language);
    const coverage = { filesIndexed: supported.length, filesUnsupported: files.length - supported.length,
      filesPartial: supported.filter(file => file.partial).length };
    slot.current = { checkout, agent: true, directoryOnly: true, declarations, fingerprint, roster: roster(snapshot),
      generation: ++generation, indexedAt, indexed: { headCommit: head, coverage }, listed, failed, oversized, limited,
      indexedLanguages: [...new Set(supported.map(file => file.language))].sort(),
      stats: { nodes: supported.reduce((total, file) => total + file.names.length, 0), edges: 0,
        files: supported.length, lastUpdated: indexedAt } };
    return slot.current;
  }, releaseUnpublished);
  const index = Effect.fn('TraceDecay.indexSample')(function* (checkout, snapshot, selector) {
    const clock = yield* Clock.Clock;
    const slot = yield* retain(checkout.root);
    const { current } = slot;
    const changed = [], unchanged = [];
    const unread = new Set(current?.indexed.coverage.notRead?.map(file => file.path));
    for (const { path, source, sha, pathRank } of rankedSources(snapshot.files)) {
      if (!current?.directoryOnly && !unread.has(path) && current?.roster.get(path) === sha) unchanged.push({ path, digest: 'sha256:' + sha, pathRank });
      else changed.push({ path, source, pathRank });
    }
    // Record the roster and selector together on native promotion. An
    // interruption waits for that settlement, so it sees both changes or neither.
    yield* runNative(slot, async engine => {
      const indexed = await (unchanged.length
        ? engine.indexRetained(changed, unchanged, snapshot.head)
        : engine.index(changed, snapshot.head));
      slot.current = { ...selector, checkout, indexed, indexedAt: clock.currentTimeMillisUnsafe(), generation: ++generation,
        fingerprint: snapshot.fingerprint, roster: roster(snapshot) };
    });
    return slot;
  }, releaseUnpublished);

  const temporary = (root, use) => Effect.flatMap(peek(root), retained => {
    // A name index owns no sealed graph for beginSample to suspend.
    const slot = retained?.current?.directoryOnly ? undefined : retained;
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
    runNative, index, indexDirectory, temporary, peek, release, retain,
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
