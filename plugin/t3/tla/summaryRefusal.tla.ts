// Check with `node plugin/t3/tla/checkModels.mjs`.
//
// One prepared turn of a new thread whose title and other details change while its summary is on its
// way out. The write task's response to a request that ended without an answer is the real
// afterRefusal() in summaryRefusal.ts. T3's side follows GenerationPort and PluginTaskExecution:
// the thread is checked before the plugin's mark, again after it, and once more when the task's
// result commits. T3 allows each task one request, retries a failed attempt up to three times and
// keeps the storage writes of an attempt whose result could not commit. One task runs at a time.
import { afterRefusal, type Unanswered } from '../src/lcm/summaryRefusal.ts';

type Phase = 'none' | 'queued' | 'running' | 'marked' | 'sent';
type Plan = 'done' | 'again' | 'wait';

let revision = 0;
let changes = 0;
let turn: 'prepared' | 'published' | 'skipped' = 'prepared';
let sentBy = false;
let usage = 0;

let phase: Phase = 'queued';
let attempt = 1;
let again = false;
let seen = 0; // the thread revision the attempt was claimed at
let counted = false; // T3 counted this task's one request
let tasks = 1;

let sends = 0;
let staleSend = false;
let dropped = false; // T3 dropped a sent answer because other evidence changed

export const change = () => {
  if (changes === 3) return;
  revision += 1;
  changes += 1;
};

export const claim = () => {
  if (phase !== 'queued') return;
  seen = revision;
  phase = 'running';
};

/** T3 ends the attempt: its result commits only if the thread is as the attempt found it. */
const finish = (plan: Plan) => {
  if (revision !== seen) {
    if (attempt < 3) {
      attempt += 1;
      phase = 'queued';
    } else phase = 'none';
    return;
  }
  if (plan === 'again') {
    tasks += 1;
    attempt = 1;
    again = true;
    counted = false;
    phase = 'queued';
  } else phase = 'none';
};

/** A failed attempt always runs again while T3 allows it. */
const redeliver = () => {
  if (attempt < 3) {
    attempt += 1;
    phase = 'queued';
  } else phase = 'none';
};

const unanswered = (outcome: Unanswered) => {
  const after = afterRefusal(outcome, { reserved: phase === 'marked' || phase === 'sent', again, lastAttempt: attempt >= 3 });
  if (after.kind === 'stop') return finish('done');
  if (after.kind === 'failed' || after.kind === 'no-answer') {
    sentBy = false;
    turn = 'skipped';
    return finish('done');
  }
  if (after.refund) usage -= 1;
  sentBy = false;
  if (after.next === 'redeliver') return redeliver();
  finish(after.next);
};

/** The task's own checks, then T3's first check and its count of the task's one request. */
export const prepare = () => {
  if (phase !== 'running') return;
  if (turn !== 'prepared') return finish('done');
  // An earlier attempt may have sent this request. It may have been charged.
  if (sentBy) {
    sentBy = false;
    turn = 'skipped';
    return finish('done');
  }
  if (revision !== seen) return unanswered({ state: 'stale', dispatched: false });
  if (counted) return unanswered({ state: 'refused', code: 'dispatch-already-claimed', claimed: true });
  counted = true;
  sentBy = true;
  usage += 1;
  phase = 'marked';
};

/** T3's last check after the mark, then the provider call. */
export const send = () => {
  if (phase !== 'marked') return;
  if (revision !== seen) return unanswered({ state: 'uncertain', code: 'stale', notSent: true });
  staleSend ||= revision !== seen;
  sends += 1;
  phase = 'sent';
};

/** The answer is kept, or T3 drops it because the task's evidence changed. */
export const deliver = (result: 'kept' | 'dropped') => {
  if (phase !== 'sent') return;
  if (result === 'dropped') {
    dropped = true;
    return unanswered({ state: 'uncertain', code: 'stale' });
  }
  sentBy = false;
  turn = 'published';
  finish('done');
};

export const neverSendsForAChangedThread = () => !staleSend;
export const atMostOneSend = () => sends <= 1;
export const onlyASentRequestIsSkipped = () => turn !== 'skipped' || sends === 1;
export const hourlyCountMatchesMarks = () => usage === (sends > 0 || sentBy ? 1 : 0);
export const boundedTasks = () => tasks <= 2;
/** A title change during the first summary does not lose it. */
export const oneChangeStillPublishes = () => phase !== 'none' || changes > 1 || dropped || turn === 'published';
/** More changes leave the turn waiting with its mark removed, never skipped without a send. */
export const anUnsentTurnWaitsUnmarked = () => phase !== 'none' || turn !== 'prepared' || (!sentBy && usage === 0);
