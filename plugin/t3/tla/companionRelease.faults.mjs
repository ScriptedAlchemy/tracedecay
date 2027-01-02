const state = '../../../scripts/companion-state.mjs';
export default [
  {
    name: 'a failed remotes run does not start the companion release',
    file: 'companionRelease.tla.ts',
    outside: 'GitHub Actions runs the publish-companion job of td-remote-t3-bazel.yml after a failure too',
    find: 'remotesTold = true;\n  start();',
    replace: "remotesTold = true;\n  if (remotes === 'qualified') start();",
    breaks: 'aMissingCompanionIsNeverGreen',
  },
  {
    name: 'it keeps waiting for a remotes run that failed',
    file: state,
    find: "running ? 'waiting' : 'failed'",
    replace: "'waiting'",
    breaks: 'aMissingCompanionIsNeverGreen',
  },
  {
    name: 'it fails while the remotes still run',
    file: state,
    find: "running ? 'waiting' : 'failed'",
    replace: "'failed'",
    breaks: 'itFailsOnlyWhenNothingCanQualify',
  },
  {
    name: 'it publishes before the release is public',
    file: state,
    find: "if (!isPublic) return 'waiting';\n",
    replace: '',
    breaks: 'onlyAPublicQualifiedTagPublishes',
  },
];
