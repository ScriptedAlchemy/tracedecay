import { useFeatureClient } from '@t3tools/plugin-api/feature-client';
import type { FeatureDomainCommandDefinition } from '@t3tools/plugin-api/feature-domain';
import type { WorkspacePanelProps } from '@t3tools/plugin-api/ui';
import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import {
  editFact, FactKind, type FactRefusal, factsDomain, forgetFact, recalledCommand, saveFact, searchMemory, setRecall, type MemoryItem,
} from './facts/definition.ts';
import { identity } from './schema.ts';
import './ImpactPanel.css';

type Scope = WorkspacePanelProps['scope'];
type Answer = typeof searchMemory.output.Type;
type Item = typeof MemoryItem.Type;
type Fact = Extract<Item, { type: 'fact' }>;
type Citation = Fact['citations'][number];
type Draft = { fact?: Fact; kind: Fact['kind']; statement: string; tags: string };
type Outcome = { ok: boolean; uncertain?: boolean; code?: string; pluginError?: typeof FactRefusal.Type };
type Change = { id: string; done: string; send: (id: string) => Promise<Outcome> };

const blank: Draft = { kind: 'decision', statement: '', tags: '' };
const checkInterval = 5000;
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
  const [answer, setAnswer] = useState<Answer>();
  const [draft, setDraft] = useState<Draft>(blank);
  const [forgetting, setForgetting] = useState<Fact>();
  const [pending, setPending] = useState<Change>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const reading = useRef<AbortController | null>(null);
  const shown = useRef({ query: '', offset: 0 });
  const writable = client.commandAvailability(identity, factsDomain.localId, saveFact, scope).available;
  const locked = busy || !!pending;

  const read = useCallback(async (input: typeof searchMemory.input.Type, quiet = false) => {
    reading.current?.abort();
    const controller = new AbortController();
    reading.current = controller;
    const result = await client.invoke(identity, searchMemory, input,
      { scope: { environmentId, projectId, threadId }, signal: controller.signal, deadlineMs: 20000 }).catch(() => undefined);
    if (controller.signal.aborted) return undefined;
    reading.current = null;
    if (!result?.ok && !quiet) setNotice('Project memory is unavailable. Search again.');
    return result?.ok ? result.value : undefined;
  }, [client, environmentId, projectId, threadId]);
  const search = useCallback(async (text: string, offset = 0, quiet = false) => {
    const next = await read({ ...(text.trim() && { query: text.trim() }), ...(offset && { offset }) }, quiet);
    if (!next) return;
    shown.current = { query: text, offset };
    setAnswer(next);
  }, [read]);
  useEffect(() => {
    void search('');
    return () => reading.current?.abort();
  }, [search]);

  // T3 does not announce a change another conversation made to the project's records, so an open panel looks for it.
  const follow = useEffectEvent(async () => {
    if (!answer || locked || reading.current || document.visibilityState !== 'visible') return;
    const editing = draft.fact;
    const latest = await read({ knownRevision: answer.memoryRevision, ...(editing ? { id: editing.id } : { limit: 1 }) }, true);
    if (!latest || latest.memoryRevision === answer.memoryRevision) return;
    if (editing) {
      const [current] = latest.items;
      const replace = (next: (open: Draft) => Draft) => setDraft(open => open.fact?.id === editing.id ? next(open) : open);
      if (current?.type !== 'fact' || current.supersededBy) {
        replace(() => blank);
        setNotice(gone);
      } else if (current.revision !== editing.revision) {
        replace(open => ({ ...open, fact: current }));
        setNotice('This fact was changed elsewhere. Saving replaces the new text with yours.');
      }
    }
    await search(shown.current.query, shown.current.offset, true);
  });
  useEffect(() => {
    const check = () => void follow();
    const timer = setInterval(check, checkInterval);
    window.addEventListener('focus', check);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', check);
    };
  }, []);

  async function apply(change: Change) {
    reading.current?.abort();
    reading.current = null;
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
    await search(query);
  }
  function change<Input, Output>(command: FeatureDomainCommandDefinition<Input, Output, typeof FactRefusal.Type>, input: Input, done: string) {
    void apply({ id: crypto.randomUUID(), done,
      send: commandId => client.command(identity, factsDomain.localId, command, input, { scope, commandId }) });
  }
  function save() {
    if (!answer) return;
    const content = {
      kind: draft.kind, statement: draft.statement.trim(), memoryRevision: answer.memoryRevision,
      tags: [...new Set(draft.tags.split(',').map(tag => tag.trim()).filter(Boolean))],
    };
    if (draft.fact) change(editFact, { ...content, id: draft.fact.id, citations: draft.fact.citations.map(stored) }, 'Fact updated.');
    else change(saveFact, content, 'Fact saved for this project.');
  }
  async function edit(item: Fact) {
    // The list cuts long facts. Saving a cut one would lose the rest.
    const full = item.truncated ? (await read({ id: item.id }))?.items[0] : item;
    if (full?.type !== 'fact') return setNotice('This fact is no longer available. Search again.');
    setNotice('');
    setDraft({ fact: full, kind: full.kind, statement: full.text, tags: full.tags.join(', ') });
  }

  return <>
    <form onSubmit={event => { event.preventDefault(); setNotice(''); void search(query); }}>
      <fieldset disabled={locked}>
        <label>Search project memory<input type="search" maxLength={1024} value={query} onChange={event => setQuery(event.target.value)} /></label>
        <button>Search</button>
      </fieldset>
    </form>
    {notice && <p role="status">{notice}</p>}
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
      {answer.next !== null && <button type="button" disabled={locked} onClick={() => void search(query, answer.next!)}>Next results</button>}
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
  if (client.availability?.(identity, searchMemory, scope).available !== true) return null;
  return <details className="td-impact" onToggle={event => { if (event.target === event.currentTarget) setOpen(event.currentTarget.open); }}>
    <summary>Project memory</summary>
    {open && <Details key={JSON.stringify([scope.environmentId, scope.projectId, scope.threadId])} scope={scope} />}
  </details>;
}
