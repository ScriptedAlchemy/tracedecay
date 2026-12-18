import type { BackgroundJobKind } from './backgroundConsumer.ts';

export type ScheduleState = {
  readonly enabled: boolean;
  readonly due: boolean;
  readonly hasNewActivity: boolean;
  readonly idleMs: number;
  readonly minIdleMs: number;
};

export type ScheduleDecision =
  | { readonly action: 'skip'; readonly reason: 'disabled' | 'not-due' | 'waiting-for-activity' | 'waiting-for-idle' | 'unsupported-in-host' }
  | { readonly action: 'run-model-free'; readonly reason: 'model-free-policy' }
  | { readonly action: 'request-host-provider'; readonly reason: 'host-owned-generation' };

const activityCoupled: ReadonlySet<BackgroundJobKind> = new Set([
  'fact-extraction',
  'reflection',
  'skill-proposal',
  'history-search',
  'summary-rollup',
]);

export function planBackgroundSchedule(kind: BackgroundJobKind, state: ScheduleState): ScheduleDecision {
  if (!state.enabled) return { action: 'skip', reason: 'disabled' };
  if (!state.due) return { action: 'skip', reason: 'not-due' };
  if (kind === 'skill-proposal') return { action: 'skip', reason: 'unsupported-in-host' };
  if (activityCoupled.has(kind) && !state.hasNewActivity)
    return { action: 'skip', reason: 'waiting-for-activity' };
  if ((kind === 'fact-extraction' || kind === 'reflection') && state.idleMs < state.minIdleMs)
    return { action: 'skip', reason: 'waiting-for-idle' };
  if (kind === 'fact-extraction' || kind === 'reflection')
    return { action: 'request-host-provider', reason: 'host-owned-generation' };
  return { action: 'run-model-free', reason: 'model-free-policy' };
}
