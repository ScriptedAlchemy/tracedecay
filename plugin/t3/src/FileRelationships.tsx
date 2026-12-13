import { useFeatureClient, type FeatureResult } from '@t3tools/plugin-api/feature-client';
import type { UiViewProps } from '@t3tools/plugin-api/ui';
import * as Schema from 'effect/Schema';
import { useLayoutEffect, useRef, useState } from 'react';
import { readCode } from './codeQueryDefinition.ts';
import { codePath } from './core/path.ts';
import { identity } from './schema.ts';
import './FileRelationships.css';

type Result = typeof readCode.output.Type;
type Symbol = Result['nodes'][number];
type Scope = { environmentId: string; projectId: string; threadId: string };
type Status = 'reading' | 'denied' | 'unavailable' | 'unindexed' | 'stale' | 'not-found' | 'ambiguous' | 'ready';
type Reply = FeatureResult<Result, never>;

const isRelativePath = Schema.is(codePath);
const label = (symbol: Symbol) => `${symbol.name} · ${symbol.path}:${symbol.startLine}`;
const notices = {
  denied: 'T3 declined this read. File relationships need filesystem read access for this thread.',
  unavailable: 'File relationships are unavailable for this checkout right now.',
  unindexed: 'This checkout has not been indexed, so no relationships can be reported.',
  stale: 'The index is older than this checkout. Relationships are hidden until it is current.',
  'not-found': 'That symbol is no longer in this file. Choose another.',
  ambiguous: 'Several definitions share this name, so its relationships cannot be attributed to one.',
} as const;

function List({ title, entries, empty }: { title: string; entries: Symbol[]; empty: string }) {
  return <section>
    <strong>{title}</strong>
    {entries.length === 0 ? <p>{empty}</p> : <ul>{entries.map(node => <li key={node.id}>
      {node.name} <code>{node.path}:{node.startLine}</code>
    </li>)}</ul>}
  </section>;
}

function directCallers(result: Result, target: Symbol) {
  const ids = new Set(result.edges.filter(edge => edge.target === target.id &&
    edge.evidenceGrade === 'static-candidate').map(edge => edge.source));
  return result.nodes.filter(node => ids.has(node.id));
}

// An intermediate caller on a path to a test is not itself a test.
function reachingTests(result: Result, target: Symbol) {
  const group = result.symbolGroups?.find(group => group.symbol === target.id);
  const ids = new Set(group?.tests);
  return result.nodes.filter(node => ids.has(node.id));
}

async function sourceDigest(text: string) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

