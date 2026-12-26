export default [
  {
    name: 'a name the caller rebinds still reaches the file declaration',
    file: 'callLink.tla.ts',
    find: 'return !bare || (!hidden && declared);',
    replace: 'return !bare || declared;',
    breaks: 'resolvedOnlyWithOneRealTarget',
  },
  {
    name: 'the first of several targets is chosen',
    file: 'callLink.tla.ts',
    find: 'if (targets !== 1)',
    replace: 'if (targets === 0)',
    breaks: 'severalAreNeverChosenBetween',
  },
  {
    name: 'a guessed edge counts as proof',
    file: 'callLink.tla.ts',
    find: 'return proven ? \'resolved\' : \'candidate\';',
    replace: 'return \'resolved\';',
    breaks: 'aGuessIsNeverResolved',
  },
  {
    name: 'the proof of a second declaration is dropped',
    file: 'callLink.tla.ts',
    find: ' || (two && second === \'static\') ||',
    replace: ' ||',
    breaks: 'aReceiverCallKeepsItsOnlyTarget',
  },
  {
    name: 'calls through a receiver lose their target',
    file: 'callLink.tla.ts',
    find: `  return !bare || (!hidden && declared);`,
    replace: `  return bare && !hidden && declared;`,
    breaks: 'aReceiverCallKeepsItsOnlyTarget',
  },
];
