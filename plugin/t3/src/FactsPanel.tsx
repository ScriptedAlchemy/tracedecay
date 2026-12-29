import { useFeatureClient } from '@t3tools/plugin-api/feature-client';
import type { FeatureDomainCommandDefinition } from '@t3tools/plugin-api/feature-domain';
import type { WorkspacePanelProps } from '@t3tools/plugin-api/ui';
import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import {
  editFact, FactKind, type FactRefusal, factsCollection, factsDomain, forgetFact, recalledCommand, saveFact, searchMemory, setRecall, type MemoryItem,
} from './facts/definition.ts';
import { decisions } from './impact.ts';
import { identity } from './schema.ts';
import './ImpactPanel.css';

type Scope = WorkspacePanelProps['scope'];
type Answer = typeof searchMemory.output.Type;
type Cursor = Answer['next'];
type Item = typeof MemoryItem.Type;
type Fact = Extract<Item, { type: 'fact' }>;
type Citation = Fact['citations'][number];
type Draft = { kind: Fact['kind']; statement: string; tags: string } & (
  { fact: Fact; memoryRevision: number } | { fact?: undefined; memoryRevision?: undefined }
);
type Outcome = { ok: boolean; uncertain?: boolean; code?: string; pluginError?: typeof FactRefusal.Type };
type Change = { id: string; done: string; send: (id: string) => Promise<Outcome> };

const blank: Draft = { kind: 'decision', statement: '', tags: '' };
const watches = [
  [factsCollection.localId, 'memoryRevision'],
  [decisions.localId, 'decisionRevision'],
] as const;
const gone = 'This fact was forgotten or superseded elsewhere, so it is closed here. Nothing was saved.';
const uncertain = 'T3 did not confirm this change. Retry the same change to find out.';
const states: Record<Citation['state'], string> = {
  matching: 'matches its source', changed: 'the source changed', 'other-worktree': 'cites another worktree',
  'other-thread': 'cites another conversation, open it to check', unavailable: 'the source is unavailable', unchecked: 'not checked',
};
const stored = ({ state: _state, ...citation }: Citation) => citation;

