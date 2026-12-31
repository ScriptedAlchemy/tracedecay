// client.tsx refresh effect. One tick is 250 ms, an idle poll takes 20.
// A timer can become due before its callback runs. The document may hide
// while a read is outstanding. One replacement mount can race its reply.
// `plan` is the effect's RefreshPlan, its due time counted from now in ticks.
import { requestRead, type RefreshPlan } from '../src/refreshPlan.ts';

type Reply = 'saved' | 'ready' | 'unchanged' | 'denied' | 'offline';
const off = 21;
let plan: RefreshPlan = { due: 0, busy: false, dirty: false };
let hidden = false;
let mounted = true;
let generation = 1;
let pending = [false, false];
let cancelledThrough = 0;
let visible = 0; // 0 absent, -1 saved activity, otherwise the mount that supplied live data
let revision = false;
let overlapping = false;
let late = false;
// External obligations are independent of timer selection. A new event
// cannot postpone the deadline of an older one.
let deadline = 0;
let activityDuringRead = false;

function schedule(delay: number) {
  if (!mounted || hidden) return;
  plan = requestRead(plan, 0, delay);
}

export function activity() {
  if (!mounted || hidden) return;
  if (plan.busy) activityDuringRead = true;
  else deadline = Math.min(deadline, 1);
  schedule(1);
}

export function visibility() {
  if (!mounted) return;
  hidden = !hidden;
  if (!hidden) {
    if (plan.busy) activityDuringRead = true;
    else deadline = 0;
  }
  schedule(0);
}

export function tick() {
  if (plan.due !== undefined && plan.due > 0) plan = { ...plan, due: plan.due - 1 };
  if (deadline > 0 && deadline < off) deadline--;
}

export function fire() {
  if (plan.due !== 0) return;
  plan = { ...plan, due: undefined };
  if (hidden || !mounted) return;
  overlapping = plan.busy;
  plan = { busy: true, dirty: false };
  pending[generation - 1] = true;
  activityDuringRead = false;
  deadline = off;
}

export function reply(owner: 1 | 2, outcome: Reply) {
  if (!pending[owner - 1] || (outcome === 'unchanged' && !revision)) return;
  pending[owner - 1] = false;
  // Each async continuation reads the abort signal of its own mount.
  if (owner <= cancelledThrough) return;
  late = !mounted || generation !== owner;
  if (outcome === 'denied') { visible = 0; revision = false; }
  if (outcome === 'saved') { visible = -1; revision = false; }
  if (outcome === 'ready') { visible = owner; revision = true; }
  plan = { ...plan, busy: false };
  deadline = activityDuringRead ? 1 : 20;
  schedule(plan.dirty ? 1 : 20);
}

export function unmount() {
  if (!mounted) return;
  cancelledThrough = generation;
  plan = { busy: false, dirty: plan.dirty };
  mounted = false;
  deadline = off;
  revision = false;
  visible = 0;
}

export function replace() {
  if (mounted || generation !== 1) return;
  generation = 2;
  mounted = true;
  plan = { busy: false, dirty: false };
  activityDuringRead = false;
  deadline = 0;
  schedule(0);
}

export const noOverlap = () => !overlapping && (!plan.busy || plan.due === undefined);
export const noOldWrites = () => !late && (mounted || plan.due === undefined);
export const revisionNamesLiveRoster = () => revision === (visible === generation);
export const promisedPoll = () => !mounted || hidden || plan.busy || (plan.due !== undefined && plan.due <= deadline);
