import type { BranchTip, RepositorySurvey } from '../model.ts';
import type { DistrictSite, HomeGate } from './coastalDistrict.ts';
import type { Resident } from './residents.ts';

export function tipKind(tip: BranchTip) {
  return tip.current ? 'Current checkout' : tip.checkoutId ? 'Linked worktree' : 'Local branch';
}

export function landingResidents(tip: BranchTip, people: readonly Resident[]) {
  if (!tip.checkoutId || tip.prunable) return [];
  return people.filter(({ actor }) => actor.threadId && !actor.retained && actor.checkout?.id === tip.checkoutId &&
    actor.checkout.branch === tip.name);
}

type Doors = ReadonlyMap<string, { site: DistrictSite; survey: RepositorySurvey }>;
/**
 * T3 authorizes a linked worktree only when it is also a project of its own.
 * The checkout ID in that project's survey is the only proof that both are the same place.
 */
export function worktreeDoor(tip: BranchTip, doors: Doors) {
  if (!tip.checkoutId || tip.current || tip.prunable) return;
  for (const { site, survey } of doors.values())
    if (site.region && survey.checkoutId === tip.checkoutId) return { key: site.key, project: site.region.project };
}

export function worktreeLanding(tips: ReadonlyMap<string, BranchTip>, survey: RepositorySurvey | undefined) {
  if (survey) for (const [key, tip] of tips) if (!tip.current && tip.checkoutId === survey.checkoutId) return key;
}

export function checkoutLandings(survey: RepositorySurvey | undefined, homes: readonly HomeGate[],
  previous: ReadonlyMap<string, number>) {
  const tips = new Map<string, BranchTip>();
  const names = new Map<string, number>();
  const title = (tip: BranchTip) => [tipKind(tip), tip.name ?? 'Detached', tip.worktree].filter(Boolean).join(' · ');
  const gates: HomeGate[] = [];
  const slots = new Map<string, number>();
  if (!survey) return { gates, tips, slots };
  const taken = new Set(homes.map(home => home.slot));
  for (const tip of survey.tips) {
    if (tip.current && (tip.checkoutId !== survey.checkoutId || tip.name !== survey.branch)) continue;
    if (!tip.checkoutId && !tip.name) continue;
    const id = tip.checkoutId ? JSON.stringify(['checkout', tip.checkoutId])
      : JSON.stringify(['branch', survey.checkoutId, tip.name]);
    if (tips.has(id)) continue;
    tips.set(id, tip);
    const name = title(tip);
    names.set(name, (names.get(name) ?? 0) + 1);
    const slot = previous.get(id);
    if (slot !== undefined && !taken.has(slot)) {
      slots.set(id, slot);
      taken.add(slot);
    }
  }
  // Claim existing shore plots before filling holes. Git sorts its enumeration
  // by commit date and prunability, neither of which relocates a worktree.
  let next = 0;
  for (const [id, tip] of tips) {
    let slot = slots.get(id);
    if (slot === undefined) {
      while (taken.has(next)) next++;
      slot = next++;
      slots.set(id, slot);
    }
    const name = title(tip);
    const label = names.get(name)! > 1 ? name + ' · ' + tip.checkoutId : name;
    gates.push({ kind: 'landing', id, label, style: tip.current ? 'forge' : tip.checkoutId ? 'mill' : 'cottage', slot });
  }
  return { gates, tips, slots };
}
