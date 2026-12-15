# Cross-project travel

## Sub-features

Walk to neighboring streets, return to the same address and distinguish an explicit project visit.

## How to get to it (user POV)

At a file gate press M, zoom in, then choose Walk Bramblewick. Check the original pose. Walk to a project gate and choose Walk into the destination. Use Project street, Walk into folder, Walk to another door and Walk back to gate. Separately try Open workspace and the Project selector with Visit project.

## Driving it with Playwright

Run `"$walk" travel` against `plugin/t3/test/installedProjectTravel.test.mjs`. Compare `travel/reads.json` with the numbered frames. Check road identity, scene, actor, camera, feet and focus through map return. Capture intermediate movement across the boundary. Verify authorized reads belong to the intended project and refused visits leave a usable origin.

## Gotchas

The test simulates projectNavigation around installed remotes. Repeat against the real host for router, session and lease behavior. An early pose mismatch leaves the crossing untested. Optional TRACEDECAY_TOUR_WORLDS takes a JSON file modeled on builtIn in the test with at least three projects. Its paths become empty files. Use rooms for code evidence.
