// Check with `node plugin/t3/tla/checkModels.mjs`.
//
// Which checkout a reader answers for, across its first lookup and any later reads. `start` is `binding` in
// boundReader() of plugin/t3/engine.mjs. In a read, `first` is boundCheckout() before the work and `last` is the lookup
// in confirmSample() after it, both through lookup(). `query` turns a slow lookup into the timeout reply.
type Look = 'same' | 'replaced' | 'slow';

let bound: 'starting' | 'unknown' | 'here' | 'gone' = 'starting';
let reply: 'none' | 'page' | 'timeout' | 'refused' = 'none';
let seen: 'none' | Look = 'none'; // what decided the last reply
let after: 'none' | Look = 'none'; // what the checkout was when the reply left
let everReplaced = false;
let settledGone = false; // the lookup that settles a slow start found another checkout
let indexKept = true;

export const start = (look: Look) => {
  if (bound !== 'starting') return;
  bound = look === 'slow' ? 'unknown' : look === 'same' ? 'here' : 'gone';
  if (look === 'replaced') everReplaced = true;
};

const settle = (look: Look) => {
  seen = look;
  reply = look === 'same' ? 'page' : look === 'slow' ? 'timeout' : 'refused';
  indexKept = look !== 'replaced';
  if (look === 'replaced') everReplaced = true;
};

export const read = (first: Look, last: Look) => {
  if (bound === 'starting') return;
  after = last;
  if (bound === 'gone') {
    seen = 'replaced';
    reply = 'refused';
    return;
  }
  if (bound === 'unknown') {
    if (first === 'slow') return settle('slow');
    if (first === 'replaced') settledGone = true;
    bound = first === 'same' ? 'here' : 'gone';
  }
  settle(first === 'same' ? last : first);
};

export const aSlowLookupIsNamed = () => seen !== 'slow' || reply === 'timeout';
export const aSlowLookupKeepsTheIndex = () => seen !== 'slow' || indexKept;
/** Only a checkout that was really replaced leaves the reader without one for good. */
export const aSlowLookupIsNeverRemembered = () => bound !== 'gone' || everReplaced;
export const aReplacedCheckoutIsNeverShown = () => (seen !== 'replaced' || reply === 'refused') && (reply !== 'page' || after === 'same');
export const aSettledCheckoutIsShown = () => seen !== 'same' || reply === 'page';
/** The first clear answer is kept, also when an earlier lookup was slow. */
export const aCheckoutFoundReplacedStaysRefused = () => !settledGone || reply === 'refused';
