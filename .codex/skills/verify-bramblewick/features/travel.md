# Cross-project travel

## Sub-features

Walk to neighboring streets, return to the same address and distinguish an explicit project visit.

## How to get to it (user POV)

At a file gate press M, zoom in, then choose Walk Bramblewick. Check the original pose. Walk to a project gate and choose Walk into the destination. Use Project street, walk past a folder's entrance into its neighbourhood, then use Walk to another door and Walk back to gate. Separately try Open workspace and the Project selector with Visit project.

## Driving it with Playwright

Run `"$walk" travel` against `plugin/t3/test/journeys/installedProjectTravel.test.ts`. Its cases share one installation and run side by side, each in its own process. Each case opens the project it is about, because streets lie far inland and the walk there takes real time. Compare each `travel/<case>/reads.json` with the numbered frames beside it. Check road identity, scene, actor, camera, feet and focus through map return. Capture intermediate movement across the boundary. Verify authorized reads belong to the intended project and refused visits leave a usable origin.

## Built-in and custom worlds

Run without `TRACEDECAY_TOUR_WORLDS` to exercise [`builtInTour`](../../../../plugin/t3/test/projectTravelWorld.mjs). The fixture plants source at the Orchard and Quarry destinations. The tour checks the working bytes against the fixture, then verifies the digest, definition, checkout ID and source revision. It also checks the declared graph states and the Orchard import.

Set `TRACEDECAY_TOUR_WORLDS` to a JSON file with at least three projects. Follow `builtInTour` for IDs, labels, and paths. Give the first project a resident. Set `editing` to a file on the first street of the second project to check that its resident is visible there. Use `sources` to plant text at listed paths. The fixture plants empty files at other paths. The tour checks any declared `graphs` and `links`.

In the first or third project, or both, add `"destination": {"path": "src/app/main.ts", "definition": "plantRow"}`. List the file in `paths` and supply its source in `sources`. Use at least two enclosing folders in the first project and one in the third. The tour walks to each path door by door, checks the source and definition, and verifies the return pose. Other projects cannot declare destinations.

Omit `destination` to skip the workshop. The first project still needs two nested folders on its first streets. The second and third each need a folder on the first street.

## Gotchas

The test simulates `projectNavigation` around installed remotes. Repeat against the real host for router, session and lease behavior. An early pose mismatch leaves the crossing untested.
