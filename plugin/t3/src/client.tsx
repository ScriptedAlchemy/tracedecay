import { useFeatureClient } from '@t3tools/plugin-api/feature-client';
import type { PluginPageProps, UiPlugin, WorkspacePanelProps } from '@t3tools/plugin-api/ui';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { RequestOwner, Squad, MapQuery } from '../../../dashboard/src/workspaces/agents/squad/model.ts';
import { SquadView } from '../../../dashboard/src/workspaces/agents/squad/SquadView.tsx';
import { AdoptedPanel } from './AdoptedPanel.tsx';
import { FileRelationships } from './FileRelationships.tsx';
import { ImpactPanel } from './ImpactPanel.tsx';
import { SummaryPanel } from './SummaryPanel.tsx';
import { squadForProject, threadKey } from './projection.ts';
import { readPages } from './readPages.ts';
import { boatChecks } from './impact.ts';
import { identity, openIssues, readSquad, projectSurvey, threadSurvey, type ThreadSummary } from './schema.ts';
import { backgroundComposerCodec } from './backgroundConsumerComposer.ts';
import { DecisionSearchResult } from './backgroundConsumerResult.tsx';
import { backgroundConsumerSearchSource } from './backgroundConsumerSearch.ts';

declare const __TRACEDECAY_HAS_ENGINE__: boolean;

type PanelState = { selectedId: string | null; focus?: RequestOwner };
const panelStateKey = 'tracedecay.workspace.selection';
const panelLimit = 64;

function restorePanelStates(): Map<string, PanelState> {
  try {
    const entries: unknown = JSON.parse(window.sessionStorage.getItem(panelStateKey) ?? '[]');
    if (Array.isArray(entries)) {
      return new Map(entries.slice(-panelLimit).flatMap(entry =>
        Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'string'
          ? [[entry[0], { selectedId: entry[1] }] as const] : [],
      ));
    }
  } catch {
    // Panel selection remains available in memory when browser storage is unavailable.
  }
  return new Map();
}

const panelStates = restorePanelStates();

function savePanelState(panel: string, state: PanelState) {
  panelStates.delete(panel);
  if (state.selectedId !== null || state.focus) panelStates.set(panel, state);
  const oldest = panelStates.keys().next();
  if (panelStates.size > panelLimit && !oldest.done) panelStates.delete(oldest.value);
  try {
    // Pending request focus is consumed by a panel remount in this document.
    const selections = [...panelStates].flatMap(([scope, { selectedId }]) =>
      selectedId === null ? [] : [[scope, selectedId]],
    );
    if (selections.length) window.sessionStorage.setItem(panelStateKey, JSON.stringify(selections));
    else window.sessionStorage.removeItem(panelStateKey);
  } catch {
    // Keep using the in-memory selection when browser storage is unavailable.
  }
}

