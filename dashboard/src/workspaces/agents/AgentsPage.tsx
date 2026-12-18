import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import { X } from 'lucide-react';
import './AgentsPage.css';
import { OverviewCard, OverviewGrid } from '../../ui/archetypes/OverviewGrid';
import { ReadFailure } from '../../ui/ReadFailure.tsx';
import { ReadSection, envelopeReadState } from '../../ui/ReadSection.tsx';
import { StateChip, type DomainStateKind } from '../../ui/StateChip.tsx';
import { MeterRow } from '../../ui/instrument.tsx';
import {
  AnalyticsAgentsPayloadV1Schema,
  AnalyticsDiagnosticsPayloadV1Schema,
  AnalyticsUnderusedPayloadV1Schema,
  AnalyticsUsageSummaryV1Schema,
  type AnalyticsAgentUsageV1,
  type AnalyticsSubagentNodeV1,
  type AnalyticsSubagentTreePayloadV1,
} from '../../contracts/generated.ts';
import { fetchProjectEntry, projectRegistryEntryKey, registryReading, useProjectRegistry } from '../../data/query/projectRegistry.ts';
import { useSubagentTree } from '../../data/query/sessionReads.ts';
import { activationFor, scopedQueryKey, scopedWorkspacePath, scopeKey, useScope, type DashboardScope } from '../../data/scope/store.ts';
import type { SessionSelection } from '../sessions/model.ts';
import { useSessionRefresh } from '../sessions/useSessionRefresh.ts';
import { SessionPivots } from '../sessions/SessionPivots.tsx';
import { envelopePayload, useEnvelope } from '../../data/query/useEnvelope.ts';
import { logFraction } from '../../viz/scale.ts';
import { AgentAuthorityRegister } from './AgentAuthorityRegister.tsx';
import { AgentFailureContext } from './AgentFailureContext.tsx';
import { AgentInspector, type DiagnosticsForInspector } from './AgentInspector.tsx';
import { AgentTelemetryRegister } from './AgentTelemetryRegister.tsx';
import { DelegationTimeline } from './DelegationTimeline.tsx';
import { DelegationTopology, type TopologyInteraction } from './DelegationTopology.tsx';
import { SubagentTree } from './SubagentTree.tsx';
import { resolveSubject, retainFoldedSelection } from './agentInspector.ts';
import {
  failureAuthority,
  hierarchyAuthority,
  usageAuthority,
} from './authorityRegister.ts';
import { fitDelegationTopology, markId, type FittedTopology } from './delegationTopology.ts';
import { LocalReplay } from './squad/LocalReplay.tsx';
import { makeStandaloneProjectWork } from './standaloneWorld.ts';
import type { ProjectTravel, Squad } from './squad/model.ts';
import { SquadView } from './squad/SquadView.tsx';
import { writeCodeLocation } from '../code/codeView.ts';
import { standaloneActorId, standaloneSquad } from './squad/standalone.ts';
import {
  AgentsViewSwitcher,
  useAgentsSelection,
  useAgentsView,
  type AgentsSelection,
  type AgentsView,
} from './agentsView.tsx';

const BASE = '/api/plugins/analytics';

export function AgentsPage() {
  const scope = useScope((state) => state.scope);
  return <ScopedAgents key={scopeKey(scope)} scope={scope} />;
}

