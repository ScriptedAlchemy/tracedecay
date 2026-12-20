import * as Clock from 'effect/Clock';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Option from 'effect/Option';
import * as Scope from 'effect/Scope';
import * as ScopedCache from 'effect/ScopedCache';
import * as Semaphore from 'effect/Semaphore';
import { defaultDeadlineMs } from './deadline.ts';

export const retainedCheckouts = 2;

export function roster(snapshot) {
  return new Map(snapshot.files.map(file => [file.path, file.sha]));
}

export function rankedSources(files) {
  // Use the same path collation for bounded native selection as for the
  // other query modes. Paths that collate equally sort by declaration span.
  const sorted = [...files].sort((a, b) => a.path.localeCompare(b.path));
  let rank = 0;
  return sorted.map((file, index) => {
    if (index && sorted[index - 1].path.localeCompare(file.path)) rank++;
    return { ...file, pathRank: rank };
  });
}

function drain(work, cancel = Effect.void) {
  return Effect.callback((resume, signal) => {
    const settled = work(signal).then(
      result => resume(Effect.succeed(result)),
      error => resume(Effect.fail(error)),
    );
    return Effect.andThen(cancel, Effect.promise(() => settled));
  });
}

const cancelAndClose = engine => Effect.sync(() => {
  engine.cancel();
  engine.close();
});

export const makeCodeEngines = ({ open, capacity = retainedCheckouts }) => Effect.gen(function* () {
  const slots = yield* ScopedCache.makeWith({
    capacity,
    lookup: root => Effect.map(Effect.acquireRelease(Effect.sync(() => open(root)), cancelAndClose), engine => ({ engine })),
    timeToLive: exit => Exit.isSuccess(exit) ? Duration.infinity : Duration.zero,
  });
  const release = root => ScopedCache.invalidate(slots, root);
  const peek = root => Effect.map(ScopedCache.getOption(slots, root), Option.getOrUndefined);
  const access = yield* Semaphore.make(1);
  let generation = 0;

  // The permit covers checkout selection through the last publication check.
  // An interrupted owner must drain its I/O before a new read can evict a slot.
  const schedule = (read, absent) => drain(read).pipe(
    access.withPermitsIfAvailable(1),
    Effect.map(Option.getOrElse(absent)),
  );

  const retain = root => ScopedCache.get(slots, root);
  const index = Effect.fn('TraceDecay.indexSample')(function* (checkout, snapshot) {
    const { root } = checkout;
    const slot = yield* retain(root);
    const { engine, current } = slot;
    const changed = [], unchanged = [];
    for (const { path, source, sha, pathRank } of rankedSources(snapshot.files)) {
      if (current?.roster.get(path) === sha) unchanged.push({ path, digest: 'sha256:' + sha, pathRank });
      else changed.push({ path, source, pathRank });
    }
    const indexed = yield* drain(async () => unchanged.length
      ? engine.indexRetained(changed, unchanged, snapshot.head)
      : engine.index(changed, snapshot.head)).pipe(
      Effect.onError(() => current ? Effect.void : release(root)),
    );
    const indexedAt = yield* Clock.currentTimeMillis;
    slot.current = { checkout, engine, indexed, indexedAt, generation: ++generation,
      fingerprint: snapshot.fingerprint, roster: roster(snapshot) };
    return slot.current;
  });

  const temporary = (root, use) => Effect.flatMap(peek(root), slot => Effect.acquireUseRelease(
    Effect.sync(() => {
      if (!slot) return open(root);
      slot.engine.beginSample();
      return slot.engine;
    }),
    engine => drain(async signal => use(engine, signal),
      slot ? release(root) : Effect.sync(() => engine.cancel())),
    engine => slot
      ? Effect.flatMap(peek(root), current => Effect.sync(() => { if (current === slot) engine.endSample(); }))
      : Effect.sync(() => engine.close()),
  ));

  return {
    schedule, index, temporary, peek, release, retain,
    releaseWhere: predicate => Effect.flatMap(ScopedCache.entries(slots), entries =>
      Effect.forEach(entries.filter(([, slot]) => predicate(slot)), ([root]) => release(root), { discard: true })),
  };
});

export function ownCodeEngines(options) {
  const scope = Effect.runSync(Scope.make());
  const engines = Effect.runSync(Scope.provide(makeCodeEngines(options), scope));
  const stop = new AbortController();
  const { signal } = stop;
  const run = async effect => {
    signal.throwIfAborted();
    try {
      return await Effect.runPromise(Effect.timeout(effect, defaultDeadlineMs), { signal });
    } catch (error) {
      signal.throwIfAborted();
      throw error;
    }
  };
  return {
    engines, run, signal,
    close() {
      stop.abort();
      Effect.runSync(Scope.close(scope, Exit.void));
    },
  };
}
