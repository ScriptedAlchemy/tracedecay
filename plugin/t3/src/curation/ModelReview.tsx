import { GenerationChoice, selectedModel } from '../GenerationChoice.tsx';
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
const refusals = {
  'background-off': 'The note was not sent because model use is off for TraceDecay or paused for all plugins. To allow it, open T3 Settings → Labs → Zack → Plugin model use. Then request the review again.',
  'daily-limit': 'The note was not sent because TraceDecay reached its daily model call limit. The count resets at midnight on the T3 server. Request the review again after that.',
  'not-started': 'T3 did not start the review, and TraceDecay has no record of sending the note. You can request it again.',
} as const;
const lost = 'Status unknown. Retry the same action to recover its receipt.';
const unavailable = 'Assisted review is unavailable. Refresh or reopen this store with a compatible plugin version.';

/** Optional one-shot model review of one current, verified decision marked Unhelpful. */
export function ModelReview({ scope, target, note, disabled, onLock, invalidateInspection }: {
  scope: WorkspacePanelProps['scope'];
  target: Target;
  note: string;
  disabled: boolean;
  onLock: (locked: boolean) => boolean;
  invalidateInspection: (notice: string) => void;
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
    active.current = null;
    if (locked.current) unlock.current(false);
  }, []);

  function lock(value: boolean) {
    if (locked.current === value) return true;
    if (!unlock.current(value)) return false;
    locked.current = value;
    return true;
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
        invalidateInspection('The decision or its feedback changed. Inspect the file again.');
      } else if (response.ok) {
        setResult(response.value);
        setNotice(response.value.state === 'unavailable' ? saved + unavailable : saved.trim());
      } else invalidateInspection(saved + unavailable);
    } catch {
      if (!signal.aborted) invalidateInspection(saved + unavailable);
    } finally {
      if (active.current === controller) {
        active.current = null;
        setBusy(false);
      }
    }
  }

  async function write(request: Write) {
    if (active.current || disabled || !lock(true)) return;
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    const retry = pending?.id === request.id;
    setPending(request);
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
    if (confirmed) await read(request.kind === 'request' ? 'Review requested. ' : '');
  }

  const idle = busy || disabled || !!pending;
  const uncertain = result?.state === 'uncertain' ? result : undefined;
  return <details className="td-model-review" onToggle={event => {
    const next = event.currentTarget.open;
    setOpen(next);
    if (next && !result && !pending) void read();
    if (!next && !pending) {
      const controller = active.current;
      active.current = null;
      controller?.abort();
      setBusy(false);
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
      {result?.state === 'cancelled' && <p>{result.beforeDispatch ? 'Review stopped before sending the note.' : 'Review stopped.'}</p>}
      {result?.state === 'selection-unavailable' && <p>The note was not sent. Choose an available provider and model again.</p>}
      {result?.state === 'refused' && <p>{refusals[result.reason]}</p>}
      {result?.state === 'no-recommendation' && <p>The review finished without a usable recommendation. The provider may have charged for it.</p>}
      {uncertain && <p>T3 could not confirm the outcome of the previous review. The provider may have processed it and charged for it.</p>}
      {(result?.state === 'empty' || result?.state === 'cancelled' ||
        result?.state === 'selection-unavailable' || result?.state === 'refused' || result?.state === 'no-recommendation' || uncertain) && canRequest && !pending &&
        <form onSubmit={event => {
          event.preventDefault();
          if (uncertain && !new FormData(event.currentTarget).has('confirmUncertainAttempt')) return;
          const input = { ...target, modelSelection: selectedModel(event.currentTarget),
            ...(uncertain && { confirmUncertainAttempt: uncertain.attempt }),
          };
          if (!valid(input)) return setNotice('Choose a provider and model or enter a configured generator.');
          void write({ id: crypto.randomUUID(), kind: 'request', input });
        }}>
          <p>When you request a review, T3 sends the note below and your Unhelpful rating to the
            model you select. T3 leaves out the file path, contents, and chat history.
            The selected provider may charge for this. Nothing changes automatically.</p>
          <blockquote style={{ whiteSpace: 'pre-wrap' }}>{note}</blockquote>
          <code>{target.path}</code>
          <fieldset disabled={idle}>
            <GenerationChoice scope={scope} />
            {uncertain && <label>
              <input type="checkbox" name="confirmUncertainAttempt" required />
              I understand a new review may incur another charge.
            </label>}
            <button type="submit">{uncertain ? 'Request another review' : 'Request review'}</button>
          </fieldset>
        </form>}
      {result?.state === 'unavailable' && canCancel && !pending &&
        <p>If an earlier request expired or was interrupted, stop any pending review before requesting another.</p>}
      {(result?.state === 'pending' || result?.state === 'unavailable') && canCancel && !pending && <button type="button" disabled={idle}
        onClick={() => void write({ id: crypto.randomUUID(), kind: 'cancel', input: target })}>Stop review</button>}
      {pending && <button type="button" disabled={busy || disabled || !(pending.kind === 'request' ? canRequest : canCancel)}
        onClick={() => void write(pending)}>Retry the same {pending.kind === 'request' ? 'request' : 'stop'}</button>}
      {!pending && <button type="button" disabled={idle} onClick={() => void read()}>Refresh assisted review</button>}
    </>}
  </details>;
}
