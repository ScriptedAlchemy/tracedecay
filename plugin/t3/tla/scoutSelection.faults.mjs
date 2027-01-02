const fault = (name, find, replace, breaks = 'uniqueCurrentEdit', file = '../src/recall/scout.ts') =>
  ({ name, file, find, replace, breaks });
export default [
  fault('the first tied edit wins', 'tied = true;', 'tied = false;'),
  fault('a tie survives a newer winner', 'latest = item;\n      tied = false;', 'latest = item;', 'neverLoseEligibleEdit'),
  fault('the first edit wins', 'updatedAt(item) > updatedAt(latest)', 'false', 'neverLoseEligibleEdit'),
  fault('the exact expiry instant qualifies', 'elapsed < maxEditAge', 'elapsed <= maxEditAge'),
  fault('an edit updated after the message wins', ' || updatedAt(latest) > requested', ''),
  fault('a partial page is accepted', "page.completeness === 'complete' && page.nextCursor === null", 'true'),
  fault('delegation is ignored', ' && children.items.length === 0', ''),
  fault('an unowned winner falls back to a previous edit', 'const item of items)', 'const item of items.filter(citable))'),
  fault('an unowned winner is cited', ' || !citable(latest)', ''),
];
