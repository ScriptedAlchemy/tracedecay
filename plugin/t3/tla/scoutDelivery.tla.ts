// context.ts selectContext and revalidate, after a unique eligible edit.
// One selection, at most two delivery pages, then a second selection.
// Workspace, checkout binding and decision can change independently, once
// each. The host fences the request. This checks the authorization returned
// to the host, not a subsequent send or revocation after authorization.
// The checks are those of contextFence.ts and recall/scout.ts, on the shapes T3 hands them.
import { afterPage, sameCheckout, sameItem, sameWorkspace } from '../src/contextFence.ts';
import { recentScoutEdit } from '../src/recall/scout.ts';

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

const workspace = (revision: number) => ({ revision, cwd: '/work', workspaceRoot: '/work', worktreePath: undefined, branch: 'main' });
const identity = (bound: number) => ({ digest: 'worktree', binding: `binding ${bound}` });
const item = (c: Citation) => ({
  localId: 'scout-decision', sourceId: `decisions/${c.decision}`,
  sourceRevision: `project:${c.evidence}:binding ${c.binding}:worktree:edit`, text: 'decision',
});
const request = { messageId: 'message', runId: 'run', attemptId: 'attempt', phase: 'final' };
const receiptOf = (receipt: Receipt) => ({
  contributorId: 'recall', messageId: receipt === 'other' ? 'another message' : 'message', runId: 'run',
  attemptId: receipt === 'current' ? 'attempt' : 'earlier attempt', phase: 'final',
  sources: receipt === 'unsent' ? [] : ['decisions/0'], status: receipt === 'accepted' ? 'accepted' : 'uncertain',
});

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
  // The edit and the message are half an hour old once it expires.
  if (!recentScoutEdit(0, 0, expired ? 1_800_000 : 0)) {
    phase = 'refused';
    return;
  }
  candidate = { evidence, binding, decision };
  phase = 'check';
}

export function finishRead() {
  if (phase !== 'check') return;
  mismatch = candidate.binding !== binding || candidate.evidence !== evidence;
  if (!sameWorkspace(workspace(evidence), workspace(candidate.evidence)) ||
    !sameCheckout(identity(binding), identity(candidate.binding))) {
    phase = 'refused';
    return;
  }
  if (!selected) {
    selected = candidate;
    phase = 'journal';
    return;
  }
  phase = sameItem(item(candidate), item(selected)) ? 'allowed' : 'refused';
}

// 'current' is the host's own uncertain send. 'other' is a different
// message or contributor. Only another attempt for this message counts.
export function history(receipt: Receipt, cursor: 'end' | 'more' | 'expired') {
  if (phase !== 'journal') return;
  mustRefuse = !['other', 'current', 'unsent'].includes(receipt) ||
    cursor === 'expired' || (secondPage && cursor !== 'end');
  // The second page gives the cursor that led to it.
  const page = { coverage: cursor === 'expired' ? 'expired' : 'complete', nextCursor: cursor === 'more' ? 'page 2' : null,
    items: [{ receipt: receiptOf(receipt) }] };
  const next = afterPage(page, request, 'recall', new Set(secondPage ? ['page 2'] : []));
  if (next === 'refuse') phase = 'refused';
  else if (next === 'end') phase = 'reread';
  else secondPage = true;
}

export const checkoutFence = () => !mismatch || phase === 'refused';
export const freshnessAtLookup = () => !readTooLate || phase === 'refused';
export const journalDecision = () => !selected || mismatch || readTooLate ||
  (mustRefuse ? phase === 'refused' : phase !== 'refused' || JSON.stringify(selected) !== JSON.stringify(candidate));
export const exactCitation = () => phase !== 'allowed' ||
  (selected !== null && JSON.stringify(selected) === JSON.stringify(candidate));
