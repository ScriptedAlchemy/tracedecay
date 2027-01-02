// One prepared turn, one reviewed command and one competing save. All saves share
// changedAt and model. A pause followed by enable starts a different optIn.
// All reservations fit in one hour. Start one failure short of the circuit breaker.
// One task at a time, with arbitrary redelivery and crashes, no provider answer.
// A reservation alone is enough to make repeating a request unsafe.
// Reviews, losses and the circuit breaker follow summaryAccounting.ts.
import { afterSkip, reviewHolds, sameSave, sentUnder, turnWaits, wasSent } from '../src/lcm/summaryAccounting.ts';

type Choice = 'pause' | 'save';
type Writer = 'initial' | 'screen' | 'command';
let savedBy: Writer = 'initial';
let enabled = true;
let originalOptIn = true;
let limit = 5;
let revision = 0;
let failedInRow = 2;
let stopped = false;
let sent = 0;
let skipped = 0;

let screen: 'closed' | 'reviewed' | 'planned' | 'refused' | 'saved' = 'closed';
let choice: Choice = 'save';
let expectedSavedBy: Writer = 'initial';
let plannedRevision = -1;
let plannedSent = 0;
let competingSave = false;

let turn: 'prepared' | 'no-answer' = 'prepared';
let sentBy = false;
let sentSettings: Writer = 'initial';
let task: 'idle' | 'sending' | 'waiting' | 'recovering' = 'idle';
let requestSettings: Writer = 'initial';

// History oracle uses event order, independent of the stored identities,
// collection revision, usage counters and worker's volatile view.
let saves = 0;
let savesAtReview = 0;
let savesAtSend = 0;
let staleWrite = false;
let retryDue = false;
let recoveryDue = false;
let reservations = 0;
let lost = false;
let recovered = false;

export const review = (action: Choice) => {
  if (screen !== 'closed' || (action === 'pause' && !enabled)) return;
  screen = 'reviewed';
  choice = action;
  expectedSavedBy = savedBy;
  savesAtReview = saves;
};

export const plan = () => {
  if (screen !== 'reviewed') return;
  retryDue = false;
  if (!reviewHolds(expectedSavedBy, savedBy)) {
    screen = 'refused';
    return;
  }
  plannedRevision = revision;
  plannedSent = sent;
  screen = 'planned';
};

const save = (writer: Writer, action: Choice, hourlyLimit: number) => {
  if (action === 'save') {
    if (!enabled) originalOptIn = false;
    limit = hourlyLimit;
  }
  enabled = action === 'save';
  savedBy = writer;
  stopped = false;
  failedInRow = 0;
  revision += 1;
  saves += 1;
};

// A second caller reviews and commits without interruption.
export const compete = (action: Choice) => {
  if (competingSave || (action === 'pause' && !enabled)) return;
  competingSave = true;
  save('command', action, 9);
};

export const commit = () => {
  if (screen !== 'planned') return;
  if (plannedRevision !== revision) {
    retryDue = true;
    screen = 'reviewed';
    return;
  }
  staleWrite = saves !== savesAtReview;
  save('screen', choice, 7);
  sent = plannedSent;
  screen = 'saved';
};

const mark = () => sentBy ? { sentBy: 'task', sentSettings } : {};
export const start = () => {
  if (task !== 'idle' || !enabled || stopped) return;
  if (!turnWaits({ status: turn, optIn: 1 }, originalOptIn ? 1 : 2)) return;
  recoveryDue = lost && !recovered;
  requestSettings = sentUnder(mark(), savedBy)!;
  task = wasSent(mark()) ? 'recovering' : 'sending';
};

// beforeDispatch commits the mark and usage together against fresh settings.
export const reserve = () => {
  if (task !== 'sending' || !enabled || stopped || !originalOptIn || wasSent(mark())) return;
  sentBy = true;
  sentSettings = savedBy;
  sent += 1;
  revision += 1;
  task = 'waiting';
  reservations += 1;
  savesAtSend = saves;
};

export const crash = () => {
  if (task === 'waiting') lost = true;
  recoveryDue = false;
  task = 'idle';
  requestSettings = 'initial';
};

// A save may race the final skip even after the recovery task read its mark.
export const skip = () => {
  if (task !== 'recovering') return;
  const current = sameSave({ optIn: 1, changedAt: 0, savedBy }, { changedAt: 0, savedBy: requestSettings }, 1);
  const after = afterSkip(failedInRow, current);
  failedInRow = after.failedInRow;
  if (after.halts && enabled) stopped = true;
  turn = 'no-answer';
  sentBy = false;
  sentSettings = 'initial';
  skipped += 1;
  revision += 1;
  recoveryDue = false;
  task = 'idle';
  recovered = true;
};

export const staleReviewCannotWin = () => !staleWrite;
export const conflictsTriggerReplanning = () => !retryDue || screen === 'reviewed' || screen === 'refused';
export const usageAloneNeverInvalidatesReview = () => screen !== 'refused' || saves > savesAtReview;
export const reviewedLimitIsApplied = () => screen !== 'saved' || savedBy !== 'screen' ||
  (choice === 'pause' ? !enabled : enabled && limit === 7);
export const sendHistorySurvivesReplanning = () => sent === reservations;
export const atMostOneReservation = () => reservations <= 1;
export const aLostRequestMustBeRecovered = () => !recoveryDue || task === 'recovering';
export const onlyLostRequestsAreSkippedOnce = () =>
  recovered ? lost && skipped === 1 && turn === 'no-answer' && !sentBy : skipped === 0 && turn === 'prepared';
const priorFailures = () => saves === 0 ? 2 : 0;
export const currentLossCounts = () =>
  !recovered || saves !== savesAtSend || failedInRow === priorFailures() + 1;
export const aNewSaveStartsClean = () =>
  (recovered && saves === savesAtSend) || failedInRow === priorFailures();
export const onlyTheThirdConsecutiveLossStopsSummaries = () => stopped === (recovered && saves === 0);
