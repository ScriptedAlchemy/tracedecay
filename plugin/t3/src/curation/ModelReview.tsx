import { useFeatureClient } from '@t3tools/plugin-api/feature-client';
import type { WorkspacePanelProps } from '@t3tools/plugin-api/ui';
import * as Schema from 'effect/Schema';
import { useEffect, useRef, useState } from 'react';
import { identity } from '../schema.ts';
import { cancelReview, decisionReviewDomain, readModelReview, requestReview } from './assistDefinition.ts';

type Target = typeof readModelReview.input.Type;
type Result = typeof readModelReview.output.Type;
type Write =
  | { id: string; kind: 'request'; input: typeof requestReview.input.Type }
  | { id: string; kind: 'cancel'; input: typeof cancelReview.input.Type };

const valid = Schema.is(requestReview.input);
const advice = { keep: 'Keep', revise: 'Revise', retire: 'Retire' } as const;
const lost = 'Status unknown. Retry the same action to recover its receipt.';
const unavailable = 'Assisted review is unavailable. Try refreshing.';

/** Optional one-shot model review of one current, verified decision marked Unhelpful. */
export function ModelReview({ scope, target, note, disabled, onLock }: {
  scope: WorkspacePanelProps['scope'];
  target: Target;
  note: string;
  disabled: boolean;
  onLock: (locked: boolean) => void;
}) {
  const client = useFeatureClient();
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState<Result>();
  const [notice, setNotice] = useState('');
  const [pending, setPending] = useState<Write>();
  const [busy, setBusy] = useState(false);
  const active = useRef<AbortController | null>(null);
  const locked = useRef(false);
  const unlock = useRef(onLock);
  unlock.current = onLock;
  const can = (command: typeof requestReview | typeof cancelReview) =>
    client.commandAvailability(identity, decisionReviewDomain.localId, command, scope).available;
  const canRequest = can(requestReview);
  const canCancel = can(cancelReview);

  useEffect(() => () => {
    active.current?.abort();
    if (locked.current) unlock.current(false);
  }, []);

  function lock(value: boolean) {
    if (locked.current === value) return;
    locked.current = value;
    unlock.current(value);
  }

  async function read(saved = '') {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    setBusy(true);
    setResult(undefined);
    setNotice(saved + 'Checking assisted review…');
    try {
      const response = await client.invoke(identity, readModelReview, target, { scope, signal });
      if (signal.aborted) return;
      if (response.ok && response.value.state === 'stale') {
        setNotice('The decision or its feedback changed. Refresh the decision review.');
      } else if (response.ok && response.value.state !== 'unavailable') {
        setResult(response.value);
        setNotice(saved.trim());
      } else setNotice(saved + unavailable);
    } catch {
      if (!signal.aborted) setNotice(saved + unavailable);
    } finally {
      if (active.current === controller) active.current = null;
      if (!signal.aborted) setBusy(false);
    }
  }

  async function write(request: Write) {
    if (active.current || disabled) return;
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    const retry = pending?.id === request.id;
    setPending(request);
    lock(true);
    setBusy(true);
    setResult(undefined);
    setNotice(request.kind === 'request' ? 'Requesting assisted review…' : 'Stopping assisted review…');
    const options = { scope, commandId: request.id, signal };
    let confirmed = false;
    try {
      const response = request.kind === 'request'
        ? await client.command(identity, decisionReviewDomain.localId, requestReview, request.input, options)
        : await client.command(identity, decisionReviewDomain.localId, cancelReview, request.input, options);
      if (signal.aborted) return;
      if (!response.ok && (response.uncertain ||
        (retry && (response.code === 'unavailable' || response.code === 'forbidden')))) {
        setNotice(lost);
      } else {
        setPending(undefined);
        lock(false);
        confirmed = response.ok;
        if (!response.ok) setNotice('The action was declined. Refresh before trying again.');
      }
    } catch {
      if (!signal.aborted) setNotice(lost);
    } finally {
      if (active.current === controller) active.current = null;
      if (!signal.aborted) setBusy(false);
    }
    if (confirmed) await read(request.kind === 'request' ? 'Review requested. ' : 'Review stopped. ');
  }

  const idle = busy || disabled || !!pending;
  return <details className="td-model-review" onToggle={event => {
    const next = event.currentTarget.open;
    setOpen(next);
    if (next && !result && !pending) void read();
    if (!next && !pending) {
      active.current?.abort();
      setResult(undefined);
      setNotice('');
    }
  }}>
    <summary>Assisted review (optional)</summary>
    {open && <>
      <p className="td-decision-status" role="status">{notice || (pending && !busy ? lost : '')}</p>
      {result?.state === 'ready' && <section aria-label="Model recommendation">
        <strong>Recommendation · {advice[result.recommendation]}</strong>
        <p style={{ whiteSpace: 'pre-wrap' }}>{result.explanation}</p>
        <small>A suggestion only. The decision does not change unless you change it.</small>
      </section>}
      {result?.state === 'pending' && <p>A T3 model is reviewing this decision.</p>}
      {(result?.state === 'empty' || result?.state === 'cancelled') && canRequest && !pending &&
        <form onSubmit={event => {
          event.preventDefault();
          const values = new FormData(event.currentTarget);
          const input = { ...target, modelSelection: {
            instanceId: String(values.get('instance')).trim(), model: String(values.get('model')).trim(),
          } };
          if (!valid(input)) return setNotice('Enter a valid T3 generator instance ID and model name.');
          void write({ id: crypto.randomUUID(), kind: 'request', input });
        }}>
          <p>When you request a review, T3 sends the note below and your Unhelpful rating to the
            text generator you select. T3 leaves out the file path, contents, and chat history.
            The selected provider may charge for this. Nothing changes automatically.</p>
          <blockquote style={{ whiteSpace: 'pre-wrap' }}>{note}</blockquote>
          <code>{target.path}</code>
          <fieldset disabled={idle}>
            <label>Generator instance ID<input name="instance" required maxLength={64} /></label>
            <label>Model name<input name="model" required maxLength={256} /></label>
            <button type="submit">Request review</button>
          </fieldset>
        </form>}
      {result?.state === 'pending' && canCancel && !pending && <button type="button" disabled={idle}
        onClick={() => void write({ id: crypto.randomUUID(), kind: 'cancel', input: target })}>Stop review</button>}
      {pending && <button type="button" disabled={busy || disabled || !(pending.kind === 'request' ? canRequest : canCancel)}
        onClick={() => void write(pending)}>Retry the same {pending.kind === 'request' ? 'request' : 'stop'}</button>}
      {!pending && <button type="button" disabled={idle} onClick={() => void read()}>Refresh assisted review</button>}
    </>}
  </details>;
}