function Relationships({ scope, path, text }: { scope: Scope; path: string; text: string }) {
  const client = useFeatureClient();
  const [definitions, setDefinitions] = useState<Result>();
  const symbols = definitions?.nodes ?? [];
  const [selected, select] = useState<Symbol>();
  const [status, setStatus] = useState<Status | 'idle'>('idle');
  const [callers, setCallers] = useState<Result>();
  const [tests, setTests] = useState<Result>();
  const active = useRef<AbortController | null>(null);
  // Set synchronously so two toggle events in one tick cannot start two reads.
  const opened = useRef(false);
  const details = useRef<HTMLDetailsElement>(null);
  function discard() {
    opened.current = false;
    active.current?.abort();
    setDefinitions(undefined);
    select(undefined);
    setCallers(undefined);
    setTests(undefined);
    setStatus('idle');
  }
  useLayoutEffect(() => {
    if (details.current) details.current.open = false;
    discard();
    return () => active.current?.abort();
  }, [text, client]);

  function send(input: typeof readCode.input.Type, signal: AbortSignal): Promise<Reply> {
    return client.invoke(identity, readCode, input, { scope, signal, deadlineMs: 20000 });
  }
  const symbolsOf = (file: string, signal: AbortSignal) => send({ operation: 'symbols', filePath: file }, signal);
  const relationships = (operation: 'callers' | 'tests', symbol: Symbol, signal: AbortSignal) =>
    send({ operation, symbol: { name: symbol.name, filePath: symbol.path, line: symbol.startLine } }, signal);

  // One read runs at a time. A newer choice aborts the older read, whose result is then discarded.
  async function read(work: (signal: AbortSignal) => Promise<void>) {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    try {
      await work(controller.signal);
    } catch {
      if (!controller.signal.aborted) setStatus('unavailable');
    } finally {
      if (active.current === controller) active.current = null;
    }
  }

  async function loadSymbols(signal: AbortSignal) {
    setStatus('reading');
    const [result, digest] = await Promise.all([symbolsOf(path, signal), sourceDigest(text)]);
    if (signal.aborted) return;
    if (!result.ok) return setStatus(result.code === 'forbidden' ? 'denied' : 'unavailable');
    const value = result.value;
    if (value.index.state === 'unindexed') return setStatus('unindexed');
    if (value.index.state !== 'partial' || value.coverage.state !== 'partial' ||
        value.nodes.some(node => node.path !== path) ||
        !value.sourceDigests.some(row => row.verified && row.path === path && row.digest === digest))
      return setStatus('stale');
    setDefinitions(value);
    setStatus('ready');
  }

  async function loadRelationships(symbol: Symbol, signal: AbortSignal) {
    setStatus('reading');
    setCallers(undefined);
    setTests(undefined);
    const [called, reached] = await Promise.all([
      relationships('callers', symbol, signal), relationships('tests', symbol, signal),
    ]);
    if (signal.aborted) return;
    const failed = [called, reached].find(result => !result.ok);
    if (failed && !failed.ok) return setStatus(failed.code === 'forbidden' ? 'denied' : 'unavailable');
    if (!called.ok || !reached.ok) return setStatus('unavailable');
    if (!definitions) return setStatus('stale');
    const source = definitions.sourceDigests.find(row => row.path === path);
    for (const view of [called.value, reached.value]) {
      if (view.index.state === 'unindexed') return setStatus('unindexed');
      if (view.index.state !== 'partial' || view.coverage.state !== 'partial' ||
          view.checkoutPath !== definitions.checkoutPath || view.index.generation !== definitions.index.generation ||
          view.index.indexedCommit !== definitions.index.indexedCommit ||
          !view.sourceDigests.some(row => row.path === path && row.verified && row.digest === source?.digest))
        return setStatus('stale');
      if (view.selection.state === 'not-found') return setStatus('not-found');
      if (view.selection.state === 'ambiguous') return setStatus('ambiguous');
      if (view.selection.state !== 'matched' || view.selection.candidates[0]?.id !== symbol.id)
        return setStatus('stale');
    }
    setCallers(called.value);
    setTests(reached.value);
    setStatus('ready');
  }

  const target = callers?.selection.candidates[0];
  const coverage = callers?.coverage;
  return <details ref={details} className="td-impact td-relationships" onToggle={event => {
    if (!event.currentTarget.open) discard();
    else if (!opened.current) {
      opened.current = true;
      void read(signal => loadSymbols(signal));
    }
  }}>
    <summary>Callers and tests</summary>
    {status === 'reading' && <p role="status">Reading this file’s relationships…</p>}
    {status === 'ready' && symbols.length === 0 && <p>No definitions were found in this file.</p>}
    {status === 'ready' && !selected && definitions?.coverage.resultLimitReached &&
      <p>Some definitions are outside the result limit.</p>}
    {symbols.length > 0 && <label>Symbol
      <select value={selected?.id ?? ''} onChange={event => {
        const symbol = symbols.find(item => item.id === event.currentTarget.value);
        if (!symbol) return;
        select(symbol);
        void read(signal => loadRelationships(symbol, signal));
      }}>
        <option value="" disabled>Choose a symbol</option>
        {symbols.map(symbol => <option key={symbol.id} value={symbol.id}>{label(symbol)}</option>)}
      </select>
    </label>}
    {status !== 'ready' && status !== 'reading' && status !== 'idle' && <p role="status">{notices[status]}
      {status === 'unavailable' && <>{' '}
        <button type="button" onClick={() => void read(signal => selected
          ? loadRelationships(selected, signal) : loadSymbols(signal))}>Try again</button></>}
    </p>}
    {status === 'ready' && selected && callers && tests && target && coverage && <>
      <List title="Callers" entries={directCallers(callers, target)} empty="No callers in this index." />
      <List title="Tests that may reach this symbol" entries={reachingTests(tests, target)} empty="No reaching tests in this index." />
      <p>Static candidates · {coverage.filesIndexed} of {coverage.filesListed} files indexed.
        {(coverage.resultLimitReached || tests.coverage.resultLimitReached || definitions?.coverage.resultLimitReached) && ' The result limit was reached, so some relationships may be missing.'}</p>
    </>}
  </details>;
}

export function FileRelationships({ scope, data }: UiViewProps<'file.preview.actions'>) {
  const { environmentId, projectId, threadId } = scope;
  // A read needs the whole scope and a repository-relative path. Anything else renders nothing.
  if (!environmentId || !projectId || !threadId || !isRelativePath(data.path)) return null;
  return <Relationships key={JSON.stringify([environmentId, projectId, threadId, data.path])}
    scope={{ environmentId, projectId, threadId }} path={data.path} text={data.text} />;
}
