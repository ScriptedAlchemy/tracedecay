// What the T3 companion release does once it knows whether the tag is public
// and how its remotes runs ended. It publishes only a public tag that a remotes
// run qualified, and fails only when no run can still qualify the tag.
// plugin/t3/tla/companionRelease.tla.ts checks this rule against both finishing orders.

/**
 * @param {boolean} isPublic
 * @param {boolean} qualified
 * @param {boolean} running
 * @returns {'waiting' | 'ready' | 'failed'}
 */
export function companionState(isPublic, qualified, running) {
  if (!isPublic) return 'waiting';
  if (qualified) return 'ready';
  return running ? 'waiting' : 'failed';
}
