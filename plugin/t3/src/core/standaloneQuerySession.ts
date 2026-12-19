import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as RcRef from 'effect/RcRef';
import type * as Scope from 'effect/Scope';
import * as Semaphore from 'effect/Semaphore';
import { CheckoutIdentityError, verifyQueryCheckout } from './standaloneIdentity.ts';

type NativeReader = {
  readonly ready: Promise<void>;
  query(worktree: null, input: unknown): Promise<unknown>;
  close(): void;
};

// close() requests cancellation. The Git subprocess or native job still has
// to settle before the next request can safely acquire another reader.
export const acquireQueryReader = Effect.fn('TraceDecay.acquireQueryReader')(function*<E>(
  create: () => NativeReader, unavailable: () => E,
) {
  const access = yield* Semaphore.make(1);
  let pending: Promise<unknown> | undefined;
  let closed = false;
  const close = (reader: NativeReader) => Effect.promise(() => {
    if (!closed) {
      closed = true;
      reader.close();
    }
    return Promise.allSettled([reader.ready, pending]);
  });
  const reader = yield* Effect.acquireRelease(Effect.try({ try: create, catch: unavailable }), close);
  yield* Effect.tryPromise({ try: () => reader.ready, catch: unavailable });
  return (input: unknown) => access.withPermit(Effect.suspend(() => {
    if (closed) return Effect.fail(unavailable());
    return Effect.tryPromise({
      try: () => {
        pending = reader.query(null, input);
        return pending;
      },
      catch: unavailable,
    }).pipe(
      Effect.onInterrupt(() => close(reader)),
      Effect.ensuring(Effect.sync(() => { pending = undefined; })),
    );
  }));
});

type QuerySessionOptions<Q, E> = {
  readonly root: string;
  readonly open: (options: { root: string }) => Effect.Effect<Q, E, Scope.Scope>;
};

// One owner per stdio server. Acquire lazily, inside the first request's
// deadline. Only the reader is retained: each query still samples, checks
// saved bytes and publishes its own evidence through the engine.
export const openStandaloneQuerySession = Effect.fn('TraceDecay.openStandaloneQuerySession')(function*<
  Q extends { readonly checkoutId: string }, E,
>({ root, open }: QuerySessionOptions<Q, E>) {
  const owner = yield* Effect.scope;
  const access = yield* Semaphore.make(1);
  let checkoutId: string | undefined;
  const replaced = () => new CheckoutIdentityError({
    reason: 'unavailable',
    diagnostic: { checkoutPath: root, recovery: 'The checkout changed. Restart the server in the intended checkout.' },
  });
  const reader = yield* RcRef.make({
    idleTimeToLive: Duration.infinity,
    acquire: Effect.gen(function* () {
      const queries = yield* open({ root });
      checkoutId ??= queries.checkoutId;
      if (queries.checkoutId !== checkoutId) return yield* replaced();
      return queries;
    }),
  });

  return <A, F>(use: (queries: Q) => Effect.Effect<A, F>) => {
    // A cancelled waiter never acquired the permit and must not invalidate
    // the active user's reader. Release its lease before yielding the permit.
    const request = access.withPermit(Effect.scoped(Effect.gen(function* () {
      const queries = yield* RcRef.get(reader);
      // Source ranges can be read without consulting the engine. Check
      // ownership before dispatch and again before releasing data or errors.
      const verify = verifyQueryCheckout(root, queries.checkoutId).pipe(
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
