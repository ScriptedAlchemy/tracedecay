import { useFeatureClient, type FeatureClient, type FeatureResult } from '@t3tools/plugin-api/feature-client';
import type { UiViewProps } from '@t3tools/plugin-api/ui';
import * as Schema from 'effect/Schema';
import { useLayoutEffect, useRef, useState } from 'react';
import { readCode } from './codeQueryDefinition.ts';
import { codePath } from './core/path.ts';
import { untracedTests } from './core/projectCode.ts';
import { identity } from './schema.ts';
import '../../../dashboard/src/workspaces/agents/squad/tokens.css';
import './ImpactPanel.css';
import './FileRelationships.css';

type Result = typeof readCode.output.Type;
type Symbol = Result['nodes'][number];
type Scope = { environmentId: string; projectId: string; threadId: string };
type Status = 'reading' | 'denied' | 'unavailable' | 'unindexed' | 'stale' | 'not-found' | 'ambiguous' | 'ready';
type Reply = FeatureResult<Result, typeof readCode.error.Type>;

const isRelativePath = Schema.is(codePath);
const freshnessIntervalMs = 5000;
const label = (symbol: Symbol) => `${symbol.name} · ${symbol.path}:${symbol.startLine}`;
const notices = {
  denied: 'T3 declined this read. File relationships need filesystem read access for this thread.',
  unavailable: 'File relationships are unavailable for this checkout right now.',
  unindexed: 'This checkout has not been indexed, so no relationships can be reported.',
  stale: 'The index or checkout changed. Relationships are hidden until refreshed.',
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

function sameCheckout(view: Result, baseline: Result) {
  return view.index.state === 'partial' && view.coverage.state === 'partial' &&
    view.checkoutPath === baseline.checkoutPath && view.index.indexedCommit === baseline.index.indexedCommit &&
    view.index.headCommit === baseline.index.headCommit;
}

function latest(a: Result, b: Result) {
  return b.index.generation > a.index.generation ? b : a;
}

function sameGeneration(view: Result, baseline: Result) {
  return sameCheckout(view, baseline) && view.index.generation === baseline.index.generation &&
    view.index.indexedAt === baseline.index.indexedAt;
}

function failureStatus(reply: Reply): 'denied' | 'unavailable' {
  return !reply.ok && reply.code === 'forbidden' ? 'denied' : 'unavailable';
}

function request(client: FeatureClient, scope: Scope, input: typeof readCode.input.Type, signal: AbortSignal): Promise<Reply> {
  return client.invoke(identity, readCode, input, { scope, signal, deadlineMs: 20000 });
}

async function validate(client: FeatureClient, scope: Scope, baseline: Result, signal: AbortSignal) {
  const reply = await request(client, scope, { operation: 'freshness' }, signal);
  if (!reply.ok) return failureStatus(reply);
  if (reply.value.index.state === 'unindexed') return 'unindexed';
  return sameGeneration(reply.value, baseline) ? 'ready' : 'stale';
}

function Relationships({ scope, path, text, workspaceRevision }: {
  scope: Scope; path: string; text: string; workspaceRevision: string | null;
}) {
  const client = useFeatureClient();
  const [definitions, setDefinitions] = useState<Result>();
  const symbols = definitions?.nodes ?? [];
  const [selected, select] = useState<Symbol>();
  const [status, setStatus] = useState<Status | 'idle'>('idle');
  const [callers, setCallers] = useState<Result>();
  const [tests, setTests] = useState<Result>();
  const active = useRef<AbortController | null>(null);
  const checking = useRef<AbortController | null>(null);
  // Set synchronously so two toggle events in one tick cannot start two reads.
  const opened = useRef(false);
  const details = useRef<HTMLDetailsElement>(null);
  const revision = useRef(workspaceRevision);
  function clearResults(next: Status | 'idle') {
    setDefinitions(undefined);
    select(undefined);
    setCallers(undefined);
    setTests(undefined);
    setStatus(next);
  }
  function abortReads() {
    active.current?.abort();
    checking.current?.abort();
  }
  function discard() {
    opened.current = false;
    abortReads();
    clearResults('idle');
  }
  useLayoutEffect(() => {
    if (details.current) details.current.open = false;
    discard();
    return abortReads;
  }, [text, client]);
  useLayoutEffect(() => {
    if (workspaceRevision === revision.current) return;
    revision.current = workspaceRevision;
    if (!opened.current) return;
    abortReads();
    clearResults('stale');
  }, [workspaceRevision]);

  // The host hints at reported mutations. The retained index must also be checked for edits
  // from outside the active thread or for a generation advanced by another query.
  const { environmentId, projectId, threadId } = scope;
  const baseline = callers && tests ? latest(callers, tests) : definitions;
  useLayoutEffect(() => {
    const element = details.current;
    const document = element?.ownerDocument;
    const window = document?.defaultView;
    if (!baseline || !element || !document || !window) return;
    const scope = { environmentId, projectId, threadId };
    let timer: number | undefined;
    let disposed = false;
    const schedule = () => {
      window.clearTimeout(timer);
      if (!disposed && document.visibilityState === 'visible')
        timer = window.setTimeout(() => void check(), freshnessIntervalMs);
    };
    const check = async () => {
      window.clearTimeout(timer);
      if (disposed || document.visibilityState !== 'visible' || !element.open) return;
      if (checking.current) return;
      if (active.current || element.getClientRects().length === 0) return schedule();
      const controller = new AbortController();
      checking.current = controller;
      const next = await validate(client, scope, baseline, controller.signal).catch(() => 'unavailable' as const);
      if (checking.current === controller) checking.current = null;
      if (disposed) return;
      if (controller.signal.aborted || next === 'ready') schedule();
      else clearResults(next);
    };
    const onVisibility = () => void check();
    schedule();
    window.addEventListener('focus', onVisibility);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      const controller = checking.current;
      checking.current = null;
      controller?.abort();
      window.removeEventListener('focus', onVisibility);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [client, environmentId, projectId, threadId, baseline]);
  const relationships = (operation: 'callers' | 'tests', symbol: Symbol, signal: AbortSignal) =>
    request(client, scope, { operation, symbol: { name: symbol.name, filePath: symbol.path, line: symbol.startLine } }, signal);

  // A newer choice aborts the previous selection read.
  async function read(work: (signal: AbortSignal) => Promise<void>) {
    abortReads();
    const controller = new AbortController();
    active.current = controller;
    try {
      await work(controller.signal);
    } catch {
      if (!controller.signal.aborted) clearResults('unavailable');
    } finally {
      if (active.current === controller) active.current = null;
    }
  }

  async function loadSymbols(signal: AbortSignal) {
    setStatus('reading');
    const [result, digest] = await Promise.all([
      request(client, scope, { operation: 'symbols', filePath: path }, signal), sourceDigest(text),
    ]);
    if (signal.aborted) return;
    if (!result.ok) return setStatus(failureStatus(result));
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
    if (!called.ok || !reached.ok) return clearResults(
      failureStatus(called) === 'denied' || failureStatus(reached) === 'denied' ? 'denied' : 'unavailable',
    );
    if (!definitions) return clearResults('stale');
    // A name query can admit distant callers beyond the file outline's sample.
    // The declaration must still identify the same source. Looking for tests can
    // read more files than looking for callers, so the last generation covers both.
    const focused = called.value;
    if (focused.index.state === 'unindexed' || reached.value.index.state === 'unindexed')
      return clearResults('unindexed');
    const expanded = sameCheckout(focused, definitions) && focused.index.generation > definitions.index.generation;
    if ((!expanded && !sameGeneration(focused, definitions)) || !sameCheckout(reached.value, focused))
      return clearResults('stale');
    const source = definitions.sourceDigests.find(row => row.path === path);
    for (const view of [focused, reached.value]) {
      if (!view.sourceDigests.some(row => row.path === path && row.verified && row.digest === source?.digest))
        return clearResults('stale');
      if (view.selection.state === 'not-found') return setStatus('not-found');
      if (view.selection.state === 'ambiguous') return setStatus('ambiguous');
      if (view.selection.state !== 'matched' || view.selection.candidates[0]?.id !== symbol.id)
        return clearResults('stale');
    }
    const next = await validate(client, scope, latest(focused, reached.value), signal);
    if (signal.aborted) return;
    if (next !== 'ready') return clearResults(next);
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
      void read(loadSymbols);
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
      {(status === 'unavailable' || status === 'stale') && <>{' '}
        <button type="button" onClick={() => void read(loadSymbols)}>
          {status === 'stale' ? 'Refresh relationships' : 'Try again'}
        </button></>}
    </p>}
    {status === 'ready' && selected && callers && tests && target && coverage && <>
      <List title="Callers" entries={directCallers(callers, target)} empty="No callers in this index." />
      <List title="Tests that may reach this symbol" entries={reachingTests(tests, target)}
        empty={tests.coverage.limitations.includes(untracedTests)
          ? 'Tests were not looked up. This symbol may still have tests.' : 'No reaching tests in this index.'} />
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
    scope={{ environmentId, projectId, threadId }} path={data.path} text={data.text}
    workspaceRevision={data.workspaceRevision} />;
}
