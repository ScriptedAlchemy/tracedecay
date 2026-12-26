# Resident and host actions

## Sub-features

Project selection, exact request ownership, source navigation and saved decisions.

## How to get to it (user POV)

On the squad page choose Project and Visit project. In Attention select World Child, check Selected agent, then Open request on the precise-approval row. Inspect the request owner and return to the resident. Check the corresponding thread panel separately.

## Driving it with Playwright

Run `"$walk" world` against `plugin/t3/test/journeys/installedWorld.test.ts`. Compare project-navigation screenshots with navigation enabled and absent. Verify the environment, thread and request IDs, source location and Saved decision note in the fixture. On a real host observe the resulting destination as well as the originating action.

## Gotchas

A project without navigation can still show its own residents. Missing live requests or permissions limit the journey. Do not create or answer real approvals as test data. A simulated callback alone cannot establish production focus restoration.
