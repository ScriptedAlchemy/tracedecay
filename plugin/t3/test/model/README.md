# Summary dispatch safety

With the `tla` CLI from [tla-ts 0.0.22](https://github.com/aidenybai/tla-ts/tree/b4b4eda4d855bceedcb71a73c81e2450c77d8e2c)
on the guest path, run `scripts/dev bash -ec 'cd plugin/t3/test/model && tla SummaryDispatch.tla'`.
The checker reads the adjacent configuration. The model uses native TLA+ input.

The model follows one summary target for up to two admissions. Two processes
use the same checkout and a third uses a different checkout. The model lets
them all see an unbound store, then acquire a lease at different times. A
crash releases the holder and leaves the durable phase for recovery.

| Rule | Production boundary | Behavioral check |
| --- | --- | --- |
| Only the bound checkout may recover a claim | `verifyHistory` and `acquireAutomationLease` | [Ownership change after preflight](../summaryScopeAdversarial.test.mjs) |
| Admission and publication must each use current evidence | `convergeOnce` checks again after reservation. The history writer checks the revision before commit. | [Withdrawal and erasure during a tick](../summaryErasureAdversarial.test.mjs) |
| No second admission after an uncertain attempt without acknowledgement | `releaseAbandoned` parks a reservation. A saved answer resumes publication. | [Interrupted dispatch and publication](../automationStandalone.test.mjs) |

To challenge a rule, omit the second owner check in `Acquire`, the
`Current` guard in `Admit` or `Publish`, or return an admitted claim to
`pending` during `Recover`. Check one change at a time. Each should produce
a counterexample.

The dispatch point represents the final authorization decision. A later
revocation cannot recall bytes already handed to a transport. The model
abstracts file identity, lease renewal, matching the exact acknowledgement
generation, SQLite locking and the network. It checks bounded safety. It
does not prove progress or that the TypeScript implements each transition.
