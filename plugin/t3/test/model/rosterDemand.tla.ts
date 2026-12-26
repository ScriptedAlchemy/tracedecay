// Check with `npx tla@0.0.22 plugin/t3/test/model/rosterDemand.tla.ts -noTE`.
//
// Readers and the worker of one project, for one thread. Whom a read may answer, when the worker looks again and what the
// roster claims are the real functions of scanRules.ts. `ask` is awaitRoster() in rosterDemand.ts. The worker's steps are
// untilAsked(), readWindow(), the read and save in advance(), and the wait in follow() (server.ts). A lease can run out at
// any time, also while its reader still waits. A failed read is owed again, behind a cursor that has moved on. `version`
// counts changes of the thread. Time only orders a question against the window and the read that were there before it.
import {
  answers, currentOutsideWindow, isUnattended, lookAgain, rosterState, threadCurrent,
} from '../../src/core/scanRules.ts';

type Version = 0 | 1 | 2 | 3;
/** Before the question, the question, and after it. */
type Time = 0 | 1 | 2;
let project: { thread: Version; row: Version; cursor: Version; unread: boolean; until: 0 | 1 } =
  { thread: 0, row: 0, cursor: 0, unread: false, until: 0 };
let worker: {
  at: 'idle' | 'window' | 'read' | 'save' | 'waiting'; read: Version; readAt: Time; windowAt: Time; to: Version;
  state: 'updating' | 'ready';
} = { at: 'idle', read: 0, readAt: 0, windowAt: 0, to: 0, state: 'updating' };
let reader: {
  is: 'away' | 'waits' | 'answered' | 'gave-up'; wants: 'a' | null; at: Version;
  /** Answered while the thread could not be read. */
  hollow: boolean;
} = { is: 'away', wants: null, at: 0, hollow: false };
let readUnasked = false;

const now = (): Time => reader.is === 'away' ? 0 : 2;
const unread = () => new Set(project.unread ? ['a'] : []);
/** The clock of scanRules.ts stands at 0, so a lease until 1 has not run out. */
const demand = () => ({ until: project.until, wants: reader.is === 'waits' ? [{ at: 1 }] : [] });

/** settleWants() in rosterDemand.ts. */
const settle = (at: Time, current: (threadId: string | null) => boolean) => {
  if (reader.is !== 'waits' || !answers({ threadId: reader.wants, at: 1 }, at, current)) return;
  reader.is = 'answered';
  reader.hollow = project.unread;
};

export const change = () => {
  if (project.thread < 3) project.thread = (project.thread + 1) as Version;
};
export const ask = (wants: 'a' | null) => {
  if (reader.is !== 'away') return;
  reader = { is: 'waits', wants, at: project.thread, hollow: false };
  project.until = 1;
  worker.windowAt = 0;
  worker.readAt = 0;
};
export const giveUp = () => {
  if (reader.is === 'waits') reader.is = 'gave-up';
};
export const leave = () => {
  if (reader.is === 'answered' || reader.is === 'gave-up') reader = { is: 'away', wants: null, at: 0, hollow: false };
};
export const expire = () => {
  project.until = 0;
};

const look = () => {
  worker.at = 'window';
  worker.windowAt = now();
};
export const wake = () => {
  if (worker.at === 'idle' && !isUnattended(project.until, 0)) look();
};

/** A pass that ran to its end. */
const finishPass = () => {
  project.cursor = worker.to;
  worker.state = rosterState('caught-up');
  settle(worker.windowAt, id => threadCurrent(id, unread()));
  worker.at = 'waiting';
};
const takeWindow = (due: boolean) => {
  worker.to = project.thread;
  const members = new Set(due || project.thread !== project.cursor ? ['a'] : []);
  settle(worker.windowAt, id => currentOutsideWindow(id, members, unread()));
  if (members.size === 0) return finishPass();
  worker.state = rosterState('changed');
  worker.at = 'read';
};
export const window = () => {
  if (worker.at === 'window') takeWindow(false);
};
export const read = () => {
  if (worker.at !== 'read') return;
  if (isUnattended(project.until, 0)) {
    worker.state = rosterState('unattended');
    worker.at = 'idle';
    return;
  }
  readUnasked ||= project.until === 0;
  worker.read = project.thread;
  worker.readAt = now();
  worker.at = 'save';
};
/** A saved row answers its own thread. */
const saved = () => {
  if (threadCurrent('a', unread())) settle(worker.readAt, wanted => wanted === 'a');
  finishPass();
};
export const save = () => {
  if (worker.at !== 'save') return;
  project.unread = false;
  project.row = worker.read;
  saved();
};
export const fail = () => {
  if (worker.at !== 'save') return;
  project.unread = true;
  saved();
};
/** An owed thread comes due. */
export const retry = () => {
  if (worker.at !== 'waiting' || !project.unread) return;
  look();
  takeWindow(true);
};
export const wait = () => {
  if (worker.at !== 'waiting') return;
  const again = lookAgain(demand(), 0, worker.windowAt);
  if (again === 'unattended') {
    worker.state = rosterState('unattended');
    worker.at = 'idle';
  } else if (again === 'asked') look();
  else if (project.thread !== project.cursor) {
    worker.state = rosterState('changed');
    look();
  }
};
export const restart = () => {
  worker = { at: 'idle', read: 0, readAt: 0, windowAt: 0, to: 0, state: 'updating' };
};

export const anUnreadThreadAnswersNobody = () => reader.is !== 'answered' || !reader.hollow;
export const anAnswerIsAsNewAsItsQuestion = () => reader.is !== 'answered' || project.row >= reader.at;
export const aPausedRosterIsNeverReady = () => worker.at !== 'idle' || worker.state === 'updating';
export const nothingIsReadUnasked = () => !readUnasked;
