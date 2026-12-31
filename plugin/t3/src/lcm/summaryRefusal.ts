import { summaryRetry } from '../automation/summaryPolicy.ts';

/** A hosted request that ended without an answer, after the deadline and model-use refusals are handled. */
export type Unanswered =
  | { readonly state: 'refused'; readonly code: string; readonly claimed?: true }
  | { readonly state: 'uncertain'; readonly code?: string; readonly notSent?: true }
  | { readonly state: 'stale'; readonly dispatched: boolean };

export type AfterRefusal =
  | { readonly kind: 'stop' }
  | { readonly kind: 'failed' }
  | { readonly kind: 'no-answer' }
  /**
   * Nothing was sent. The task removes its mark, and with `refund` the hourly count its mark took.
   * `again` asks for one new task, `redeliver` fails this attempt so T3 runs it again, and `wait`
   * leaves the turn for the next finished turn in its thread or the user.
   */
  | { readonly kind: 'unsend'; readonly refund: boolean; readonly next: 'again' | 'redeliver' | 'wait' };

export function afterRefusal(outcome: Unanswered, task: { readonly reserved: boolean; readonly again: boolean; readonly lastAttempt: boolean }): AfterRefusal {
  if (outcome.state === 'refused' && !outcome.claimed) return { kind: 'stop' };
  if (outcome.state === 'uncertain' && outcome.code !== undefined && outcome.code !== 'stale') return { kind: 'failed' };
  // T3 refused at its last check, after this task's mark: the thread changed and T3 knows nothing was sent.
  const unsent = outcome.state === 'uncertain' && outcome.notSent === true;
  // T3 dropped an answer because the thread changed. The model did nothing wrong.
  if (outcome.state === 'uncertain' && task.reserved && !unsent) return { kind: 'no-answer' };
  const refund = unsent && task.reserved;
  if (outcome.state === 'refused' || unsent) {
    // T3 allows each task one request, so trying again takes a new task.
    const retry = summaryRetry({ sent: 'no', code: outcome.code ?? 'stale', retryable: true, retried: task.again });
    return { kind: 'unsend', refund, next: retry === 'retry' ? 'again' : 'wait' };
  }
  return { kind: 'unsend', refund, next: task.lastAttempt || outcome.state === 'uncertain' ? 'wait' : 'redeliver' };
}
