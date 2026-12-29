export default [
  {
    name: 'a test starts although the bridge saw a release',
    file: 'macTurns.tla.ts',
    find: "test !== 'wanted' || seen || release === 'building'",
    replace: "test !== 'wanted' || release === 'building'",
    breaks: 'noTestStartsBeforeAReleaseTheBridgeSaw',
  },
  {
    name: 'the bridge leaves a running test in front of the release',
    file: 'macTurns.tla.ts',
    find: "if (seen && test === 'testing') test = 'wanted';",
    replace: '',
    breaks: 'noTestStartsBeforeAReleaseTheBridgeSaw',
  },
  {
    name: 'the release builds beside a test that is nearly done',
    file: 'macTurns.tla.ts',
    find: "test === 'testing' || test === 'nearly done') return;",
    replace: "test === 'testing') return;",
    breaks: 'theReleaseBuildsAlone',
  },
  {
    name: 'a test starts while the release builds',
    file: 'macTurns.tla.ts',
    find: "seen || release === 'building') return;",
    replace: 'seen) return;',
    breaks: 'theReleaseBuildsAlone',
  },
];
