# Models of the summary queue and the scanner

Check them with `node plugin/t3/tla/checkModels.mjs plugin/t3/test/model`.
The checker also runs every model of `plugin/t3/tla`, then breaks each one
with the faults beside it. See `plugin/t3/tla/checkModels.mjs` for the rules
that every model follows.

## Summary dispatch safety

`summaryDispatch.tla.ts` follows one summary target for up to two admissions.
Two processes use the same checkout and a third uses a different checkout.
They all see an unbound store, then acquire a lease at different times. A
crash releases the holder and leaves the durable phase for recovery. The
model calls the rules of `src/automation/summaryDispatch.ts`, which the
summary queue and worker use.

| Rule | Production boundary | Behavioral check |
| --- | --- | --- |
| Only the bound checkout may recover a claim | `ownerAdmits` in `verifyOwner`, called by `verifyHistory` and by the `leaseEntry` steps of `acquireAutomationLease` | [Ownership change after preflight](../summaries/summaryScopeAdversarial.test.ts) |
| Admission and publication must each use current evidence | `claimHolds` in the `admission` and `publication` steps of `convergeOnce`. Admission checks again after the reservation. The history writer checks the revision before commit. | [Withdrawal and erasure during a tick](../summaries/summaryErasureAdversarial.test.ts) |
| No second admission after an uncertain attempt without acknowledgement | `abandonedState` in `releaseAbandoned` parks a reservation. A saved answer resumes publication. | [Interrupted dispatch and publication](../automation/automationStandalone.test.ts) |

The dispatch point represents the final authorization decision. A later
revocation cannot recall bytes already handed to a transport. The model
abstracts file identity, lease renewal, matching the exact acknowledgement
generation, SQLite locking and the network. It checks bounded safety. It
does not prove progress.
