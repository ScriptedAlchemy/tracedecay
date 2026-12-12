import { useFeatureClient } from '@t3tools/plugin-api/feature-client';
import type { PluginPageProps, UiPlugin, WorkspacePanelProps } from '@t3tools/plugin-api/ui';
import { useEffect, useState } from 'react';
import type { RequestOwner, Squad } from '../../../dashboard/src/workspaces/agents/squad/model.ts';
import { SquadView } from '../../../dashboard/src/workspaces/agents/squad/SquadView.tsx';
import { squadForProject } from './projection.ts';
import { identity, readSquad, type ThreadSummary } from './schema.ts';

let handoff: { panel: string; selectedId: string | null; owner: RequestOwner } | null = null;

function ProjectPanel({ environmentId, projectId, workspace }: {
  environmentId: string;
  projectId: string;
  workspace?: WorkspacePanelProps;
}) {
  const client = useFeatureClient();
  const activity = workspace?.activity;
  const [model, setModel] = useState<Squad | null>(null);
  const [notice, setNotice] = useState<string | null>('Reading project evidence…');
  const panel = JSON.stringify([environmentId, projectId, workspace?.scope.threadId]);
  const [returning, setReturning] = useState(() => handoff?.panel === panel ? handoff : null);
  const [selectedId, select] = useState<string | null>(returning?.selectedId ?? null);
  useEffect(() => {
    if (returning && model) {
      if (handoff === returning) handoff = null;
      setReturning(null);
    }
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
      try {
        const threads: ThreadSummary[] = [];
        let cursor: typeof readSquad.input.Type['cursor'];
        for (let page = 0; page < 32; page++) {
          const result = await client.invoke(identity, readSquad,
            cursor ? { cursor } : revision === undefined ? {} : { knownRevision: revision },
            { scope, signal: abort.signal });
          if (abort.signal.aborted) return;
          if (!result.ok) throw new Error('Project evidence is unavailable.');
          const data = result.value;
          if (data.state === 'updating') throw new Error('Refreshing the project index…');
          if (data.state !== 'unchanged') {
            threads.push(...data.threads);
            if (data.next && page < 31) {
              cursor = data.next;
              continue;
            }
            revision = data.revision;
            setModel(squadForProject(JSON.stringify([environmentId, projectId]), threads, data.next !== null));
          }
          setNotice(null);
          break;
        }
      } catch (error) {
        if (!abort.signal.aborted) {
          revision = undefined;
          setNotice(error instanceof Error ? error.message : 'Project evidence is unavailable.');
        }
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
  }, [activity, client, environmentId, projectId]);

  async function openRequest(owner: RequestOwner) {
    if (!workspace || owner.environmentId !== environmentId || owner.projectId !== projectId)
      throw new Error('This request belongs to a different project.');
    const result = workspace.actions.openResource({
      kind: 'runtime-request', environmentId, threadId: owner.threadId, requestId: owner.requestId,
    });
    if (result.status === 'refused') throw new Error(`T3 declined to open this request (${result.reason}).`);
    if (result.status !== 'completed') throw new Error('T3 could not open this request.');
    handoff = { panel, selectedId, owner };
  }

  return <div style={{ minHeight: 0, minWidth: 0, height: '100%', overflow: 'auto', flex: 1 }}>
    {notice && <p role="status">{notice}</p>}
    {model && <SquadView
      model={notice ? { ...model, coverage: { ...model.coverage, stale: true } } : model}
      selectedId={selectedId}
      {...(returning && { returnToRequest: returning.owner })}
      onSelect={(id) => select((current) => current === id ? null : id)}
      {...(workspace && !notice && { onOpenRequest: openRequest })}
    />}
  </div>;
}

function Panel(props: WorkspacePanelProps) {
  const { environmentId, projectId } = props.scope;
  return <ProjectPanel key={JSON.stringify([environmentId, projectId])}
    environmentId={environmentId} projectId={projectId} workspace={props} />;
}

function ProjectPage({ scope: { environmentId, projectId } }: PluginPageProps) {
  if (!environmentId || !projectId) return <p role="status">Select a project to see its agents.</p>;
  return <ProjectPanel key={JSON.stringify([environmentId, projectId])}
    environmentId={environmentId} projectId={projectId} />;
}
export const uiPlugin = {
  ...identity, target: 'web',
  contributions: [
    { kind: 'workspace.panel', localId: 'agents', Component: Panel },
    { kind: 'navigation.page', localId: 'squad', Component: ProjectPage },
  ],
} satisfies UiPlugin;
