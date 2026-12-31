const fault = (name, find, replace, breaks, file = 'scoutDelivery.tla.ts') => ({ name, file, find, replace, breaks });
const fence = '../src/contextFence.ts';
export default [
  fault('checkout rebound during selection', ' && a.binding === b.binding', '', 'checkoutFence', fence),
  fault('workspace changed during selection', 'a.revision === b.revision && ', '', 'checkoutFence', fence),
  fault('expiration checked only on collection', 'if (expired)', 'if (expired && !selected)', 'freshnessAtLookup'),
  fault('a different decision can pass', ' && a.sourceId === b.sourceId', '', 'exactCitation', fence),
  fault('a new binding or evidence revision can pass', ' && a.sourceRevision === b.sourceRevision', '', 'exactCitation', fence),
  fault('an uncertain prior send can repeat', " || receipt.status === 'uncertain'", '', 'journalDecision', fence),
  fault('the pending send rejects itself',
    '(receipt.runId !== request.runId || receipt.attemptId !== request.attemptId || receipt.phase !== request.phase) &&', '',
    'journalDecision', fence),
  fault('an expired history counts as complete', "page.coverage === 'expired' || ", '', 'journalDecision', fence),
  fault('a repeated cursor ends the scan successfully', 'else if (secondPage) {\n    phase = \'refused\';',
    "else if (secondPage) { phase = 'reread';", 'journalDecision'),
];
