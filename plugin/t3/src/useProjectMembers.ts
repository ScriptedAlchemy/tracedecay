import { useEffect, useMemo, useState } from 'react';
import type { PluginProjectDestination, PluginProjectNavigation } from '@t3tools/plugin-api/ui';
import type { TravelPlace } from '../../../dashboard/src/workspaces/agents/squad/model.ts';
import { identity, projectMembers, type ProjectMember } from './schema.ts';

type Member = typeof ProjectMember.Type;
type Reader = NonNullable<PluginProjectNavigation['readProject']>;
// Newer hosts name each project incarnation. The pinned SDK predates that field.
export type Destination = PluginProjectDestination & { readonly generation?: string };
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

/**
 * The checkouts inside each project. The open project is read first, then its
 * neighbours one at a time. A project that answers in part is asked again soon,
 * by itself and each time later: T3 refuses some folders for good, and says the
 * same of them as of a worker that is still starting.
 */
export function useProjectMembers(read: Reader | undefined, environmentId: string, current: string, projects: readonly Destination[]) {
  const [held, hold] = useState(none);
  const listed = JSON.stringify(projects.map(({ projectId, label, generation }) => [projectId, label, generation]));
  useEffect(() => {
    if (!read) return hold(none);
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ordered = [...projects].sort((a, b) => Number(b.projectId === current) - Number(a.projectId === current));
    const ids = new Set(ordered.map(project => project.projectId));
    hold(before => [...before.keys()].every(id => ids.has(id)) ? before : new Map([...before].filter(([id]) => ids.has(id))));
    let listing = false;
    const due = new Map<string, number>(), retries = new Map<string, number>();
    async function list() {
      listing = true;
      const now = performance.now(), asked = ordered.filter(({ projectId }) => (due.get(projectId) ?? 0) <= now);
      const partial = new Set<string>();
      for (const project of asked) {
        if (signal.aborted) return;
        const scope = { type: 'project' as const, environmentId, projectId: project.projectId };
        const result = await read!(identity, projectMembers, {}, { scope, signal, deadlineMs: 20000 }).catch(() => undefined);
        if (signal.aborted) return;
        if (result?.ok) {
          const next = memberPlaces(project, environmentId, result.value.checkoutId, result.value.members);
          if (result.value.partial) partial.add(project.projectId);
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
      const ended = performance.now();
      for (const { projectId: id } of asked) {
        const wait = partial.has(id) ? retries.get(id) ?? retryDelay : refreshDelay;
        if (partial.has(id)) retries.set(id, Math.min(wait * 2, refreshDelay));
        else retries.delete(id);
        due.set(id, ended + wait);
      }
      if (!document.hidden && due.size) timer = setTimeout(list, Math.max(0, Math.min(...due.values()) - ended));
    }
    const show = () => {
      if (document.hidden || listing) return;
      clearTimeout(timer);
      due.clear();
      retries.clear();
      timer = setTimeout(list, 0);
    };
    document.addEventListener('visibilitychange', show);
    void list();
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', show);
    };
  }, [read, environmentId, current, listed]);
  // A project replaced under the same ID takes its members with it, before anything is read again.
  return useMemo(() => read ? new Map([...held].filter(([id, { generation }]) =>
    projects.some(project => project.projectId === id && project.generation === generation))) : none, [read, held, listed]);
}
