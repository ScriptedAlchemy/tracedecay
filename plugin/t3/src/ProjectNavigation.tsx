import type { ScreenViewProps, WorkspaceActionResult } from '@t3tools/plugin-api/ui';
import { NavigationRefusal, type ProjectTravel } from '../../../dashboard/src/workspaces/agents/squad/model.ts';
import { useScopedRef, useScopedState } from '../../../dashboard/src/workspaces/agents/squad/scopedState.ts';
import { createContext, useCallback, useContext, useMemo, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';

import { requireOpened } from './hostUi.ts';
import { mapNotice, noticeScope, readingMap } from './mapNotice.ts';
import { sourceOwner, squadForProject } from './projection.ts';
import { readPages } from './readPages.ts';
import { identity, projectGraph, projectPlaces, projectLand, projectSurvey, readSquad } from './schema.ts';
import { useProjectMembers, type Destination } from './useProjectMembers.ts';

declare const __TRACEDECAY_HAS_ENGINE__: boolean;
/** A neighbor's roster is bounded to its first threads. The world reads the rest once it stands there. */
const regionSquadPages = 4;

const Travel = createContext<ProjectTravel | undefined>(undefined);

export function useProjectTravel() {
  return useContext(Travel);
}

/**
 * The projects that T3 lists. T3 fills a fresh list in a layout effect, so the first render that brings one
 * finds it empty. Until the update that follows, the last list stands, and no project seems withdrawn.
 * A fresh list also names every generation anew, so the world has to know that the two lists are of one place.
 */
function useListedProjects({ getSnapshot, subscribe }: ScreenViewProps['travel']['projects']):
  { readonly projects: readonly Destination[]; readonly settling: boolean } {
  const listed = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const [held, hold] = useState({ getSnapshot, listed });
  useLayoutEffect(() => hold({ getSnapshot, listed }), [getSnapshot, listed]);
  const settling = held.getSnapshot !== getSnapshot;
  return { projects: settling ? held.listed : listed, settling };
}

export function ProjectNavigation({ environmentId, place: { projectId, stay, actions }, hand, travel: { projects: list, movingTo, go }, children }:
  Pick<ScreenViewProps, 'environmentId' | 'place' | 'hand' | 'travel'> & { children: ReactNode }) {
  const selector = useRef<HTMLSelectElement>(null);
  const { projects, settling } = useListedProjects(list);
  // A new generation renames the region, so a replaced root withdraws its streets and rooms.
  const read = list.readProject;
  const members = useProjectMembers(read && __TRACEDECAY_HAS_ENGINE__ ? read : undefined, environmentId, projectId, projects);
  const places = useMemo(() => projects.flatMap(({ projectId: id, label, generation }) => {
    const known = members.get(id);
    return [{ id, label, group: environmentId, ...(generation !== undefined && { generation }),
      ...(known?.checkoutId && { checkoutId: known.checkoutId }) }, ...known?.places ?? []];
  }), [projects, environmentId, members]);
  // A place names a project, or one checkout inside it. T3 and the worker check that choice on every read.
  const selections = useRef(members);
  useLayoutEffect(() => { selections.current = members; }, [members]);
  const select = useCallback((id: string) => {
    for (const [project, { selections: held }] of selections.current) {
      const selection = held.get(id);
      if (selection) return { scope: { type: 'project' as const, environmentId, projectId: project }, selection };
    }
    return { scope: { type: 'project' as const, environmentId, projectId: id }, selection: undefined };
  }, [environmentId]);
  const current = places.find(place => place.id === projectId);
  const labels = new Map<string, number>();
  for (const project of projects) labels.set(project.label, (labels.get(project.label) ?? 0) + 1);
  // A choice and the outcome of a trip belong to one stay. What T3 answers after it is dropped.
  const visit = JSON.stringify([environmentId, projectId, stay]);
  const [choice, choose] = useScopedState(visit, () => projectId);
  const [outcome, setOutcome] = useScopedState<WorkspaceActionResult | 'pending' | undefined>(visit, () => undefined);
  const isListed = (id: string) => projects.some(project => project.projectId === id);
  const selectedId = isListed(choice) ? choice : isListed(projectId) ? projectId : '';
  if (choice !== selectedId && choice !== projectId) choose(projectId);
  const attempt = useScopedRef<object | undefined>(visit, () => undefined);
  const pending = outcome === 'pending' || movingTo !== null;

  async function depart(trip: () => Promise<WorkspaceActionResult>) {
    if (pending || attempt.current) return;
    const own = attempt.current = {};
    setOutcome('pending');
    const result = await trip().catch((): WorkspaceActionResult => ({ status: 'failed' }));
    if (attempt.current !== own) return;
    attempt.current = undefined;
    setOutcome(result);
  }
  function openProject(destination: string) {
    if (!destination || destination === projectId) return;
    // Membership can change between the rendered choice and the click. T3 checks access again.
    if (!list.getSnapshot().some(project => project.projectId === destination))
      return setOutcome({ status: 'refused', reason: 'unavailable' });
    void depart(() => go(destination));
  }

  const message = projects.length === 0 ? 'Other projects can’t be listed right now.'
    : pending ? 'Opening project…'
    : outcome?.status === 'failed' ? 'T3 could not open this project. Try again.'
    : outcome?.status === 'refused' ? outcome.reason === 'permission-denied'
      ? 'Access to this project was withdrawn.'
      : outcome.reason === 'unavailable' ? 'This project is no longer available.'
        : 'Project navigation changed. Choose a project again.'
    : null;

  const regionPlaces = useMemo<ProjectTravel['regionPlaces']>(() => read
    ? id => async (query, signal) => {
      const { scope, selection } = select(id);
      const result = await read(identity, projectPlaces, { ...query, ...selection }, { scope, signal, deadlineMs: 20000 });
      return result.ok ? result.value : { state: 'unavailable' };
    } : undefined, [read, select]);
  const readRegionGraph = useMemo<ProjectTravel['readRegionGraph']>(() => read
    ? async (id, query, signal) => {
      const { scope, selection } = select(id);
      const result = await read(identity, projectGraph, { ...query, ...selection }, { scope, signal, deadlineMs: 20000 });
      if (!result.ok) throw new Error('Project structure unavailable');
      return result.value;
    } : undefined, [read, select]);
  const readRegionSquad = useMemo<ProjectTravel['readRegionSquad']>(() => read
    ? async (id, knownRevision, signal) => {
      // Agents belong to the project. Its members have none of their own.
      if (select(id).selection) return { state: 'unavailable' };
      const outcome = await readPages({
        signal, maxPages: regionSquadPages, ...(knownRevision !== undefined && { knownRevision }),
        readPage: (input, signal) => read(identity, readSquad, input, {
          scope: { type: 'project', environmentId, projectId: id }, signal, deadlineMs: 20000,
        }),
      });
      if (outcome.status === 'complete') return { state: 'ready', revision: outcome.revision,
        squad: squadForProject(JSON.stringify([environmentId, id]), outcome.threads, outcome.truncated,
          outcome.actorCount, outcome.lastReplayGap) };
      if (outcome.status === 'failed') return { state: outcome.kind === 'denied' ? 'denied'
        : outcome.kind === 'terminal' ? 'unavailable' : 'waiting' };
      // Saved threads are of unknown age, so a neighbour stays unread until its server has caught up.
      return { state: outcome.status === 'unchanged' ? 'unchanged' : 'waiting' };
    } : undefined, [read, environmentId, select]);
  const readLand = useMemo<ProjectTravel['readLand']>(() => read
    ? async (id, query, signal) => {
      const { scope, selection } = select(id);
      const result = await read(identity, projectLand, { ...query, ...selection }, { scope, signal, deadlineMs: 20000 });
      if (!result.ok) throw new Error('Project land unavailable');
      return result.value;
    } : undefined, [read, select]);
  const saved = useSyncExternalStore(mapNotice.subscribe, () => mapNotice.get(noticeScope(environmentId, projectId)));
  function requireListed(id: string) {
    if (!list.getSnapshot().some(project => project.projectId === id))
      throw new NavigationRefusal('unavailable');
  }
  const openSource = actions?.openSource;
  const travel: ProjectTravel | undefined = current ? {
    ...(openSource && {
      async openSource(id, actor, path) {
        requireListed(id);
        const owner = sourceOwner(actor);
        if (!owner) throw new NavigationRefusal('unavailable');
        const result = await openSource({ kind: 'workspace', environmentId, projectId: id, ...owner, path });
        requireOpened(result);
      },
    }),
    ...(actions && {
      async openRequest({ environmentId, projectId: id, threadId, requestId }) {
        requireListed(id);
        const result = await actions.openRuntimeRequest({ kind: 'runtime-request', environmentId, projectId: id, threadId, requestId });
        requireOpened(result);
      },
    }),
    title: current.label,
    currentId: projectId,
    places,
    settling,
    ...(read && regionPlaces && readRegionGraph && readLand && __TRACEDECAY_HAS_ENGINE__ && {
      regionPlaces, readRegionGraph, readLand, ...(readRegionSquad && { readRegionSquad }),
      async readRegion(id, query, signal) {
        const { scope, selection } = select(id);
        const note = !query.search && !query.filesOnly && !query.branches
          ? readingMap(noticeScope(environmentId, scope.projectId)) : undefined;
        const result = await read(identity, projectSurvey, { ...query, ...selection }, { scope, signal, deadlineMs: 20000 });
        if (note) note(result);
        if (!result.ok) throw new Error('Project streets unavailable');
        return result.value;
      },
    }),
    visit: (id: string) => openProject(select(id).scope.projectId),
    picker: <button type="button" onClick={() => selector.current?.focus()}>Choose project</button>,
  } : undefined;

  const home = hand.at === 'elsewhere' ? hand : undefined;
  return <div className="td-project-navigation-shell">
    <div className="td-project-navigation-controls" aria-busy={pending}>
      <label><span>Project</span>
        <select ref={selector} value={selectedId} disabled={projects.length === 0 || pending}
          onChange={event => {
            choose(event.currentTarget.value);
            setOutcome(undefined);
          }}>
          {!selectedId && <option value="">{projects.length ? 'Choose a project' : 'Project unavailable'}</option>}
          {projects.map(project => <option key={project.projectId} value={project.projectId}>
            {project.label}{(labels.get(project.label) ?? 0) > 1
              ? ` · ${project.projectId}` : ''}{project.projectId === projectId ? ' (current)' : ''}
          </option>)}
        </select>
      </label>
      <button type="button" disabled={pending || !selectedId || selectedId === projectId}
        onClick={() => openProject(selectedId)}>Visit project</button>
      {(home || hand.at === 'returning') && <button type="button" disabled={pending || !home}
        title="Return to this thread’s project" onClick={() => { if (home) void depart(home.back); }}>Return</button>}
      {message && <p role="status">{message}</p>}
    </div>
    {saved && <p className="td-project-map-notice" role="status">{saved}</p>}
    <div className="td-project-navigation-content"><Travel value={travel}>{children}</Travel></div>
  </div>;
}
