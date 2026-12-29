const fault = (name, find, replace, breaks = 'uniqueCurrentEdit') => ({ name, file: 'scoutSelection.tla.ts', find, replace, breaks });
export default [
  fault('the first tied edit wins', 'tied = true;', 'tied = false;'),
  fault('a tie survives a newer winner', 'winner = items.length;\n    tied = false;', 'winner = items.length;', 'neverLoseEligibleEdit'),
  fault('an edit updated after the message wins', ' || latest.updated > 0', ''),
  fault('age starts at the last update', 'now - latest.completed', 'now - latest.updated'),
  fault('the exact expiry instant qualifies', '>= 30', '> 30'),
  fault('a partial page is accepted', "page !== 'complete'", "page !== 'complete' && page !== 'more'"),
  fault('delegation is ignored', "page !== 'complete'", "page !== 'complete' && page !== 'child'"),
  fault('an unowned winner falls back to a previous edit', 'if (!latest.owned || latest.updated > 0) return;',
    'if (!latest.owned && winner > 0) { selected = winner - 1; return; } if (!latest.owned || latest.updated > 0) return;'),
];
