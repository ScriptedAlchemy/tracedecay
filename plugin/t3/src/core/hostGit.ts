import type { FeatureCheckoutGitQuery, FeatureCheckoutGitReply } from '@t3tools/plugin-api/feature-project-workers';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import { queryFailure } from './queryFailure.ts';

// A hosted invocation always has this binding. A null read denotes an older
// host, while standalone runs without the service.
export type GitHost = {
  readonly root: string;
  readonly read: ((query: FeatureCheckoutGitQuery) => Effect.Effect<FeatureCheckoutGitReply, Error>) | null;
  readonly submodule?: true;
};
export const HostGit = Context.Reference<GitHost | undefined>('TraceDecay.HostGit', { defaultValue: () => undefined });
/** What T3 proved about a path between two commits. */
export type GitComparison = Extract<FeatureCheckoutGitReply, { readonly kind: 'compare' }>;

/** T3 has no Git evidence for a submodule. The worker reads one itself, but only
 * when T3 bound this request to the checkout that records the submodule. */
export const submoduleHost = (host: GitHost | undefined, base: string): GitHost | undefined => host?.read && host.root === base ? { ...host, submodule: true } : host;

const refused = queryFailure('internal');
const stale = queryFailure('stale');
const snapshotQuery = { version: 1, kind: 'snapshot' } as const;
// T3 shares a 1,024-read budget with checkoutFiles. A capped prefix is partial.
const snapshotPages = 512;

export const readHostGit = Effect.fn('TraceDecay.readHostGit')(function* (host: GitHost, root: string, includeRows = true) {
  if (host.root !== root || !host.read) return yield* Effect.fail(refused);
  const read = host.read;
  const first = yield* read(snapshotQuery);
  if (first.state !== 'ready' || first.kind !== 'snapshot')
    return yield* Effect.fail(first.state === 'stale' ? stale : refused);
  const snapshot = { ...first, refs: [...first.refs], changes: [...first.changes] };
  const cursors = new Set<string>();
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
    compare: (path: string, base: string, tip: string) => read({ version: 1, kind: 'compare', revision: first.revision, path, base, tip }).pipe(
      Effect.flatMap((reply): Effect.Effect<GitComparison | null, typeof stale> => {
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
/** The Git evidence that T3 bound to one read. */
export type GitEvidence = Effect.Success<ReturnType<typeof readHostGit>>;
