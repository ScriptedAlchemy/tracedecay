const plan = (name, find, replace, breaks) => ({ name, file: '../src/refreshPlan.ts', find, replace, breaks });
const step = (name, provenBy, find, replace, breaks) => ({ name, file: 'rosterRefresh.tla.ts', provenBy, find, replace, breaks });
const revision = '../test/model/rosterRevision.test.ts';
export default [
  plan('debouncing postpones an already due refresh', 'plan.due !== undefined && plan.due <= due ? plan : ', '', 'promisedPoll'),
  plan('a busy reader drops activity', '{ ...plan, dirty: true }', 'plan', 'promisedPoll'),
  plan('a busy reader starts a second timer', 'if (plan.busy) return', 'if (false) return', 'noOverlap'),
  step('saved rows keep a live revision', '../test/panels/panelSavedRoster.test.ts', 'visible = -1; revision = false;', 'visible = -1;', 'revisionNamesLiveRoster'),
  step('denial leaves the fast path open', revision, 'visible = 0; revision = false;', 'visible = 0;', 'revisionNamesLiveRoster'),
  step('an obsolete reply uses the replacement mount', revision, 'owner <= cancelledThrough', '!mounted', 'noOldWrites'),
];