function ScopedAgents({ scope }: { scope: DashboardScope }) {
  const [view, setView] = useAgentsView();
  const [inspectedId, setInspectedId] = useState<string | null>(null);
  const tree = useSubagentTree();
  useSessionRefresh(tree);
  const payload = envelopePayload(tree.data);
  const available = payload?.available ? payload : null;
  const [selection, setSelection] = useAgentsSelection(
    available ?? (tree.isPending ? 'pending' : 'unavailable'),
  );
  const selectedNode = selection.kind === 'node' ? selection.node : null;
  const selectNode = (node: AnalyticsSubagentNodeV1 | null) =>
    setSelection(node === selectedNode ? null : node);

  return (
    <div
      className="td-agents"
      tabIndex={0}
      role="region"
      aria-label="Agents content"
      onKeyDown={(event) => {
        if (event.key === 'Escape') setInspectedId(null);
      }}
    >
      <div className="td-agents-deck" data-view={view}>
        <AgentsViewSwitcher
          active={view}
          onSelect={(next) => {
            setInspectedId(null);
            setView(next);
          }}
        />
        <LocalReplay enabled={view === 'squad'}>
          <div className="td-agents-reading">
            {selection.kind === 'unresolved' ? (
              <UnresolvedLink
                selection={selection.selection}
                reason={selection.reason}
                truncated={available?.truncated ?? false}
              />
            ) : null}
            {view === 'squad' ? (
              <StandaloneSquad scope={scope} tree={tree} selectedNode={selectedNode} selectNode={selectNode} />
            ) : (
              <ClassicAgents
                tree={tree}
                treeAvailable={available}
                view={view}
                selectedNode={selectedNode}
                selectNode={selectNode}
                inspectedId={inspectedId}
                onInspect={setInspectedId}
              />
            )}
          </div>
        </LocalReplay>
      </div>
    </div>
  );
}

type ClassicView = Exclude<AgentsView, 'squad'>;

interface AgentsTreeProps {
  tree: ReturnType<typeof useSubagentTree>;
  selectedNode: AnalyticsSubagentNodeV1 | null;
  selectNode: (node: AnalyticsSubagentNodeV1 | null) => void;
}

const TREE_READ_DETAILS = {
  loading: 'reading subagent tree',
  transport: 'subagent tree could not be read',
};

