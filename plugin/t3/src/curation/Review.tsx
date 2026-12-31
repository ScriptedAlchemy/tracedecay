import { useFeatureClient } from '@t3tools/plugin-api/feature-client';
import type { WorkspacePanelProps } from '@t3tools/plugin-api/ui';
import { useEffect, useRef, useState, type RefObject } from 'react';
import type { readImpact } from '../impact.ts';
import { identity } from '../schema.ts';
import { readModelReview } from './assistDefinition.ts';
import { decisionCurationDomain, readDecisionCuration, recordDecisionFeedback } from './definition.ts';
import { ModelReview } from './ModelReview.tsx';

type Report = typeof readImpact.output.Type;
type Decision = Report['decisions'][number];
type Curation = Extract<typeof readDecisionCuration.output.Type, { state: 'ready' }>;
type Feedback = typeof recordDecisionFeedback.input.Type;
type Pending = { id: string; input: Feedback };

const labels = {
  matching: 'Source matches', changed: 'Source changed', unavailable: 'Source unavailable',
  'other-worktree': 'Another worktree',
};
const verdicts = [
  ['helpful', 'Helpful'], ['unhelpful', 'Unhelpful'], ['irrelevant', 'Irrelevant'],
] as const;
const uncertain = 'Feedback status unknown. Retry the same feedback to recover its receipt.';

