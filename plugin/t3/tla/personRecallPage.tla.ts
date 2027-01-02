// A phone steer can appear before a pagination cursor while its child is still running.
// The host owns the snapshot and pagination; the tool owns its offset within a host page.
import { personContinuation, personRevisionHolds } from '../src/lcm/personPage.ts';

let arrived = false;
let earlier = false;
let pinned: string | undefined = undefined;
let cursor: string | null = null;
let offset = 0;
let phase: 'reading' | 'done' | 'conflict' = 'reading';
let seen: number[] = [];
let mustReject = false;

const revision = () => arrived ? 'steered' : 'started';
export const steer = () => {
  if (phase !== 'reading' || arrived) return;
  arrived = true;
  earlier = pinned !== undefined;
};

export const page = (limit: 1 | 2) => {
  if (phase !== 'reading') return;
  mustReject = earlier;
  if (!personRevisionHolds(pinned, revision())) {
    phase = 'conflict';
    return;
  }
  pinned = revision();
  // 3 is an agent notification, not a person's message. 1 arrives out of order with respect to the cursor.
  const hostPage = cursor === null ? (arrived ? [0, 1] : [0, 2]) : (arrived ? [2, 3] : [3]);
  const end = Math.min(hostPage.length, offset + limit);
  seen = [...seen, ...hostPage.slice(offset, end).filter(id => id !== 3)];
  const next = personContinuation(cursor, cursor === null ? 'second' : null, end, hostPage.length);
  if (next === null) phase = 'done';
  else {
    cursor = next.cursor;
    offset = next.offset;
  }
};

export const restart = () => {
  if (phase !== 'conflict') return;
  earlier = false;
  pinned = undefined;
  cursor = null;
  offset = 0;
  mustReject = false;
  seen = [];
  phase = 'reading';
};

export const stalePageMustRestart = () => !mustReject || phase === 'conflict';
export const everyPersonExactlyOnce = () => phase !== 'done' || (arrived
  ? seen.length === 3 && seen[0] === 0 && seen[1] === 1 && seen[2] === 2
  : seen.length === 2 && seen[0] === 0 && seen[1] === 2);
