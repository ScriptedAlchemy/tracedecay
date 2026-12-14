import { useFeatureClient } from '@t3tools/plugin-api/feature-client';
import type { PluginPageProps, UiPlugin, WorkspaceActionResult, WorkspacePanelProps, WorkspaceResource } from '@t3tools/plugin-api/ui';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { RequestOwner, Squad, MapQuery, GraphQuery } from '../../../dashboard/src/workspaces/agents/squad/model.ts';
import { operatorVisit } from '../../../dashboard/src/workspaces/agents/squad/village/operatorVisit.ts';
import { SquadView } from '../../../dashboard/src/workspaces/agents/squad/SquadView.tsx';
import { AdoptedPanel } from './AdoptedPanel.tsx';
import { FileRelationships } from './FileRelationships.tsx';
import { ImpactPanel } from './ImpactPanel.tsx';
import { SummaryPanel } from './SummaryPanel.tsx';
import { squadForProject, threadKey } from './projection.ts';
import { readPages } from './readPages.ts';
import { boatChecks } from './impact.ts';
import { identity, openIssues, readSquad, projectSurvey, threadSurvey, projectGraph, threadGraph, type ThreadSummary } from './schema.ts';
import { backgroundComposerCodec } from './backgroundConsumerComposer.ts';
import { DecisionSearchResult } from './backgroundConsumerResult.tsx';
import { backgroundConsumerSearchSource } from './backgroundConsumerSearch.ts';
import './client.css';

declare const __TRACEDECAY_HAS_ENGINE__: boolean;

type RequestIntent = { readonly owner: RequestOwner; completed: boolean; onComplete?: () => void };
const panelStateKey = 'tracedecay.workspace.selection';
const panelLimit = 64;

function restorePanelSelections(): Map<string, string> {
  try {
    const entries: unknown = JSON.parse(window.sessionStorage.getItem(panelStateKey) ?? '[]');
    if (Array.isArray(entries)) {
      return new Map(entries.slice(-panelLimit).flatMap(entry =>
        Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'string'
          ? [[entry[0], entry[1]] as const] : [],
      ));
    }
  } catch {
    // Panel selection remains available in memory when browser storage is unavailable.
  }
  return new Map();
}

const selections = restorePanelSelections();
const requests = new Map<string, RequestIntent>();

function rememberPanelValue<T>(values: Map<string, T>, panel: string, value: T | null) {
  values.delete(panel);
  if (value !== null) values.set(panel, value);
  const oldest = values.keys().next();
  if (values.size > panelLimit && !oldest.done) values.delete(oldest.value);
}

function savePanelSelection(panel: string, selectedId: string | null) {
  // A new selection or revoked access supersedes any outstanding return.
  requests.delete(panel);
  rememberPanelValue(selections, panel, selectedId);
  try {
    if (selections.size) window.sessionStorage.setItem(panelStateKey, JSON.stringify([...selections]));
    else window.sessionStorage.removeItem(panelStateKey);
  } catch {
    // Keep using the in-memory selection when browser storage is unavailable.
  }
}

type ProjectPageProps = PluginPageProps & {
  actions?: {
    openRuntimeRequest(resource: Extract<WorkspaceResource, { kind: 'runtime-request' }>): Promise<WorkspaceActionResult>;
  };
};

