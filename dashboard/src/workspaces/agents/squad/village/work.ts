import type { Actor, BoatReport, Issue, LinkedWork, PullRequest } from '../model.ts';
import type { Resident } from './residents.ts';

export interface Destination {
  item: LinkedWork;
  residents: Actor[];
}

function preferPullRequest(candidate: PullRequest, current: PullRequest) {
  const synced = candidate.snapshot && Date.parse(candidate.snapshot.syncedAt);
  const previous = current.snapshot && Date.parse(current.snapshot.syncedAt);
  if (synced !== previous) return synced !== null && (previous === null || synced > previous);
  return (candidate.stack?.layers.length ?? 0) > (current.stack?.layers.length ?? 0);
}

/** A saved link knows the stack, checks and size. The project's list corrects one that is older than its reopening. */
function observedOpen(linked: LinkedWork, { title, snapshot: listed }: PullRequest): LinkedWork {
  if (linked.kind !== 'pr' || !listed) return linked;
  const saved = linked.snapshot;
  if (saved && (saved.state === 'open' || Date.parse(saved.syncedAt) >= Date.parse(listed.syncedAt)))
    return { ...linked, snapshot: { ...saved, ...(listed.author && { author: listed.author }) } };
  return { ...linked, title, snapshot: { ...listed, ...(saved?.linesChanged !== undefined && { linesChanged: saved.linesChanged }) } };
}

export function destinations(streets: readonly (readonly Resident[])[], issues: readonly Issue[] = [],
  pullRequests: readonly PullRequest[] = []) {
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
        if (item.kind === 'pr' && entry.item.kind === 'pr' && preferPullRequest(item, entry.item)) {
          entry.item = item;
        } else if (!entry.item.title && item.title && item.kind === 'issue') {
          entry.item = item;
        }
      }
    }
  }
  for (const item of pullRequests) {
    const linked = places.get(item.id);
    places.set(item.id, linked ? { ...linked, item: observedOpen(linked.item, item) } : { item, residents: [] });
  }
  for (const item of issues) {
    const linked = places.get(item.id);
    places.set(item.id, { item, residents: linked?.residents ?? [] });
  }
  return places;
}

export function activitySummary({ activity, parts }: Extract<BoatReport, { state: 'observed' }>) {
  if (!activity) return 'Activity unavailable';
  const at = parts.find(part => part.part === 'activity')?.observedAt;
  return [
    at == null ? 'Activity time unknown' : 'Activity observed ' + new Date(at).toLocaleString(),
    activity.commentsShown + ' of ' + activity.commentCount + ' comments returned',
    activity.commentsTruncated && 'Comments truncated',
    activity.reviewThreadsTruncated === null ? 'Review threads could not all be read' :
      activity.reviewThreadsTruncated && 'Review threads truncated',
    activity.commits.length + ' of ' + activity.commitCount + ' commit IDs included',
  ].filter(Boolean).join(' · ');
}

/** Without a full roster, a missing link shows only what the loaded threads say. */
export const unlinkedWork = (partial: boolean) => partial ? 'No linked thread among those loaded' : 'No linked thread';

export const failedCI = (item: LinkedWork) =>
  item.kind === 'pr' && item.snapshot?.state === 'open' && item.snapshot.checks === 'failing';

export function boatScales(links: Iterable<Destination>) {
  const counts = new Map<string, number>();
  let largest = 0, smallest = Infinity;
  for (const { item } of links) {
    if (item.kind !== 'pr' || item.snapshot?.state !== 'open') continue;
    const lines = item.snapshot.linesChanged;
    if (lines === undefined || !Number.isSafeInteger(lines) || lines < 0) continue;
    counts.set(item.id, lines);
    largest = Math.max(largest, lines);
    smallest = Math.min(smallest, lines);
  }
  return (id: string) => {
    const lines = counts.get(id);
    if (lines === undefined || largest <= smallest) return 1;
    return 0.7 + 0.44 * (lines - smallest) / (largest - smallest);
  };
}

export function boatState({ snapshot }: PullRequest) {
  if (!snapshot) return 'unknown';
  if (snapshot.state !== 'open') return snapshot.state;
  if (snapshot.checks === 'failing' || snapshot.review === 'changes-requested') return 'repair';
  if (snapshot.draft) return 'draft';
  if (snapshot.review === 'approved') return 'approved';
  return 'open';
}

export function workScope(item: LinkedWork) {
  const host = item.kind === 'pr' && item.linkKey?.host;
  return host && !item.scope.startsWith(host + '/') ? host + '/' + item.scope : item.scope;
}

export function workName(item: LinkedWork) {
  return (item.kind === 'pr' ? 'PR ' : 'Issue ') + item.key;
}

export function workStatus(item: LinkedWork) {
  if (item.kind === 'issue')
    return item.stateName
      ? item.stateName.toLowerCase() === 'open'
        ? 'Open'
        : 'Open · ' + item.stateName
      : 'Linked issue · status unavailable';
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
