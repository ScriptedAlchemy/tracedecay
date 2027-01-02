const rule = '../src/hand.ts';
export default [
  {
    name: 'a visit keeps the tools',
    file: rule,
    find: "if (held !== 'here') return 'elsewhere';",
    replace: "if (held !== 'here') return before === 'here' ? 'here' : 'elsewhere';",
    breaks: 'toolsOnlyInTheThreadsProject',
  },
  {
    name: 'a trip home counts as the arrival',
    file: rule,
    find: "if (held !== 'here') return 'elsewhere';",
    replace: "if (held === 'elsewhere') return 'elsewhere';",
    breaks: 'aVisitAlwaysShowsAsOne',
  },
  {
    name: 'the tools are back before the roster',
    file: rule,
    find: "return away && roster !== 'read' ? 'returning' : 'here';",
    replace: "return 'here';",
    breaks: 'noToolsAfterAVisitWithoutARoster',
  },
  {
    name: 'a refused roster counts as read',
    file: rule,
    find: "roster !== 'read' ?",
    replace: "roster === 'unread' ?",
    breaks: 'noToolsAfterAVisitWithoutARoster',
  },
  {
    name: 'a second render forgets the visit',
    file: rule,
    find: "before === 'elsewhere' || before === 'returning'",
    replace: "before === 'elsewhere'",
    breaks: 'noToolsAfterAVisitWithoutARoster',
  },
  {
    name: 'a returning thread never arrives',
    file: rule,
    find: "return away && roster !== 'read' ? 'returning' : 'here';",
    replace: "return away ? 'returning' : 'here';",
    breaks: 'aRosterAlwaysBringsTheThreadBack',
  },
  {
    name: 'a project without a thread keeps the last hand',
    file: rule,
    find: "if (held === 'none') return 'none';",
    replace: "if (held === 'none') return before;",
    breaks: 'noThreadNoHand',
  },
  {
    name: 'a reply from an ended stay counts',
    file: 'hand.tla.ts',
    find: '  if (!current) return;\n',
    replace: '',
    breaks: 'noToolsAfterAVisitWithoutARoster',
  },
];
