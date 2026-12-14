import { useFeatureClient } from '@t3tools/plugin-api/feature-client';
import type { WorkspacePanelProps } from '@t3tools/plugin-api/ui';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  positionLabel, readAdopted, verificationNotice, verifyAdoptedSummary, viewNotice,
  type AdoptedReaders, type AdoptedView, type Verification,
} from './AdoptedRead.ts';
import type { AdoptedFact, AdoptedSummary } from './adoption/readDefinition.ts';
import { adoptedRecallCommand, readAdoptedDecisions, readAdoptedSummaries } from './adoption/readDefinition.ts';
import { identity } from './schema.ts';
import './ImpactPanel.css';

type Props = Pick<WorkspacePanelProps, 'scope' | 'activity'>;
type Ready = Extract<AdoptedView, { state: 'ready' }>;

function Fact({ fact, threadId }: { fact: AdoptedFact; threadId: string }) {
  return <li aria-label={`Adopted decision ${fact.id}`}>
    <p><code>{fact.id}</code> · revision {fact.revision}
      {fact.status === 'forgotten' && ' · forgotten'}
      {fact.verdict && ` · ${fact.verdict.value} (by ${fact.verdict.by})`}
    </p>
    {fact.status === 'saved' ? <blockquote style={{ whiteSpace: 'pre-wrap' }}>{fact.content}</blockquote>
      : <p>This decision was forgotten before adoption. Only its tombstone was adopted.</p>}
    {fact.supersedes && <p>Supersedes <code>{fact.supersedes}</code></p>}
    {fact.supersededBy && <p>Superseded by <code>{fact.supersededBy}</code></p>}
    {fact.status === 'saved' && fact.sources.length > 0 && <p>
      {fact.sources.length} cited {fact.sources.length === 1 ? 'message' : 'messages'}
      {fact.userSourcePositions.length > 0 && ` · ${fact.userSourcePositions.length} from the user`}
    </p>}
    {fact.status === 'saved' && !fact.supersededBy && fact.sources.length > 0 &&
      fact.sources.every(source => source.threadId === threadId) && <p>
      To use this decision in a message, send <code>{adoptedRecallCommand(fact.id)}</code>.
      {' '}Its sources will be checked again before delivery.
    </p>}
    {fact.history.length > 0 && <details>
      <summary>History ({fact.history.length})</summary>
      <ol>{fact.history.map(row => <li key={row.sequence}>
        {row.event} · revision {row.revision} · {row.actorKind} · <time dateTime={row.createdAt}>{row.createdAt}</time>
        {row.helpful !== null && ` · ${row.helpful ? 'helpful' : 'not helpful'}`}
        {row.reason && ` · ${row.reason}`}
      </li>)}</ol>
    </details>}
  </li>;
}

function Summary({ summary, verify }: {
  summary: AdoptedSummary; verify: (id: string, signal: AbortSignal) => Promise<Verification>;
}) {
  const [check, setCheck] = useState<Verification | 'checking'>();
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  async function run() {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setCheck('checking');
    const result = await verify(summary.id, controller.signal);
    if (!controller.signal.aborted) setCheck(result);
  }
  const sources = summary.sources.length;
  return <li aria-label={`Adopted summary ${summary.id}`}>
    <p><code>{summary.id}</code> · {positionLabel(summary.position)}{summary.scrubbed && ' · scrubbed'}</p>
    <p>{sources} ordered {sources === 1 ? 'reference' : 'references'}
      {summary.citations && ` · ${summary.citations.length} citation ${summary.citations.length === 1 ? 'group' : 'groups'}`}</p>
    <button type="button" disabled={check === 'checking'} onClick={() => void run()}>Verify sources</button>
    <p role="status">{verificationNotice(check)}</p>
  </li>;
}

