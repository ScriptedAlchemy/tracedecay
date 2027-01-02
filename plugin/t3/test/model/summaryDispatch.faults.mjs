const fault = (name, find, replace, breaks) => ({ name, file: '../../src/automation/summaryDispatch.ts', find, replace, breaks });
export default [
  fault('a bound store serves another checkout', ' || bound.owner === owner', ' || true', 'localOwner'),
  fault('the lease skips the second owner check', "['verify-owner', 'recover']", "['recover']", 'localOwner'),
  fault('a claim holds across a change of its sources', ' && row.revision === claim.revision', '', 'currentEvidence'),
  fault('admission does not check the claim again after the reservation', "['check', 'reserve', 'check']", "['check', 'reserve']", 'currentEvidence'),
  fault('publication does not check the claim again', "['check', 'publish']", "['publish']", 'currentEvidence'),
  fault('recovery returns a dispatched claim to pending', "dispatched ? 'uncertain' as const : 'pending' as const",
    "'pending' as const", 'noUnacknowledgedReplay'),
];
