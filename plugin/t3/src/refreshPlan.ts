// When the roster reads again. A read never overlaps another: a request during
// one marks the roster dirty, and the read then asks for the next one soon. A
// later request never postpones a timer that is due sooner.
// plugin/t3/tla/rosterRefresh.tla.ts checks this against timers, hidden
// documents and a replacement mount.
export interface RefreshPlan {
  /** When the timer fires, or undefined without one. */
  readonly due?: number | undefined;
  readonly busy: boolean;
  readonly dirty: boolean;
}

export function requestRead(plan: RefreshPlan, now: number, delay: number): RefreshPlan {
  if (plan.busy) return { ...plan, dirty: true };
  const due = now + delay;
  return plan.due !== undefined && plan.due <= due ? plan : { ...plan, due };
}
