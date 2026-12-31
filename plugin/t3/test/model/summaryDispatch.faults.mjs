const rules = '../../src/automation/summaryDispatch.ts';
const model = 'summaryDispatch.tla.ts';
export default [
  { name: 'a bound store serves another checkout', file: rules, find: ' || bound.owner === owner', replace: ' || true',
    breaks: 'localOwner' },
  { name: 'the lease skips the second owner check', file: model, find: "if (active() || !checked[p - 1] || !allowed(p)) return;",
    replace: "if (active() || !checked[p - 1]) return;", breaks: 'localOwner' },
  { name: 'a claim holds across a change of its sources', file: rules, find: ' && row.revision === claim.revision', replace: '',
    breaks: 'currentEvidence' },
  { name: 'admission does not check the claim again', file: model,
    find: "if (!active() || phase !== 'reserved' || !current() || sends >= 2) return;",
    replace: "if (!active() || phase !== 'reserved' || sends >= 2) return;", breaks: 'currentEvidence' },
  { name: 'publication does not check the claim again', file: model,
    find: "if (!active() || phase !== 'saved' || !current()) return;",
    replace: "if (!active() || phase !== 'saved') return;", breaks: 'currentEvidence' },
  { name: 'recovery returns a dispatched claim to pending', file: rules, find: "dispatched ? 'uncertain' as const : 'pending' as const",
    replace: "'pending' as const", breaks: 'noUnacknowledgedReplay' },
];
