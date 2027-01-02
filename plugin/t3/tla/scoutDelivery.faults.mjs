const fault = (name, find, replace, breaks, file = '../src/contextFence.ts') => ({ name, file, find, replace, breaks });
export default [
  fault('checkout rebound during selection', ' && a.binding === b.binding', '', 'checkoutFence'),
  fault('workspace changed during selection', 'a.revision === b.revision && ', '', 'checkoutFence'),
  fault('an edit that just expired is still read', 'elapsed < maxEditAge', 'elapsed <= maxEditAge', 'freshnessAtLookup', '../src/recall/scout.ts'),
  fault('a different decision can pass', ' && a.sourceId === b.sourceId', '', 'exactCitation'),
  fault('a new binding or evidence revision can pass', ' && a.sourceRevision === b.sourceRevision', '', 'exactCitation'),
  fault('an uncertain prior send can repeat', " || receipt.status === 'uncertain'", '', 'journalDecision'),
  fault('the pending send rejects itself',
    '(receipt.runId !== request.runId || receipt.attemptId !== request.attemptId || receipt.phase !== request.phase) &&', '',
    'journalDecision'),
  fault('an expired history counts as complete', "page.coverage === 'expired' || ", '', 'journalDecision'),
  fault('a repeated cursor ends the scan successfully', "visited.has(page.nextCursor) ? 'refuse'", "visited.has(page.nextCursor) ? 'end'",
    'journalDecision'),
];
