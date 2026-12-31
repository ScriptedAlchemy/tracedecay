const fault = (name, find, replace, breaks, file = 'rosterRefresh.tla.ts') => ({ name, file, find, replace, breaks });
const plan = '../src/refreshPlan.ts';
export default [
  fault('debouncing postpones an already due refresh', 'plan.due !== undefined && plan.due <= due ? plan : ', '', 'promisedPoll', plan),
  fault('a busy reader drops activity', '{ ...plan, dirty: true }', 'plan', 'promisedPoll', plan),
  fault('a busy reader starts a second timer', 'if (plan.busy) return', 'if (false) return', 'noOverlap', plan),
  fault('saved rows keep a live revision', 'visible = -1; revision = false;', 'visible = -1;', 'revisionNamesLiveRoster'),
  fault('denial leaves the fast path open', 'visible = 0; revision = false;', 'visible = 0;', 'revisionNamesLiveRoster'),
  fault('cleanup leaves a timer armed', 'plan = { busy: false, dirty: plan.dirty };', 'plan = { ...plan, busy: false };', 'noOldWrites'),
  fault('an obsolete reply uses the replacement mount', 'owner <= cancelledThrough', '!mounted', 'noOldWrites'),
];
