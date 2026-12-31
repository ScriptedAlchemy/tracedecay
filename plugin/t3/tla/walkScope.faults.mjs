const fault = (name, find, replace, breaks) => ({ name, file: '../src/core/walkScope.ts', find, replace, breaks });
const rule = "source === 'tool' && !indexed ? undefined : walked";
export default [
  // The defect from #6079: the impact tool's walk recorded its rounds on a generation it reused.
  fault('a tool walk is recorded on a generation it did not index', rule, 'walked', 'toolWalksDoNotLeak'),
  fault('a tool walk is never recorded, even on its own generation', rule, "source === 'tool' ? undefined : walked",
    'anIndexedToolWalkIsRecorded'),
  fault('every walk on a reused generation is dropped', rule, '!indexed ? undefined : walked', 'codeWalksResume'),
];
