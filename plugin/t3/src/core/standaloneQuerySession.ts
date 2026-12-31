import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as RcRef from 'effect/RcRef';
import * as Scope from 'effect/Scope';
import type { Reads } from './readLimits.ts';
import { CheckoutIdentityError, verifyQueryCheckout } from './standaloneIdentity.ts';

type ReaderLifetime = {
  readonly ready: Promise<void>;
  close(): Promise<void>;
};

export const acquireReader = <R extends ReaderLifetime, E>(open: Effect.Effect<R, E>) =>
  Effect.acquireRelease(open, reader => Effect.promise(() => reader.close()));

/**
 * Open once, on first use, and keep the result until the current scope closes.
 * A failed open, such as one that met a slow Git process, closes what it had
 * acquired, and the next use opens again.
 */
export const openRetained = Effect.fn('TraceDecay.openRetained')(function*<A, E>(open: Effect.Effect<A, E, Scope.Scope>) {
  const owner = yield* Effect.scope;
  const attempt = Effect.gen(function* () {
    const scope = yield* Scope.fork(owner);
    return yield* Scope.provide(open, scope).pipe(Effect.onError(cause => Scope.close(scope, Exit.failCause(cause))));
  });
  return yield* Effect.cachedWithTTL(attempt, exit => Exit.isSuccess(exit) ? Duration.infinity : Duration.zero);
});

/** The unsaved text of open files by path. `null` hides a file that the read policy refuses. */
export type EditorDocuments = ReadonlyMap<string, { readonly text: string; readonly size: number; readonly digest: string } | null>;

type NativeReader = ReaderLifetime & {
  read(worktree: null, input: unknown, editorDocuments?: EditorDocuments): Effect.Effect<unknown, unknown>;
};

export const acquireQueryReader = Effect.fn('TraceDecay.acquireQueryReader')(function*<E, L = E>(
  create: () => NativeReader, unavailable: () => E, unloadable: () => E | L = unavailable,
) {
  const reader = yield* acquireReader(Effect.try({ try: create, catch: unloadable }));
  yield* Effect.tryPromise({ try: () => reader.ready, catch: unavailable });
  return (input: unknown, editorDocuments?: EditorDocuments) => reader.read(null, input, editorDocuments).pipe(
    Effect.mapError(unavailable),
    Effect.onInterrupt(() => Effect.promise(() => reader.close())),
  );
});

type QuerySessionOptions<Q, E> = {
  readonly root: string;
  readonly open: (options: { root: string }) => Effect.Effect<Q, E, Scope.Scope>;
  readonly reads: Reads;
  /** Whether the checkout still stands. A folder without Git is authorized by its caller instead. */
  readonly verify?: (checkoutId: string) => Effect.Effect<unknown, unknown>;
};

// Hosts keep a server for as long as a session stays open, often hours after its
// last query, and one machine runs many. An index is rebuilt from the checkout,
// so an idle server gives its memory back and the next query opens a new reader.
export const readerIdleTime = Duration.minutes(15);

// One owner per stdio server. Acquire lazily, inside the first request's
// deadline. Only the reader is retained, until it is idle: each query still
// samples, checks saved bytes and publishes its own evidence through the engine.
export const openStandaloneQuerySession = Effect.fn('TraceDecay.openStandaloneQuerySession')(function*<
  Q extends { readonly checkoutId: string }, E,
>({ root, open, reads, verify: stands = id => verifyQueryCheckout(root, id) }: QuerySessionOptions<Q, E>) {
  const owner = yield* Effect.scope;
  let checkoutId: string | undefined;
  const replaced = () => new CheckoutIdentityError({
    reason: 'unavailable',
    diagnostic: { checkoutPath: root, recovery: 'The checkout changed. Restart the server in the intended checkout.' },
  });
  const reader = yield* RcRef.make({
    idleTimeToLive: readerIdleTime,
    acquire: Effect.gen(function* () {
      const queries = yield* open({ root });
      checkoutId ??= queries.checkoutId;
      if (queries.checkoutId !== checkoutId) return yield* replaced();
      return queries;
    }),
  });

  // Each use has a scope of its own, which closes with it.
  return <A, F>(use: (queries: Q) => Effect.Effect<A, F, Scope.Scope>) => {
    // A cancelled waiter never acquired the permit and must not invalidate
    // the active user's reader. Release its lease before yielding the permit.
    const request = reads.exclusive(Effect.scoped(Effect.gen(function* () {
      const queries = yield* RcRef.get(reader);
      // Source ranges can be read without consulting the engine. Check
      // ownership before dispatch and again before releasing data or errors.
      const verify = stands(queries.checkoutId).pipe(
        Effect.mapError(replaced),
        Effect.tapError(() => RcRef.invalidate(reader)),
      );
      yield* verify;
      const result = yield* use(queries).pipe(
        Effect.onInterrupt(() => RcRef.invalidate(reader)),
        Effect.result,
      );
      yield* verify;
      return yield* Effect.fromResult(result);
    })));
    // The caller's deadline and the server scope can each stop this request.
    return Effect.acquireUseRelease(Effect.forkIn(request, owner), Fiber.join, Fiber.interrupt);
  };
});
