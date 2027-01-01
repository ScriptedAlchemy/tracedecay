import { useFeatureClient } from '@t3tools/plugin-api/feature-client';
import type { FeatureOperation } from '@t3tools/plugin-api/feature';
import type { WorkspacePanelProps } from '@t3tools/plugin-api/ui';
import { useEffect, useRef, useState } from 'react';
import {
  projectSummaryDomain, readEarlierTurns, readProjectSummary, searchProjectSummaries, summarizeEarlierTurns,
} from './lcm/projectDefinition.ts';
import { identity } from './schema.ts';
import './ImpactPanel.css';

const offNotice = 'Summaries are off for this project. Turn them on in Settings, under Plugins and TraceDecay.';
type Scope = WorkspacePanelProps['scope'];
type Page = Extract<typeof searchProjectSummaries.output.Type, { state: 'ready' }>;
type Listed = Page['summaries'][number];
type Opened = Extract<typeof readProjectSummary.output.Type, { state: 'ready' }>;
type Earlier = typeof readEarlierTurns.output.Type;

const checkingMessages = 'Checking the messages…';
const checkingSummaries = 'Checking saved summaries…';
/** Takes away the line of a read that was stopped, and leaves every answer. */
const without = (line: string) => (notice: string) => notice === line ? '' : notice;

/**
 * Reads for one thread. Leaving the thread cancels them, and so does the optional signal of one read.
 * A visit to another project also stops them, and `stopped` then clears what was waiting for an answer.
 */
function useReads({ environmentId, projectId, threadId }: Scope, stopped?: () => void) {
  const client = useFeatureClient();
  const active = useRef(new AbortController());
  useEffect(() => {
    active.current = new AbortController();
    return () => {
      active.current.abort();
      stopped?.();
    };
  }, [environmentId, projectId, threadId]);
  const scope = { environmentId, projectId, threadId };
  return { client, scope, read: async <Input, Output, Error>(operation: FeatureOperation<Input, Output, Error>, input: Input, cancel?: AbortSignal) => {
    const signal = cancel ? AbortSignal.any([active.current.signal, cancel]) : active.current.signal;
    const result = await client.invoke(identity, operation, input, { scope, signal, deadlineMs: 15_000 }).catch(() => undefined);
    return signal.aborted ? undefined : result?.ok ? result.value : null;
  } };
}

function Summary({ scope, summary }: { scope: Scope; summary: Listed }) {
  const { read } = useReads(scope, () => {
    setChecking(false);
    setNotice(without(checkingMessages));
  });
  const [opened, setOpened] = useState<Opened>();
  const [hidden, setHidden] = useState(false);
  const [notice, setNotice] = useState('');
  // A second click on the same button would ask for the same piece again and show it twice.
  const [checking, setChecking] = useState(false);
  async function open(next: { source: number; offset: number }) {
    setChecking(true);
    setNotice(checkingMessages);
    const result = await read(readProjectSummary, { id: summary.id, ...next });
    if (result === undefined) return;
    setChecking(false);
    if (!result || result.state === 'unavailable') return setNotice('The messages could not be checked. Try again.');
    if (result.state !== 'ready') {
      setOpened(undefined);
      setHidden(true);
      if (result.state === 'off') return setNotice(offNotice);
      return setNotice('A message changed or is no longer available, so this summary is hidden.');
    }
    setNotice('');
    setHidden(false);
    setOpened(previous => ({ ...result, originals: [...next.source === 1 && !next.offset ? [] : previous?.originals ?? [], ...result.originals] }));
  }
  const next = opened?.next;
  return <article>
    <p><strong>{summary.threadTitle || 'Untitled thread'}</strong> · turn {summary.turn} · <time dateTime={summary.completedAt}>{new Date(summary.completedAt).toLocaleString()}</time></p>
    {opened ? <ol>{opened.statements.map(({ text, sources }, index) => <li key={index}>{text} [{sources.join(', ')}]</li>)}</ol>
      : !hidden && <p style={{ whiteSpace: 'pre-wrap' }}>{summary.excerpt}{summary.truncated && '…'}</p>}
    {opened?.originals.map(({ source, offset, text }) => <blockquote key={`${source}/${offset}`} style={{ whiteSpace: 'pre-wrap' }}>
      {offset > 0 && offset === opened.sources[source - 1]?.omitted?.end && <em>The model did not see the {(offset - opened.sources[source - 1]!.omitted!.start).toLocaleString()} characters before this. </em>}
      {offset === 0 && <strong>{source}. {opened.sources[source - 1]?.role === 'assistant' ? 'Assistant' : 'User'} </strong>}{text}
    </blockquote>)}
    {opened && <p>Written by {opened.model}.{opened.sources.some(({ whole }) => !whole) && ' The model saw only parts of a longer message.'}</p>}
    {!opened && <button type="button" disabled={checking} onClick={() => void open({ source: 1, offset: 0 })}>Show the original messages</button>}
    {next && <button type="button" disabled={checking} onClick={() => void open(next)}>Show more</button>}
    <p role="status">{notice}</p>
  </article>;
}

