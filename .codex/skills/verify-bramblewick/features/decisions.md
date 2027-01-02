# Impact and saved decisions

## Sub-features

Inspect a changed file, follow reaching tests, cite a snapshot and reopen it.

## How to get to it (user POV)

In a thread walk into the folder, enter the file and choose greet then Inspect impact. Return to Street. From Map overview open Tools, Code impact and decisions. Fill Repository path and Symbol (optional), then Inspect.

## Driving it with Playwright

Run `.github/tools/remote-canary/real-run.sh` on Linux, for example with `fleet --on linux -- bash .github/tools/remote-canary/real-run.sh`. It drives `plugin/t3/test/journeys/realRun.test.ts` in a real T3: an agent adds a caller, the code tools list it, the reaching test opens test/reach.test.ts, a saved decision is found by the agent and by T3's search, and another thread's edit withdraws the citation. Its screenshots stay in `~/.cache/tracedecay-real-run/real-run/evidence`.

## Gotchas

Saving writes data. Keep test notes in the temporary project. A reaching test is a candidate until executed.
