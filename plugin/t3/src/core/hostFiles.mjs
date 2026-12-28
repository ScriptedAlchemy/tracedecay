// T3 keeps a file index of each checkout and watches it. A hosted worker reads the folders
// of a checkout itself, which misses nothing. When a slow disk does not let it finish in time,
// the names in T3's index still let it answer, as hints that Git confirms.
//
// They are never proof. On macOS the watcher reports no event for `.git/info/exclude`, a
// force-added file or `git rm --cached`, comes late for others, and does not say when it stops.
//
// This needs the `query-v2` reads of our T3 fork. Keep it when either side is brought
// in line with upstream T3. It can go once upstream gives workers a file index of its
// own. The standalone server and CLI have no host, so they keep the listing by Git.
import * as Context from 'effect/Context';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Semaphore from 'effect/Semaphore';
import { HostGit } from './hostGit.mjs';
import { retainedCheckouts } from './codeEngines.mjs';

/**
 * The index of the checkout that T3 authorized for this request, or undefined without a host.
 * @type {Context.Reference<undefined | { root: string, read: (query: { since?: string, cursor?: string }) => Effect.Effect<any> }>}
 */
export const HostFiles = Context.Reference('TraceDecay.HostFiles', { defaultValue: () => undefined });

/** A large checkout takes T3 several seconds to index the first time. T3 gives a whole code query 18. */
const patienceMs = 4_000;
const retryMs = 250;
// Leave room in T3's 1,024 reads per query for a second capture.
const pageBudget = 512;
/** The names of each root at a revision. T3 then only sends what changed. */
const kept = new Map();

const slow = () => Object.assign(new Error("T3's file index was not ready in time"), { code: 'ETIMEDOUT' });

/** Adds what changed since `entry`. False when T3 lost track, so only a new snapshot can tell. */
const catchUp = Effect.fn('TraceDecay.catchUpWithHost')(function* (read, entry) {
  for (;;) {
    const page = yield* read({ since: entry.revision });
    if (page.state !== 'ready') return false;
    if (page.kind !== 'changes' || page.revision === undefined || (page.more && page.revision === entry.revision))
      return yield* Effect.fail(slow());
    for (const name of page.files) entry.names.add(name);
    entry.revision = page.revision;
    if (!page.more) return true;
  }
});

const snapshot = Effect.fn('TraceDecay.readHostSnapshot')(function* (read) {
  const names = new Set();
  let cursor;
  for (;;) {
    const page = yield* read(cursor === undefined ? {} : { cursor });
    if (page.state !== 'ready') return undefined;
    if (page.kind !== 'snapshot' || (page.more && (!page.cursor || cursor === page.cursor)))
      return yield* Effect.fail(slow());
    for (const name of page.files) names.add(name);
    if (page.cursor === undefined) return { names, revision: page.revision, gaps: page.gaps };
    cursor = page.cursor;
  }
});

/**
 * The names that T3 has indexed, relative to `host.root`. They only say what to ask Git about: a name
 * can be gone or ignored, and `gaps` says why some can be missing beyond those T3 always leaves out.
 * @type {(host: any) => Effect.Effect<{ names: Set<string>, gaps: string[], revision?: string }, any>}
 */
export const hostNames = Effect.fn('TraceDecay.hostNames')(function* (host) {
  let remaining = pageBudget;
  const read = Effect.fnUntraced(function* (query) {
    if (remaining-- <= 0) return yield* Effect.fail(slow());
    const page = yield* host.read(query);
    if (page.state === 'unavailable') return yield* Effect.fail(slow());
    return page;
  });
  let found = kept.get(host.root);
  kept.delete(host.root);
  for (;;) {
    // T3 takes the revision before enumerating and can reuse that snapshot.
    // Even a first read or an overflow page needs all subsequent journal pages.
    found ??= yield* snapshot(read);
    if (found && (found.revision === undefined || (yield* catchUp(read, found)))) {
      if (found.revision !== undefined && !found.gaps.length) kept.set(host.root, found);
      for (const oldest of kept.keys()) if (kept.size > retainedCheckouts) kept.delete(oldest);
      return found;
    }
    found = undefined;
    yield* Effect.sleep(retryMs);
  }
}, Effect.timeoutOrElse({ duration: patienceMs, orElse: () => Effect.fail(slow()) }));

/**
 * Sends the reads of one request at a time and hands each its page.
 * @param {(frame: any) => Effect.Effect<void, any>} write
 */
export function hostReader(write) {
  let waiting;
  let ended = false;
  const deliver = page => { if (waiting) Deferred.doneUnsafe(waiting.page, Effect.succeed(page)); };
  return {
    /** Takes a line that T3 sent in answer to a read. One for an earlier request came too late. */
    receive: ({ id, read }) => { if (waiting?.id === id) deliver(read); },
    /** T3 sends no more pages. */
    end: () => { ended = true; deliver({ state: 'unavailable' }); },
    /**
     * Lets `use` read the index of `root` until it returns. T3 refuses a read after the reply.
     * @type {(id: number, root: string, use: Effect.Effect<any, any>, checkoutGit?: number) => Effect.Effect<any, any>}
     */
    during: (id, root, use, checkoutGit) => Effect.scoped(Effect.gen(function* () {
      const scope = yield* Effect.scope, turn = Semaphore.makeUnsafe(1);
      const exchange = query => turn.withPermits(1)(Effect.suspend(() => {
        if (ended) return Effect.succeed({ state: 'unavailable' });
        const page = Deferred.makeUnsafe();
        waiting = { id, page };
        return write({ id, read: query }).pipe(Effect.andThen(Deferred.await(page)),
          Effect.ensuring(Effect.sync(() => { waiting = undefined; })));
      }));
      // T3 answers a read whose caller was cancelled too, and the next one has to wait for that.
      const read = query => Effect.flatMap(Effect.forkIn(exchange(query), scope), Fiber.join);
      return yield* use.pipe(
        Effect.provideService(HostFiles, { root, read: query => read({ checkoutFiles: query }) }),
        Effect.provideService(HostGit, { root, read: checkoutGit === 1 ? query => read({ checkoutGit: query }) : null }),
      );
    })),
  };
}