function EarlierTurns({ scope }: { scope: Scope }) {
  const { client, read } = useReads(scope);
  const [earlier, setEarlier] = useState<Earlier | null>();
  const [notice, setNotice] = useState('');
  const checking = useRef<AbortController>(undefined);
  const change = useRef<{ id: string; send: () => Promise<void> }>(undefined);
  const [busy, setBusy] = useState(false);
  async function check() {
    checking.current?.abort();
    const own = checking.current = new AbortController();
    setNotice('');
    setEarlier(undefined);
    const result = await read(readEarlierTurns, {}, own.signal);
    if (result !== undefined) setEarlier(result);
  }
  async function start({ optIn, turns }: Extract<Earlier, { state: 'ready' }>) {
    const [first, ...others] = turns.map(({ runId, completedAt }) => ({ runId, completedAt }));
    if (!first) return;
    // A retry keeps its ID, so T3 queues the turns once.
    const commandId = change.current?.id ?? crypto.randomUUID();
    change.current = { id: commandId, send: () => start({ state: 'ready', optIn, total: turns.length, turns }) };
    setBusy(true);
    const result = await client.command(identity, projectSummaryDomain.localId, summarizeEarlierTurns, { optIn, turns: [first, ...others] }, { scope, commandId }).catch(() => undefined);
    setBusy(false);
    if (!result || (!result.ok && result.uncertain)) return setNotice('T3 has not confirmed the request. Retry it to find out.');
    change.current = undefined;
    setEarlier(undefined);
    setNotice(result.ok ? `${turns.length === 1 ? 'One turn is' : turns.length + ' turns are'} queued.` : 'The settings changed. Check again before you start.');
  }
  return <section aria-label="Earlier turns">
    <button type="button" disabled={busy || !!change.current} onClick={() => void check()}>Check this thread’s earlier turns</button>
    <div role="status">
      {earlier === null || earlier?.state === 'unavailable' ? <p>The earlier turns could not be read.</p> : null}
      {earlier?.state === 'off' && <p>Summaries are off or stopped for this project. Turn them on in Settings, under Plugins and TraceDecay.</p>}
      {earlier?.state === 'ready' && earlier.total === 0 && <p>No other finished turn of this thread can be summarized.</p>}
      {notice && <p>{notice}</p>}
    </div>
    {earlier?.state === 'ready' && earlier.total > 0 && !change.current && <p>
      {earlier.total === 1 ? 'One earlier turn has' : `${earlier.total} earlier turns have`} no summary. Starting {earlier.turns.length === 1 ? 'it' : `the next ${earlier.turns.length}`} sends
      up to {earlier.turns.length} model {earlier.turns.length === 1 ? 'request' : 'requests'}, or twice that if the model is slow.{' '}
      <button type="button" disabled={busy} onClick={() => void start(earlier)}>Summarize {earlier.turns.length === 1 ? 'it' : `the next ${earlier.turns.length}`}</button>
    </p>}
    {change.current && !busy && <button type="button" onClick={() => void change.current?.send()}>Retry the same request</button>}
  </section>;
}

function Details({ scope }: { scope: Scope }) {
  const { read } = useReads(scope, () => setNotice(without(checkingSummaries)));
  const [page, setPage] = useState<Page>();
  const [notice, setNotice] = useState('');
  const [query, setQuery] = useState('');
  const searching = useRef<AbortController>(undefined);
  async function search(text: string, cursor?: NonNullable<Page['next']>) {
    if (!cursor) setPage(undefined);
    setNotice(checkingSummaries);
    // Only the last search may answer. An older one that is slower would put its list under the newer query.
    searching.current?.abort();
    const own = searching.current = new AbortController();
    const input = text ? { query: text } : {};
    let result = await read(searchProjectSummaries, { ...input, ...(cursor && { cursor }) }, own.signal);
    if (cursor && result?.state === 'conflict') result = await read(searchProjectSummaries, input, own.signal);
    if (result === undefined) return;
    if (result?.state !== 'ready') return setNotice('The summaries could not be read.');
    setQuery(text);
    setPage(result);
    if (!result.enabled) return setNotice(offNotice);
    setNotice(result.summaries.length ? '' : text ? 'No summary has all of these words.' : 'This project has no summaries yet.');
  }
  const next = page?.next;
  return <>
    <p>Short summaries of finished turns in this project. Turn them on or off in Settings, under Plugins and TraceDecay. Searching calls no model.</p>
    <p>Summaries saved in the old thread format can’t be read here. Use “Check this thread’s earlier turns” to make new summaries from the original messages.</p>
    <form onSubmit={event => {
      event.preventDefault();
      void search(String(new FormData(event.currentTarget).get('query') ?? '').trim());
    }}>
      <label>Search the summaries, or leave this empty for the newest<input name="query" maxLength={256} /></label>
      <button type="submit">Search summaries</button>
    </form>
    <p role="status">{notice}</p>
    {page?.summaries.map(summary => <Summary key={summary.id} scope={scope} summary={summary} />)}
    {!!page?.hidden && <p>{page.hidden === 1 ? 'One summary is' : `${page.hidden} summaries are`} hidden because a message changed or the thread is archived or deleted.</p>}
    {next && <button type="button" onClick={() => void search(query, next)}>Next summaries</button>}
    <EarlierTurns scope={scope} />
  </>;
}

export function ProjectSummaries({ scope }: { scope: Scope }) {
  const [open, setOpen] = useState(false);
  const { environmentId, projectId, threadId } = scope;
  return <details className="td-impact" onToggle={event => { if (event.target === event.currentTarget) setOpen(event.currentTarget.open); }}>
    <summary>Project summaries</summary>
    {open && <Details key={JSON.stringify([environmentId, projectId, threadId])} scope={scope} />}
  </details>;
}
