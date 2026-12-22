import type { PluginProjectDestination, PluginProjectNavigation, WorkspaceActionResult } from '@t3tools/plugin-api/ui';
import type { ProjectTravel } from '../../../dashboard/src/workspaces/agents/squad/model.ts';
import { createContext, useContext, useMemo, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';

import { useHostActions } from './hostUi.ts';
import { sourceOwner, squadForProject } from './projection.ts';
import { placeNames } from '../../../dashboard/src/workspaces/agents/squad/placeNames.ts';
import { classify, readPages } from './readPages.ts';
import { identity, projectGraph, projectPlaces, projectLand, projectSurvey, readSquad } from './schema.ts';

declare const __TRACEDECAY_HAS_ENGINE__: boolean;
const projectPage = 'tracedecay/workspace/squad';
/** A neighbor's roster is bounded to its first threads. Its own workspace reads the rest. */
const regionSquadPages = 4;

const Travel = createContext<ProjectTravel | undefined>(undefined);
const Settling = createContext(false);

export function useProjectTravel() {
  return useContext(Travel);
}

/** T3 fills a fresh project list in a layout effect. Until the update that follows, an empty list says nothing about access. */
export function useProjectsSettling() {
  return useContext(Settling);
}

// Newer hosts name each project incarnation. The pinned SDK predates that field.
type Destination = PluginProjectDestination & { readonly generation?: string };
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
  const places = useMemo(() => projects.map(({ projectId: id, label, generation }) =>
    ({ id, label, group: environmentId, ...(generation !== undefined && { generation }) })),
    [projects, environmentId]);
  const current = places.find(place => place.id === projectId);
  const names = useMemo(() => placeNames(places), [places]);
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
    const attempt = {};
    active.current = attempt;
    setResult('pending');
    try {
      const outcome = await navigation.openProject(destination, projectPage);
      if (active.current === attempt) setResult(outcome);
    } catch {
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

  const read = navigation?.readProject;
  const regionPlaces = useMemo<ProjectTravel['regionPlaces']>(() => read
    ? id => async (query, signal) => {
      const result = await read(identity, projectPlaces, query, {
        scope: { type: 'project', environmentId, projectId: id }, signal, deadlineMs: 20000,
      });
      return result.ok ? result.value : { state: 'unavailable' };
    } : undefined, [read, environmentId]);
  const readRegionGraph = useMemo<ProjectTravel['readRegionGraph']>(() => read
    ? async (id, query, signal) => {
      const result = await read(identity, projectGraph, query, {
        scope: { type: 'project', environmentId, projectId: id }, signal, deadlineMs: 20000,
      });
      if (!result.ok) throw new Error('Project structure unavailable');
      return result.value;
    } : undefined, [read, environmentId]);
  const readRegionSquad = useMemo<ProjectTravel['readRegionSquad']>(() => read
    ? async (id, knownRevision, signal) => {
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
      return { state: outcome.status === 'unchanged' ? 'unchanged' : 'waiting' };
    } : undefined, [read, environmentId]);
  const readLand = useMemo<ProjectTravel['readLand']>(() => read
    ? async (id, query, signal) => {
      const result = await read(identity, projectLand, query, {
        scope: { type: 'project', environmentId, projectId: id }, signal, deadlineMs: 20000,
      });
      if (!result.ok) throw new Error('Project land unavailable');
      return result.value;
    } : undefined, [read, environmentId]);
  const actions = useHostActions();
  function requireListed(id: string) {
    if (!navigation?.getSnapshot().some(project => project.projectId === id))
      throw new Error('This project is no longer available.');
  }
  const openSource = actions?.openSource;
  const travel: ProjectTravel | undefined = current ? {
    ...(openSource && {
      async openSource(id, actor, path) {
        requireListed(id);
        const owner = sourceOwner(actor);
        if (!owner) throw new Error('This agent has no source in T3.');
        const result = await openSource({ kind: 'workspace', environmentId, projectId: id, ...owner, path });
        if (result.status !== 'completed') throw new Error('T3 could not open this file.');
      },
    }),
    ...(actions && {
      async openRequest({ environmentId, projectId: id, threadId, requestId }) {
        requireListed(id);
        const result = await actions.openRuntimeRequest({ kind: 'runtime-request', environmentId, projectId: id, threadId, requestId });
        if (result.status !== 'completed') throw new Error('T3 could not open this request.');
      },
    }),
    title: names.get(projectId)!,
    currentId: projectId,
    places,
    ...(read && regionPlaces && readRegionGraph && readLand && __TRACEDECAY_HAS_ENGINE__ && {
      regionPlaces, readRegionGraph, readLand, ...(readRegionSquad && { readRegionSquad }),
      async readRegion(id, query, signal) {
        const result = await read(identity, projectSurvey, query, {
          scope: { type: 'project', environmentId, projectId: id }, signal, deadlineMs: 20000,
        });
        if (!result.ok) {
          const failure = classify(result);
          throw new Error('Project streets unavailable', failure === 'denied' || failure === 'terminal' ? { cause: 'refused' } : undefined);
        }
        return result.value;
      },
    }),
    visit: (id: string) => { void openProject(id); },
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
          {names.get(project.projectId)}{project.projectId === projectId ? ' (current)' : ''}
        </option>)}
      </select>
    </label>
    <button type="button" disabled={pending || !selectedId || selectedId === projectId}
      onClick={() => { void openProject(selectedId); }}>Visit project</button>
    {message && <p role="status">{message}</p>}
  </div>;
  return <div className="td-project-navigation-shell">
    {controls}
    <div className="td-project-navigation-content"><Settling value={settling}><Travel value={travel}>{children}</Travel></Settling></div>
  </div>;
}
