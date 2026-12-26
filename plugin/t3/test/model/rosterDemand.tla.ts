// Check with `npx tla@0.0.22 plugin/t3/test/model/rosterDemand.tla.ts -noTE`.
//
// Readers and the worker of one project, for one thread. `ask` is awaitRoster() in rosterDemand.ts. The worker's steps are
// untilAsked(), readWindow(), the read and save in advance(), and the wait in follow() (server.ts). A lease can run out at any
// time, also while its reader still waits. A failed read is owed again, behind a cursor that has moved on. `version` counts changes of the thread, and `at` stands for the time of a request.
type Version = 0 | 1 | 2 | 3;
let thread: Version = 0;
let row: Version = 0;
let owed = false; // the thread could not be read: `unread` in server.ts
let lease = false;
let state: 'updating' | 'ready' = 'updating';
let worker: { at: 'idle' | 'window' | 'read' | 'save' | 'waiting'; read: Version } = { at: 'idle', read: 0 };
let reader: { is: 'away' | 'waits' | 'answered' | 'gave-up'; at: Version } = { is: 'away', at: 0 };

export const change = () => {
  if (thread < 3) thread = (thread + 1) as Version;
};
export const ask = () => {
  if (reader.is !== 'away') return;
  reader = { is: 'waits', at: thread };
  lease = true;
};
export const giveUp = () => {
  if (reader.is === 'waits') reader.is = 'gave-up';
};
export const leave = () => {
  if (reader.is === 'answered' || reader.is === 'gave-up') reader = { is: 'away', at: 0 };
};
export const expire = () => {
  lease = false;
};

export const wake = () => {
  if (worker.at === 'idle' && lease) worker.at = 'window';
};
/** The change feed names the thread if it changed since the saved row. */
export const window = () => {
  if (worker.at !== 'window') return;
  if (thread !== row && !owed) {
    state = 'updating';
    worker.at = 'read';
  } else {
    state = 'ready';
    if (reader.is === 'waits' && !owed) reader.is = 'answered';
    worker.at = 'waiting';
  }
};
export const read = () => {
  if (worker.at !== 'read') return;
  if (!lease) {
    state = 'updating';
    worker.at = 'idle';
    return;
  }
  worker = { at: 'save', read: thread };
};
export const fail = () => {
  if (worker.at !== 'save') return;
  owed = true;
  worker.at = 'window';
};
export const retry = () => {
  if (worker.at === 'waiting' && owed) worker.at = 'read';
};
export const save = () => {
  if (worker.at !== 'save') return;
  owed = false;
  row = worker.read;
  // The read began after the request, or it answers nobody.
  if (reader.is === 'waits' && worker.read >= reader.at) reader.is = 'answered';
  worker.at = 'window';
};
export const wait = () => {
  if (worker.at !== 'waiting') return;
  if (!lease) {
    state = 'updating';
    worker.at = 'idle';
  } else if (thread !== row || reader.is === 'waits') {
    state = 'updating';
    worker.at = 'window';
  }
};
export const restart = () => {
  worker = { at: 'idle', read: 0 };
  state = 'updating';
};

export const anAnswerIsAsNewAsItsQuestion = () => reader.is !== 'answered' || row >= reader.at;
export const aPausedRosterIsNeverReady = () => worker.at !== 'idle' || state === 'updating';