function Adopted({ view, verify, threadId }: {
  view: Ready; verify: (id: string, signal: AbortSignal) => Promise<Verification>; threadId: string;
}) {
  const { adoption } = view;
  return <section aria-label="Adopted history">
    <p>Reviewed snapshot revision {adoption.revision} from project <code>{adoption.source.projectId}</code>.
      Read-only. In the command palette, type <code>adopted:</code> followed by a search term to find current
      decisions with verifiable messages in this thread. Only a direct recall command adds a decision to model context.</p>
    <h4>Decisions ({view.facts.length})</h4>
    <ol>{view.facts.map(fact => <Fact key={fact.id} fact={fact} threadId={threadId} />)}</ol>
    <h4>Summaries for this thread ({view.summaries.length})</h4>
    <ol>{view.summaries.map(summary => <Summary key={summary.id} summary={summary} verify={verify} />)}</ol>
  </section>;
}

// Mounted only while expanded. Thread activity or a refresh starts a fresh read.
function AdoptedDetails({ scope: { environmentId, projectId, threadId }, activity }: Props) {
  const client = useFeatureClient();
  const scope = useMemo(() => ({ environmentId, projectId, threadId }), [environmentId, projectId, threadId]);
  const readers = useMemo<AdoptedReaders>(() => ({
    decisions: (input, signal) => client.invoke(identity, readAdoptedDecisions, input, { scope, signal, deadlineMs: 20000 }),
    summaries: (input, signal) => client.invoke(identity, readAdoptedSummaries, input, { scope, signal, deadlineMs: 20000 }),
  }), [client, scope]);
  const [view, setView] = useState<AdoptedView>();
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setView(undefined);
    void readAdopted(readers, controller.signal).then(next => {
      if (!controller.signal.aborted) setView(next);
    }, () => {
      if (!controller.signal.aborted) setView({ state: 'failed', retryable: true });
    });
    return () => controller.abort();
  }, [readers, refresh]);
  useEffect(() => {
    // Thread activity is a cue to recheck; a burst of events causes one read.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = activity.subscribe(() => {
      clearTimeout(timer);
      timer = setTimeout(() => setRefresh(n => n + 1), 1000);
    });
    return () => { clearTimeout(timer); unsubscribe(); };
  }, [activity]);

  const ready = view?.state === 'ready' ? view : undefined;
  const verify = useCallback(async (summaryId: string, signal: AbortSignal): Promise<Verification> => {
    if (!ready) return { state: 'cancelled' };
    const result = await verifyAdoptedSummary(readers.summaries, summaryId, ready.adoption, signal)
      .catch((): Verification => ({ state: 'failed', retryable: true }));
    // Retraction, loss of access or a changed snapshot hides what is on screen at once.
    if (result.state === 'retracted' || result.state === 'unavailable') setView(result);
    else if (result.state === 'stale') setRefresh(n => n + 1);
    return result;
  }, [readers, ready]);

  const notice = viewNotice(view);
  return <>
    {notice && <p role="status">{notice}</p>}
    {ready && <Adopted key={ready.adoption.digest} view={ready} verify={verify} threadId={threadId} />}
    <button type="button" onClick={() => setRefresh(n => n + 1)}>Refresh adopted history</button>
  </>;
}

/** Collapsed panel; renders nothing when the host has not granted either read. */
export function AdoptedPanel(props: Props) {
  const client = useFeatureClient();
  const { environmentId, projectId, threadId } = props.scope;
  const scope = { environmentId, projectId, threadId };
  const granted = [readAdoptedDecisions, readAdoptedSummaries]
    .every(operation => client.availability?.(identity, operation, scope).available === true);
  return granted ? <GrantedPanel key={JSON.stringify([environmentId, projectId, threadId])} {...props} /> : null;
}

function GrantedPanel(props: Props) {
  const [open, setOpen] = useState(false);
  return <details className="td-impact" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>Adopted decisions and summaries</summary>
    {open && <AdoptedDetails {...props} />}
  </details>;
}
