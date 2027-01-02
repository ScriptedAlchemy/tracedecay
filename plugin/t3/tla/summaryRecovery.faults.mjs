const file = 'summaryRecovery.tla.ts';
const rules = '../src/lcm/summaryAccounting.ts';
export default [
  {
    file: rules, name: 'settingsPlan accepts a stale command on replan',
    find: 'expectedSavedBy === savedBy', replace: 'true',
    breaks: 'staleReviewCannotWin',
  },
  {
    file, outside: 'T3 plans a command again after a storage conflict, with the same command and fresh records',
    name: 'conflict refreshes the reviewed identity along with the plan',
    find: "screen = 'reviewed';\n    return;", replace: "expectedSavedBy = savedBy; screen = 'reviewed';\n    return;",
    breaks: 'staleReviewCannotWin',
  },
  {
    file, outside: 'T3 plans a command again after a storage conflict, with the same command and fresh records',
    name: 'any collection conflict refuses the save',
    find: "screen = 'reviewed';\n    return;", replace: "screen = 'refused';\n    return;",
    breaks: 'usageAloneNeverInvalidatesReview',
  },
  {
    file, outside: 'T3 plans a command again after a storage conflict, with the same command and fresh records',
    name: 'replan reuses the usage snapshot from before dispatch',
    find: 'plannedRevision = revision;\n  plannedSent = sent;',
    replace: 'if (plannedRevision === -1) plannedSent = sent; plannedRevision = revision;',
    breaks: 'sendHistorySurvivesReplanning',
  },
  {
    file, outside: 'T3 plans a command again after a storage conflict, with the same command and fresh records',
    name: 'conflict silently abandons the pending command',
    find: "screen = 'reviewed';\n    return;", replace: "screen = 'closed';\n    return;",
    breaks: 'conflictsTriggerReplanning',
  },
  {
    file: rules, name: 'restart attributes a lost request to the settings it opens',
    find: 'wasSent(record) ? record.sentSettings : settings', replace: 'settings',
    breaks: 'aNewSaveStartsClean',
  },
  {
    file: rules, name: 'only changedAt and optIn distinguish saves of the same model',
    find: ' && settings.savedBy === request.savedBy', replace: '',
    breaks: 'aNewSaveStartsClean',
  },
  {
    file, provenBy: '../test/model/summarySteps.test.ts',
    name: 'reservation persists settings from task startup',
    find: 'sentSettings = savedBy;', replace: 'sentSettings = requestSettings;',
    breaks: 'currentLossCounts',
  },
  {
    file: rules, name: 'recovery never counts a lost answer',
    find: 'failedInRow + Number(counts)', replace: 'failedInRow',
    breaks: 'currentLossCounts',
  },
  {
    file, outside: 'T3 keeps what a task committed before it stopped',
    name: 'restart loses the durable send mark',
    find: "if (task === 'waiting') lost = true;", replace: "if (task === 'waiting') { lost = true; sentBy = false; }",
    breaks: 'aLostRequestMustBeRecovered',
  },
  {
    file: rules, name: 'recovery ignores an already sent turn',
    find: '=> record.sentBy !== undefined', replace: '=> false',
    breaks: 'aLostRequestMustBeRecovered',
  },
  {
    file, provenBy: '../test/summaries/projectSummaries.test.ts',
    name: 'skip leaves the turn prepared',
    find: "turn = 'no-answer';", replace: "turn = 'prepared';",
    breaks: 'onlyLostRequestsAreSkippedOnce',
  },
  {
    file: rules, name: 'the third lost request leaves summaries running',
    find: 'failed >= maxFailuresInRow', replace: 'failed > maxFailuresInRow',
    breaks: 'onlyTheThirdConsecutiveLossStopsSummaries',
  },
  {
    file: rules, name: 'redelivery sends a terminal turn again',
    find: " && record.status === 'prepared'", replace: '',
    breaks: 'atMostOneReservation',
  },
];