export function Review({ report, scope, container, disabled, retracting, openFile, lockInspection, invalidateInspection, repository }: {
  report: Report;
  /** The repository impact read from. Feedback is validated against the same one. */
  repository?: string;
  scope: WorkspacePanelProps['scope'];
  container: RefObject<HTMLDetailsElement | null>;
  disabled: boolean;
  retracting: boolean;
  openFile: (path: string) => void;
  lockInspection: (locked: boolean) => boolean;
  invalidateInspection: (notice: string) => void;
}) {
  const client = useFeatureClient();
  const [review, setReview] = useState<Curation>();
  const [notice, setNotice] = useState('');
  const [pending, setPending] = useState<Pending>();
  const [busy, setBusy] = useState(false);
  const [assisting, setAssisting] = useState(false);
  const reading = useRef<AbortController | null>(null);
  const writing = useRef<AbortController | null>(null);
  const status = useRef<HTMLParagraphElement>(null);
  const { analysis } = report;
  const binding = analysis.state === 'ready'
    ? { path: analysis.path, worktree: analysis.worktree, digest: analysis.digest } : undefined;
  function matches(item: Decision) {
    return binding && item.source === 'matching' && item.path === binding.path &&
      item.worktree === binding.worktree && item.digest === binding.digest;
  }
  // The impact page is project-wide. Another checkout may have displaced a local decision.
  const widerReview = report.more && report.decisions.some(item => item.source === 'other-worktree');
  const visible = report.decisions.filter(matches);
  const canRead = !!binding && (widerReview || visible.length > 0) &&
    client.availability?.(identity, readDecisionCuration, scope).available === true;
  const canWrite = canRead &&
    client.commandAvailability(identity, decisionCurationDomain.localId, recordDecisionFeedback, scope).available;
  const canAssist = canRead && client.availability?.(identity, readModelReview, scope).available === true;
  const current = canRead && !disabled ? review : undefined;
  const blocked = disabled || retracting;
  const feedback = new Map(current?.feedback.map(row => [row.decisionRevision, row.verdict]));
  const decisions = [...report.decisions, ...(current?.matches ?? [])];
  const queue = current?.review.flatMap(({ decisionRevision }) =>
    decisions.filter(item => item.revision === decisionRevision && feedback.has(item.revision) && matches(item))) ?? [];
  const remaining = decisions.filter(item => !queue.includes(item));

  useEffect(() => {
    const details = container.current;
    function onToggle() {
      if (details?.open) return;
      reading.current?.abort();
      setReview(undefined);
      setNotice('');
    }
    details?.addEventListener('toggle', onToggle);
    return () => {
      details?.removeEventListener('toggle', onToggle);
      reading.current?.abort();
      writing.current?.abort();
    };
  }, [container]);

  useEffect(() => {
    if (canRead) return;
    reading.current?.abort();
    setReview(undefined);
    setNotice('');
  }, [canRead]);

  useEffect(() => {
    // A retraction holds the inspection. A review that was still loading must not replace it.
    if (!retracting || !reading.current) return;
    reading.current.abort();
    setNotice('');
  }, [retracting]);

  async function read(saved = '') {
    if (!container.current?.open || !canRead || !binding || reading.current || writing.current || assisting || retracting) return;
    const controller = new AbortController();
    reading.current = controller;
    const { signal } = controller;
    setBusy(true);
    setReview(undefined);
    setNotice(saved + 'Loading decision review…');
    const unavailable = saved + 'Decision review is unavailable. Inspect the file again.';
    try {
      const input = widerReview ? { ...binding, projectRevision: report.projectRevision } : binding;
      const result = await client.invoke(identity, readDecisionCuration, input, { scope, signal });
      if (signal.aborted || !container.current?.open) return;
      if (result.ok && result.value.state === 'ready') {
        const verified = new Set(result.value.feedback.map(item => item.decisionRevision));
        const additional = new Map<number, Decision>();
        if (widerReview) {
          for (const item of result.value.matches ?? []) {
            if (matches(item) && verified.has(item.revision) && item.revision <= report.projectRevision &&
                !report.decisions.some(existing => existing.revision === item.revision))
              additional.set(item.revision, item);
          }
        }
        const stale = widerReview
          ? !result.value.matches || visible.some(item => !verified.has(item.revision)) ||
            visible.length + additional.size !== verified.size
          : !visible.some(item => verified.has(item.revision));
        if (stale || review?.feedback.some(item => !verified.has(item.decisionRevision))) {
          invalidateInspection(saved + 'The review is out of date. Inspect the file again to review its decisions.');
          return;
        }
        setReview({ ...result.value, matches: [...additional.values()] });
        setNotice(saved.trim());
      } else if (result.ok && result.value.state === 'stale') {
        invalidateInspection(saved + 'The review is out of date. Inspect the file again to review its decisions.');
      } else invalidateInspection(unavailable);
    } catch {
      if (!signal.aborted && container.current?.open) invalidateInspection(unavailable);
    } finally {
      reading.current = null;
      setBusy(false);
    }
  }

  async function submit(request: Pending) {
    if (!container.current?.open || !canWrite || blocked || assisting || reading.current || writing.current) return;
    if (!pending && !lockInspection(true)) return;
    const controller = new AbortController();
    writing.current = controller;
    const { signal } = controller;
    setPending(request);
    setBusy(true);
    setReview(undefined);
    setNotice('Saving feedback…');
    status.current?.focus();
    const saved = request.input.verdict === null ? 'Feedback cleared.' : 'Feedback saved.';
    let confirmed = false;
    try {
      const result = await client.command(identity, decisionCurationDomain.localId, recordDecisionFeedback,
        request.input, { scope, commandId: request.id, signal });
      if (signal.aborted) return;
      if (!result.ok && (result.uncertain ||
        (pending && (result.code === 'unavailable' || result.code === 'forbidden')))) {
        setNotice(uncertain);
      } else {
        setPending(undefined);
        lockInspection(false);
        confirmed = result.ok;
        setNotice(result.ok ? saved : 'Feedback was declined. Review the current decisions before trying again.');
      }
    } catch {
      if (!signal.aborted) setNotice(uncertain);
    } finally {
      writing.current = null;
      if (!signal.aborted) setBusy(false);
    }
    if (confirmed) await read(saved + ' ');
  }

  function assist(locked: boolean) {
    if (!lockInspection(locked)) return false;
    setAssisting(locked);
    return true;
  }

  function decision(item: Decision) {
    const verified = matches(item) && feedback.has(item.revision);
    const selected = feedback.get(item.revision);
    function choose(verdict: Feedback['verdict']) {
      if (!verified || !binding || !current || pending) return;
      void submit({ id: crypto.randomUUID(), input: {
        ...binding, decisionRevision: item.revision, feedbackRevision: current.feedbackRevision, verdict,
        ...(repository && { repository }),
      } });
    }
    return <article key={item.revision}>
      <p>{item.note}</p>
      <small>{labels[item.source]} · {item.authoredAt} · Thread {item.threadId}</small>
      <code>{item.path} · {item.digest.slice(0, 12)}</code>
      {matches(item) && <button type="button" onClick={() => openFile(item.path)}>Open cited file</button>}
      {verified && current && canAssist && selected === 'unhelpful' && binding &&
        <ModelReview key={`${item.revision}:${current.feedbackRevision}`} scope={scope} note={item.note}
          target={{ ...binding, decisionRevision: item.revision, feedbackRevision: current.feedbackRevision }}
          disabled={busy || blocked || !!pending} onLock={assist} invalidateInspection={invalidateInspection} />}
      {verified && <>
        {selected && <p>Current feedback · {verdicts.find(([value]) => value === selected)?.[1]}</p>}
        {canWrite && <div className="td-decision-feedback" role="group" aria-label={`Feedback for decision ${item.revision}`}>
          {verdicts.map(([value, label]) => <button key={value} type="button" aria-pressed={selected === value}
            disabled={busy || blocked || assisting || !!pending || selected === value} onClick={() => choose(value)}>{label}</button>)}
          {selected && <button type="button" disabled={busy || blocked || assisting || !!pending} onClick={() => choose(null)}>
            Clear feedback
          </button>}
        </div>}
      </>}
    </article>;
  }

  return <>
    {canRead && !pending && <button type="button" disabled={busy || blocked || assisting}
      onClick={() => void read()}>{current ? 'Refresh decision review' : 'Review decisions'}</button>}
    {(canRead || pending) && <p className="td-decision-status" role="status" tabIndex={-1} ref={status}>
      {notice || (pending && !busy ? uncertain : '')}
    </p>}
    {pending && <button type="button" disabled={busy || blocked || !canWrite} onClick={() => void submit(pending)}>
      Retry same feedback
    </button>}
    {current && <section aria-label="Decisions to review">
      <strong>Decisions to review</strong>
      {queue.length ? queue.map(decision) : <p>No flagged decisions in this inspection.</p>}
      {current.more && <p>Review results are limited to this page.</p>}
    </section>}
    {report.decisions.length === 0 && <p>No saved decisions for this path.</p>}
    {remaining.map(decision)}
    {report.more && <p>{current?.matches?.length
      ? 'Showing recent project decisions and matches from this worktree.'
      : 'Showing the four most recent decisions.'}</p>}
  </>;
}
