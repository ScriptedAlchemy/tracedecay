const file = 'summaryRecovery.tla.ts';
export default [
  {
    file, name: 'settingsPlan accepts a stale command on replan',
    find: 'if (expectedSavedBy !== savedBy)', replace: 'if (false)',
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
    file, name: 'only changedAt and optIn distinguish saves of the same model',
    find: 'if (requestSettings === savedBy)', replace: 'if (originalOptIn)',
    breaks: 'aNewSaveStartsClean',
  },
  {
    file, name: 'reservation persists settings from task startup',
    find: 'sentSettings = savedBy;', replace: 'sentSettings = requestSettings;',
    breaks: 'currentLossCounts',
  },
  {
    file, name: 'recovery never counts a lost answer',
    find: 'failedInRow += 1;', replace: 'failedInRow += 0;',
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
    file, name: 'the third lost request leaves summaries running',
    find: 'failedInRow >= 3', replace: 'failedInRow > 3',
    breaks: 'onlyTheThirdConsecutiveLossStopsSummaries',
  },
  {
    file, name: 'redelivery sends a terminal turn again',
    find: " || turn !== 'prepared'", replace: '',
    breaks: 'atMostOneReservation',
  },
];
