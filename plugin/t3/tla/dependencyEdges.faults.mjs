const file = '../src/core/dependencyEdges.mjs';
export default [
  {
    name: 'both directions answer for the file that imports',
    file,
    find: "(direction === 'imports' ? from : to) !== queried",
    replace: 'from !== queried',
    breaks: 'edgesLeadTheAskedWay',
  },
  {
    name: 'a relation within the queried file is an edge',
    file,
    find: 'from === to || ',
    replace: '',
    breaks: 'edgesLeadTheAskedWay',
  },
  {
    name: 'two statements for one file are merged',
    file,
    find: "kind === 'imports' ? [from, to, kind, at] : [from, to, kind]",
    replace: '[from, to, kind]',
    breaks: 'everyStatementIsKept',
  },
  {
    name: 'the last call site stands for the relation',
    file,
    find: 'at < known.at',
    replace: 'at > known.at',
    breaks: 'aCallIsShownOnceAtItsFirstSite',
  },
  {
    name: 'only imports join files',
    file,
    find: 'if (from === to || ',
    replace: "if (kind !== 'imports' || from === to || ",
    breaks: 'everyRelatedFileIsJoined',
  },
];
