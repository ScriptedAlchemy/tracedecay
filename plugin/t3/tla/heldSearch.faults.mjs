export default [
  {
    name: 'the stamp is taken after T3 searched',
    file: 'heldSearch.tla.ts',
    find: 'answer = { stamp: before, content: said };',
    replace: 'answer = { stamp: disk, content: said };',
    breaks: 'whatT3SaidHoldsForTheSameStamp',
  },
];
