import type { FeatureProjectWorktree } from '@t3tools/plugin-api/feature-services';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import type { MemberIdentity } from './core/survey.ts';

/** The coast has room for this many checkouts. */
const maxAddresses = 12;
const concurrentReads = 4;
/** Each read makes T3 check the worktree twice, so a project whose worktrees do not answer is given up on. */
const maxReads = 24;
/** Leaves room for the reply inside the client's deadline of 30 seconds. T3 can take 20 of them to list the worktrees. */
export const worktreeBudgetMs = 25_000;

/**
 * T3 lists the worktrees of every repository in a project, and only it decides which ones the project
 * may see. The worker then says which repository each belongs to and gives it the address its own survey has.
 * A worktree without an address was not reached. It is not gone.
 */
export const addressWorktrees = Effect.fn('TraceDecay.addressWorktrees')(function* (
  listed: readonly FeatureProjectWorktree[], repository: string, remainingMs: number,
  identify: (id: string) => Effect.Effect<typeof MemberIdentity.Type, unknown>,
) {
  const related = new Map<string, boolean>();
  const addresses = new Map<string, string>();
  const waiting = listed.values();
  let reads = 0;
  const reader = Effect.gen(function* () {
    while (addresses.size < maxAddresses && reads < maxReads) {
      const { value: row } = waiting.next();
      if (!row) return;
      // Without its branch, a worktree would be labelled detached.
      if (row.branchUnknown || related.get(row.repositoryId) === false) continue;
      reads++;
      const { checkoutId, checkout } = Option.getOrUndefined(yield* Effect.option(identify(row.id))) ?? {};
      if (!checkoutId || !checkout) continue;
      const own = checkout.repository === repository;
      related.set(row.repositoryId, own);
      if (own && addresses.size < maxAddresses) addresses.set(row.id, checkoutId);
    }
  });
  yield* Effect.all(Array.from({ length: concurrentReads }, () => reader), { concurrency: concurrentReads, discard: true })
    .pipe(Effect.timeoutOption(Math.max(0, remainingMs)));
  return {
    /** The repository of some worktrees is unknown, so they may be missing here. */
    incomplete: listed.some(row => !related.has(row.repositoryId)),
    worktrees: listed.filter(row => related.get(row.repositoryId)).map(({ id, name, branch }) => {
      const checkoutId = addresses.get(id);
      return { id, name, branch, ...(checkoutId && { checkoutId }) };
    }),
  };
});
