import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import { queryFailure } from './queryFailure.ts';

// A hosted invocation always has this binding. A null read denotes an older
// host, while standalone runs without the service.
export const HostGit = Context.Reference('TraceDecay.HostGit', { defaultValue: () => undefined });

/** T3 has no Git evidence for a submodule. The worker reads one itself, but only
 * when T3 bound this request to the checkout that records the submodule. */
export const submoduleHost = (host, base) => host?.read && host.root === base ? { ...host, submodule: true } : host;

const refused = queryFailure('internal');
const stale = queryFailure('stale');
const snapshotQuery = { version: 1, kind: 'snapshot' };
// T3 shares a 1,024-read budget with checkoutFiles. A capped prefix is partial.
const snapshotPages = 512;

export const readHostGit = Effect.fn('TraceDecay.readHostGit')(function* (host, root, includeRows = true) {
  if (host.root !== root || !host.read) return yield* Effect.fail(refused);
  const read = host.read;
  const first = yield* read(snapshotQuery);
  if (first.state !== 'ready' || first.kind !== 'snapshot')
    return yield* Effect.fail(first.state === 'stale' ? stale : refused);
  const snapshot = { ...first, refs: [...first.refs], changes: [...first.changes] };
  const cursors = new Set();
  let cursor = first.cursor;
  while (includeRows && cursor && cursors.size < snapshotPages - 1) {
    if (cursors.has(cursor)) return yield* Effect.fail(stale);
    cursors.add(cursor);
    const page = yield* read({ ...snapshotQuery, cursor });
    if (page.state !== 'ready' || page.kind !== 'snapshot')
      return yield* Effect.fail(page.state === 'stale' ? stale : refused);
    if (page.revision !== first.revision) return yield* Effect.fail(stale);
    snapshot.refs.push(...page.refs);
    snapshot.changes.push(...page.changes);
    snapshot.partial ||= page.partial;
    cursor = page.cursor;
  }
  snapshot.partial ||= includeRows && !!cursor;
  return {
    snapshot,
    compare: (path, base, tip) => read({ version: 1, kind: 'compare', revision: first.revision, path, base, tip }).pipe(
      Effect.flatMap(reply => {
        if (reply.state === 'stale') return Effect.fail(stale);
        if (reply.state !== 'ready') return Effect.succeed(null);
        if (reply.kind !== 'compare' || reply.base !== base || reply.tip !== tip ||
          (reply.after && reply.after.path !== path) || (reply.directBase && reply.directBase.path !== path) ||
          (reply.before && reply.before.path !== path && (reply.rename?.from !== reply.before.path || reply.rename.to !== path)) ||
          reply.index.some(entry => entry.path !== path)) return Effect.fail(stale);
        return Effect.succeed(reply);
      })),
  };
});
