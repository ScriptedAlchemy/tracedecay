# File interiors

## Sub-features

Declaration selection, nested calls, branches, stale search hits and exact return.

## How to get to it (user POV)

Walk to tally.mjs, enter the building and select measure in Indexed symbols. Choose call · L2, Follow fold, return · L1 and Back. Exit via Street.

## Driving it with Playwright

Run `"$walk" rooms` against `plugin/t3/test/journeys/installedInterior.test.ts`. Confirm call · L2 is pressed again and the gate status names tally.mjs. Check Ledger.entries separately. In settle choose branch · L11, the false block and await · L15. Verify a stale search hit cannot open the wrong revision.

The run then adds a guard and a second call to measure and refreshes the file. Its room must gain branch · L2 and Follow label. The other rooms, the street parcels and the walker's pose at the gate must stay the same.

## Counting a whole checkout

```sh
node dashboard/scripts/bramblewick-index/coverage.mjs REPO report.json --addon ENGINE.node --jobs 4
```

This surveys every street, opens every tracked file and builds each room with the code the game ships. The addon defaults to `TRACEDECAY_ENGINE_ADDON`. The report counts tracked files, destinations, enterable interiors, symbols and symbols with machinery, and names the first path in each gap category. It opens the checkout read only. Commit or pause edits first, because a changed HEAD stops the run. The report does not test walking or rendering.

## Gotchas

These line numbers belong to the seeded files. For a live file compare against its own revision. If Follow is missing, inspect resolution and coverage before claiming a link. Selecting a branch shows possible flow.