function Details({ scope }: { scope: Scope }) {
  const client = useFeatureClient();
  const { environmentId, projectId, threadId } = scope;
  const [query, setQuery] = useState('');
  const [answer, setAnswer] = useState<Answer & { query: string }>();
  const [draft, setDraft] = useState<Draft>(blank);
  const [forgetting, setForgetting] = useState<Fact>();
  const [pending, setPending] = useState<Change>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [failedClient, setFailedClient] = useState<typeof client>();
  // A refresh that failed leaves the list as it was. Nothing else tells the reader it may be behind.
  const [stale, setStale] = useState(false);
  const watching = useRef<AbortSignal | undefined>(undefined);
  const reading = useRef<AbortController | null>(null);
  // The read under way answers a search the user asked for. A change that replaces it must not make it quiet.
  const asked = useRef(false);
  // The fact whose edit is open now, for a reply that arrives after the user moved on.
  const editingNow = useRef<Fact | undefined>(undefined);
  useEffect(() => { editingNow.current = draft.fact; }, [draft.fact]);
  const opening = useRef<AbortController | null>(null);
  const shown = useRef<{ query: string; cursor: Cursor }>({ query: '', cursor: null });
  const latest = useRef<Answer | undefined>(undefined);
  const writable = client.commandAvailability(identity, factsDomain.localId, saveFact, scope).available;
  const locked = busy || !!pending;

  const read = useCallback(async (input: typeof searchMemory.input.Type, signal: AbortSignal) => {
    const result = await client.invoke(identity, searchMemory, input,
      { scope: { environmentId, projectId, threadId }, signal, deadlineMs: 20000 }).catch(() => undefined);
    return !signal.aborted ? result : undefined;
  }, [client, environmentId, projectId, threadId]);

  const search = useCallback(async (text: string, cursor: Cursor, editing: Draft, quiet = false) => {
    reading.current?.abort();
    const controller = new AbortController();
    reading.current = controller;
    shown.current = { query: text, cursor };
    asked.current = !quiet;
    const { signal } = controller;
    const query = text.trim();
    const input = query ? { query } : {};
    let result = await read({ ...input, ...(cursor && { cursor }) }, signal);
    if (cursor && result?.ok === false && result.pluginError?.reason === 'conflict') {
      shown.current = { query: text, cursor: null };
      result = await read(input, signal);
    }
    if (signal.aborted) return;
    asked.current = false;
    const next = result?.ok ? result.value : undefined;
    if (!next) {
      if (quiet) setStale(true);
      else setNotice('Project memory is unavailable. Search again.');
      return;
    }
    setStale(false);
    latest.current = next;
    setAnswer({ ...next, query: text });
    if (editing.fact && editing.memoryRevision !== next.memoryRevision) {
      const result = await read({ id: editing.fact.id }, signal);
      if (signal.aborted) return;
      const detail = result?.ok ? result.value : undefined;
      if (detail?.memoryRevision === next.memoryRevision) {
        const [fact] = detail.items;
        const current = fact?.type === 'fact' && !fact.supersededBy ? fact : undefined;
        setDraft(open => open.fact === editing.fact
          ? current ? { ...open, fact: current, memoryRevision: detail.memoryRevision } : blank
          : open);
        // The user may have moved on to another fact while this one was read.
        if (editingNow.current === editing.fact) {
          if (!current) setNotice(gone);
          else if (current.revision !== editing.fact.revision)
            setNotice('This fact was changed elsewhere. Saving replaces the new text with yours.');
        }
      }
    }
  }, [read]);

  const refresh = useEffectEvent((revisionField?: typeof watches[number][1], revision?: number) => {
    if (revisionField && latest.current?.[revisionField] === revision) return;
    const { query, cursor } = shown.current;
    void search(query, revisionField ? null : cursor, draft, latest.current !== undefined && !asked.current);
  });

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    watching.current = signal;
    const scope = { environmentId, projectId, threadId };
    const ready = new Set<string>();
    const stop = () => {
      controller.abort();
      reading.current?.abort();
      opening.current?.abort();
    };
    const failed = () => {
      if (signal.aborted) return;
      stop();
      setFailedClient(client);
    };
    for (const [collection, revisionField] of watches) {
      void client.watchProjectCollection(identity, collection, {
        scope, signal, onUpdate(update, attempt) {
          if (signal.aborted || attempt.signal.aborted) return;
          if (update.type === 'resync') refresh();
          else if (ready.size === watches.length) refresh(revisionField, update.revision);
          else {
            ready.add(collection);
            // A replacement client starts with two snapshots. Either collection may have moved.
            if (ready.size === watches.length) refresh();
          }
        },
      }).then(failed, failed);
    }
    return stop;
  }, [client, environmentId, projectId, threadId]);

  async function apply(change: Change) {
    const signal = watching.current;
    setBusy(true);
    setPending(change);
    setNotice('Saving…');
    const result = await change.send(change.id).catch((): Outcome => ({ ok: false, uncertain: true }));
    setBusy(false);
    if (!result.ok && (result.uncertain || result.code === 'unavailable')) return setNotice(uncertain);
    setPending(undefined);
    setForgetting(undefined);
    // A conflict keeps the draft, so nothing typed is lost. A fact that is gone takes its draft with it.
    const refused = result.pluginError;
    const lost = refused !== undefined && refused.reason !== 'unsupported-host';
    if (result.ok || lost) setDraft(blank);
    setNotice(result.ok ? change.done : lost ? gone : refused ? refused.message : result.code === 'invalid-input'
      ? 'Nothing was saved. Use up to 16 tags of 64 characters, and shorten a very long fact.'
      : 'Project memory changed, so nothing was saved. Check the list and try again.');
    if (!signal?.aborted) await search(shown.current.query, null, result.ok || lost ? blank : draft);
  }
  function change<Input, Output>(command: FeatureDomainCommandDefinition<Input, Output, typeof FactRefusal.Type>, input: Input, done: string) {
    void apply({ id: crypto.randomUUID(), done,
      send: commandId => client.command(identity, factsDomain.localId, command, input, { scope, commandId }) });
  }
  function save() {
    if (!answer) return;
    const content = {
      kind: draft.kind, statement: draft.statement.trim(), memoryRevision: draft.memoryRevision ?? answer.memoryRevision,
      tags: [...new Set(draft.tags.split(',').map(tag => tag.trim()).filter(Boolean))],
    };
    if (draft.fact) change(editFact, { ...content, id: draft.fact.id, citations: draft.fact.citations.map(stored) }, 'Fact updated.');
    else change(saveFact, content, 'Fact saved for this project.');
  }
  async function edit(item: Fact) {
    if (!answer) return;
    opening.current?.abort();
    const controller = new AbortController();
    opening.current = controller;
    // The list cuts long facts. Saving a cut one would lose the rest.
    let detail: Answer | undefined = answer;
    if (item.truncated) {
      const result = await read({ id: item.id }, controller.signal);
      detail = result?.ok ? result.value : undefined;
    }
    const full = item.truncated ? detail?.items[0] : item;
    if (controller.signal.aborted) return;
    if (full?.type !== 'fact' || full.supersededBy || !detail)
      return setNotice('This fact is no longer available. Search again.');
    setNotice('');
    setDraft({ fact: full, memoryRevision: detail.memoryRevision, kind: full.kind, statement: full.text, tags: full.tags.join(', ') });
  }

  if (failedClient === client) return <p role="status">Live project memory is unavailable. Reopen Project memory to reconnect.</p>;
  return <>
    <form onSubmit={event => { event.preventDefault(); setNotice(''); void search(query, null, draft); }}>
      <fieldset disabled={locked}>
        <label>Search project memory<input type="search" maxLength={1024} value={query} onChange={event => setQuery(event.target.value)} /></label>
        <button>Search</button>
      </fieldset>
    </form>
    {notice && <p role="status">{notice}</p>}
    {stale && <p role="status">The list may be out of date, because it could not be refreshed. Search again to reload it.</p>}
    {pending && !busy && <button type="button" onClick={() => void apply(pending)}>Retry same change</button>}
    {answer && <section aria-label="Project memory results">
      {answer.items.length === 0 && <p>Nothing saved matches.</p>}
      {answer.items.map(item => <article key={item.type + item.revision}>
        <p>{item.type === 'fact' ? item.kind : 'file decision'}{item.type === 'fact' && item.tags.length > 0 && ' · ' + item.tags.join(', ')}</p>
        <blockquote style={{ whiteSpace: 'pre-wrap' }}>{item.text}{item.truncated && '…'}</blockquote>
        {item.citations.map((citation, index) => <p key={index}>
          {citation.type === 'file' ? <code>{citation.path}</code> : <q>{citation.quote}</q>} {states[citation.state]}
        </p>)}
        {item.type === 'fact' && writable && (forgetting?.id === item.id
          ? <div role="group" aria-label="Confirm forget">
            <p>Forget this fact? This deletes it for the whole project and cannot be undone. Conversations where an agent saved or read it still show the text. Text already sent to a model cannot be recalled.</p>
            <button type="button" disabled={locked} onClick={() => change(forgetFact,
              { id: item.id, memoryRevision: answer.memoryRevision }, 'Fact forgotten.')}>Forget fact</button>{' '}
            <button type="button" autoFocus disabled={locked} onClick={() => setForgetting(undefined)}>Cancel</button>
          </div>
          : <p>
            <button type="button" disabled={locked} onClick={() => void edit(item)}>Edit</button>{' '}
            <button type="button" disabled={locked} onClick={() => setForgetting(item)}>Forget</button>
          </p>)}
      </article>)}
      {/* A newer search may be loading or have failed. The cursor belongs to the search that found this list. */}
      {answer.next !== null && <button type="button" disabled={locked} onClick={() => void search(answer.query, answer.next, draft)}>Next results</button>}
      {answer.coverage === 'partial' && <p>Some saved records could not be read, so this list is incomplete.</p>}
    </section>}
    {answer && writable && <>
      <form aria-label={draft.fact ? 'Edit fact' : 'Add fact'} onSubmit={event => { event.preventDefault(); save(); }}>
        <fieldset disabled={locked}>
          <label>Kind<select value={draft.kind} onChange={event => setDraft({ ...draft, kind: event.target.value as Fact['kind'] })}>
            {FactKind.literals.map(kind => <option key={kind}>{kind}</option>)}
          </select></label>
          <label>Tags, separated by commas<input value={draft.tags} onChange={event => setDraft({ ...draft, tags: event.target.value })} /></label>
        </fieldset>
        <label>{draft.fact ? 'Edit this fact' : 'Add a fact for this project'}<textarea required maxLength={12000} disabled={locked}
          value={draft.statement} onChange={event => setDraft({ ...draft, statement: event.target.value })} /></label>
        <button disabled={locked || !draft.statement.trim()}>{draft.fact ? 'Save changes' : 'Add fact'}</button>{' '}
        {draft.fact && <button type="button" disabled={locked} onClick={() => setDraft(blank)}>Cancel edit</button>}
      </form>
      <p><button type="button" disabled={locked} onClick={() => change(setRecall,
        { recall: !answer.recall, memoryRevision: answer.memoryRevision },
        answer.recall ? 'Automatic recall is off.' : 'Automatic recall is on for this project.')}>
        {answer.recall ? 'Turn off automatic recall' : 'Turn on automatic recall'}
      </button></p>
      <p>{answer.recall
        ? <>Up to four related facts are added to a message that starts a turn, in every conversation of this project. Send <code>{recalledCommand}</code> to see what was sent.</>
        : 'Facts are only read when an agent searches for them.'}</p>
    </>}
  </>;
}

/** Collapsed until opened. Renders nothing when the host has not granted the read. */
export function FactsPanel({ scope }: Pick<WorkspacePanelProps, 'scope'>) {
  const client = useFeatureClient();
  const [open, setOpen] = useState(false);
  if (client.availability?.(identity, searchMemory, scope).available !== true ||
      watches.some(([collection]) => client.projectCollectionAvailability?.(identity, collection, scope).available !== true)) return null;
  return <details className="td-impact" onToggle={event => { if (event.target === event.currentTarget) setOpen(event.currentTarget.open); }}>
    <summary>Project memory</summary>
    {open && <Details key={JSON.stringify([scope.environmentId, scope.projectId, scope.threadId])} scope={scope} />}
  </details>;
}
