import type { PluginProjectNavigation, WorkspaceActionResult } from '@t3tools/plugin-api/ui';
import { NavigationRefusal, type ProjectTravel } from '../../../dashboard/src/workspaces/agents/squad/model.ts';
import { createContext, useCallback, useContext, useMemo, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';

import { useScopedState } from '../../../dashboard/src/workspaces/agents/squad/scopedState.ts';
import { usePluginActions } from '@t3tools/plugin-api/ui';
import { requireOpened } from './hostUi.ts';
import { mapNotice, noticeScope, readingMap } from './mapNotice.ts';
import { sourceOwner, squadForProject } from './projection.ts';
import { readPages } from './readPages.ts';
import { identity, projectGraph, projectPlaces, projectLand, projectSurvey, readSquad } from './schema.ts';
import { useProjectMembers, type Destination } from './useProjectMembers.ts';

declare const __TRACEDECAY_HAS_ENGINE__: boolean;
const projectPage = 'tracedecay/workspace/squad';
/** A neighbor's roster is bounded to its first threads. Its own workspace reads the rest. */
const regionSquadPages = 4;

// A visit may replace the whole panel. T3 can finish navigation before the destination commits.
let opening: { environmentId: string; projectId: string } | undefined;

export function useProjectArrival(environmentId: string, projectId: string | undefined) {
  const [arrival] = useScopedState(JSON.stringify([environmentId, projectId]), () =>
    opening?.environmentId === environmentId && opening.projectId === projectId ? opening : undefined);
  useLayoutEffect(() => {
    if (arrival && opening === arrival) opening = undefined;
  }, [arrival]);
  return !!arrival;
}

const Travel = createContext<ProjectTravel | undefined>(undefined);
const Settling = createContext(false);

export function useProjectTravel() {
  return useContext(Travel);
}

/** T3 fills a fresh project list in a layout effect. Until the update that follows, an empty list says nothing about access. */
export function useProjectsSettling() {
  return useContext(Settling);
}

const noProjects: ReturnType<PluginProjectNavigation['getSnapshot']> = [];
const empty = () => noProjects;
const idle = () => () => {};

export function ProjectNavigation({ environmentId, projectId, navigation, children }: {
  environmentId: string;
  projectId: string;
  navigation?: PluginProjectNavigation;
  children: ReactNode;
}) {
  const selector = useRef<HTMLSelectElement>(null);
  const projects: readonly Destination[] = useSyncExternalStore(navigation?.subscribe ?? idle,
    navigation?.getSnapshot ?? empty, navigation?.getSnapshot ?? empty);
  const [bound, bind] = useState(navigation);
  useLayoutEffect(() => bind(navigation), [navigation]);
  const settling = !!navigation && bound !== navigation;
  // A new generation renames the region, so a replaced root withdraws its streets and rooms.
  const read = navigation?.readProject;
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
  const [choice, setChoice] = useState({ navigation, projectId, id: projectId });
  const [result, setResult] = useState<WorkspaceActionResult | 'pending'>();
  const sameOwner = choice.navigation === navigation && choice.projectId === projectId;
  const requested = sameOwner ? choice.id : projectId;
  const selectedId = projects.some(project => project.projectId === requested) ? requested
    : projects.some(project => project.projectId === projectId) ? projectId : '';
  if (!sameOwner || choice.id !== selectedId) setChoice({ navigation, projectId, id: selectedId });
  // Removing the capability ends the visit even if T3 later restores the same controller.
  if (!sameOwner) setResult(undefined);

  const active = useRef<object | undefined>(undefined);
  const pending = result === 'pending';
  useLayoutEffect(() => () => { active.current = undefined; }, [navigation, projectId]);

  async function openProject(destination: string) {
    // Membership can change between the rendered choice and the click. The host
    // independently revalidates access and owns the destination's clean scope.
    if (!navigation || pending || active.current || !destination || destination === projectId) return;
    if (!navigation.getSnapshot().some(project => project.projectId === destination)) {
      setResult({ status: 'refused', reason: 'unavailable' });
      return;
    }
    const attempt = { environmentId, projectId: destination };
    opening = attempt;
    active.current = attempt;
    setResult('pending');
    try {
      const outcome = await navigation.openProject(destination, projectPage);
      if (outcome.status !== 'completed' && opening === attempt) opening = undefined;
      if (active.current === attempt) setResult(outcome);
    } catch {
      if (opening === attempt) opening = undefined;
      if (active.current === attempt) setResult({ status: 'failed' });
    } finally {
      if (active.current === attempt) active.current = undefined;
    }
  }

  const message = projects.length === 0 ? 'Project navigation is unavailable.'
    : pending ? 'Opening project…'
    : result?.status === 'failed' ? 'T3 could not open this project. Try again.'
    : result?.status === 'refused' ? result.reason === 'permission-denied'
      ? 'Access to this project was withdrawn.'
      : result.reason === 'unavailable' ? 'This project is no longer available.'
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
  const actions = usePluginActions();
  function requireListed(id: string) {
    if (!navigation?.getSnapshot().some(project => project.projectId === id))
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
    visit: (id: string) => { void openProject(select(id).scope.projectId); },
    picker: <button type="button" onClick={() => selector.current?.focus()}>Choose project</button>,
  } : undefined;

  const controls = navigation && <div className="td-project-navigation-controls" aria-busy={pending}>
    <label>Project
      <select ref={selector} value={selectedId} disabled={projects.length === 0 || pending}
        onChange={event => {
          setChoice({ navigation, projectId, id: event.currentTarget.value });
          setResult(undefined);
        }}>
        {!selectedId && <option value="">{projects.length ? 'Choose a project' : 'Project unavailable'}</option>}
        {projects.map(project => <option key={project.projectId} value={project.projectId}>
          {project.label}{(labels.get(project.label) ?? 0) > 1
            ? ` · ${project.projectId}` : ''}{project.projectId === projectId ? ' (current)' : ''}
        </option>)}
      </select>
    </label>
    <button type="button" disabled={pending || !selectedId || selectedId === projectId}
      onClick={() => { void openProject(selectedId); }}>Visit project</button>
    {message && <p role="status">{message}</p>}
  </div>;
  return <div className="td-project-navigation-shell">
    {controls}
    {saved && <p className="td-project-map-notice" role="status">{saved}</p>}
    <div className="td-project-navigation-content"><Settling value={settling}><Travel value={travel}>{children}</Travel></Settling></div>
  </div>;
}
