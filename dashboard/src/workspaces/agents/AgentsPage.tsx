import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { OverviewCard, OverviewGrid } from '../../ui/archetypes/OverviewGrid';
import { ReadFailure } from '../../ui/ReadFailure.tsx';
import { ReadSection, envelopeReadState } from '../../ui/ReadSection.tsx';
import { StateChip, type DomainStateKind } from '../../ui/StateChip.tsx';
import { MeterRow, Panel, WorkspaceHeader } from '../../ui/instrument.tsx';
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
import { activationFor, scopedQueryKey, scopeKey, useScope, type DashboardScope } from '../../data/scope/store.ts';
import type { SessionSelection } from '../sessions/model.ts';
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
import { useStandaloneProjectWork } from './standaloneWorld.ts';
import type { Squad } from './squad/model.ts';
import { SquadView } from './squad/SquadView.tsx';
import { standaloneActorId, standaloneSquad } from './squad/standalone.ts';
import {
  AgentsViewSwitcher,
  agentsViewNote,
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
      className="flex h-full flex-col overflow-auto"
      tabIndex={0}
      role="region"
      aria-label="Agents content"
      onKeyDown={(event) => {
        if (event.key === 'Escape') setInspectedId(null);
      }}
    >
      <WorkspaceHeader path="agents" title="Agents" note={agentsViewNote(view)} />
      <div className="flex flex-wrap items-center gap-2 border-b border-edge-subtle bg-surface-1 pr-2">
        <AgentsViewSwitcher
          active={view}
          onSelect={(next) => {
            setInspectedId(null);
            setView(next);
          }}
        />
      </div>
      <LocalReplay enabled={view === 'squad'}>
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
      </LocalReplay>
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
  return { title: scope.kind === 'project' ? scope.label : 'All projects', picker, places, currentId: current, visit };
}

function StandaloneSquad({ scope, tree, selectedNode, selectNode }: AgentsTreeProps & {
  scope: DashboardScope;
}) {
  const projectWork = useStandaloneProjectWork(scope);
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
        <section className="flex flex-wrap items-center gap-2 px-2 py-1" aria-label="Selected session">
          <SessionPivots session={{ provider: selectedNode.provider, sessionId: selectedNode.session_id }} from="agents" />
          <button type="button" className="td-hit px-2 text-sm" onClick={() => selectNode(null)}>
            Clear selection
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
        ? <ExactTree payload={payload} selectedNode={selectedNode} onSelect={selectNode} />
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
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const toggleExpanded = useCallback((id: string) => {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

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
      <AgentAuthorityRegister authorities={authorities} />

      {/* The hero is the topology: who delegated to whom, by generation. The
        * inspector beside it is workspace-owned and shows only what a hover,
        * focus or selection in the field asked for. */}
      <section aria-label="Delegation topology" className="flex shrink-0 flex-col lg:flex-row">
        <div className="flex min-w-0 flex-1 flex-col gap-2 p-2">
          <Panel
            legend={view === 'timeline' ? 'Delegation timeline · read-only' : 'Delegation topology · read-only'}
            // Withdrawn below `sm`: the register above already prints this
            // reading, and in a fixed-height header the detail wraps over the
            // legend at 320px.
            actions={
              <StateChip kind={hierarchy.kind} detail={hierarchy.detail} className="max-sm:hidden" />
            }
            elevation="well"
            bodyClassName="p-2"
          >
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
                return (
                  <div className="flex min-w-0 flex-col gap-3">
                    {fit !== null && fit.model.marks.length > 0 ? (
                      <>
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
                      </>
                    ) : null}
                    <ExactTree payload={payload} selectedNode={selectedNode} onSelect={selectNode} />
                  </div>
                );
              }}
            </ReadSection>
          </Panel>
        </div>
        <aside
          aria-label="Inspector"
          className="flex w-full shrink-0 flex-col border-t border-edge-subtle bg-surface-1 lg:w-[22rem] lg:border-l lg:border-t-0 xl:w-[24rem]"
        >
          <div className="flex h-8 shrink-0 items-center gap-2.5 border-b border-edge-subtle px-2.5">
            <span className="td-title">Inspector</span>
            <span aria-hidden className="td-rule" />
            <span className="td-legend">
              {subject.kind === 'session'
                ? subject.mode === 'inspecting'
                  ? 'hover · focus'
                  : subject.mode === 'selected'
                    ? 'selection'
                    : 'default'
                : subject.kind === 'bundle'
                  ? 'bundle'
                  : 'idle'}
            </span>
          </div>
          <AgentInspector
            subject={subject}
            model={inspectorModel}
            source={treeAvailable?.source ?? 'session store'}
            diagnostics={diagnosticsForInspector}
            onClearSelection={() => selectNode(null)}
            onToggleExpanded={toggleExpanded}
          />
        </aside>
      </section>

      {/* The exact ledgers the field summarizes, each behind its own read. */}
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
    </>
  );
}

function ExactTree({ payload, selectedNode, onSelect }: {
  payload: AnalyticsSubagentTreePayloadV1;
  selectedNode: AnalyticsSubagentNodeV1 | null;
  onSelect: (node: AnalyticsSubagentNodeV1) => void;
}) {
  return (
    <details
      className="border-t border-edge-subtle pt-2"
      open={payload.nodes.length === 0}
      data-agent-exact-tree={payload.nodes.length}
    >
      <summary className="td-legend min-h-[var(--touch-target-min)] cursor-pointer content-center text-text-secondary hover:text-text-primary">
        exact tree · {payload.sessions_read.toLocaleString()} sessions · keyboard fallback
      </summary>
      <div className="pt-2">
        <SubagentTree
          payload={payload}
          selectedId={selectedNode === null ? null : markId(selectedNode)}
          onSelect={onSelect}
        />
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