function useProjectTravel(scope: DashboardScope, enabled: boolean, leaveSession: () => void) {
  const registry = useProjectRegistry({ enabled });
  const envelope = registry.data?.outcome === 'envelope' ? registry.data.envelope : undefined;
  const data = envelope?.payload;
  const listed = !registry.isError && envelope?.authorization.outcome === 'authorized'
    && (envelope.domain_state === 'ready' || envelope.domain_state === 'partial')
    && envelope.freshness.state === 'fresh' && data?.status === 'ok' ? data.project_tree : null;
  const current = scope.kind === 'project' ? scope.projectId : '';
  const absent = scope.kind === 'project' && scope.activation === 'absent';
  const groups = useMemo(() => absent ? listed?.map(group => ({
    ...group, projects: group.projects.filter(p => p.project_id !== current),
  })) : listed, [absent, current, listed]);
  const projects = groups?.flatMap(group => group.projects) ?? [];
  const client = useQueryClient();
  const trip = useRef<AbortController | null>(null);
  const [notice, setNotice] = useState('');
  useEffect(() => {
    setNotice('');
    return () => trip.current?.abort();
  }, [scope, groups]);

  async function visit(id: string) {
    trip.current?.abort();
    setNotice('');
    if (!id) {
      leaveSession();
      useScope.getState().selectAllProjects();
      return;
    }
    if (!projects.some(project => project.project_id === id)) return;
    const controller = new AbortController();
    trip.current = controller;
    setNotice('Checking project access…');
    try {
      const result = await fetchProjectEntry(id, controller.signal);
      if (controller.signal.aborted || useScope.getState().scope !== scope) return;
      const entry = registryReading(result);
      if (entry.state !== 'measured' || entry.label === null || entry.isActive === null) {
        setNotice(entry.state === 'absent' ? 'Project no longer registered' : 'Project access unavailable');
        return;
      }
      // The scope bar must see this same checked entry on arrival, even on a return trip.
      client.setQueryData(scopedQueryKey(scope, projectRegistryEntryKey(id), '/api/projects'), result);
      leaveSession();
      useScope.getState().selectProject(id, entry.label, activationFor(entry));
    } catch (error) {
      if (!controller.signal.aborted) setNotice(error instanceof Error ? error.message : 'Project access unavailable');
    }
  }
  const places = useMemo(() => groups?.flatMap(group => group.projects.map(p => ({
    id: p.project_id, label: p.label, group: group.label,
  }))) ?? [], [groups]);
  const picker = (
    <label>Travel to
      <select aria-label="Travel to project" className="td-squad-control" style={{ maxWidth: '100%' }}
        value={current} onChange={event => void visit(event.target.value)}>
        <option value="">All projects</option>
        {scope.kind === 'project' && !projects.some(p => p.project_id === current) &&
          <option value={current} disabled>{scope.label}</option>}
        {groups?.map(group => group.projects.length > 0 && (
          <optgroup key={group.projects[0]!.project_id} label={group.label}>
            {group.projects.map(p => (
              <option key={p.project_id} value={p.project_id}>
                {[p.label, p.head_branch, p.project_id].filter(Boolean).join(' · ')}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
      {notice && <small role="status">{notice}</small>}
      {registry.isPending ? <small>Reading projects…</small> : !groups ? <small>Project list unavailable</small>
        : (data?.truncated || data?.summary?.truncated) && <small>Showing part of the project registry</small>}
    </label>
  );
  const readRegion: NonNullable<ProjectTravel['readRegion']> = async (id, query, signal) => {
    if (!projects.some(project => project.project_id === id)) throw new Error('Unknown project');
    const entry = registryReading(await fetchProjectEntry(id, signal));
    if (entry.state !== 'measured' || entry.label === null || entry.isActive === null)
      throw new Error('Project access unavailable');
    const work = makeStandaloneProjectWork({ kind: 'project', projectId: id,
      label: entry.label, activation: activationFor(entry) });
    if (!work) throw new Error('Project index unavailable');
    return work.readMap(query, signal);
  };
  return { title: scope.kind === 'project' ? scope.label : 'All projects', picker, places, currentId: current, visit, readRegion };
}

function StandaloneSquad({ scope, tree, selectedNode, selectNode }: AgentsTreeProps & {
  scope: DashboardScope;
}) {
  const navigate = useNavigate();
  const projectWork = useMemo(() => {
    const work = makeStandaloneProjectWork(scope);
    if (!work) return;
    return {
      ...work,
      pinSymbol(focusId: string) {
        const [path, query] = scopedWorkspacePath(scope, 'code').split('?');
        void navigate(path + '?' + writeCodeLocation(new URLSearchParams(query), { view: 'cortex', focusId }));
      },
    };
  }, [scope, navigate]);
  const reading = tree.data?.outcome === 'envelope' ? tree.data.envelope : null;
  const admitted = reading?.authorization.outcome === 'authorized' &&
    (scope.kind !== 'project' || (scope.activation !== 'absent' && reading.scope.project_id === scope.projectId));
  const model = useMemo<Squad | null>(() => {
    if (!reading || !admitted) return null;
    if (reading.payload.available) return standaloneSquad(scope, reading);
    // A missing session store says nothing about the independently admitted directory.
    if (!projectWork) return null;
    return {
      scope: scopeKey(scope), actors: [], operations: [], requests: [],
      coverage: {
        actors: 'unavailable', operations: 'unavailable', requests: 'unavailable', stale: false,
        reasons: reading.coverage.omission_reasons,
      },
    };
  }, [scope, reading, projectWork, admitted]);
  const projectTravel = useProjectTravel(scope, model !== null || scope.kind === 'project', () => selectNode(null));
  const selectedId = selectedNode === null ? null : standaloneActorId(scope, selectedNode);

  if (!model || !reading) {
    return (
      <>
        {scope.kind === 'project' && projectTravel.picker}
        <ReadSection title="Squad" chrome="centered" state={envelopeReadState(tree.isPending, tree.data, TREE_READ_DETAILS)}>
          {({ payload, coverage }) => <ReadFailure label="Subagent tree unavailable"
            detail={admitted ? payload.error ?? coverage.omission_reasons[0] : undefined} />}
        </ReadSection>
      </>
    );
  }

  const { payload, coverage } = reading;
  return (
    <>
      {selectedNode !== null ? (
        <section className="td-agents-pivots" aria-label="Selected session">
          <SessionPivots session={{ provider: selectedNode.provider, sessionId: selectedNode.session_id }} from="agents" />
          <button
            type="button"
            aria-label="Clear selection"
            title="Clear selection"
            onClick={event => {
              event.currentTarget.closest('.td-agents')?.querySelector<HTMLButtonElement>('[aria-current="page"]')?.focus();
              selectNode(null);
            }}
          >
            <X aria-hidden size={16} />
          </button>
        </section>
      ) : null}
      <SquadView
        key={scope.kind === 'project' ? scope.activation : scope.kind}
        model={model}
        projectTravel={projectTravel}
        projectWork={projectWork}
        selectedId={selectedId}
        onSelect={(id) => {
          const node = payload.nodes.find((candidate) => standaloneActorId(scope, candidate) === id);
          if (node) selectNode(node);
        }}
      />
      {payload.available
        ? <ExactTree
            payload={payload}
            incomplete={model.coverage.actors !== 'complete' || model.coverage.stale}
            selectedNode={selectedNode}
            onSelect={selectNode}
          />
        : <ReadFailure label="Subagent tree unavailable" detail={payload.error ?? coverage.omission_reasons[0]} />}
    </>
  );
}

function ClassicAgents({
  tree: subagentTree, treeAvailable, selectedNode, selectNode, view, inspectedId, onInspect,
}: AgentsTreeProps & {
  treeAvailable: AnalyticsSubagentTreePayloadV1 | null;
  view: ClassicView;
  inspectedId: string | null;
  onInspect: (id: string | null) => void;
}) {
  // The analytics family is envelope-only; every payload decodes with its
  // generated contract schema.
  const usage = useEnvelope(
    ['analytics', 'usage'],
    `${BASE}/usage`,
    AnalyticsUsageSummaryV1Schema,
    // The hook-analytics fold is ~14s against a real store. Once is enough per
    // visit; a refetch interval here would keep a reader's browser and the
    // daemon both busy for no new reading.
    { staleTime: 5 * 60_000 },
  );
  const underused = useEnvelope(
    ['analytics', 'underused'],
    `${BASE}/underused`,
    AnalyticsUnderusedPayloadV1Schema,
  );
  // `/diagnostics` is the only endpoint on this plugin that carries a clock , 
  // `events_per_hour` over the counted window, and the most recent events with
  // their own timestamps. It is also the slowest (it folds the full
  // hook-analytics JSONL), so it lives behind its own boundary and the fast
  // plates render without waiting for it.
  const diagnostics = useEnvelope(
    ['analytics', 'diagnostics'],
    `${BASE}/diagnostics`,
    AnalyticsDiagnosticsPayloadV1Schema,
    { staleTime: 5 * 60_000 },
  );
  // Cheap session-store query, separate from the hook-analytics fold: which
  // managed subagents were delegated to, counted in sessions.
  const agents = useEnvelope(
    ['analytics', 'agents'],
    `${BASE}/agents`,
    AnalyticsAgentsPayloadV1Schema,
  );
  // Refresh session counts with the tree. The event folds and the scan of
  // message text for underused tools stay on their existing read policy.
  useSessionRefresh(agents);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const field = useRef<HTMLElement>(null);
  const inspector = useRef<HTMLDetailsElement>(null);
  const restore = useRef<string | null>(null);

  const treePayload = envelopePayload(subagentTree.data) ?? null;
  // With no hover or selection the inspector defaults to the newest root of
  // the delegation tree, the same leading edge the topology draws first.
  const newestId = newestRootId(treeAvailable);
  const fit = useMemo(
    () => (treeAvailable === null ? null : fitDelegationTopology(treeAvailable, expanded)),
    [treeAvailable, expanded],
  );
  const inspectorModel = useMemo(
    () => fit === null || treeAvailable === null || selectedNode === null
      ? fit?.model ?? EMPTY_MODEL
      : retainFoldedSelection(fit.model, treeAvailable.nodes, selectedNode),
    [fit, treeAvailable, selectedNode],
  );
  const selectedId = selectedNode === null ? null : markId(selectedNode);
  // Expanding replaces the bundle button with session buttons. Restore only
  // when the action actually owned focus, never on a background tree update.
  function toggleExpanded(id: string) {
    const active = field.current?.ownerDocument.activeElement;
    if (active instanceof HTMLButtonElement &&
        (field.current?.contains(active) || inspector.current?.contains(active))) {
      const mark = fit?.model.marks.find(item => item.id === id);
      restore.current = mark?.kind === 'bundle' && mark.members[0] ? markId(mark.members[0]) : id;
    }
    const next = new Set(expanded);
    if (!next.delete(id)) next.add(id);
    setExpanded(next);
  }

  function focusMark(id: string) {
    const buttons = field.current?.querySelectorAll<HTMLButtonElement>('[data-topology-control]');
    const mark = buttons && Array.from(buttons).find(button => button.dataset.topologyId === id);
    const fallback = field.current?.querySelector<HTMLElement>('[role="group"]') ?? inspector.current?.querySelector('summary');
    (mark ?? fallback)?.focus();
  }

  useLayoutEffect(() => {
    if (restore.current !== null) focusMark(restore.current);
    restore.current = null;
  }, [expanded]);

  useLayoutEffect(() => {
    if (inspector.current) inspector.current.open = selectedId !== null;
  }, [selectedId]);

  const select = (id: string) => {
    const node = treeAvailable?.nodes.find((candidate) => markId(candidate) === id);
    if (node) selectNode(node);
  };

  const authorities = [
    usageAuthority(usage.isPending, usage.data),
    hierarchyAuthority(subagentTree.isPending, subagentTree.data),
    failureAuthority(diagnostics.isPending, diagnostics.data),
  ];
  const hierarchy = authorities[1]!;

  // Three different reasons for having nothing to inspect, kept apart: a read
  // still in flight, a store that answered and declared itself unavailable,
  // and a transport that never delivered a reading.
  const subject =
    fit === null
      ? ({
          kind: 'none',
          detail: subagentTree.isPending
            ? 'the delegation tree is still being read'
            : treePayload !== null
              ? `the session store declared itself unavailable${treePayload.error ? `: ${treePayload.error}` : ''}`
              : 'the delegation tree could not be read',
        } as const)
      : resolveSubject(inspectorModel, inspectedId, selectedId, newestId);
  const diagnosticsPayload = envelopePayload(diagnostics.data);
  const diagnosticsForInspector: DiagnosticsForInspector = diagnostics.isPending
    ? { state: 'pending' }
    : diagnosticsPayload === undefined
      ? {
          state: 'refused',
          detail:
            diagnostics.data?.outcome === 'transport'
              ? (diagnostics.data.detail ?? 'analytics diagnostics could not be read')
              : 'analytics diagnostics could not be read',
        }
      : diagnosticsPayload.available === false
        ? { state: 'unavailable' }
        : {
            state: 'read',
            hooks: diagnosticsPayload.recent_hooks,
            truncated: diagnosticsPayload.hook_window.truncated,
          };

  return (
    <>
      <section ref={field} aria-label="Delegation topology" className="td-agents-delegation">
        <div className="td-agents-caption">
          <h2>{view === 'timeline' ? 'Delegation timeline · read-only' : 'Delegation topology · read-only'}</h2>
          <StateChip kind={hierarchy.kind} detail={hierarchy.detail} />
        </div>
        <ReadSection
          title="Delegation edges"
          chrome="centered"
          state={envelopeReadState(subagentTree.isPending, subagentTree.data, TREE_READ_DETAILS)}
        >
          {(envelope) => {
            const payload = envelope.payload;
            if (payload.available === false) {
              return (
                <ReadFailure
                  label="Subagent tree unavailable"
                  detail={payload.error ?? envelope.coverage.omission_reasons[0]}
                />
              );
            }
            if (!fit || fit.model.marks.length === 0) return null;
            return (
              <TopologyRenderer
                view={view}
                fit={fit}
                interaction={{
                  inspectedId,
                  selectedId,
                  onInspect,
                  onSelect: select,
                  expanded,
                  onToggleExpanded: toggleExpanded,
                }}
              />
            );
          }}
        </ReadSection>
      </section>

      <details
        ref={inspector}
        className="td-agents-inspector"
        onKeyDown={event => {
          if (event.key !== 'Escape' || !event.currentTarget.open) return;
          event.currentTarget.open = false;
          if (selectedId !== null) focusMark(selectedId);
          else event.currentTarget.querySelector('summary')?.focus();
        }}
      >
        <summary>
          Inspector
          {subject.kind !== 'none' && <strong>{subject.mark.label}</strong>}
          {subject.kind === 'session' && <span>{subject.mark.node.provider} · {subject.mode}</span>}
        </summary>
        <aside aria-label="Inspector">
          <AgentInspector
            subject={subject}
            model={inspectorModel}
            source={treeAvailable?.source ?? 'session store'}
            diagnostics={diagnosticsForInspector}
            onClearSelection={() => {
              if (selectedId !== null && inspector.current?.contains(document.activeElement)) {
                focusMark(selectedId);
                onInspect(null);
              }
              selectNode(null);
            }}
            onToggleExpanded={toggleExpanded}
          />
        </aside>
      </details>

      {treeAvailable !== null && (
        <ExactTree
          payload={treeAvailable}
          incomplete={hierarchy.kind === 'partial' || hierarchy.kind === 'stale'}
          selectedNode={selectedNode}
          onSelect={selectNode}
        />
      )}

      <details className="td-agents-analytics">
        <summary>Sources, agent groups &amp; telemetry</summary>
        <AgentAuthorityRegister authorities={authorities} />
        <section aria-label="Delegation ledgers" className="shrink-0 border-t border-edge-subtle">
          <OverviewGrid>
            <OverviewCard title="Agent groups">
              <ReadSection
                title="Subagents"
                chrome="centered"
                state={envelopeReadState(agents.isPending, agents.data, {
                  loading: 'reading subagent sessions',
                  transport: 'subagent sessions could not be read',
                })}
              >
                {(envelope) => {
                  const payload = envelope.payload;
                  return payload == null || payload.available === false ? (
                    <ReadFailure
                      label="Subagent sessions unavailable"
                      detail={envelope.coverage.omission_reasons[0]}
                    />
                  ) : (
                    <SubagentSessions rows={payload.by_agent} source={payload.source} />
                  );
                }}
              </ReadSection>
            </OverviewCard>

            <OverviewCard title="Failure context">
              <ReadSection
                title="Failures"
                chrome="centered"
                state={envelopeReadState(diagnostics.isPending, diagnostics.data, {
                  loading: 'reading analytics diagnostics',
                  transport: 'analytics diagnostics could not be read',
                })}
              >
                {(envelope) => {
                  const payload = envelope.payload;
                  return payload.available === false ? (
                    <ReadFailure label="Analytics diagnostics unavailable" />
                  ) : (
                    <AgentFailureContext
                      outcomes={payload.by_outcome}
                      recentEvents={payload.recent_events}
                    />
                  );
                }}
              </ReadSection>
            </OverviewCard>
          </OverviewGrid>
        </section>

        <AgentTelemetryRegister
          usagePending={usage.isPending}
          usageResult={usage.data}
          diagnostics={diagnostics}
          underused={underused}
        />
      </details>
    </>
  );
}

function ExactTree({ payload, incomplete, selectedNode, onSelect }: {
  incomplete: boolean;
  payload: AnalyticsSubagentTreePayloadV1;
  selectedNode: AnalyticsSubagentNodeV1 | null;
  onSelect: (node: AnalyticsSubagentNodeV1) => void;
}) {
  return (
    <details
      className="td-agents-tree"
      open={payload.nodes.length === 0}
      data-agent-exact-tree={payload.nodes.length}
    >
      <summary className="td-legend">
        <span>exact tree · {payload.sessions_read.toLocaleString()} sessions</span>
      </summary>
      <div className="pt-2">
        {incomplete && payload.nodes.length === 0 ? (
          <p className="text-sm">No sessions were returned. Current session coverage is incomplete.</p>
        ) : (
          <SubagentTree
            payload={payload}
            selectedId={selectedNode === null ? null : markId(selectedNode)}
            onSelect={onSelect}
          />
        )}
      </div>
    </details>
  );
}

function TopologyRenderer({
  view,
  fit,
  interaction,
}: {
  view: ClassicView;
  fit: FittedTopology;
  interaction: TopologyInteraction;
}) {
  switch (view) {
    case 'topology':
      return <DelegationTopology fit={fit} interaction={interaction} />;
    case 'timeline':
      return <DelegationTimeline fit={fit} interaction={interaction} />;
    default: {
      const unhandled: never = view;
      return unhandled;
    }
  }
}

function newestRootId(payload: AnalyticsSubagentTreePayloadV1 | null): string | null {
  if (payload === null) return null;
  let newest: { id: string; startedAt: number } | null = null;
  for (const node of payload.nodes) {
    if (node.depth !== 0) continue;
    const startedAt = node.started_at ?? Number.NEGATIVE_INFINITY;
    if (newest === null || startedAt > newest.startedAt) {
      newest = { id: markId(node), startedAt };
    }
  }
  return newest?.id ?? null;
}

function UnresolvedLink({
  selection,
  reason,
  truncated,
}: {
  selection: SessionSelection;
  reason: UnresolvedReason;
  truncated: boolean;
}) {
  const { kind, detail } = UNRESOLVED[reason](selection.sessionId, truncated);
  return (
    <div className="flex flex-wrap items-center gap-2" data-agents-unresolved={reason}>
      <StateChip kind={kind} detail={detail} />
      <SessionPivots session={selection} from="agents" />
    </div>
  );
}

type UnresolvedReason = Extract<AgentsSelection, { kind: 'unresolved' }>['reason'];

const UNRESOLVED: Record<
  UnresolvedReason,
  (sessionId: string, truncated: boolean) => { kind: DomainStateKind; detail: string }
> = {
  pending: (sessionId) => ({
    kind: 'loading',
    detail: `Looking for linked session ${sessionId} in the delegation tree.`,
  }),
  unavailable: (sessionId) => ({
    kind: 'unavailable',
    detail: `Linked session ${sessionId} cannot be placed because the delegation tree is unavailable.`,
  }),
  absent: (sessionId, truncated) => ({
    kind: 'unavailable',
    detail: `Linked session ${sessionId} is not in the delegation tree${truncated ? ' · tree truncated' : ''}.`,
  }),
  ambiguous: (sessionId) => ({
    kind: 'conflicting',
    detail: `Linked session ${sessionId} names more than one session in the delegation tree; choose one in the exact tree.`,
  }),
};

/** The model the inspector is handed before the tree has been read. */
const EMPTY_MODEL = fitDelegationTopology({
  available: true,
  source: '',
  error: null,
  nodes: [],
  sessions_read: 0,
  root_count: 0,
  edge_count: 0,
  max_depth: 0,
  missing_parent_count: 0,
  cycle_count: 0,
  truncated: false,
}).model;

/** Sessions per managed subagent, straight from the session store. A count of
 * delegations, not of work done inside them, that context lives in Loom's
 * per-thread drill-down. */
function SubagentSessions({
  rows,
  source,
}: {
  rows: readonly AnalyticsAgentUsageV1[];
  source: string;
}) {
  if (rows.length === 0) {
    return (
      <p className="text-2xs text-text-muted">
        no subagent sessions are recorded in the session store
      </p>
    );
  }
  const ranked = [...rows].sort((a, b) => b.sessions - a.sessions);
  const ceiling = ranked[0]?.sessions ?? 0;
  return (
    <figure className="flex flex-col gap-1.5">
      <figcaption className="td-legend">
        sessions per managed subagent · source: {source} · log scale
      </figcaption>
      {ranked.map((row) => (
        <MeterRow
          key={row.agent}
          label={row.agent}
          title={row.agent}
          fraction={logFraction(row.sessions, ceiling)}
          value={row.sessions.toLocaleString()}
        />
      ))}
    </figure>
  );
}
