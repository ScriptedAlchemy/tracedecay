const fault = (name, find, replace, breaks) => ({ name, file: 'rosterRefresh.tla.ts', find, replace, breaks });
export default [
  fault('debouncing postpones an already due refresh', 'if (remaining <= delay) return;', '', 'promisedPoll'),
  fault('a busy reader drops activity', 'dirty = true;', 'dirty = false;', 'promisedPoll'),
  fault('a busy reader starts a second timer', 'if (busy) {', 'if (false) {', 'noOverlap'),
  fault('saved rows keep a live revision', 'visible = -1; revision = false;', 'visible = -1;', 'revisionNamesLiveRoster'),
  fault('denial leaves the fast path open', 'visible = 0; revision = false;', 'visible = 0;', 'revisionNamesLiveRoster'),
  fault('cleanup leaves a timer armed', 'mounted = false;\n  remaining = off;', 'mounted = false;', 'noOldWrites'),
  fault('an obsolete reply uses the replacement mount', 'owner <= cancelledThrough', '!mounted', 'noOldWrites'),
];
