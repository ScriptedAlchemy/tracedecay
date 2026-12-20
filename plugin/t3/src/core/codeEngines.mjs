import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Option from 'effect/Option';
import * as Scope from 'effect/Scope';
import * as ScopedCache from 'effect/ScopedCache';

// One process owns native generations for at most two physical checkouts.
// Every reader borrows from that owner; aliases never create another engine.
export const retainedCheckouts = 2;

const cancelAndClose = engine => Effect.sync(() => {
  engine.cancel();
  engine.close();
});

// Native work is serialized by the owner's callers, so an evicted slot is never
// in use. A failed open is not retained.
export const makeCodeEngines = ({ open, capacity = retainedCheckouts }) => Effect.gen(function* () {
  const slots = yield* ScopedCache.makeWith({
    capacity,
    lookup: root => Effect.map(Effect.acquireRelease(Effect.sync(() => open(root)), cancelAndClose), engine => ({ engine })),
    timeToLive: exit => Exit.isSuccess(exit) ? Duration.infinity : Duration.zero,
  });
  const release = root => ScopedCache.invalidate(slots, root);
  return {
    // Reading a slot makes it the most recently used checkout.
    peek: root => Effect.map(ScopedCache.getOption(slots, root), Option.getOrUndefined),
    retain: root => ScopedCache.get(slots, root),
    release,
    releaseWhere: predicate => Effect.flatMap(ScopedCache.entries(slots), entries =>
      Effect.forEach(entries.filter(([, slot]) => predicate(slot)), ([root]) => release(root), { discard: true })),
    // A short-lived engine never displaces a retained generation. Interruption
    // cancels its native work before the engine is closed.
    temporary: (root, use) => Effect.acquireUseRelease(
      Effect.sync(() => open(root)),
      engine => Effect.tryPromise({ try: () => use(engine), catch: error => error })
        .pipe(Effect.onInterrupt(() => Effect.sync(() => engine.cancel()))),
      engine => Effect.sync(() => engine.close())),
  };
});

export function ownCodeEngines(options) {
  const scope = Effect.runSync(Scope.make());
  const engines = Effect.runSync(Scope.provide(makeCodeEngines(options), scope));
  return { engines, close: () => Effect.runSync(Scope.close(scope, Exit.void)) };
}
