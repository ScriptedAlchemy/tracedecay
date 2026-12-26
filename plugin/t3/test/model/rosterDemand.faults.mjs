// Placeholder: one fault in the model itself, until its imported source has faults.
export default [
  {
    name: 'a read begun before the request answers it',
    file: 'rosterDemand.tla.ts',
    find: 'if (reader.is === \'waits\' && worker.read >= reader.at)',
    replace: 'if (reader.is === \'waits\')',
    breaks: 'anAnswerIsAsNewAsItsQuestion',
  },
];
