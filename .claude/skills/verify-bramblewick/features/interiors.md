# File interiors

## Sub-features

Declaration selection, nested calls, branches, stale search hits and exact return.

## How to get to it (user POV)

Walk to tally.mjs, enter the building and select measure in Indexed symbols. Choose call · L2, Follow fold, return · L1 and Back. Exit via Street.

## Driving it with Playwright

Run `"$walk" rooms` against `plugin/t3/test/installedInterior.test.mjs`. Confirm call · L2 is pressed again and the gate status names tally.mjs. Check Ledger.entries separately. In settle choose branch · L11, the false block and await · L15. Verify a stale search hit cannot open the wrong revision.

## Gotchas

These line numbers belong to the seeded files. For a live file compare against its own revision. If Follow is missing, inspect resolution and coverage before claiming a link. Selecting a branch shows possible flow.
