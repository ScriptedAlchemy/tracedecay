export default [
  {
    name: 'TraceDecay takes all three places',
    file: 'heavyTurns.tla.ts',
    find: 'tracedecay < 2 && ',
    replace: '',
    breaks: 'tracedecayLeavesAPlace',
  },
  {
    name: 'TraceDecay does not count the suite of T3 Code',
    file: 'heavyTurns.tla.ts',
    find: 'tracedecay < 2 && running() < 3',
    replace: 'tracedecay < 2',
    breaks: 'atMostThreeRun',
  },
  {
    name: 'a test that reached its time limit counts as stopped',
    file: 'heavyTurns.tla.ts',
    find: "if (t3 === 'hung') t3 = 'failed';",
    replace: "if (t3 === 'hung') t3 = 'wanted';",
    breaks: 'aHungTestDoesNotStartAgain',
  },
];
