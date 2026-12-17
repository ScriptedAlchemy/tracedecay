# Cross-project travel

## Sub-features

Walk to neighboring streets, return to the same address and distinguish an explicit project visit.

## How to get to it (user POV)

At a file gate press M, zoom in, then choose Walk Bramblewick. Check the original pose. Walk to a project gate and choose Walk into the destination. Use Project street, Walk into folder, Walk to another door and Walk back to gate. Separately try Open workspace and the Project selector with Visit project.

## Driving it with Playwright

Run `"$walk" travel` against `plugin/t3/test/installedProjectTravel.test.mjs`. Compare `travel/reads.json` with the numbered frames. Check road identity, scene, actor, camera, feet and focus through map return. Capture intermediate movement across the boundary. Verify authorized reads belong to the intended project and refused visits leave a usable origin.

## Built-in and custom worlds

Run without `TRACEDECAY_TOUR_WORLDS` to exercise [`builtInTour`](../../../../plugin/t3/test/projectTravelWorld.mjs). The fixture plants source at the Orchard and Quarry destinations. The tour checks the working bytes against the fixture, then verifies the digest, definition, checkout ID and source revision. It also checks the declared graph states and the Orchard import.

Set `TRACEDECAY_TOUR_WORLDS` to a JSON file with at least three projects. Follow the `builtInTour` shape for IDs, labels and paths. Use `sources` to plant text at listed paths. The fixture plants empty files at paths without a source entry. Custom tours exercise project crossings and scope, and check any declared `graphs` and `links`. The current custom route skips the built-in source inspections even when it plants source. Use the built-in route for the destination byte and definition checks.

## Gotchas

The test simulates `projectNavigation` around installed remotes. Repeat against the real host for router, session and lease behavior. An early pose mismatch leaves the crossing untested.
