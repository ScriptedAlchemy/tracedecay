// Check with `node plugin/t3/tla/checkModels.mjs`.
//
// Every way a call's name can be bound, with every set of edges the engine can offer for it. The two functions below
// are copied word for word from dashboard/scripts/bramblewick-index/callLink.mjs, because an import is too slow to
// check. interiors.test.mjs fails when the copies differ. `binding`, `hidden` and `declaredAs` in syntaxFlow.mjs feed
// them, as `hidden` and `declared` do here.

/**
 * Whether one edge of the engine can be real. It matches a bare name across the
 * whole file, so the name must be free in the caller and the file must declare
 * it as this target. A call through a receiver or a path is the engine's to name.
 * @param {boolean} bare
 * @param {boolean} hidden
 * @param {boolean} declared
 * @returns {boolean}
 */
function reaches(bare, hidden, declared) {
  return !bare || (!hidden && declared);
}

/**
 * A call resolves only to one target, and only with static proof.
 * @param {number} targets
 * @param {boolean} proven
 * @returns {'resolved' | 'candidate' | 'unresolved'}
 */
function callBinding(targets, proven) {
  if (targets !== 1) return 'unresolved';
  return proven ? 'resolved' : 'candidate';
}

type InCaller = 'free' | 'parameter' | 'local' | 'captured' | 'localImport'; // what the caller binds the name to
type Outside = 'function' | 'twice' | 'reassigned' | 'builtin' | 'conversion'; // what the name is outside it
type Edge = 'none' | 'guess' | 'static';
type Sure = 'none' | 'static';

// Without a value, each of these starts at every value of its type.
let name: InCaller;
let outside: Outside;
let bare: boolean;
let first: Edge; // a function this file declares
let second: Sure; // another function of the same name in this file
let method: Sure; // a method in this file
let elsewhere: Sure; // a declaration of another file
let link: 'none' | 'resolved' | 'candidate' | 'unresolved' = 'none';

const hidden = (n: InCaller) => n === 'parameter' || n === 'local' || n === 'captured' || n === 'localImport';
// The file must bind the name exactly once, to a declaration. The engine can offer only one of two declarations.
const declared = (f: Outside) => f === 'function';
const count = (b: boolean) => (b ? 1 : 0);

export const call = () => {
  if (link !== 'none') return;
  const one = first !== 'none' && reaches(bare, hidden(name), declared(outside));
  const two = second !== 'none' && reaches(bare, hidden(name), declared(outside));
  const own = method !== 'none' && reaches(bare, hidden(name), false);
  const far = elsewhere !== 'none' && reaches(bare, hidden(name), false);
  const proven = (one && first === 'static') || (two && second === 'static') ||
    (own && method === 'static') || (far && elsewhere === 'static');
  link = callBinding(count(one) + count(two) + count(own) + count(far), proven);
};

/** What a person reading the source would say the bare call can reach, stated without the code's own functions. */
const real = () => (name === 'free' && outside === 'function' ? count(first !== 'none') + count(second !== 'none') : 0);

export const resolvedOnlyWithOneRealTarget = () => link !== 'resolved' || !bare || real() === 1;
export const resolvedOnlyWithProof = () => link !== 'resolved' || !bare || first === 'static' || second === 'static';
export const neverAMethodOrAnotherFile = () => !bare || real() > 0 || link === 'none' || link === 'unresolved';
export const aGuessIsNeverResolved = () =>
  link !== 'resolved' || first === 'static' || second === 'static' || method === 'static' || elsewhere === 'static';
export const severalAreNeverChosenBetween = () =>
  link === 'none' || link === 'unresolved' || bare ||
  count(first !== 'none') + count(second !== 'none') + count(method !== 'none') + count(elsewhere !== 'none') === 1;
export const aTrueLinkIsKept = () =>
  link === 'none' || !bare || real() !== 1 || link === (first === 'static' || second === 'static' ? 'resolved' : 'candidate');
/** A call through a receiver or a path is the engine's to name, so its only target is kept. */
export const aReceiverCallKeepsItsOnlyTarget = () =>
  link === 'none' || bare ||
  count(first !== 'none') + count(second !== 'none') + count(method !== 'none') + count(elsewhere !== 'none') !== 1 ||
  link === (first === 'static' || second === 'static' || method === 'static' || elsewhere === 'static' ? 'resolved' : 'candidate');
