import { IdleInstrument } from '../../viz/scene/IdleInstrument';
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import type { ReactNode } from 'react';
import type { EnvelopeResult } from '../../data/query/envelope.ts';
import { useLcmTimeline, useSubagentTree } from '../../data/query/sessionReads.ts';
import { envelopePayload, useEnvelope } from '../../data/query/useEnvelope.ts';
import type { DashboardEnvelopeV1 } from '../../contracts/generated.ts';
import { DEFAULT_TIMELINE_WINDOW } from '../sessions/model.ts';
import { SESSION_PAGE_STALE_TIME, sessionReadStatus, useSessionRefresh } from '../sessions/useSessionRefresh.ts';
import { SessionPivots } from '../sessions/SessionPivots.tsx';
import { StateChip, type DomainStateKind } from '../../ui/StateChip';
import { Legend, Panel, ReadoutBar } from '../../ui/instrument.tsx';
import { cn } from '../../ui/cn';
import { formatCount } from '../../ui/format.ts';
import { ProximityPanel } from '../../viz/proximity/index.ts';
import { projectJourney } from '../../viz/temporal/journey.ts';
import {
  DEFAULT_DENSE_LANE_THRESHOLD,
  fittedWindowFor,
  layoutTemporalScene,
} from '../../viz/temporal/layout.ts';
import { densityIndex, layoutDensity, membershipKey } from '../../viz/temporal/density.ts';
import { layoutSpindle } from '../../viz/temporal/spindle.ts';
import { glyphLabel } from '../../viz/temporal/glyphs.tsx';
import { TemporalScene, type TemporalSceneVariant } from '../../viz/temporal/TemporalScene.tsx';
import type {
  JourneyEventKind,
  JourneyProjection,
  SceneWindow,
  TemporalSceneModel,
} from '../../viz/temporal/types.ts';
import { JOURNEY_EVENT_KINDS } from '../../viz/temporal/types.ts';
import { useReducedMotion } from '../../viz/trace/reducedMotion.ts';
import { BranchNavigator } from './BranchNavigator.tsx';
import {
  LOOM_PARAMS,
  parseLoomRenderer,
  parseLoomSession,
  resolveLoomSession,
  parseHiddenKinds,
  parseLaneSet,
  parseWindow,
  parseZoom,
  serializeHiddenKinds,
  serializeLaneSet,
  serializeWindow,
  toggleInSet,
} from './loomUrl.ts';
import { useLoomProximity, type LoomProximityState } from './loomProximity.ts';
import { ThreadChain } from './ThreadChain.tsx';
import { clampWindow, formatDurationSeconds, formatMoment, isFitted } from './tracks.ts';
import { LoomWeave } from './LoomWeave.tsx';
import { datedStops, supportedJourney } from './weave.ts';
import { useLoomPlayback, usePlaybackCursor } from './useLoomPlayback.ts';
import {
  type AnalyticsSubagentTreePayloadV1,
  LcmSessionPayloadV1Schema,
  type LoomSourceStatusV1,
  type LoomTemporalPayloadV1,
  LoomTemporalPayloadV1Schema,
} from '../../contracts/generated.ts';

/**
 * Loom, the temporal execution field.
 *
 * Time runs left to right. Hierarchy runs down: provider rail, root session,
 * then subagents under their recorded parent. Every coordinate is produced by
 * the pure layout in `viz/temporal`, so the same loaded page draws the same
 * field on every reload and in every renderer; the scene only paints it.
 *
 * What is drawn is what an authority served: session extents from the store,
 * parentage from each session row's own parent columns cross-checked against
 * the subagent tree, commits, timed edits and branch spans from the durable
 * relation rows, the selected session's turns from its loaded transcript page.
 * Return links require a served result or handoff. A child's end is not one.
 */
export function LoomPage() {
  const temporal = useEnvelope(
    ['loom', 'temporal'],
    '/api/loom/temporal?limit=200',
    LoomTemporalPayloadV1Schema,
    { staleTime: SESSION_PAGE_STALE_TIME },
  );
  const timeline = useLcmTimeline('day', DEFAULT_TIMELINE_WINDOW);
  const hierarchy = useSubagentTree();
  useSessionRefresh(temporal);
  useSessionRefresh(timeline);
  useSessionRefresh(hierarchy);
  const proximity = useLoomProximity();
  const [params, setParams] = useSearchParams();
  const selectedId = params.get(LOOM_PARAMS.session);
  const selectedBareId = params.get(LOOM_PARAMS.bareSession);
  const setSelectedId = (id: string | null, message?: string) => {
    const next = new URLSearchParams(params);
    // Scene selection is a qualified lane, superseding any bare deep link.
    next.delete(LOOM_PARAMS.bareSession);
    if (id == null) next.delete(LOOM_PARAMS.session);
    else next.set(LOOM_PARAMS.session, id);
    if (message) next.set(LOOM_PARAMS.event, message);
    else next.delete(LOOM_PARAMS.event);
    next.delete(LOOM_PARAMS.stop);
    setParams(next);
  };

  const busiestDay = useMemo(() => {
    const payload = envelopePayload(timeline.data);
    const buckets = payload?.exists ? payload.buckets : [];
    return buckets.reduce<{ bucket: string; count: number } | null>(
      (max, bucket) => (max == null || bucket.count > max.count ? bucket : max),
      null,
    );
  }, [timeline.data]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <h1 className="sr-only">Loom</h1>
      <TemporalBoundary pending={temporal.isPending} result={temporal.data}>
        {(envelope) => (
          <TemporalBody
            envelope={envelope}
            hierarchy={envelopePayload(hierarchy.data)}
            hierarchyPending={hierarchy.isPending}
            busiestDay={busiestDay}
            timelinePending={timeline.isPending}
            timelineServed={envelopePayload(timeline.data)?.exists === true}
            selectedId={selectedId}
            selectedBareId={selectedBareId}
            selectedEncounterId={proximity.selectedEncounterId}
            proximity={proximity.result}
            proximityEncounters={proximity.encounters}
            onSelect={setSelectedId}
            onSelectEncounter={proximity.selectEncounter}
          />
        )}
      </TemporalBoundary>
    </div>
  );
}

