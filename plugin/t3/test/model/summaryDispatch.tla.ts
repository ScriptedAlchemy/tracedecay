// Summary dispatch safety for one summary target and up to two admissions.
// Processes 1 and 2 use the same checkout and process 3 another one. All of
// them can see an unbound store, then acquire the lease at different times.
// A crash releases the holder and leaves the durable phase to recovery.
//
// verifyHistory and acquireAutomationLease admit an owner by ownerAdmits().
// releaseAbandoned recovers a claim by abandonedState(). convergeOnce admits a
// request and publishes its answer only while claimHolds(). Changing history
// gives the claim a new revision, and a regrant cannot restore the old one.
//
// The dispatch point is the final authorization. A later revocation cannot
// recall bytes already handed to a transport. File identity, lease renewal,
// matching the exact acknowledgement generation, SQLite locking and the
// network are abstracted. This checks bounded safety, not progress.
import { abandonedState, claimHolds, ownerAdmits } from '../../src/automation/summaryDispatch.ts';

type Process = 1 | 2 | 3;
type Phase = 'pending' | 'claimed' | 'reserved' | 'admitted' | 'saved' | 'published' | 'done' | 'discarded' | 'uncertain';
type History = 'original' | 'revoked' | 'redacted' | 'erased' | 'regranted';

let lease: 0 | Process = 0;
let binding: 'none' | 'main' | 'other' = 'none';
let checked: [boolean, boolean, boolean] = [false, false, false];
let history: History = 'original';
let phase: Phase = 'pending';
let sends = 0;
let outstanding = 0;
let violation: 'none' | 'stale dispatch' | 'stale publication' = 'none';

const checkout = (p: number) => (p === 3 ? 'other' : 'main');
const allowed = (p: Process) => ownerAdmits(binding === 'none' ? undefined : { owner: binding }, checkout(p));
const active = () => lease !== 0;
const current = () => claimHolds({ claimId: 'claim', revision: history === 'original' ? 0 : 1 }, { claimId: 'claim', revision: 0 });
const evidenceHolds = () => history === 'original';

const recovered = (): Phase => {
  if (phase !== 'claimed' && phase !== 'reserved' && phase !== 'admitted' && phase !== 'saved') return phase;
  const state = abandonedState(phase !== 'claimed', phase === 'saved');
  return state === 'claimed' ? phase : state;
};

export const preflight = (p: Process) => {
  if (!allowed(p) || checked[p - 1]) return;
  checked[p - 1] = true;
};

export const acquire = (p: Process) => {
  if (active() || !checked[p - 1] || !allowed(p)) return;
  if (binding === 'none') binding = checkout(p);
  checked[p - 1] = false;
  lease = p;
  phase = recovered();
};

export const crash = () => {
  if (active()) lease = 0;
};

export const changeHistory = (next: 'revoked' | 'redacted' | 'erased' | 'regranted') => {
  const allowedNext = history === 'original' ? next !== 'regranted'
    : history === 'revoked' ? next === 'regranted' || next === 'erased'
    : next === 'erased';
  if (allowedNext) history = next;
};

const move = (before: Phase, after: Phase) => {
  if (active() && phase === before) phase = after;
};
export const claim = () => move('pending', 'claimed');
export const reserve = () => {
  if (current()) move('claimed', 'reserved');
};
export const saveAnswer = () => move('admitted', 'saved');
export const finish = () => move('published', 'done');
export const discard = () => {
  if (!current() && (phase === 'pending' || phase === 'claimed' || phase === 'reserved' || phase === 'saved')) move(phase, 'discarded');
};

// queue.dispatch has committed a reservation. The second current check in
// convergeOnce is the admission point, before the transport owns the request.
export const admit = () => {
  if (!active() || phase !== 'reserved' || !current() || sends >= 2) return;
  sends += 1;
  phase = 'admitted';
  if (!evidenceHolds()) violation = 'stale dispatch';
  outstanding += 1;
};

// The history commit and queue settlement are separate. After a crash the
// exact existing publication is recognized without a second generation.
export const publish = () => {
  if (!active() || phase !== 'saved' || !current()) return;
  phase = 'published';
  if (!evidenceHolds()) violation = 'stale publication';
};

export const acknowledge = () => {
  if (!active() || phase !== 'uncertain') return;
  outstanding = 0;
  phase = 'pending';
};

export const localOwner = () => !active() || checkout(lease) === binding;
export const currentEvidence = () => violation === 'none';
export const noUnacknowledgedReplay = () => outstanding <= 1;
