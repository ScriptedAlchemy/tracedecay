import type { PullRequest, BranchTip } from '../model.ts';

export type Wear = 0 | 1 | 2 | 3;
const day = 86400000;
export function age(at: number | null, observed: number) {
  if (at === null || !Number.isFinite(at) || !Number.isFinite(observed) || at > observed) return null;
  return Math.floor((observed - at) / day);
}
export function condition(days: number | null, behind: number | null): Wear {
  const d = days ?? 0,
    b = behind ?? 0;
  return d >= 90 || b >= 100 ? 3 : d >= 45 || b >= 25 ? 2 : d >= 14 || b >= 5 ? 1 : 0;
}
export const wearNames = ['', 'Moss', 'Overgrown', 'In disrepair'];
export const wearGuide =
  'Moss after 14 days or 5 commits behind. Overgrowth at 45 days or 25 commits. Disrepair at 90 days or 100 commits.';

export function branchWear(tip: BranchTip, observedAt: number) {
  if (tip.prunable) return 3;
  if (tip.primary || !tip.name) return 0;
  return condition(age(tip.at, observedAt), tip.behind);
}
export function boatWear({ snapshot }: PullRequest) {
  if (!snapshot || snapshot.state !== 'open') return { level: 0 as Wear, days: null };
  // Stop the clock at the observation, even if a project stays offline for months.
  const days = age(snapshot.updatedAt ? Date.parse(snapshot.updatedAt) : null, Date.parse(snapshot.syncedAt));
  return { level: condition(days, null), days };
}

export function tipLabel(tip: BranchTip, observed: number, baseline: string | null) {
  const days = age(tip.at, observed);
  const against = tip.divergenceRef ?? baseline;
  return [
    wearNames[branchWear(tip, observed)],
    tip.prunable && 'Git marks this worktree prunable',
    tip.primary && 'Base branch',
    !tip.name && 'Detached checkout',
    days !== null && (days === 0 ? 'Commit within a day' : 'Last commit ' + days + 'd ago'),
    tip.behind === null || tip.ahead === null
      ? 'Distance unknown'
      : tip.ahead + ' ahead · ' + tip.behind + ' behind' + (against ? ' ' + against : ''),
  ]
    .filter(Boolean)
    .join(' · ');
}
