import type { Actor, LinkedWork, PullRequest } from '../model.ts';
import type { Resident } from './residents.ts';

export interface Destination {
  item: LinkedWork;
  residents: Actor[];
}

export function destinations(streets: readonly (readonly Resident[])[]) {
  const places = new Map<string, Destination>();
  for (const street of streets) {
    for (const { actor } of street) {
      const seen = new Set<string>();
      for (const item of actor.work ?? []) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        const entry = places.get(item.id);
        if (!entry) {
          places.set(item.id, { item, residents: [actor] });
          continue;
        }
        entry.residents.push(actor);
        if (
          item.kind === 'pr' &&
          item.snapshot &&
          entry.item.kind === 'pr' &&
          (!entry.item.snapshot ||
            Date.parse(item.snapshot.syncedAt) > Date.parse(entry.item.snapshot.syncedAt))
        ) {
          entry.item = item;
        } else if (!entry.item.title && item.title && item.kind === 'issue') {
          entry.item = item;
        }
      }
    }
  }
  return places;
}

export function boatState({ snapshot }: PullRequest) {
  if (!snapshot) return 'unknown';
  if (snapshot.state !== 'open') return snapshot.state;
  if (snapshot.checks === 'failing' || snapshot.review === 'changes-requested') return 'repair';
  if (snapshot.draft) return 'draft';
  if (snapshot.review === 'approved') return 'approved';
  return 'open';
}

export function workName(item: LinkedWork) {
  return (item.kind === 'pr' ? 'PR ' : 'Issue ') + item.key;
}

export function workStatus(item: LinkedWork) {
  if (item.kind === 'issue') return 'Linked issue · status unavailable';
  if (!item.snapshot) return 'Linked PR · status unavailable';
  const { state, draft, checks, review } = item.snapshot;
  if (state !== 'open') return state === 'merged' ? 'Merged' : 'Closed';
  return [draft ? 'Draft' : 'Open', checks && 'checks ' + checks, review?.replaceAll('-', ' ')]
    .filter(Boolean)
    .join(' · ');
}

export function checkoutLabel(actor: Actor) {
  const checkout = actor.checkout;
  return checkout ? [checkout.name, checkout.branch].filter(Boolean).join(' · ') : '';
}