const DEFAULT_WIDTH = 960;
const LABEL_COLUMN = 200;
const NARROW_LABEL_COLUMN = 128;
const RIGHT_GUTTER = 28;

function TemporalBody({
  envelope,
  hierarchy,
  hierarchyPending,
  busiestDay,
  timelinePending,
  timelineServed,
  selectedId,
  selectedBareId,
  selectedEncounterId,
  proximity,
  proximityEncounters,
  onSelect,
  onSelectEncounter,
}: {
  envelope: DashboardEnvelopeV1<LoomTemporalPayloadV1>;
  hierarchy: AnalyticsSubagentTreePayloadV1 | undefined;
  hierarchyPending: boolean;
  busiestDay: { bucket: string; count: number } | null;
  timelinePending: boolean;
  timelineServed: boolean;
  selectedId: string | null;
  selectedBareId: string | null;
  selectedEncounterId: string | null;
  proximity: LoomProximityState['result'];
  proximityEncounters: LoomProximityState['encounters'];
  onSelect: (id: string | null, message?: string) => void;
  onSelectEncounter: (id: string | null) => void;
}) {
  const [params, setParams] = useSearchParams();
  const [width, setWidth] = useState(DEFAULT_WIDTH);
  const { reduced } = useReducedMotion();
  const data = envelope.payload;
  const rows = data.sessions ?? [];

  const selection = useMemo(
    () => resolveLoomSession(rows, parseLoomSession(selectedId, selectedBareId)),
    [rows, selectedId, selectedBareId],
  );
  const selectedLane = useMemo(
    () => selection.kind === 'lane' && Number(selection.row.started_at) > 0
      ? { id: selection.laneId, sessionId: selection.row.session_id }
      : null,
    [selection],
  );

  const chain = useEnvelope(
    ['loom', 'chain', selectedLane?.id ?? 'none'],
    `/api/plugins/hermes-lcm/session/${encodeURIComponent(selectedLane?.sessionId ?? '')}?limit=200`,
    LcmSessionPayloadV1Schema,
    { enabled: selectedLane != null, staleTime: SESSION_PAGE_STALE_TIME },
  );
  useSessionRefresh(chain);
  const chainPayload = envelopePayload(chain.data);
  const chainMessages = chainPayload?.exists === false ? undefined : chainPayload?.messages;
  const playback = useLoomPlayback(selectedLane?.id ?? null, chainMessages);

  const hierarchyState: 'loading' | 'loaded' | 'unavailable' = hierarchyPending
    ? 'loading'
    : hierarchy?.available && !hierarchy.error
      ? 'loaded'
      : 'unavailable';

  const projection = useMemo(
    () =>
      supportedJourney(projectJourney({
        temporal: data,
        hierarchy: hierarchy ?? null,
        hierarchyState,
        selected:
          selectedLane && chainMessages
            ? { laneId: selectedLane.id, messages: chainMessages }
            : null,
        encounters: proximityEncounters,
      })),
    [data, hierarchy, hierarchyState, selectedLane, chainMessages, proximityEncounters],
  );

  const collapsedParam = params.get(LOOM_PARAMS.collapsed);
  const expandedParam = params.get(LOOM_PARAMS.expanded);
  const hiddenParam = params.get(LOOM_PARAMS.hidden);
  const collapsed = useMemo(() => parseLaneSet(collapsedParam), [collapsedParam]);
  const expanded = useMemo(() => parseLaneSet(expandedParam), [expandedParam]);
  const hiddenKinds = useMemo(() => parseHiddenKinds(hiddenParam), [hiddenParam]);
  const stops = useMemo(
    () => selectedLane ? [] : datedStops(projection).filter(event => !hiddenKinds.has(event.kind)),
    [projection, selectedLane, hiddenKinds],
  );
  const page = usePlaybackCursor(stops, LOOM_PARAMS.stop);
  const pageEvent = page.state.followLive ? null : stops[page.cursor];
  const reveal = playback.reveal ?? (pageEvent
    ? { time: pageEvent.time, laneId: pageEvent.laneId, sequence: pageEvent.sequence }
    : null);
  const fullWindow = useMemo(() => fittedWindowFor(projection.extent), [projection.extent]);
  const requestedWindow = parseWindow(params.get(LOOM_PARAMS.window));
  const window: SceneWindow =
    requestedWindow && projection.extent
      ? clampWindow(requestedWindow, projection.extent)
      : fullWindow;
  const following = projection.extent ? isFitted(window, projection.extent) : true;
  const zoom = selectedLane ? 'event' : parseZoom(params.get(LOOM_PARAMS.zoom));
  const renderer = parseLoomRenderer(params.get(LOOM_PARAMS.renderer));

  const [pane, setPane] = useState<'branches' | 'controls' | 'evidence' | null>(null);
  const returnTo = useRef<string | null>(null);
  const sceneRoot = useRef<HTMLDivElement>(null);
  const canDraw = useMemo(() =>
    typeof CanvasRenderingContext2D !== 'undefined' && typeof ResizeObserver !== 'undefined'
    && !!document.createElement('canvas').getContext('2d'), []);
  const hasScene = canDraw && projection.lanes.length > 0 && !selectedEncounterId
    && (selection.kind === 'none' || selectedLane != null);
  const showingWeave = hasScene && renderer === 'weave' && !pane;
  useLayoutEffect(() => {
    if (showingWeave && returnTo.current) {
      sceneRoot.current?.querySelector<HTMLElement>(`[data-loom-pane="${returnTo.current}"]`)?.focus();
      returnTo.current = null;
    }
  }, [showingWeave]);
  const sceneWindow = showingWeave ? fullWindow : window;
  const selectedEventId = playback.active && !playback.state.followLive
    ? `msg:${selectedLane?.id ?? ''}:${playback.active.id}`
    : pageEvent?.id ?? null;
  const baseModel = useMemo(
    () =>
      layoutTemporalScene(projection, {
        viewport: {
          width,
          left: width < 480 ? NARROW_LABEL_COLUMN : LABEL_COLUMN,
          right: RIGHT_GUTTER,
          window: sceneWindow,
        },
        zoom,
        branches: { collapsed, expanded },
        selectedLaneId: selectedLane?.id ?? null,
        selectedEventId,
        reveal,
        hiddenKinds,
        denseLaneThreshold: DEFAULT_DENSE_LANE_THRESHOLD,
      }),
    [projection, width, sceneWindow, zoom, collapsed, expanded, selectedLane, selectedEventId, reveal, hiddenKinds],
  );
  // The index reads only the page, the bundle membership (keyed, since
  // `model` changes with every window), the filters and the cursor; a window
  // change re-bins it and nothing more.
  const membership = membershipKey(baseModel);
  const index = useMemo(() => showingWeave ? null : densityIndex(projection, baseModel, { reveal, hiddenKinds }),
    [showingWeave, projection, membership, reveal, hiddenKinds]);
  // Density keeps lane/order rows as its collision identity. A curved Y must
  // not make every event look like a new, uncongested row.
  const density = useMemo(() => index && layoutDensity(index, baseModel), [index, baseModel]);
  const model = useMemo(() => renderer === 'weave'
    ? layoutSpindle(projection, baseModel, {
      reveal, hiddenKinds,
      selectedLaneId: selectedLane?.id ?? null,
      selectedEventId,
    })
    : baseModel,
  [renderer, projection, baseModel, reveal, hiddenKinds, selectedLane, selectedEventId]);

  const update = (mutate: (next: URLSearchParams) => void) => {
    const next = new URLSearchParams(params);
    mutate(next);
    setParams(next, { replace: true });
  };
  const setWindow = (next: SceneWindow | null) =>
    update((search) => {
      if (next == null || (projection.extent && isFitted(next, projection.extent))) {
        search.delete(LOOM_PARAMS.window);
      } else {
        search.set(LOOM_PARAMS.window, serializeWindow(next));
      }
    });
  const toggleBranch = (laneId: string) =>
    update((search) => {
      const lane = model.lanes.find((candidate) => candidate.id === laneId);
      const depth = projection.lanes.find((candidate) => candidate.id === laneId)?.depth ?? 0;
      if (model.denseDepth !== null && depth === model.denseDepth) {
        // On a dense page this level starts collapsed; the explicit sets record
        // the reader's departure from that default in either direction.
        const currentlyCollapsed = lane?.kind === 'bundle';
        const nextExpanded = new Set(expanded);
        const nextCollapsed = new Set(collapsed);
        if (currentlyCollapsed) {
          nextExpanded.add(laneId);
          nextCollapsed.delete(laneId);
        } else {
          nextExpanded.delete(laneId);
          nextCollapsed.add(laneId);
        }
        writeSet(search, LOOM_PARAMS.expanded, nextExpanded);
        writeSet(search, LOOM_PARAMS.collapsed, nextCollapsed);
        return;
      }
      writeSet(search, LOOM_PARAMS.collapsed, toggleInSet(collapsed, laneId));
    });
  const toggleKind = (kind: JourneyEventKind) =>
    update((search) => {
      const next = serializeHiddenKinds(toggleInSet(hiddenKinds, kind));
      if (next == null) search.delete(LOOM_PARAMS.hidden);
      else search.set(LOOM_PARAMS.hidden, next);
    });
  const setZoom = (next: 'workstream' | 'agent') =>
    update((search) => {
      if (next === 'agent') search.delete(LOOM_PARAMS.zoom);
      else search.set(LOOM_PARAMS.zoom, next);
    });
  const setRenderer = (next: TemporalSceneVariant) =>
    update((search) => {
      if (next === 'weave') search.delete(LOOM_PARAMS.renderer);
      else search.set(LOOM_PARAMS.renderer, next);
    });
  const selectEvent = (eventId: string) => {
    const node = model.nodes.find((candidate) => candidate.id === eventId);
    if (!node) return;
    switch (node.kind) {
      case 'message_user':
      case 'message_assistant':
      case 'message_other':
      case 'tool_call': {
        if (node.laneId !== selectedLane?.id) {
          onSelect(node.laneId);
          return;
        }
        const index = playback.frames.findIndex((frame) => frame.id === node.ref);
        if (index >= 0) {
          playback.setState({ ...playback.state, cursor: index, playing: false, followLive: false });
        }
        return;
      }
      case 'spawn':
        onSelect(node.ref);
        return;
      case 'session_start':
      case 'session_end':
      case 'commit':
      case 'file_edit':
      case 'pull_request':
      case 'test_run':
        if (node.laneId !== selectedLane?.id) onSelect(node.laneId);
        return;
      default: {
        const exhaustive: never = node.kind;
        return exhaustive;
      }
    }
  };

  if (data.available === false) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-8">
        <div className="flex max-w-sm flex-col items-center gap-3 text-center">
          {envelope.domain_state === 'loading' ? (
            <StateChip kind="loading" detail="session store opening" />
          ) : (
            <StateChip kind="unknown" detail="The daemon reported its session store unavailable." />
          )}
        </div>
      </div>
    );
  }

  const commitStatus =
    data.source_statuses.find((source) => source.id === 'session_commit') ?? null;
  const branchStatus =
    data.source_statuses.find((source) => source.id === 'branch_worktree') ?? null;
  const measuredEnds = projection.stats.lanes - projection.stats.openEnded;
  const selectedJourneyLane = selectedLane
    ? projection.lanes.find((lane) => lane.id === selectedLane.id) ?? null
    : null;

  const threadEvidence = (
    <>
      {selection.kind === 'lane' && selectedLane ? (
        <SessionPivots
          session={{ provider: selection.row.provider, sessionId: selection.row.session_id }}
          from="loom"
        />
      ) : null}
      {selectedJourneyLane ? (
        <ThreadChain
          thread={selectedJourneyLane}
          chainPending={chain.isPending}
          chain={chain.data}
          playback={playback}
          summaryNodes={chainPayload?.exists === false ? [] : chainPayload?.summary_nodes ?? []}
          totalMessages={chainPayload?.exists === false ? 0 : chainPayload?.counts.message_count ?? 0}
          hasMoreMessages={
            chainPayload?.exists === false
              ? false
              : (chainPayload?.has_more_messages ?? false) || chainPayload?.next_cursor != null
          }
          hasMoreSummaryNodes={chainPayload?.exists === false ? false : chainPayload?.has_more_summary_nodes ?? false}
          relations={{
            commits: data.commits.filter(
              (commit) => commit.provider === selectedJourneyLane.provider && commit.session_id === selectedJourneyLane.sessionId,
            ),
            editedFiles: data.edited_files.filter(
              (file) => file.provider === selectedJourneyLane.provider && file.session_id === selectedJourneyLane.sessionId,
            ),
            branchSpans: data.branch_spans.filter(
              (span) => span.provider === selectedJourneyLane.provider && span.session_id === selectedJourneyLane.sessionId,
            ),
            commitStatus,
            branchStatus,
          }}
          onReturn={() => { onSelect(null); if (pane === 'evidence') setPane(null); }}
        />
      ) : null}
    </>
  );
  const branchTree = (
    <BranchNavigator
      projection={projection}
      model={model}
      selectedLaneId={selectedLane?.id ?? null}
      onSelect={id => {
        onSelect(id);
        if (pane === 'branches') setPane(null);
      }}
      onToggle={toggleBranch}
    />
  );
  if (showingWeave) {
    const chainStatus = !selectedLane ? null : chain.isPending ? 'Reading transcript'
      : chain.data?.outcome === 'transport' ? `Transcript · ${chain.data.state}`
      : !chainPayload ? 'Transcript unavailable'
      : chainPayload.exists === false ? 'No transcript recorded'
      : playback.eventMissing ? 'This turn is outside the loaded page.'
      : playback.frames.length === 0 ? 'No turns on this loaded page'
      : chain.data?.outcome === 'envelope' ? `Transcript · ${sessionReadStatus(chain.data.envelope)}` : null;
    return (
      <div ref={sceneRoot} className="flex min-h-full flex-col flex-1">
        <LoomWeave
          model={model}
          projection={projection}
          lane={selectedJourneyLane}
          playback={playback}
          page={page}
          events={stops}
          reduced={reduced}
          full={fullWindow}
          window={requestedWindow ? window : null}
          coverage={`${projection.stats.lanes} sessions loaded${data.total ? ' of ' + formatCount(data.total) : ''} · ${sessionReadStatus(envelope)}`}
          chainStatus={chainStatus}
          onSelect={onSelect}
          onWindow={setWindow}
          onTail={() => update(search => {
            search.delete(LOOM_PARAMS.window);
            search.delete(LOOM_PARAMS.stop);
            search.delete(LOOM_PARAMS.event);
          })}
          open={next => { returnTo.current = next; setPane(next); }}
        />
      </div>
    );
  }
  const closePane = () => {
    setPane(null);
    if (renderer !== 'weave') setRenderer('weave');
  };
  const exit = hasScene && (
    <button type="button" className="td-hit shrink-0 self-start px-3 text-sm text-accent"
      autoFocus={pane != null} onClick={closePane}>← Back to weave</button>
  );
  if (hasScene && (pane === 'branches' || (pane === 'evidence' && selectedJourneyLane))) {
    return (
      <div className="flex min-h-0 flex-1 flex-col gap-3 p-3"
        onKeyDown={e => { if (e.key === 'Escape') closePane(); }}>
        {exit}
        <div className="min-h-0 overflow-auto">
          {pane === 'branches' ? branchTree : threadEvidence}
        </div>
      </div>
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col"
      onKeyDown={e => { if (hasScene && e.key === 'Escape' && !e.defaultPrevented) closePane(); }}>
      {exit}
      {!selectedLane && projection.lanes.length > 0 && (
        <ReadoutBar
          label="Field readings"
          elevation="raised"
          items={[
            {
              label: 'sessions',
              value: projection.stats.lanes.toLocaleString(),
              note: data.total ? `of ${formatCount(data.total)} in store` : undefined,
            },
            {
              label: 'agents',
              value: projection.stats.lanes.toLocaleString(),
              note: `${formatCount(projection.stats.subagents)} included subagents · unique within this loaded page`,
            },
            { label: 'messages', value: formatCount(projection.stats.messages) },
            {
              label: 'measured extent',
              value: `${measuredEnds}/${projection.stats.lanes}`,
              note: 'recorded end or last-message observation',
              fraction: projection.stats.lanes > 0 ? measuredEnds / projection.stats.lanes : null,
            },
            {
              label: 'window',
              value: formatDurationSeconds(window.end - window.start),
              note: following ? 'fitted to the loaded page' : `${formatMoment(window.start)} – ${formatMoment(window.end)}`,
            },
            {
              label: 'busiest day',
              value: busiestDay ? formatCount(busiestDay.count) : '—',
              note: busiestDay
                ? busiestDay.bucket
                : timelinePending
                  ? 'timeline loading'
                  : timelineServed
                    ? 'no dated activity in the loaded window'
                    : 'timeline read failed',
            },
          ]}
        />
      )}

      <div
        role="region"
        aria-label="Loom content"
        tabIndex={0}
        className={cn('flex min-h-0 flex-1 flex-col gap-2 overflow-auto px-3 py-1 [scrollbar-gutter:stable]')}
      >
        {selection.kind === 'lane' && !selectedLane && (
          <div className="flex flex-wrap items-center gap-2">
            <StateChip kind="partial" detail="The selected session has no usable start time. Open it in Sessions to inspect its transcript." />
            <SessionPivots session={{ provider: selection.row.provider, sessionId: selection.row.session_id }} from="loom" />
          </div>
        )}
        {selection.kind === 'outside_page' || selection.kind === 'ambiguous' ? (
          <div className="flex flex-wrap items-center gap-2">
            {selection.kind === 'outside_page' ? (
              <StateChip
                kind="unavailable"
                detail="Selected session is outside this loaded page; choose a retained session."
              />
            ) : (
              <StateChip
                kind="conflicting"
                detail={`Linked session ${selection.selection.sessionId} names ${selection.count} sessions on this loaded page; choose one in the field.`}
              />
            )}
            <SessionPivots session={selection.selection} from="loom" />
          </div>
        ) : null}

        {projection.lanes.length === 0 ? (
          <EmptyField undated={projection.stats.undated} rows={rows.length} total={data.total} />
        ) : (
          <>
            <FieldControls
              renderer={renderer}
              onRenderer={setRenderer}
              following={following}
              onReturnToTail={() => setWindow(null)}
              zoom={zoom}
              onZoom={setZoom}
              projection={projection}
              model={model}
              hiddenKinds={hiddenKinds}
              onToggleKind={toggleKind}
              selected={selectedLane != null}
            />
            <TemporalScene
              variant={renderer}
              model={model}
              ariaLabel={fieldDescription(projection, model)}
              density={density}
              fullWindow={fullWindow}
              reducedMotion={reduced}
              onMeasure={setWidth}
              onWindowChange={setWindow}
              onSelectLane={onSelect}
              onSelectEvent={selectEvent}
              onToggleBranch={toggleBranch}
              onSelectEncounter={onSelectEncounter}
            />
            <p className="text-3xs text-text-muted">
              Session hierarchy:{' '}
              {hierarchyPending
                ? 'loading'
                : !hierarchy?.available || hierarchy.error
                  ? 'unavailable'
                  : `${hierarchy.truncated ? 'partial' : 'loaded'} · ${hierarchy.missing_parent_count} missing parents · ${hierarchy.cycle_count} cycles`}
              . Tool calls and pull requests sit on every lane at the time their host
              recorded them; a managed test run sits on the lane of the session that
              requested it, at its recorded start, with its recorded outcome. A fork leaves the parent on its spawning tool call, graded
              exact, when the host recorded that call; otherwise it leaves at the child
              session&apos;s recorded start, graded inferred. A
              session row and the subagent tree that disagree are both drawn, ambiguous.
              No return is drawn without a recorded handoff or result. Only this temporal page
              is drawn.
            </p>

            {threadEvidence}
            <ProximityPanel
              result={proximity}
              selectedId={selectedEncounterId}
              onSelect={onSelectEncounter}
            />
            <FieldCaption projection={projection} model={model} />
            {branchTree}
          </>
        )}

        <aside className={cn('flex w-full shrink-0 flex-col gap-3', 'order-first')}>
          <details>
            <summary className="flex min-h-[var(--touch-target-min)] cursor-pointer items-center text-3xs text-text-muted">
              Source coverage · {envelope.freshness.state} ·{' '}
              {data.source_statuses.length} sources
            </summary>
            <div className={cn('flex gap-3', 'flex-wrap [&>*]:min-w-64 [&>*]:flex-1')}>
              <Panel legend="Causal crossings">
                <div className="flex flex-col gap-2">
                  <p className="text-2xs leading-relaxed text-text-muted">
                    Counts below are the persisted causal rows returned for this
                    exact session page. Provider, granularity and coverage come
                    from the temporal response.
                  </p>
                  {data.source_statuses.map((source) => (
                    <div key={source.id} className="flex flex-col gap-1">
                      <span className="td-legend text-text-secondary">{source.label}</span>
                      <StateChip kind={source.state} detail={sourceDetail(source)} />
                      <span className="td-value truncate text-3xs text-text-muted">
                        {source.granularity}
                        {source.item_count == null ? '' : ` · ${source.item_count} rows`}
                      </span>
                    </div>
                  ))}
                </div>
              </Panel>

              <Panel legend="Read identity">
                <div className="flex flex-col gap-2">
                  <StateChip
                    kind={freshnessKind(envelope.freshness.state)}
                    detail={
                      envelope.freshness.observed_at_micros == null
                        ? 'observation time unrecorded'
                        : `observed ${formatMoment(envelope.freshness.observed_at_micros / 1_000_000)}`
                    }
                  />
                  <StateChip
                    kind={data.temporal_refresh.state}
                    detail={`${data.temporal_refresh.active_generations} active temporal generations · ${
                      data.temporal_refresh.latest_activated_at_micros == null
                        ? 'activation time unrecorded'
                        : `latest activation ${formatMoment(data.temporal_refresh.latest_activated_at_micros / 1_000_000)}`
                    } · ${data.temporal_refresh.authority}`}
                  />
                  <p className="text-3xs leading-relaxed text-text-muted">{coverageDetail(envelope)}</p>
                  <p className="text-3xs leading-relaxed text-text-muted">
                    {envelope.source_watermark
                      ? `${envelope.source_watermark.source} · ${envelope.source_watermark.watermark}`
                      : 'No temporal source watermark was recorded.'}
                  </p>
                </div>
              </Panel>
            </div>
          </details>
        </aside>
      </div>
    </div>
  );
}

