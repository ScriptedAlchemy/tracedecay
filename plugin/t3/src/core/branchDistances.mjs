import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import * as Effect from 'effect/Effect';
import { retainedCheckouts } from './codeEngines.mjs';
import { git } from './git.mjs';

/** Distances by repository, then by the IDs of both commits. */
const repositories = new Map();
const mostDistances = 256;

function distancesOf(commonDirectory) {
  const known = repositories.get(commonDirectory) ?? new Map();
  repositories.delete(commonDirectory);
  repositories.set(commonDirectory, known);
  for (const oldest of repositories.keys()) if (repositories.size > retainedCheckouts) repositories.delete(oldest);
  return known;
}

function hasGrafts(commonDirectory) {
  try { return !!lstatSync(join(commonDirectory, 'info/grafts'), { throwIfNoEntry: false }); }
  catch { return true; }
}

/**
 * How many commits each branch is ahead of and behind the commit `base`. `tips` maps each full
 * ref name to its commit. A branch that shares no history with the base has no distance.
 * The IDs of two commits fix their distance, unless the repository changes which parents a commit
 * has: `altered` says that it is shallow or replaces objects. Its distances are never reused.
 */
export const branchDistances = Effect.fn('TraceDecay.branchDistances')(function* (root, { commonDirectory, base, tips, altered }) {
  const reusable = !altered && !hasGrafts(commonDirectory);
  if (!reusable) repositories.delete(commonDirectory);
  const known = reusable ? distancesOf(commonDirectory) : new Map();
  const distances = new Map(), missing = [];
  for (const [ref, tip] of tips) {
    const distance = known.get(base + tip);
    if (distance) distances.set(ref, distance);
    else missing.push(ref);
  }
  if (!missing.length) return { distances, complete: true };
  const complete = yield* Effect.gen(function* () {
    // A branch can move after `tips` was read, so Git names the commit that it measured.
    const output = yield* git(root, ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(ahead-behind:' + base + ')', ...missing]);
    for (const line of output.trimEnd().split('\n')) {
      const [ref, tip, distance] = line.split('\0');
      if (!/^\d+ \d+$/.test(distance) || !tips.has(ref)) continue;
      const [ahead, behind] = distance.split(' ').map(Number);
      if (ahead && behind) {
        const common = yield* git(root, ['merge-base', base, tip]).pipe(Effect.catchIf(error => error.code === 1, () => Effect.succeed(null)));
        if (!common) continue;
      }
      distances.set(ref, { ahead, behind });
      known.set(base + tip, { ahead, behind });
      if (known.size > mostDistances) known.delete(known.keys().next().value);
    }
    return true;
  }).pipe(
    // Older Git versions lack ahead-behind. A missing comparison is not zero.
    Effect.orElseSucceed(() => false));
  return { distances, complete };
});
