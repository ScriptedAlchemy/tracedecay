const fault = (name, find, replace, breaks) => ({ name, file: 'scoutDelivery.tla.ts', find, replace, breaks });
export default [
  fault('checkout rebound during selection', ' || candidate.binding !== binding', '', 'checkoutFence'),
  fault('workspace changed during selection', 'candidate.evidence !== evidence || ', '', 'checkoutFence'),
  fault('expiration checked only on collection', 'if (expired)', 'if (expired && !selected)', 'freshnessAtLookup'),
  fault('a different decision can pass', ' && candidate.decision === selected.decision', '', 'exactCitation'),
  fault('a new binding can pass', 'candidate.binding === selected.binding && ', '', 'exactCitation'),
  fault('a different evidence revision can pass', 'candidate.evidence === selected.evidence &&', 'true &&', 'exactCitation'),
  fault('an uncertain prior send can repeat', " || receipt === 'uncertain'", '', 'journalDecision'),
  fault('the pending send rejects itself', "receipt === 'accepted'", "receipt === 'current' || receipt === 'accepted'", 'journalDecision'),
  fault('a repeated cursor ends the scan successfully', 'else if (secondPage) {\n    phase = \'refused\';',
    "else if (secondPage) { phase = 'reread';", 'journalDecision'),
];