function writeSet(search: URLSearchParams, key: string, ids: ReadonlySet<string>) {
  const serialized = serializeLaneSet(ids);
  if (serialized == null) search.delete(key);
  else search.set(key, serialized);
}

/**
 * The DOM controls the field never owns: follow/return-to-tail, semantic
 * zoom, and the event-kind filters. Filters change visibility, never source
 * truth, and the counts beside them come from the layout so the words and the
 * picture cannot drift.
 */
function FieldControls({
  renderer,
  onRenderer,
  following,
  onReturnToTail,
  zoom,
  onZoom,
  projection,
  model,
  hiddenKinds,
  onToggleKind,
  selected,
}: {
  renderer: TemporalSceneVariant;
  onRenderer: (renderer: TemporalSceneVariant) => void;
  following: boolean;
  onReturnToTail: () => void;
  zoom: 'workstream' | 'agent' | 'event';
  onZoom: (zoom: 'workstream' | 'agent') => void;
  projection: JourneyProjection;
  model: TemporalSceneModel;
  hiddenKinds: ReadonlySet<JourneyEventKind>;
  onToggleKind: (kind: JourneyEventKind) => void;
  selected: boolean;
}) {
  const kindCounts = useMemo(() => {
    const counts = new Map<JourneyEventKind, number>();
    for (const event of projection.events) counts.set(event.kind, (counts.get(event.kind) ?? 0) + 1);
    return counts;
  }, [projection.events]);
  const { counts } = model;
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border border-edge-subtle px-2 py-1 text-3xs">
      <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Loom view">
        <span className="td-legend mr-1">view</span>
        {([
          ['weave', 'Weave', 'Luminous spindle of recorded session threads'],
          ['strata', 'Strata', 'Layered session bands and activity density'],
          ['rail', 'Rails', 'Compact execution lanes'],
        ] as const).map(([value, label, description]) => (
          <button
            key={value}
            type="button"
            aria-pressed={renderer === value}
            title={description}
            onClick={() => onRenderer(value)}
            className={cn(
              'td-hit border px-2 td-legend',
              renderer === value ? 'border-accent/60 text-accent' : 'border-edge-subtle text-text-secondary',
            )}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1" role="group" aria-label="Loaded tail">
        {following ? (
          <span className="border border-accent/40 px-1.5 py-0.5 td-legend text-accent" data-follow="following">
            following loaded tail
          </span>
        ) : (
          <button
            type="button"
            className="td-hit border border-edge-subtle px-1.5 td-legend text-text-secondary"
            onClick={onReturnToTail}
            aria-label="Return field to loaded tail"
          >
            RETURN TO LOADED TAIL
          </button>
        )}
        <span className="text-text-muted max-sm:basis-full">NOW = newest record in this loaded page · not a live stream</span>
      </div>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1" role="group" aria-label="Semantic zoom">
        <span className="td-legend">zoom</span>
        {(['workstream', 'agent'] as const).map((level) => (
          <button
            key={level}
            type="button"
            aria-pressed={zoom === level}
            disabled={selected}
            onClick={() => onZoom(level)}
            className={cn(
              'td-hit border px-2 td-legend',
              zoom === level ? 'border-accent/60 text-accent' : 'border-edge-subtle text-text-secondary',
              selected && 'text-text-muted',
            )}
          >
            {level}
          </button>
        ))}
        <span className="text-text-muted max-sm:basis-full">{selected ? 'event · selected session expanded, others compressed' : zoom === 'workstream' ? 'bundles where the work first fans out' : 'one lane per session'}</span>
      </div>
      <fieldset className="flex flex-wrap items-center gap-1" aria-label="Event filters">
        <legend className="sr-only">Event filters</legend>
        <span className="td-legend">events</span>
        {JOURNEY_EVENT_KINDS.filter((kind) => (kindCounts.get(kind) ?? 0) > 0).map((kind) => (
          <label key={kind} className="flex min-h-8 items-center gap-1 text-text-secondary">
            <input
              type="checkbox"
              className="td-check"
              checked={!hiddenKinds.has(kind)}
              onChange={() => onToggleKind(kind)}
              aria-label={`Show ${glyphLabel(kind)} events`}
            />
            <span>{glyphLabel(kind)}</span>
            <span className="td-value text-text-muted" data-cell="numeric">{kindCounts.get(kind)}</span>
          </label>
        ))}
      </fieldset>
      <span className="td-value text-text-muted" data-scene-counts>
        {counts.eventsDrawn} drawn · {counts.eventsFiltered} filtered · {counts.eventsWithheld} withheld · {counts.eventsCulled} outside window · {counts.eventsFolded} folded
      </span>
    </div>
  );
}

function TemporalBoundary({
  pending,
  result,
  children,
}: {
  pending: boolean;
  result: EnvelopeResult<LoomTemporalPayloadV1> | undefined;
  children: (envelope: DashboardEnvelopeV1<LoomTemporalPayloadV1>) => ReactNode;
}) {
  const plate = (kind: DomainStateKind, detail: string) => (
    <div className="flex min-h-0 flex-1 items-center justify-center p-8">
      <StateChip kind={kind} detail={detail} />
    </div>
  );
  if (pending) return plate('loading', 'reading Loom temporal authorities');
  if (!result) return plate('offline', 'Loom temporal response unavailable');
  if (result.outcome === 'transport') {
    return plate(result.state, result.detail ?? 'Loom temporal response unavailable');
  }
  return children(result.envelope);
}

function sourceDetail(source: LoomSourceStatusV1): string {
  if (source.required_authority) {
    return [`requires ${source.required_authority}`, source.reason].filter(Boolean).join(' · ');
  }
  const parts = [
    source.authority,
    source.providers.length > 0 ? `providers: ${source.providers.join(', ')}` : null,
    source.reason,
    source.coverage.eligible != null &&
    source.coverage.matched != null &&
    source.coverage.omitted != null
      ? `${source.coverage.matched}/${source.coverage.eligible} ${source.coverage.unit ?? 'items'} matched · ${source.coverage.omitted} omitted`
      : null,
    source.coverage.reason,
  ];
  return [...new Set(parts)].filter((part): part is string => part != null && part.length > 0).join(' · ');
}

function coverageDetail(envelope: DashboardEnvelopeV1<LoomTemporalPayloadV1>): string {
  const { coverage } = envelope;
  const denominator =
    coverage.denominator == null
      ? 'denominator unrecorded'
      : `${formatCount(coverage.denominator)} ${coverage.unit ?? 'items'} eligible`;
  return `${coverage.completeness} coverage · ${formatCount(coverage.examined)} examined · ${formatCount(coverage.matched)} matched · ${denominator}`;
}

function freshnessKind(
  state: DashboardEnvelopeV1<LoomTemporalPayloadV1>['freshness']['state'],
): 'ready' | 'stale' | 'unknown' | 'unsupported' {
  switch (state) {
    case 'fresh':
      return 'ready';
    case 'stale':
      return 'stale';
    case 'unknown':
    case 'absent':
      return 'unknown';
    case 'unsupported':
      return 'unsupported';
    default: {
      const exhaustive: never = state;
      return exhaustive;
    }
  }
}

/** The field, printed. A reader cannot infer from the picture what each axis
 * and line style encodes, so both are stated in the same words the layout
 * uses, and the counts come from the same model, not a second tally. */
function FieldCaption({
  projection,
  model,
}: {
  projection: JourneyProjection;
  model: TemporalSceneModel;
}) {
  const { stats } = projection;
  return (
    <div className="flex flex-col gap-1.5">
      <Legend>{model.spindle ? 'time left to right · one filament per session · color = recorded parent family' : 'time left to right · recorded hierarchy down · thickness = messages'}</Legend>
      <div className="flex flex-wrap border-y border-edge-subtle bg-surface-1">
        {stats.providers.map((provider) => (
          <div
            key={provider.id}
            className="min-w-0 flex-1 basis-28 border-l border-edge-subtle px-2.5 py-1.5 first:border-l-0"
          >
            <span className="td-legend text-text-secondary">{provider.id}</span>
            <div className="td-value text-xs text-text-primary">
              {provider.lanes} {provider.lanes === 1 ? 'session' : 'sessions'}
            </div>
            <span className="text-3xs text-text-muted">{formatCount(provider.messages)} messages</span>
          </div>
        ))}
      </div>
      <p className="text-2xs leading-relaxed text-text-muted">
        {model.spindle
          ? 'Each filament is one recorded session, including members of collapsed branches. Horizontal position follows the recorded time axis; color groups recorded parent families. The fan keeps each family in the same place as you pan or replay. Convergence groups the threads visually. '
          : 'Each lane is one session: horizontal position is its recorded start on the printed axis (exact); lanes sit under their provider rail, and a subagent sits under its recorded parent in preorder. Thickness is the session’s message count on a log scale. '}
        A thread drawn solid to its right edge has a
        served end; a lane ending in a dashed segment ends at its last message
        observation; a lane ending in a dotted stub has no measured extent, {' '}
        <span className="text-text-secondary">
          {stats.openEnded} of {stats.lanes} sessions have no recorded end or later
          message observation.
        </span>{' '}
        {stats.hollow > 0
          ? `${stats.hollow} ${stats.hollow === 1 ? 'is a session the store reports' : 'are sessions the store reports'} at zero messages, a reading, not a gap. `
          : ''}
        {stats.undated > 0
          ? `${stats.undated} ${stats.undated === 1 ? 'row' : 'rows'} carried no usable start time and ${stats.undated === 1 ? 'is' : 'are'} not on the field at all. `
          : ''}
        A fork leaves a parent lane at the child&apos;s recorded start and is drawn
        only for a recorded parent identity in this page; handoffs and results are unavailable in this read. {model.counts.lanesCollapsed > 0
          ? `${model.counts.lanesCollapsed} ${model.counts.lanesCollapsed === 1 ? 'branch is' : 'branches are'} collapsed into bundles whose counts include every descendant session. `
          : ''}
        {model.spindle ? 'Every event and filament opens its exact source identity. The branch navigator keeps the full session list when labels or event symbols are too close to print.' : 'Lane spacing is presentation only.'}
      </p>
    </div>
  );
}

function fieldDescription(projection: JourneyProjection, model: TemporalSceneModel): string {
  const providers = projection.stats.providers
    .map((provider) => `${provider.lanes} on ${provider.id}`)
    .join(', ');
  return `Temporal execution field: ${projection.stats.lanes} sessions as ${model.spindle ? 'curved filaments, one per recorded session including collapsed members; color groups recorded parent families and the fan is presentation geometry' : 'horizontal lanes, hierarchy down by provider rail and recorded parent'}, time running left to right; providers ${providers || 'none'}. ${projection.stats.openEnded} have no recorded extent and are drawn open. ${projection.relations.filter((relation) => relation.kind === 'spawn').length} recorded forks are drawn on the spawning tool call when the parent recorded it, otherwise at the child's start, and no returns are inferred; handoff and result remain unavailable. ${model.counts.lanesCollapsed} branches are collapsed into bundles. The branch navigator table below is the accessible equivalent.`;
}

function EmptyField({ undated, rows, total }: { undated: number; rows: number; total: number }) {
  if (rows === 0 && total > 0) {
    return <StateChip kind="partial" detail={`No sessions on this page of ${formatCount(total)} recorded sessions`} />;
  }
  return (
    <IdleInstrument station="loom" title="No thread to weave">
      {rows === 0
        ? 'The session store answered and holds no sessions in this scope.'
        : `${undated} of ${rows} loaded sessions have no usable start time.`}
      <p>Lanes appear as soon as the store records a start time.</p>
    </IdleInstrument>
  );
}
