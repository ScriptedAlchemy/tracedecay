export default [
  {
    name: 'a failed remotes run does not start the companion release',
    file: 'companionRelease.tla.ts',
    find: 'remotesTold = true;\n  start();',
    replace: "remotesTold = true;\n  if (remotes === 'qualified') start();",
    breaks: 'aMissingCompanionIsNeverGreen',
  },
  {
    name: 'it keeps waiting for a remotes run that failed',
    file: 'companionRelease.tla.ts',
    find: "remotes === 'running' ? 'waiting' : 'failed'",
    replace: "'waiting'",
    breaks: 'aMissingCompanionIsNeverGreen',
  },
  {
    name: 'it fails while the remotes still run',
    file: 'companionRelease.tla.ts',
    find: "remotes === 'running' ? 'waiting' : 'failed'",
    replace: "'failed'",
    breaks: 'itFailsOnlyWhenNothingCanQualify',
  },
  {
    name: 'it publishes before the release is public',
    file: 'companionRelease.tla.ts',
    find: "if (!isPublic) companion = 'waiting';\n  else if",
    replace: 'if',
    breaks: 'onlyAPublicQualifiedTagPublishes',
  },
];
