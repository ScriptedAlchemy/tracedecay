const file = 'summaryRecovery.tla.ts';
const rules = '../src/lcm/summaryAccounting.ts';
export default [
  {
    file: rules, name: 'settingsPlan accepts a stale command on replan',
    find: 'expectedSavedBy === savedBy', replace: 'true',
    breaks: 'staleReviewCannotWin',
  },
  {
    file, name: 'conflict refreshes the reviewed identity along with the plan',
    find: "screen = 'reviewed';\n    return;", replace: "expectedSavedBy = savedBy; screen = 'reviewed';\n    return;",
    breaks: 'staleReviewCannotWin',
  },
  {
    file, name: 'any collection conflict refuses the save',
    find: "screen = 'reviewed';\n    return;", replace: "screen = 'refused';\n    return;",
    breaks: 'usageAloneNeverInvalidatesReview',
  },
  {
    file, name: 'replan reuses the usage snapshot from before dispatch',
    find: 'plannedRevision = revision;\n  plannedSent = sent;',
    replace: 'if (plannedRevision === -1) plannedSent = sent; plannedRevision = revision;',
    breaks: 'sendHistorySurvivesReplanning',
  },
  {
    file, name: 'conflict silently abandons the pending command',
    find: "screen = 'reviewed';\n    return;", replace: "screen = 'closed';\n    return;",
    breaks: 'conflictsTriggerReplanning',
  },
  {
    file, name: 'restart attributes a lost request to the settings it opens',
    find: 'requestSettings = sentSettings;', replace: 'requestSettings = savedBy;',
    breaks: 'aNewSaveStartsClean',
  },
  {
    file: rules, name: 'only changedAt and optIn distinguish saves of the same model',
    find: ' && settings.savedBy === request.savedBy', replace: '',
    breaks: 'aNewSaveStartsClean',
  },
  {
    file, name: 'reservation persists settings from task startup',
    find: 'sentSettings = savedBy;', replace: 'sentSettings = requestSettings;',
    breaks: 'currentLossCounts',
  },
  {
    file: rules, name: 'recovery never counts a lost answer',
    find: 'failedInRow + Number(counts)', replace: 'failedInRow',
    breaks: 'currentLossCounts',
  },
  {
    file, name: 'restart loses the durable send mark',
    find: "if (task === 'waiting') lost = true;", replace: "if (task === 'waiting') { lost = true; sentBy = false; }",
    breaks: 'aLostRequestMustBeRecovered',
  },
  {
    file, name: 'recovery ignores an already sent turn',
    find: "task = 'recovering';", replace: "task = 'idle';",
    breaks: 'aLostRequestMustBeRecovered',
  },
  {
    file, name: 'skip leaves the turn prepared',
    find: "turn = 'no-answer';", replace: "turn = 'prepared';",
    breaks: 'onlyLostRequestsAreSkippedOnce',
  },
  {
    file: rules, name: 'the third lost request leaves summaries running',
    find: 'failed >= maxFailuresInRow', replace: 'failed > maxFailuresInRow',
    breaks: 'onlyTheThirdConsecutiveLossStopsSummaries',
  },
  {
    file, name: 'redelivery sends a terminal turn again',
    find: " || turn !== 'prepared'", replace: '',
    breaks: 'atMostOneReservation',
  },
];
