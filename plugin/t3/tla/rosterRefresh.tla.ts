// client.tsx refresh effect. One tick is 250 ms, an idle poll takes 20.
// A timer can become due before its callback runs. The document may hide
// while a read is outstanding. One replacement mount can race its reply.
type Reply = 'saved' | 'ready' | 'unchanged' | 'denied' | 'offline';
const off = 21;
let remaining = 0;
let hidden = false;
let mounted = true;
let busy = false;
let dirty = false;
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
  if (busy) {
    dirty = true;
    return;
  }
  if (remaining <= delay) return;
  remaining = delay;
}

export function activity() {
  if (!mounted || hidden) return;
  if (busy) activityDuringRead = true;
  else deadline = Math.min(deadline, 1);
  schedule(1);
}

export function visibility() {
  if (!mounted) return;
  hidden = !hidden;
  if (!hidden) {
    if (busy) activityDuringRead = true;
    else deadline = 0;
  }
  schedule(0);
}

export function tick() {
  if (remaining > 0 && remaining < off) remaining--;
  if (deadline > 0 && deadline < off) deadline--;
}

export function fire() {
  if (remaining !== 0) return;
  remaining = off;
  if (hidden || !mounted) return;
  overlapping = busy;
  busy = true;
  pending[generation - 1] = true;
  dirty = false;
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
  busy = false;
  deadline = activityDuringRead ? 1 : 20;
  schedule(dirty ? 1 : 20);
}

export function unmount() {
  if (!mounted) return;
  cancelledThrough = generation;
  busy = false;
  mounted = false;
  remaining = off;
  deadline = off;
  revision = false;
  visible = 0;
}

export function replace() {
  if (mounted || generation !== 1) return;
  generation = 2;
  mounted = true;
  dirty = false;
  activityDuringRead = false;
  deadline = 0;
  schedule(0);
}

export const noOverlap = () => !overlapping && (!busy || remaining === off);
export const noOldWrites = () => !late && (mounted || remaining === off);
export const revisionNamesLiveRoster = () => revision === (visible === generation);
export const promisedPoll = () => !mounted || hidden || busy || (remaining < off && remaining <= deadline);
