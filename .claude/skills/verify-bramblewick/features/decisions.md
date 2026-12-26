# Impact and saved decisions

## Sub-features

Inspect a changed file, follow reaching tests, cite a snapshot and reopen it.

## How to get to it (user POV)

In a thread walk into the folder, enter the file and choose greet then Inspect impact. Return to Street. From Map overview open Tools, Code impact and decisions. Fill Repository path and Symbol (optional), then Inspect.

## Driving it with Playwright

Run `"$walk" journey` against `plugin/t3/test/journeys/installedJourney.test.ts`. Check the reaching test opens src/reach.test.ts at line 2. In the disposable fixture save a decision, open the cited file and verify its digest and draft contents. Reopen the Saved decision and compare note, thread and source verification status.

## Gotchas

Saving writes data. Keep test notes in the temporary project. The fixture supplies the decision selection. On a live host check the actual search and reopen surface separately. A reaching test is a candidate until executed.
