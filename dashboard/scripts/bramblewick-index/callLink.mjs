// What a call may claim about where it goes.

/**
 * Whether one edge of the engine can be real. It matches a bare name across the
 * whole file, so the name must be free in the caller and the file must declare
 * it as this target. A call through a receiver or a path is the engine's to name.
 * @param {boolean} bare
 * @param {boolean} hidden
 * @param {boolean} declared
 * @returns {boolean}
 */
export function reaches(bare, hidden, declared) {
  return !bare || (!hidden && declared);
}

/**
 * A call resolves only to one target, and only with static proof.
 * @param {number} targets
 * @param {boolean} proven
 * @returns {'resolved' | 'candidate' | 'unresolved'}
 */
export function callBinding(targets, proven) {
  if (targets !== 1) return 'unresolved';
  return proven ? 'resolved' : 'candidate';
}
