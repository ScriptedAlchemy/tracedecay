import { IdleInstrument } from '../../viz/scene/IdleInstrument';
/**
 * SESSIONS, channel 04: complete message timeline and session index.
 *
 * Four typed authorities compose the surface and stay separately qualified:
 *
 *   timeline   `GET /api/plugins/hermes-lcm/timeline?bucket=day|hour&limit=N`
 *             message volume per UTC bucket with token
 *              provenance, over the most-recent N dated buckets.
 *   index      `GET /api/loom/temporal?limit=rows&offset=…`, the retained
 *              session store's provider-qualified rows, one real page at a
 *              time, with the Git relations recorded against that page.
 *   overview   `GET /api/plugins/hermes-lcm/overview`, the LCM window's own
 *              counts, providers, roles and compaction.
 *   search     `GET /api/plugins/hermes-lcm/search?q=…`, full text over the
 *              persisted transcripts; a hit selects a provider-qualified
 *              session like any index row.
 *
 * Selection, page, rows per page, bucket and window live in the URL so a
 * deep link reopens the same row on the same page over the same field.
 * Hover inspects and never selects: a hovered row marks its start bucket on
 * the time field; a hovered bucket dims the rows that did not start in it.
 */
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import {
  LcmOverviewPayloadV1Schema,
  LcmSearchPayloadV1Schema,
  LoomTemporalPayloadV1Schema,
  type LoomSessionRowV1,
} from '../../contracts/generated.ts';
import { useLcmTimeline } from '../../data/query/sessionReads.ts';
import { useEnvelope } from '../../data/query/useEnvelope.ts';
import { envelopeReadState } from '../../ui/ReadSection.tsx';
import { SearchField } from '../../ui/search/SearchField.tsx';
import { scopeKey, useScope } from '../../data/scope/store.ts';
import { Recording, messageKey, reveal, sessionCue } from './Recording.tsx';
import { LcmOverviewPanel } from './LcmOverviewPanel.tsx';
import { SESSION_PAGE_STALE_TIME, sessionReadStatus, useSessionRefresh } from './useSessionRefresh.ts';
import { SessionIndex } from './SessionIndex.tsx';
import { SessionInspector } from './SessionInspector.tsx';
import { TranscriptSearchResults } from './TranscriptSearch.tsx';
import { VolumeTimeline } from './VolumeTimeline.tsx';
import {
  bucketKeyFor,
  pageOffset,
  readViewState,
  writeViewState,
  type SessionSelection,
  type SessionsViewState,
} from './model.ts';

const LCM = '/api/plugins/hermes-lcm';
const SEARCH_LIMIT = 50;

