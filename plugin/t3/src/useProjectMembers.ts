import { useEffect, useMemo, useState } from 'react';
import type { PluginProjectDestination, PluginProjectNavigation } from '@t3tools/plugin-api/ui';
import type { TravelPlace } from '../../../dashboard/src/workspaces/agents/squad/model.ts';
import { identity, projectMembers, type ProjectMember } from './schema.ts';

type Member = typeof ProjectMember.Type;
type Reader = NonNullable<PluginProjectNavigation['readProject']>;
export type Destination = PluginProjectDestination;
export type ProjectMembers = {
  /** The project incarnation these were read from. */
  readonly generation?: string;
  readonly checkoutId?: string;
  readonly places: readonly TravelPlace[];
  /** What each place sends with a read. Only the host turns it into a folder. */
  readonly selections: ReadonlyMap<string, Pick<Member, 'repository' | 'submodule'>>;
};

const refreshDelay = 60_000, retryDelay = 5_000;
const none: ReadonlyMap<string, ProjectMembers> = new Map();
const memberId = (project: string, key: string) => JSON.stringify([project, key]);

export function memberPlaces(project: Destination, environmentId: string, checkoutId: string | undefined, members: readonly Member[]): ProjectMembers {
  const id = project.projectId;
  const places = members.map(({ key, name, path, within, generation, checkoutId, closed }): TravelPlace => ({
    // Land is kept per group, so a member shares the group of every other place.
    id: memberId(id, key), label: name, group: environmentId, project: id,
    // A replaced project replaces everything inside it.
    generation: JSON.stringify([project.generation, generation]),
    within: within === undefined ? id : memberId(id, within),
    ...(path !== undefined && { path }), ...(checkoutId && { checkoutId }), ...(closed && { closed }),
  }));
  return { ...(project.generation !== undefined && { generation: project.generation }), ...(checkoutId && { checkoutId }), places, selections: new Map(members.filter(member => !member.closed).map(({ key, repository, submodule }) =>
    [memberId(id, key), { ...(repository && { repository }), ...(submodule && { submodule }) }])) };
}

/** The checkouts inside each project. The open project is read first, then its neighbours one at a time. */
export function useProjectMembers(read: Reader | undefined, environmentId: string, current: string, projects: readonly Destination[]) {
  const [held, hold] = useState(none);
  const listed = JSON.stringify(projects.map(({ projectId, label, generation }) => [projectId, label, generation]));
  // Withdraw replaced projects immediately and forget them before comparing fresh replies.
  const retainCurrent = useMemo(() => {
    const generations = new Map(projects.map(project => [project.projectId, project.generation]));
    return (before: ReadonlyMap<string, ProjectMembers>) => {
      const kept = [...before].filter(([id, entry]) => generations.has(id) && generations.get(id) === entry.generation);
      return kept.length === before.size ? before : new Map(kept);
    };
  }, [listed]);
  useEffect(() => {
    if (!read) return hold(none);
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ordered = [...projects].sort((a, b) => Number(b.projectId === current) - Number(a.projectId === current));
    hold(retainCurrent);
    let listing = false;
    async function list() {
      listing = true;
      let again = refreshDelay;
      for (const project of ordered) {
        if (signal.aborted) return;
        const scope = { type: 'project' as const, environmentId, projectId: project.projectId };
        const result = await read!(identity, projectMembers, {}, { scope, signal, deadlineMs: 20000 }).catch(() => undefined);
        if (signal.aborted) return;
        if (result?.ok) {
          const next = memberPlaces(project, environmentId, result.value.checkoutId, result.value.members);
          if (result.value.partial) again = retryDelay;
          hold(before => JSON.stringify([before.get(project.projectId)?.places, before.get(project.projectId)?.checkoutId]) ===
            JSON.stringify([next.places, next.checkoutId]) ? before : new Map(before).set(project.projectId, next));
        } else if (result && (result.code === 'forbidden' || result.code === 'invalid-scope')) {
          // A refusal withdraws the members. A slow or failed read says nothing about them.
          hold(before => {
            if (!before.has(project.projectId)) return before;
            const next = new Map(before);
            next.delete(project.projectId);
            return next;
          });
        }
      }
      listing = false;
      if (!document.hidden) timer = setTimeout(list, again);
    }
    const show = () => {
      if (document.hidden || listing) return;
      clearTimeout(timer);
      timer = setTimeout(list, 0);
    };
    document.addEventListener('visibilitychange', show);
    void list();
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', show);
    };
  }, [read, environmentId, current, retainCurrent]);
  return useMemo(() => read ? retainCurrent(held) : none, [read, held, retainCurrent]);
}