function ProjectPanel({ environmentId, projectId, workspace, pageActions }: {
  environmentId: string;
  projectId: string;
  workspace?: WorkspacePanelProps;
  pageActions?: ProjectPageProps['actions'];
}) {
  const client = useFeatureClient();
  const activity = workspace?.activity;
  const inspect = useRef<((path: string) => void) | null>(null);
  const tools = useRef<HTMLDetailsElement | null>(null);
  const inspectionOrigin = useRef<HTMLElement | null>(null);
  const [compaction, setCompaction] = useState<ThreadSummary['compaction']>();
  const [model, setModel] = useState<Squad | null>(null);
  const [warning, setWarning] = useState<string | null>('Reading project evidence…');
  const [paging, setPaging] = useState(false);
  const notice = warning ?? (paging ? 'Refreshing project evidence…' : null);
  const current = workspace && model?.actors.find(actor => actor.id === threadKey(workspace.scope.threadId));
  const operator = workspace && current && model && !notice && !model.coverage.stale
    ? operatorVisit(current, model.actors, workspace)
    : undefined;
  const threadId = workspace?.scope.threadId;
  const readMap = useCallback(async (query: MapQuery, signal: AbortSignal) => {
    const result = threadId
      ? await client.invoke(identity, threadSurvey, query, {
        scope: { environmentId, projectId, threadId }, signal, deadlineMs: 20000,
      })
      : await client.invoke(identity, projectSurvey, query, {
        scope: { type: 'project', environmentId, projectId }, signal, deadlineMs: 20000,
      });
    if (!result.ok) throw new Error('Local Git map unavailable');
    return result.value;
  }, [client, environmentId, projectId, threadId]);
  const readGraph = useCallback(async (query: GraphQuery, signal: AbortSignal) => {
    const result = threadId
      ? await client.invoke(identity, threadGraph, query, {
        scope: { environmentId, projectId, threadId }, signal, deadlineMs: 20000,
      })
      : await client.invoke(identity, projectGraph, query, {
        scope: { type: 'project', environmentId, projectId }, signal, deadlineMs: 20000,
      });
    if (!result.ok) throw new Error('TraceDecay graph unavailable');
    return result.value;
  }, [client, environmentId, projectId, threadId]);
  const [canInspect, setCanInspect] = useState(false);
  const panel = JSON.stringify([environmentId, projectId, workspace?.scope.threadId]);
  const [returning, setReturning] = useState<RequestOwner>();
  const [selectedId, select] = useState<string | null>(() => selections.get(panel) ?? null);
  useLayoutEffect(() => {
    // Only the returning mount can claim focus. The host may still be resolving the handoff.
    const request = requests.get(panel);
    if (!request) return;
    const restore = () => {
      requests.delete(panel);
      setReturning(request.owner);
    };
    if (request.completed) {
      restore();
      return;
    }
    request.onComplete = restore;
    return () => {
      if (request.onComplete === restore) delete request.onComplete;
    };
  }, [panel]);
  useEffect(() => {
    if (returning && model) setReturning(undefined);
  }, [returning, model]);

  useEffect(() => {
    const scope = { type: 'project' as const, environmentId, projectId };
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let scheduledAt = Infinity;
    let busy = false;
    let revision: number | undefined;
    let dirty = false;
    function schedule(delay: number) {
      if (abort.signal.aborted || document.hidden) return;
      if (busy) {
        dirty = true;
        return;
      }
      const due = performance.now() + delay;
      if (scheduledAt <= due) return;
      clearTimeout(timer);
      scheduledAt = due;
      timer = setTimeout(refresh, delay);
    }
    async function refresh() {
      scheduledAt = Infinity;
      if (document.hidden || abort.signal.aborted) return;
      busy = true;
      dirty = false;
      const updating = 'Refreshing project evidence…';
      const offline = 'Project evidence is temporarily unavailable. Retrying…';
      const changed = 'Project evidence changed while loading. Reading the latest revision…';
      try {
        const outcome = await readPages({
          signal: abort.signal,
          ...(revision !== undefined && { knownRevision: revision }),
          onRetry: ({ kind }) => {
            if (!abort.signal.aborted) setWarning(kind === 'conflict' ? changed : offline);
          },
          readPage: async (input, signal) => {
            const result = await client.invoke(identity, readSquad, input, { scope, signal });
            if (!signal.aborted && result.ok && result.value.next) setPaging(true);
            return result;
          },
        });
        if (abort.signal.aborted) return;
        if (outcome.status === 'cancelled') {
          setWarning(offline);
          return;
        }
        if (outcome.status === 'failed') {
          if (outcome.kind === 'denied' || outcome.kind === 'terminal') {
            revision = undefined;
            setModel(null);
            setCanInspect(false);
            select(null);
            setReturning(undefined);
            savePanelSelection(panel, null);
            setWarning('Project evidence is unavailable for this project.');
          } else setWarning(outcome.kind === 'conflict' ? changed : offline);
          return;
        }
        setCanInspect(true);
        if (outcome.status === 'busy') {
          setWarning(outcome.state === 'retrying' ? 'Recovering project evidence…' : updating);
          return;
        }
        if (outcome.status === 'complete') {
          setCompaction(outcome.threads.find(thread => thread.threadId === threadId)?.compaction);
          setModel(squadForProject(JSON.stringify([environmentId, projectId]), outcome.threads, outcome.truncated, outcome.actorCount));
        }
        revision = outcome.revision;
        setWarning(null);
      } catch {
        if (!abort.signal.aborted) setWarning(offline);
      } finally {
        if (!abort.signal.aborted) setPaging(false);
        busy = false;
        schedule(dirty ? 250 : 5000);
      }
    }
    const unsubscribe = activity?.subscribe(() => schedule(250));
    const visibility = () => schedule(0);
    document.addEventListener('visibilitychange', visibility);
    schedule(0);
    return () => {
      abort.abort();
      clearTimeout(timer);
      unsubscribe?.();
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [activity, client, environmentId, projectId, panel, threadId]);

  const requestAction = workspace?.actions.openResource ?? pageActions?.openRuntimeRequest;
  async function openRequest(owner: RequestOwner) {
    const request: RequestIntent = { owner, completed: false };
    setReturning(undefined);
    rememberPanelValue(requests, panel, request);
    try {
      if (!requestAction || owner.environmentId !== environmentId || owner.projectId !== projectId)
        throw new Error('This request belongs to a different project.');
      const action = await requestAction({
        kind: 'runtime-request', environmentId, threadId: owner.threadId, requestId: owner.requestId,
      });
      const result = action.status === 'pending' ? await action.result : action;
      if (result.status === 'refused') throw new Error(`T3 declined to open this request (${result.reason}).`);
      if (result.status !== 'completed') throw new Error('T3 could not open this request.');
      if (requests.get(panel) !== request || ('returnFocus' in result && result.returnFocus === false)) return;
      request.completed = true;
      request.onComplete?.();
    } finally {
      if (!request.completed && requests.get(panel) === request) requests.delete(panel);
    }
  }

  function inspectPath(path: string) {
    const drawer = tools.current;
    if (!drawer || !inspect.current) return;
    const origin = drawer.ownerDocument.activeElement;
    inspectionOrigin.current = origin instanceof HTMLElement && !drawer.contains(origin) &&
      drawer.closest('.td-project-world')?.contains(origin) ? origin : null;
    drawer.open = true;
    inspect.current(path);
  }

  const utilities = workspace && <details className="td-world-tools" ref={tools}
    onToggle={event => {
      const drawer = event.currentTarget;
      if (event.target !== drawer || drawer.open) return;
      const origin = inspectionOrigin.current;
      inspectionOrigin.current = null;
      const { activeElement, body } = drawer.ownerDocument;
      if (origin?.isConnected && (drawer.contains(activeElement) || activeElement === body))
        origin.focus({ preventScroll: true });
    }}>
    <summary>Tools</summary>
    <div className="td-world-tools-content">
      {canInspect && <ImpactPanel scope={workspace.scope} actions={workspace.actions} inspectFile={inspect} work={current?.work ?? []} />}
      {canInspect && <SummaryPanel scope={workspace.scope} activity={workspace.activity} />}
      <AdoptedPanel scope={workspace.scope} activity={workspace.activity} />
      {canInspect && !notice && compaction && <p role="status" className="td-world-compaction">
        Provider compaction {compaction.status} · <time dateTime={compaction.updatedAt}>
          {new Date(compaction.updatedAt).toLocaleString()}
        </time>
      </p>}
    </div>
  </details>;

  return <div className={`td-project-world${model ? '' : ' td-project-world-loading'}`}
    onKeyDownCapture={event => {
      if (event.key !== 'Escape' || !tools.current?.open) return;
      event.preventDefault();
      event.stopPropagation();
      tools.current.open = false;
      tools.current.querySelector<HTMLElement>(':scope > summary')?.focus();
    }}>
    {!model && utilities}
    {notice && <p className="td-project-world-notice" role="status">{notice}</p>}
    {model && <SquadView
      model={warning ? { ...model, coverage: { ...model.coverage, stale: true } } : model}
      selectedId={selectedId}
      utilityControls={utilities}
      projectWork={{
        ...(__TRACEDECAY_HAS_ENGINE__ && { readMap, readGraph }),
        ...(workspace && canInspect && !notice && !model.coverage.stale && {
          inspectPath,
        }),
        async readIssues(signal) {
          const result = await client.invoke(identity, openIssues, {}, {
            scope: { type: 'project', environmentId, projectId }, signal, deadlineMs: 20000,
          });
          if (!result.ok) throw new Error('Project issues unavailable');
          return result.value;
        },
        ...(workspace && current && {
          currentActorId: current.id,
          ...(operator && { operator }),
          linkedHere: (current.work ?? []).filter(w => w.kind === 'pr' && w.linkKey).map(w => w.id),
          async readChecks(item, signal) {
            const link = current.work?.find(w => w.id === item.id);
            if (link?.kind !== 'pr' || !link.linkKey) return { state: 'unlinked' } as const;
            const result = await client.invoke(identity, boatChecks, link.linkKey, {
              scope: workspace.scope, signal, deadlineMs: 20000,
            });
            return result.ok ? result.value : { state: 'unavailable' } as const;
          },
        }),
      }}
      {...(current && selectedId === current.id && canInspect && !notice && !model.coverage.stale && {
        onInspectFile: (actor, path) => { if (actor.id === current.id) inspectPath(path); },
      })}
      {...(returning && { returnToRequest: returning })}
      onSelect={id => {
        const next = selectedId === id ? null : id;
        setReturning(undefined);
        savePanelSelection(panel, next);
        select(next);
      }}
      {...(requestAction && !notice && !model.coverage.stale && { onOpenRequest: openRequest })}
    />}
  </div>;
}

function Panel(props: WorkspacePanelProps) {
  const { environmentId, projectId } = props.scope;
  return <ProjectPanel key={JSON.stringify([environmentId, projectId, props.scope.threadId])}
    environmentId={environmentId} projectId={projectId} workspace={props} />;
}

function ProjectPage({ scope: { environmentId, projectId, threadId }, resultKey, actions }: ProjectPageProps) {
  if (!environmentId || !projectId) return <p role="status">Select a project to see its agents.</p>;
  if (resultKey?.startsWith('decision:')) {
    if (!threadId) return <p role="status">Open this decision from a thread.</p>;
    return <DecisionSearchResult key={JSON.stringify([environmentId, projectId, threadId, resultKey])}
      scope={{ environmentId, projectId, threadId }} resultKey={resultKey} />;
  }
  return <ProjectPanel key={JSON.stringify([environmentId, projectId])}
    environmentId={environmentId} projectId={projectId} pageActions={actions} />;
}
export const uiPlugin = {
  ...identity, target: 'web',
  contributions: [
    { kind: 'workspace.panel', localId: 'agents', Component: Panel },
    { kind: 'view.contribution', surface: 'file.preview.actions', localId: 'file-relationships', Component: FileRelationships },
    { kind: 'navigation.page', localId: 'squad', Component: ProjectPage },
    backgroundConsumerSearchSource,
    { localId: 'background-context', kind: 'composer.context.codec', codec: backgroundComposerCodec },
  ],
} satisfies UiPlugin;
