const fault = (name, find, replace, breaks = 'uniqueCurrentEdit', file = '../src/recall/scout.ts') =>
  ({ name, file, find, replace, breaks });
const model = 'scoutSelection.tla.ts';
export default [
  fault('the first tied edit wins', 'tied = true;', 'tied = false;'),
  fault('a tie survives a newer winner', 'latest = item;\n      tied = false;', 'latest = item;', 'neverLoseEligibleEdit'),
  fault('the first edit wins', 'updatedAt(item) > updatedAt(latest)', 'false', 'neverLoseEligibleEdit'),
  fault('the exact expiry instant qualifies', 'elapsed < maxEditAge', 'elapsed <= maxEditAge'),
  fault('an edit updated after the message wins', ' || latest.updated > 0', '', 'uniqueCurrentEdit', model),
  fault('age starts at the last update', 'recentScoutEdit(latest.completed', 'recentScoutEdit(latest.updated', 'uniqueCurrentEdit', model),
  fault('a partial page is accepted', "page !== 'complete'", "page !== 'complete' && page !== 'more'", 'uniqueCurrentEdit', model),
  fault('delegation is ignored', "page !== 'complete'", "page !== 'complete' && page !== 'child'", 'uniqueCurrentEdit', model),
  fault('an unowned winner falls back to a previous edit', 'if (!latest.owned || latest.updated > 0) return;',
    'if (!latest.owned && latest.index > 0) { selected = latest.index - 1; return; } if (!latest.owned || latest.updated > 0) return;',
    'uniqueCurrentEdit', model),
];