function ProjectPanel({ environmentId, projectId, workspace }: {
  environmentId: string;
  projectId: string;
  workspace?: WorkspacePanelProps;
}) {
  const client = useFeatureClient();
  const activity = workspace?.activity;
  const inspect = useRef<((path: string) => void) | null>(null);
  const [compaction, setCompaction] = useState<ThreadSummary['compaction']>();
  const [model, setModel] = useState<Squad | null>(null);
  const [notice, setNotice] = useState<string | null>('Reading project evidence…');
  const current = workspace && model?.actors.find(actor => actor.id === threadKey(workspace.scope.threadId));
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
  const [canInspect, setCanInspect] = useState(false);
  const panel = JSON.stringify([environmentId, projectId, workspace?.scope.threadId]);
  const [returning, setReturning] = useState(() => panelStates.get(panel)?.focus);
  const [selectedId, select] = useState<string | null>(() => panelStates.get(panel)?.selectedId ?? null);
  useEffect(() => {
    if (returning && model) {
      if (panelStates.get(panel)?.focus === returning) savePanelState(panel, { selectedId });
      setReturning(undefined);
    }
  }, [returning, model, panel, selectedId]);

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
            if (!abort.signal.aborted) setNotice(kind === 'conflict' ? changed : offline);
          },
          readPage: async (input, signal) => {
            const result = await client.invoke(identity, readSquad, input, { scope, signal });
            if (!signal.aborted && result.ok && result.value.next) setNotice(updating);
            return result;
          },
        });
        if (abort.signal.aborted) return;
        if (outcome.status === 'cancelled') {
          setNotice(offline);
          return;
        }
        if (outcome.status === 'failed') {
          if (outcome.kind === 'denied' || outcome.kind === 'terminal') {
            revision = undefined;
            setModel(null);
            setCanInspect(false);
            select(null);
            setReturning(undefined);
            savePanelState(panel, { selectedId: null });
            setNotice('Project evidence is unavailable for this project.');
          } else setNotice(outcome.kind === 'conflict' ? changed : offline);
          return;
        }
        setCanInspect(true);
        if (outcome.status === 'busy') {
          setNotice(outcome.state === 'retrying' ? 'Recovering project evidence…' : updating);
          return;
        }
        if (outcome.status === 'complete') {
          setCompaction(outcome.threads.find(thread => thread.threadId === threadId)?.compaction);
          setModel(squadForProject(JSON.stringify([environmentId, projectId]), outcome.threads, outcome.truncated, outcome.actorCount));
        }
        revision = outcome.revision;
        setNotice(null);
      } catch {
        if (!abort.signal.aborted) setNotice(offline);
      } finally {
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

  async function openRequest(owner: RequestOwner) {
    if (!workspace || owner.environmentId !== environmentId || owner.projectId !== projectId)
      throw new Error('This request belongs to a different project.');
    const result = workspace.actions.openResource({
      kind: 'runtime-request', environmentId, threadId: owner.threadId, requestId: owner.requestId,
    });
    if (result.status === 'refused') throw new Error(`T3 declined to open this request (${result.reason}).`);
    if (result.status !== 'completed') throw new Error('T3 could not open this request.');
    savePanelState(panel, { selectedId, focus: owner });
  }

  return <div style={{ minHeight: 0, minWidth: 0, height: '100%', overflow: 'auto', flex: 1 }}>
    {workspace && canInspect && <ImpactPanel scope={workspace.scope} actions={workspace.actions} inspectFile={inspect} work={current?.work ?? []} />}
    {workspace && canInspect && <SummaryPanel scope={workspace.scope} activity={workspace.activity} />}
    {workspace && <AdoptedPanel scope={workspace.scope} activity={workspace.activity} />}
    {workspace && canInspect && !notice && compaction && <p role="status">
      Provider compaction {compaction.status} · <time dateTime={compaction.updatedAt}>
        {new Date(compaction.updatedAt).toLocaleString()}
      </time>
    </p>}
    {notice && <p role="status">{notice}</p>}
    {model && <SquadView
      model={notice ? { ...model, coverage: { ...model.coverage, stale: true } } : model}
      selectedId={selectedId}
      projectWork={{
        ...(__TRACEDECAY_HAS_ENGINE__ && { readMap }),
        ...(workspace && canInspect && !notice && !model.coverage.stale && {
          inspectPath: (path: string) => inspect.current?.(path),
        }),
        async readIssues(signal) {
          const result = await client.invoke(identity, openIssues, {}, {
            scope: { type: 'project', environmentId, projectId }, signal, deadlineMs: 20000,
          });
          if (!result.ok) throw new Error('Project issues unavailable');
          return result.value;
        },
        ...(workspace && current && {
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
        onInspectFile: (actor, path) => { if (actor.id === current.id) inspect.current?.(path); },
      })}
      {...(returning && { returnToRequest: returning })}
      onSelect={id => {
        const next = selectedId === id ? null : id;
        savePanelState(panel, { selectedId: next });
        select(next);
      }}
      {...(workspace && !notice && !model.coverage.stale && { onOpenRequest: openRequest })}
    />}
  </div>;
}

function Panel(props: WorkspacePanelProps) {
  const { environmentId, projectId } = props.scope;
  return <ProjectPanel key={JSON.stringify([environmentId, projectId, props.scope.threadId])}
    environmentId={environmentId} projectId={projectId} workspace={props} />;
}

function ProjectPage({ scope: { environmentId, projectId, threadId }, resultKey }: PluginPageProps) {
  if (!environmentId || !projectId) return <p role="status">Select a project to see its agents.</p>;
  if (resultKey?.startsWith('decision:')) {
    if (!threadId) return <p role="status">Open this decision from a thread.</p>;
    return <DecisionSearchResult key={JSON.stringify([environmentId, projectId, threadId, resultKey])}
      scope={{ environmentId, projectId, threadId }} resultKey={resultKey} />;
  }
  return <ProjectPanel key={JSON.stringify([environmentId, projectId])}
    environmentId={environmentId} projectId={projectId} />;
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
