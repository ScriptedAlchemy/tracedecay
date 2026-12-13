import { useFeatureClient } from '@t3tools/plugin-api/feature-client';
import type { WorkspacePanelProps } from '@t3tools/plugin-api/ui';
import { useState } from 'react';
import { decisionDomain, retract, type readImpact } from './impact.ts';
import { identity } from './schema.ts';

type Report = typeof readImpact.output.Type;
type Decision = Report['decisions'][number];
type Pending = { id: string; input: typeof retract.input.Type };
const uncertain = 'Retraction status unknown. Retry the same retraction to recover its receipt.';

export function Retraction({ report, scope, disabled, lock, invalidate }: {
  report: Report;
  scope: WorkspacePanelProps['scope'];
  disabled: boolean;
  lock: (locked: boolean) => void;
  invalidate: (notice: string) => void;
}) {
  const client = useFeatureClient();
  const [confirming, setConfirming] = useState<Decision>();
  const [pending, setPending] = useState<Pending>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const available = client.commandAvailability(identity, decisionDomain.localId, retract, scope).available;
  if (!available && !pending) return null;

  function confirm(item: Decision | undefined) {
    setConfirming(item);
    lock(item !== undefined);
  }

  async function submit(request: Pending) {
    setBusy(true);
    setPending(request);
    setConfirming(undefined);
    lock(true);
    setNotice('Retracting decision…');
    try {
      const result = await client.command(identity, decisionDomain.localId, retract, request.input,
        { scope, commandId: request.id });
      if (result.ok) {
        setPending(undefined);
        lock(false);
        invalidate('Decision retracted. Inspect again for the current history.');
      } else if (result.uncertain || result.code === 'unavailable') setNotice(uncertain);
      else {
        setPending(undefined);
        lock(false);
        invalidate('The decision was not retracted. Inspect again before retrying.');
      }
    } catch {
      setNotice(uncertain);
    } finally {
      setBusy(false);
    }
  }

  if (pending) return <section aria-label="Retract decision">
    {notice && <p role="status">{notice}</p>}
    <button type="button" disabled={busy} onClick={() => void submit(pending)}>Retry same retraction</button>
  </section>;
  if (confirming) return <section role="group" aria-label="Confirm retraction">
    <p>Retract decision {confirming.revision} for <code>{confirming.path}</code>?</p>
    <blockquote>{confirming.note}</blockquote>
    <p>This removes the note from project decisions, command receipts and stored context in this project. It cannot be
      undone. Text already delivered to a model provider cannot be recalled.</p>
    <button type="button" disabled={busy} onClick={() => void submit({ id: crypto.randomUUID(), input: {
      path: confirming.path, revision: confirming.revision, projectRevision: report.projectRevision,
    } })}>Confirm retraction</button>
    <button type="button" disabled={busy} onClick={() => confirm(undefined)}>Cancel</button>
  </section>;
  return <section aria-label="Retract decisions">
    {report.decisions.map(item => <button key={item.revision} type="button" disabled={busy || disabled}
      onClick={() => confirm(item)}>Retract decision {item.revision}</button>)}
  </section>;
}
