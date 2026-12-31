const budget = '../../../dashboard/scripts/bramblewick-index/textBudget.mjs';
export default [
  {
    name: 'an emptied room stays in the file total',
    file: budget,
    find: '(drawn ? total : before)',
    replace: 'total',
    breaks: 'theTotalCountsOnlyWhatIsKept',
  },
  {
    name: 'an emptied room keeps its steps',
    file: 'textBudget.tla.ts',
    find: 'kept[room] = 0;',
    replace: '',
    breaks: 'theTotalCountsOnlyWhatIsKept',
  },
  {
    name: 'the limit is checked one unit late',
    file: budget,
    find: 'total <= limit',
    replace: 'total <= limit + 1',
    breaks: 'memoryStaysWithinTheLimit',
  },
  {
    name: 'an emptied room gives no reason',
    file: 'textBudget.tla.ts',
    find: 'reasons[room] = true;',
    replace: '',
    breaks: 'anEmptiedRoomSaysWhy',
  },
  {
    name: 'a drawn room is rolled back with the next one',
    file: 'textBudget.tla.ts',
    find: "states[room] = 'drawn';\n  text = textAfterRoom(text, spent, true);\n  spent = text;",
    replace: "states[room] = 'drawn';\n  text = textAfterRoom(text, spent, true);",
    breaks: 'theTotalCountsOnlyWhatIsKept',
  },
];
