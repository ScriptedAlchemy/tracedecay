import type { PluginProjectNavigation, WorkspaceActionResult } from '@t3tools/plugin-api/ui';
import type { ProjectTravel } from '../../../dashboard/src/workspaces/agents/squad/model.ts';
import { createContext, useContext, useMemo, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';

const projectPage = 'tracedecay/workspace/squad';

const Travel = createContext<ProjectTravel | undefined>(undefined);

export function useProjectTravel() {
  return useContext(Travel);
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
  const projects = useSyncExternalStore(navigation?.subscribe ?? idle, navigation?.getSnapshot ?? empty, navigation?.getSnapshot ?? empty);
  const places = useMemo(() => projects.map(({ projectId: id, label }) => ({ id, label, group: environmentId })),
    [projects, environmentId]);
  const current = places.find(place => place.id === projectId);
  const labels = new Map<string, number>();
  for (const project of projects) labels.set(project.label, (labels.get(project.label) ?? 0) + 1);
  const [choice, setChoice] = useState({ navigation, projectId, id: projectId });
  const requested = choice.navigation === navigation && choice.projectId === projectId ? choice.id : projectId;
  const selectedId = projects.some(project => project.projectId === requested) ? requested
    : projects.some(project => project.projectId === projectId) ? projectId : '';
  if (choice.navigation !== navigation || choice.projectId !== projectId || choice.id !== selectedId)
    setChoice({ navigation, projectId, id: selectedId });

  const active = useRef<object | undefined>(undefined);
  const [visit, setVisit] = useState<{
    navigation: PluginProjectNavigation;
    projectId: string;
    result: WorkspaceActionResult | 'pending';
  }>();
  const result = visit && visit.navigation === navigation && visit.projectId === projectId ? visit.result : undefined;
  const pending = result === 'pending';
  useLayoutEffect(() => () => { active.current = undefined; }, [navigation, projectId]);

  async function openProject(destination: string) {
    // Membership can change between the rendered choice and the click. The host
    // independently revalidates access and owns the destination's clean scope.
    if (!navigation || pending || active.current || !destination || destination === projectId) return;
    if (!navigation.getSnapshot().some(project => project.projectId === destination)) {
      setVisit({ navigation, projectId, result: { status: 'refused', reason: 'unavailable' } });
      return;
    }
    const attempt = {};
    active.current = attempt;
    setVisit({ navigation, projectId, result: 'pending' });
    try {
      const result = await navigation.openProject(destination, projectPage);
      if (active.current === attempt) setVisit({ navigation, projectId, result });
    } catch {
      if (active.current === attempt) setVisit({ navigation, projectId, result: { status: 'failed' } });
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

  const travel = current && places.length > 1 ? {
    title: current.label,
    currentId: projectId,
    places,
    visit: (id: string) => { void openProject(id); },
    picker: <button type="button" onClick={() => selector.current?.focus()}>Choose project</button>,
  } : undefined;

  const controls = navigation && <div className="td-project-navigation-controls" aria-busy={pending}>
    <label>Project
      <select ref={selector} value={selectedId} disabled={projects.length === 0 || pending}
        onChange={event => {
          setChoice({ navigation, projectId, id: event.currentTarget.value });
          setVisit(undefined);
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
    <div className="td-project-navigation-content"><Travel value={travel}>{children}</Travel></div>
  </div>;
}