export function SessionsPage() {
  const [params, setParams] = useSearchParams();
  const view = useMemo(() => readViewState(params), [params]);
  const update = (patch: Partial<SessionsViewState>) =>
    setParams(writeViewState(params, { ...view, ...patch }));

  const timeline = useLcmTimeline(view.bucket, view.window);
  const overview = useEnvelope(['lcm', 'overview'], `${LCM}/overview`, LcmOverviewPayloadV1Schema);
  const index = useEnvelope(
    ['sessions', 'index', view.rows, view.page],
    `/api/loom/temporal?limit=${view.rows}&offset=${pageOffset(view.page, view.rows)}`,
    LoomTemporalPayloadV1Schema,
    { staleTime: SESSION_PAGE_STALE_TIME },
  );
  useSessionRefresh(index);
  useSessionRefresh(timeline);
  useSessionRefresh(overview, view.selection == null);

  const [query, setQuery] = useState('');
  const [submitted, setSubmitted] = useState('');
  const search = useEnvelope(
    ['lcm', 'search', submitted],
    `${LCM}/search?q=${encodeURIComponent(submitted)}&limit=${SEARCH_LIMIT}`,
    LcmSearchPayloadV1Schema,
    { enabled: submitted !== '' },
  );
  useSessionRefresh(search);

  // Two inspect channels, one in each direction; neither is selection.
  const [inspectedBucket, setInspectedBucket] = useState<string | null>(null);
  const [inspectedRow, setInspectedRow] = useState<LoomSessionRowV1 | null>(null);
  const rowBucket =
    inspectedRow?.started_at != null ? bucketKeyFor(inspectedRow.started_at, view.bucket) : null;

  const timelineRead = envelopeReadState(timeline.isPending, timeline.data, {
    loading: 'reading LCM timeline',
    transport: 'LCM timeline could not be read',
  });
  const overviewRead = envelopeReadState(overview.isPending, overview.data, {
    loading: 'reading LCM overview',
    transport: 'LCM overview could not be read',
  });
  const indexRead = envelopeReadState(index.isPending, index.data, {
    loading: 'reading the session index',
    transport: 'the session index could not be read',
  });
  const searchRead = envelopeReadState(search.isPending, search.data, {
    loading: 'searching transcripts',
    transport: 'transcript search could not be read',
  });

  const selection = view.selection;
  const scope = useScope(state => scopeKey(state.scope));
  const inspector = useRef<HTMLElement>(null);
  const archive = useRef<HTMLDivElement>(null);
  const timelinePanel = useRef<HTMLDivElement>(null);
  const workspace = useRef<HTMLDivElement>(null);
  const deckButton = () => workspace.current?.querySelector<HTMLButtonElement>('.session-tape__open');
  const returnTo = useRef<HTMLElement | null>(null);
  const deck = JSON.stringify([scope, view.page, view.rows]);
  const [lastCue, setLastCue] = useState<{ deck: string; key: string } | null>(null);
  const [hit, setHit] = useState<{ scope: string; key: string; sessionId: string } | null>(null);
  const sessions = indexRead.kind === 'ready' && indexRead.value.payload.available
    ? indexRead.value.payload.sessions : [];
  const select = (next: SessionSelection | null, key?: string) => {
    if (next) {
      if (sessions.some(row => row.provider === next.provider && row.session_id === next.sessionId)) {
        setLastCue({ deck, key: JSON.stringify([next.provider, next.sessionId]) });
      }
      setHit(key ? { scope, key, sessionId: next.sessionId } : null);
    }
    update({ selection: next });
  };
  const wasOpen = useRef(false);
  useLayoutEffect(() => {
    if (selection) {
      reveal(inspector.current);
    } else if (wasOpen.current) {
      const prior = returnTo.current;
      reveal(prior?.isConnected ? prior : deckButton() ?? archive.current);
      returnTo.current = null;
    }
    wasOpen.current = !!selection;
  }, [selection?.provider, selection?.sessionId, hit]);

  return (
    <div className="session-room" ref={workspace}>
      {!selection && indexRead.kind === 'ready' && indexRead.value.payload.available &&
        indexRead.value.payload.total === 0 && sessions.length === 0 && (
        <IdleInstrument station="sessions" title="No recordings yet">
          <p>Recorded sessions will appear here as playable reels.</p>
          <button type="button" onClick={() => reveal(archive.current)}>Index &amp; search</button>
        </IdleInstrument>
      )}
      {selection ? (
        <aside
          ref={inspector}
          tabIndex={-1}
          aria-label="Inspector"
          onKeyDown={event => {
            if (event.key === 'Escape' && !event.defaultPrevented) select(null);
          }}
        >
          <SessionInspector
            key={`${selection.provider ?? ''}\u0000${selection.sessionId}`}
            selection={selection}
            initialMessage={hit?.scope === scope && hit.sessionId === selection.sessionId ? hit.key : null}
            index={indexRead}
            indexPage={view.page}
            onSelectProvider={(provider) =>
              update({ selection: { provider, sessionId: selection.sessionId } })
            }
            onClose={() => select(null)}
          />
        </aside>
      ) : sessions.length > 0 && (
        <Recording
          key={deck}
          mode="session"
          cues={sessions.map(sessionCue)}
          cueKey={lastCue?.deck === deck ? lastCue.key : null}
          onCueChange={key => setLastCue({ deck, key })}
          page={view.page}
          status={indexRead.kind === 'ready' ? sessionReadStatus(indexRead.value) : ''}
          onOpen={position => {
            const row = sessions[position]!;
            returnTo.current = null;
            select({ provider: row.provider, sessionId: row.session_id });
          }}
          actions={<>
            <button type="button" onClick={() => reveal(archive.current)}>Index &amp; search</button>
            <button type="button" onClick={() => reveal(timelinePanel.current)}>Volume</button>
          </>}
        />
      )}
      <div
        ref={archive}
        tabIndex={-1}
        role="region"
        aria-label="Timeline and session index"
        className="grid min-w-0 grid-cols-1 gap-3 p-3"
        onClickCapture={event => {
          // Touch browsers can activate a row without moving document.activeElement.
          if (event.target instanceof Element) {
            const row = event.target.closest<HTMLButtonElement>('button[aria-pressed]');
            if (row) returnTo.current = row;
          }
        }}
      >
        <div className="session-archive-tools flex flex-wrap items-center gap-2 bg-surface-0">
          <SearchField
            value={query}
            onChange={setQuery}
            onSubmit={() => setSubmitted(query.trim())}
            onClear={() => {
              setQuery('');
              setSubmitted('');
            }}
            label="Search transcripts"
            placeholder="Search transcripts"
            submitted={submitted}
          />
          {(selection || sessions.length > 0) && (
            <button
              type="button"
              className="td-hit text-sm"
              onClick={() => reveal(selection ? inspector.current : deckButton() ?? null)}
            >
              {selection ? 'Back to thread' : 'Back to reels'}
            </button>
          )}
        </div>
        {submitted !== '' ? (
          <TranscriptSearchResults
            read={searchRead}
            submitted={submitted}
            selection={selection}
            onSelect={(next, message) => select(next, message && messageKey(message))}
          />
        ) : (
          <SessionIndex
            read={indexRead}
            page={view.page}
            rows={view.rows}
            onPageChange={(page) => update({ page })}
            onRowsChange={(rows) => update({ rows, page: 1 })}
            selection={selection}
            onSelect={select}
            onInspectRow={setInspectedRow}
            inspectedBucket={inspectedBucket}
            bucket={view.bucket}
          />
        )}
        <div ref={timelinePanel} tabIndex={-1} className="min-w-0 scroll-mt-16">
          <VolumeTimeline
            read={timelineRead}
            bucket={view.bucket}
            window={view.window}
            onBucketChange={(bucket) => update({ bucket })}
            onWindowChange={(window) => update({ window })}
            inspectedBucket={rowBucket}
            onInspectBucket={setInspectedBucket}
          />
        </div>
        {!selection && (
          <aside className="min-w-0" aria-label="Inspector">
            <LcmOverviewPanel
              overview={overviewRead}
              timeline={timelineRead}
              index={indexRead}
              bucket={view.bucket}
              page={view.page}
              rows={view.rows}
            />
          </aside>
        )}
      </div>
    </div>
  );
}
