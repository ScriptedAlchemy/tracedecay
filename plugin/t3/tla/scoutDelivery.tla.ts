// context.ts selectContext and revalidate, after a unique eligible edit.
// One selection, at most two delivery pages, then a second selection.
// Workspace, checkout binding and decision can change independently, once
// each. The host fences the request. This checks the authorization returned
// to the host, not a subsequent send or revocation after authorization.
type Phase = 'lookup' | 'check' | 'journal' | 'reread' | 'allowed' | 'refused';
type Receipt = 'other' | 'current' | 'accepted' | 'uncertain' | 'unsent';
type Citation = { evidence: number; binding: number; decision: number };

let phase: Phase = 'lookup';
let evidence = 0;
let binding = 0;
let decision = 0;
let expired = false;
let candidate: Citation = { evidence: 0, binding: 0, decision: 0 };
let selected: Citation | null = null;
let secondPage = false;
let mustRefuse = false;
let readTooLate = false;
let mismatch = false;

const active = () => phase !== 'allowed' && phase !== 'refused';
export function evidenceChanges() { if (active()) evidence = 1; }
export function rebind() { if (active()) binding = 1; }
export function replaceDecision() { if (active()) decision = 1; }
export function expireEdit() { if (active()) expired = true; }

// The freshness check precedes reading the note. A mutation during that
// read must still be caught at the workspace and checkout recheck.
export function lookup() {
  if (phase !== 'lookup' && phase !== 'reread') return;
  readTooLate = expired;
  if (expired) {
    phase = 'refused';
    return;
  }
  candidate = { evidence, binding, decision };
  phase = 'check';
}

export function finishRead() {
  if (phase !== 'check') return;
  mismatch = candidate.binding !== binding || candidate.evidence !== evidence;
  if (candidate.evidence !== evidence || candidate.binding !== binding) {
    phase = 'refused';
    return;
  }
  if (!selected) {
    selected = candidate;
    phase = 'journal';
    return;
  }
  const sameSource = candidate.evidence === selected.evidence &&
    candidate.binding === selected.binding && candidate.decision === selected.decision;
  phase = sameSource ? 'allowed' : 'refused';
}

// 'current' is the host's own uncertain send. 'other' is a different
// message or contributor. Only another attempt for this message counts.
export function history(receipt: Receipt, cursor: 'end' | 'more' | 'expired') {
  if (phase !== 'journal') return;
  mustRefuse = !['other', 'current', 'unsent'].includes(receipt) ||
    cursor === 'expired' || (secondPage && cursor !== 'end');
  if (cursor === 'expired' || receipt === 'accepted' || receipt === 'uncertain') {
    phase = 'refused';
  } else if (cursor === 'end') {
    phase = 'reread';
  } else if (secondPage) {
    phase = 'refused';
  } else {
    secondPage = true;
  }
}

export const checkoutFence = () => !mismatch || phase === 'refused';
export const freshnessAtLookup = () => !readTooLate || phase === 'refused';
export const journalDecision = () => !selected || mismatch || readTooLate ||
  (mustRefuse ? phase === 'refused' : phase !== 'refused' || JSON.stringify(selected) !== JSON.stringify(candidate));
export const exactCitation = () => phase !== 'allowed' ||
  (selected !== null && JSON.stringify(selected) === JSON.stringify(candidate));
