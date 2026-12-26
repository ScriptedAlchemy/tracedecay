# Streets and input

## Sub-features

Walking, file gates, map fallback and restoring focus after a request.

## How to get to it (user POV)

Open the thread panel, choose Walk Bramblewick and focus the walk. Pick a Village footpath at Market square. Hold Up through the approach, release at the gate and walk on past a folder's entrance. Its card opens without a click. Inspect the file, close it and check where focus returns. Repeat with the touch arrows. Also enter from the project page.

## Driving it with Playwright

Run `"$walk" village` then `"$walk" touch`. See `plugin/t3/test/journeys/installedVillage.test.ts` and `walkVillage.mjs`. Check `.td-walk[data-zone="Gate"]`, the path, focus on Inspect file and browser Back after opening a request. Verify a moved checkout rejects the late read and permits fresh inspection.

## Gotchas

Map fallback deliberately exercises WebGL loss. A checkout-map storage error blocks that case. Retain the operation ID and host revision. The fixture wraps the remote with its own browser history. Touch emulation covers browser input only.
