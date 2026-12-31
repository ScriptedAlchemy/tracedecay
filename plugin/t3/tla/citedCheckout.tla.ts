// Check with `node plugin/t3/tla/checkModels.mjs`.
//
// Which checkout a file citation is checked in, for a thread whose folder holds two more repositories with a file of the
// same path. `cite` is an impact read of a checkout the thread may read, saved with a fact. `check` is one round of
// citedStates() in src/citation.ts: citedRepository() picks the checkout and citationSource() compares its file.
import { citationSource, citedRepository } from '../src/core/citedCheckout.ts';

type Checkout = 'own' | 'one' | 'two';
type Digest = 'a' | 'b';

let held: { own: Digest; one: Digest; two: Digest } = { own: 'a', one: 'a', two: 'b' };
let registered: { one: boolean; two: boolean } = { one: true, two: true };
let cited: { worktree: 'none' | Checkout; digest: Digest } = { worktree: 'none', digest: 'a' };
let shown: 'none' | 'matching' | 'changed' | 'other-worktree' | 'unavailable' = 'none';
// What was true when the last state was shown.
let truth: { asked: Checkout; readable: boolean; holds: boolean } = { asked: 'own', readable: true, holds: true };

const readable = (checkout: Checkout) => checkout === 'own' || registered[checkout];

export const edit = (checkout: Checkout, digest: Digest) => {
  held = { ...held, [checkout]: digest };
  shown = 'none';
};

export const register = (checkout: 'one' | 'two', value: boolean) => {
  registered = { ...registered, [checkout]: value };
  shown = 'none';
};

export const cite = (checkout: Checkout) => {
  if (!readable(checkout)) return;
  cited = { worktree: checkout, digest: held[checkout] };
  shown = 'none';
};

export const check = () => {
  if (cited.worktree === 'none') return;
  const repositories = (['one', 'two'] as const).filter(id => registered[id]).map(id => ({ repository: id, worktree: id }));
  const asked = (citedRepository(cited.worktree, 'own', repositories) ?? 'own') as Checkout;
  shown = citationSource(cited, { worktree: asked, digest: held[asked] });
  truth = { asked, readable: readable(cited.worktree), holds: held[cited.worktree] === cited.digest };
};

export const aMatchIsTheCitedFile = () => shown !== 'matching' || (truth.readable && truth.holds);
export const aChangeIsTheCitedFile = () => shown !== 'changed' || (truth.readable && !truth.holds);
/** A checkout that the thread can read is checked, never called another one. */
export const aReadableCheckoutIsChecked = () => shown !== 'other-worktree' || !truth.readable;
export const onlyAReadableCheckoutIsAsked = () => shown === 'none' || readable(truth.asked);
