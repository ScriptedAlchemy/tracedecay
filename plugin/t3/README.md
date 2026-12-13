# TraceDecay for T3 Code

The project page shows the current squad. The workspace panel can also open an exact pending request in T3. T3 checks project membership, the live request and permissions. The plugin cannot answer, launch or approve work.

Standalone users can open `/agents` in the TraceDecay dashboard. Its session tree supplies retained observations. Live requests and current operations require host evidence. The original views remain available at `/agents?view=topology` and `/agents?view=timeline`.

## Explore the squad

Bramblewick groups homes by checkout and the first remaining code area in their recorded work, with families and a town square for residents without file history. Each street holds up to four homes. Addresses are reserved while the view stays mounted. Drag to explore, zoom out to see neighborhoods or select a home, a creature or a roster entry. Escape returns to the overview. Village and Replay need WebGL 2. Map remains available without it.

Homes take their shape from the earliest completed file change that still has a location. Recorded renames move the residents who shared a path in the same checkout and branch. Deleting the last path returns a resident to a home plot. The original observations stay in the ledger. The first file, more distinct files and a second code area add successive details. The books in the yard represent up to four paths. Scrub a home’s history to see the source observations. The ledger can include deletions and superseded changes. The history cannot establish lines of surviving code or a verified revision. Shared paths require the same known checkout.

An active resident visits the workbench or the common path. The operation count and inspector show concurrent activity. The post handles messages and delegation, a telescope represents web research and a magnifier represents file searches. A parcel marks a newly observed running child. A quiet resident stays home. Explicitly settled residents sleep when no work or request is active. Archived threads leave on catch-up. Movement illustrates the recorded activity. It cannot identify a message recipient or prove a test result. An exclamation mark leads to Attention for the exact request. Motion respects reduced motion and freezes on stale observations.

**Watch** follows new requests, work and failures until you take the camera back. **Replay** opens a paused timeline of retained file changes and finished tools. Select **Play** to advance and **Pause** to stop at the current observation. Choose 0.5×, 1× or 2× for the speed. A new speed applies to the time left on the current observation. The slider and the previous and next buttons seek. A seek pauses on the chosen observation and residents stay in place there. During playback a resident walks to a new station when its recorded activity changes station and stays put for a repeat at the same station. Reduced motion also keeps residents in place. Playback pauses when the tab is hidden or reduced motion turns on. Moving the camera to another street pauses it too.

In a thread or project village, **Back to live** returns to the current village. The replay groups equal timestamps and keeps the roster and Attention live while it hides current requests and linked work in the scene. A removed or corrected record invalidates the open replay.

Each tool observation shows its recorded owner, kind and terminal status. A command can also show its recorded exit code. The replay carries these fields without command text, arguments, output or patch bodies. A failed test command remains a failure in history after a corrective edit. The edit records a change. Test verification requires a separate test result, and replay infers none from order, timing or a command’s name. Checkpoints, failed edits and missing records do not earn a house upgrade.

## Replay a local Codex recording

On the Squad view of `/agents`, select **Open Codex recording** and choose one Codex session `.jsonl` file. The dashboard reads it in the browser and shows a separate Bramblewick with one resident named Codex recording. Select **Replay**, then **Play**. The exit control reads **Exit replay**, Watch is absent and no live claim appears. Select **Cancel import** to stop a read in progress, **Choose another recording** to replace the import, or **Return to stored squad** to restore the stored view and its selection. Leaving the Squad view or reloading discards the import. Replay needs WebGL 2. Without it the recording opens in Map and Replay is unavailable.

The importer keeps completed `apply_patch` edits and completed command results, with their timestamps, paths, line counts and exit codes. A command shows as a test or a file search when its text matches a recognized form. Only the exit code shows how it ended. The importer leaves out prompts, messages, command text, output, patch bodies, the file name and the working directory. It also omits paths outside the recorded project, paths in `.git`, `.ssh`, `.aws`, `.codex` or `.env`, and paths with characters other than letters, digits, dot, underscore and hyphen. The page shows no requests, operations or Repository view for a recording. Malformed, unsupported, unfinished and ambiguous records are omitted and the coverage notice says so.

The importer reads up to 64 MiB and 50,000 lines, skips lines over 512 KiB, keeps up to 4,000 observations and omits a patch that names more than 64 files. It retains at most 8,000 patch file changes. A file that mixes sessions or holds no supported observation is rejected. The file stays on your machine. The import makes no network request, and a browser check with canary values found none of the omitted content in the page, address or browser storage.

## Read the repository

With a native release and filesystem read permission, **Repository** shows the project root on the project page and the authorized checkout in a thread. Folder plots summarize the files underneath them. Use **Enter folder** to see the folder’s children. **File street** shows one workshop per file, starting with files directly in the current folder and continuing into subfolders. Select a workshop to see its path. Use **Open folder** to return to the file’s parent folder, **Inspect file** to read code impact for the current file, or **Visit** next to a resident’s name to return to a home with a matching checkout and path. A resident’s ledger also offers **Visit workshop** when the current file address and checkout are known.

Use **Find** to match part of a file path or a recent move, including an old path. Select **Clear** to return to the directory view. In **Branches**, **Find** matches branch and worktree names. Git supplies tracked and unignored paths independently of the native symbol sample. Repository search covers names and the bounded moves and removals list below. The map refreshes on new file observations, on return to the page and every two minutes while visible. **Refresh** forces a new read.

Gold flags mark changes in the latest commit and tracked working files. The survey follows up to 48 moves and removals across the working diff and the latest 16 first-parent commits. Git needs at least 60% similarity to infer a move. Rewrites, unstaged new paths, reused names, shallow history and larger refactors can leave a move unresolved. The panel shows up to four entries at a time and requests twelve per page. A partial result means some evidence was omitted.

**Branches** includes local branches and registered worktrees. Select a structure to see its last commit and distance from the locally known `origin/HEAD`, or local `main` or `master` if necessary. The worker never fetches. Missing distance is unknown. A file survey includes up to twelve worktrees for the matching homes. An old commit can indicate inactivity on a branch even if someone is actively making uncommitted edits.

| Visible wear | Age at observation | Commits behind |
| --- | --- | --- |
| Moss | 14 days | 5 |
| Overgrowth | 45 days | 25 |
| Disrepair | 90 days | 100 |

The highest threshold reached by either measure applies. The base branch and detached checkouts are exempt from ordinary aging. Git marking a worktree prunable puts it in disrepair. An open PR’s boat ages from its saved update to its last sync. CI and review warnings have separate indicators. Missing times, quiet agents and settled threads alone never age a structure. No branch, worktree or PR is modified.

## Visit the orchard and harbor

**Explore open issues** reads up to 24 recently updated open issues from the current project's configured trackers. The project operation requires the host's version 3 open issue capability. It runs on demand and returns a timestamp and a partial-list indicator. The orchard displays up to three spirits at once. Choose any other issue in the menu to bring it into view. A thread link moves the same spirit to a shared garden with routes to the linked homes. A link establishes an association. An issue missing from the snapshot has unknown status and may still be open.

A boat represents one linked pull request. Crossed flags on the boat, affected homes and distant landmarks reflect the latest saved open PR snapshot with failing checks. Changes requested also put the sail under repair. **Inspect checks** in a linked thread’s workspace reads a separate provider report for that PR. It includes check counts, up to eight failed, cancelled or action-required check names, and the checked head and time when available. The host verifies the link before and after the read. The report does not update the saved snapshot or verify local edits. A change to the saved state updates the town on the next refresh. The village never retries CI, assigns issues or starts agents.

## Build and check a development release

Use the paired [T3 integration branch](https://github.com/ScriptedAlchemy/t3code/issues/282) with the fork’s project intelligence, migrated federation host, project reads and [retained worker transport](https://github.com/ScriptedAlchemy/t3code/issues/288). [PR #281](https://github.com/ScriptedAlchemy/t3code/pull/281) is a layer above #279 and lacks several of these capabilities. Install its workspace dependencies and the TraceDecay dashboard dependencies first. Run these commands from the TraceDecay root with Node 24.2 or newer.

```sh
node plugin/t3/build.mjs "$T3_ROOT"
dashboard/node_modules/.bin/tsc -p plugin/t3
T3_ROOT="$T3_ROOT" node --test plugin/t3/test/panel.test.mjs
```

The build links the host's installed dependencies into the plugin's ignored `node_modules` directory. It emits a Node remote under `dist/node` and a web remote under `dist/web`, both inside `plugin/t3`. Use `--prepare` to set up imports without emitting either remote.

Serve the entire Node output through T3's loopback artifact host and stage the entire web output on the web host's origin. Generate the selection with the actual manifest URLs. For example, a host listening on port 41234 with a web deployment under `/federation/tracedecay` would use this command.

```sh
node plugin/t3/selection.mjs http://127.0.0.1:41234/mf-manifest.json /federation/tracedecay/mf-manifest.json
```

Use the same release in the server's `T3CODE_FEATURE_PLUGINS` and the web build's `VITE_T3CODE_FEATURE_PLUGINS`. Merge the entry into any existing selection and retain the other plugins. The command writes JSON to standard output. It leaves the running host and installed selections alone.

## Evidence and limits

The worker reads canonical host records and stores a per-project checkpoint and bounded thread summaries. These include display names, operation labels, pending request reasons, identities and statuses. The owning thread can also supply its checkout label and branch, an opaque checkout identifier, and saved issue and pull request links. The village displays the last saved pull request snapshot and its sync time. A branch match alone does not associate an agent with a pull request. Raw transcripts, native item references and tool output bodies stay out of the collection. Removing a thread removes its summary on catch-up. Disabling the worker stops updates and does not purge the collection.

A multi-commit rebuild withholds the checkpoint until it finishes. Incomplete reads are labelled. Replay reconstructs retained observations, with gaps when the host lacks evidence, a record exceeds a read limit or ownership is unknown. It does not rerun tools or reconstruct every intervening state. The project page is read-only. Open the workspace panel in a conversation to follow a request. The panel refreshes after activity and checks the stored revision every five seconds while visible.

## Inspect a worktree and save a decision

Build the native release on the target machine. The development packager accepts macOS and Linux on arm64 or x64. Only macOS arm64 has been exercised.

```sh
bazel build //crates/tracedecay-engine-node:addon
node plugin/t3/build.mjs "$T3_ROOT" --engine
dashboard/node_modules/.bin/tsc -p plugin/t3
T3_ROOT="$T3_ROOT" node --test plugin/t3/test/*.test.mjs
```

For an offline distribution, run `node plugin/t3/package.mjs "$T3_ROOT" "$OUTPUT"` with a new output directory. The packager stages the selected remote under `public` and the locked release, resources and selection under `plugin-artifacts`. Use the paired host’s packaged artifact loader. The command leaves existing installations alone. The helper exchanges at most 65,536 bytes per request or response, including the frame. The standalone packaged server executable requires an external Node runtime. Electron can run the helper in Node mode.

For a development host, regenerate the selection after building. Use `plugin/t3/dist/resources` as the resource root for this release when staging the host. The selection includes the exact compressed addon and helper digests. The host checks the target, sizes and digests and stages both files. On the first authorized inspection, a scoped Node child expands the addon with a 192 MiB limit, loads it and unlinks the expanded file. The child retains one worktree generation. A switch of worktrees, interruption, protocol error, two minutes without output or worker shutdown releases it. The host process never loads the native library. A build without `--engine` can still read saved decisions.

In a T3 conversation, open **Code impact and decisions** in the Agents panel. Supply a repository-relative source path and an optional symbol. Select a candidate to open its current file and line in the conversation workspace. The read-only impact tool exposes the same evidence to MCP callers. Reading source requires filesystem read permission. A thread-scoped MCP caller also needs the project-code capability and its own thread. For explicit recall, send a user message containing only `tracedecay recall src/lib.rs` with the relevant path. The optional contributor checks the original user message, returns up to four project decisions within the host’s 1,024-token allowance and labels file freshness unverified. It checks the selection again before dispatch and uses the host’s delivery history to avoid retrying an accepted or uncertain send.

For an explicit comparison with a linked pull request, pass `linkedPullRequest` with `host`, `repository` and `number` to the impact tool. T3 verifies that link and supplies check statuses. The response keeps missing head and observation time unknown and flags placeholders separately. A matching head refers only to the local commit. Checks may come from another snapshot and cannot certify local edits. The impact tool makes this comparison on demand. The village does not poll a forge.

The helper considers Git-listed tracked and unignored source files. It rejects traversal and symlinks and requires a Git worktree root in the project's repository. It prioritizes requested files, literal search matches, nearby sources and tests. Matching text only selects files for native analysis. It cannot establish a symbol or a call edge. An interactive snapshot considers up to 64 candidates and 512 KiB of source, allowing a requested file of up to 1 MiB by itself. Repeated reads reuse the generation when the selected contents and HEAD match. A second capture checks the selected sources and HEAD before returning results. Changes during indexing invalidate the snapshot. Results are partial. Callers and reaching tests are static candidates. A dense graph can exceed the test attribution budget. An empty list in that case gives no evidence about test coverage.

For Rust callers and references, the helper can report a direct call site as a heuristic candidate when the receiver’s variable name resembles the method owner’s name and the sampled method name is unique. The receiver type is unresolved. Graph traversal and reaching-test queries exclude these candidates.

The host stores each new decision in the project `decisions` collection, separately from derived `execution` summaries. The record cites the originating thread, worktree, path and SHA-256 of the inspected file. The native source digest describes sanitized bytes. The panel compares the saved digest with the inspected file and reports changed, unavailable and different-worktree sources. It shows the four latest decisions per path. Saving uses the collection revision and a command receipt. An uncertain save can be retried with the same ID and input in the mounted panel. A conflicting write requires a fresh inspection.

## What changes when TraceDecay is selected

Existing T3 project-code callers use the scoped worker. The host suppresses its background CodeGraph indexer while the release is selected. Failed activation or an invalid response gives unavailable coverage. Disabling the release restores the built-in path. Status and freshness apply to the selected generation. A different query can change the sample.

The plugin plans leaf ranges and adjacent rollups, scores scoped summary search, chooses ordered expansion lengths and selects handoff groups. T3 validates ranges and source access, generates and stores the summaries, and expands the authorized sources. The plugin also supplies recall and curation policy. Its native ranker shares TraceDecay’s Rust scoring kernel. T3 retains its facts and receipts. Setting aside or superseding a fact through selected curation preserves its history for restoration across restarts and disablement. An explicit Forget still removes retained content. These paths do not import a standalone store or establish complete Context Scout parity.

## Storage ownership

| Records | Current writer | What survives a rebuild |
| --- | --- | --- |
| Conversations, execution owners, request controls and PR links | T3 | The worker rereads the host. It can replace its entire `execution` collection. |
| Cited decisions created in the panel | The plugin's `knowledge` command through T3 project storage | The separate `decisions` collection retains each revision, citation and originating thread ID after a thread disappears. |
| Existing T3 facts and summaries | T3 project knowledge and conversation summaries | Facts, verdicts, history, command and delivery receipts, summary payloads and source references remain with T3. |
| Existing TraceDecay memory and summaries | The standalone stores | Facts, assertions, feedback, evidence, purge records, summary nodes and ordered sources stay with their original writer. |
| Code candidates | The native reader for the current project and worktree | Rebuild from the checkout. No derived generation owns user-authored decisions. |

There is no bulk migration or dual write. The decision collection is for new, explicit file annotations. Its project revision belongs to that collection alone. Two notes citing the same file remain distinct. A worktree change or an unavailable file cannot erase a note.

Before migrating existing facts, preserve each source store's project, record ID, revision and original command identity. Resolve aliases through explicit host identities. Keep competing assertions and tombstones visible to the migration logic even if their text matches. Summary expansion needs ordered message or child-summary references, source ranges, digests and model provenance. An unavailable source cannot be recovered by assuming a pruned event stream is complete. The current plugin leaves those records where they are.

## Run without the host

After building the addon and preparing the package imports, use the same Effect read from a standalone Node process. The optional SQLite file stores only decisions explicitly saved through this command. Omit `--remember` to inspect without appending a decision.

```sh
node plugin/t3/standalone.mjs "$CHECKOUT" src/lib.rs target --history "$HISTORY" --remember "Keep the public function"
node plugin/t3/standalone.mjs "$CHECKOUT" src/lib.rs target --history "$HISTORY"
```

With the same history file, registered Git worktrees share decisions under the main checkout’s canonical path. A citation keeps the identity of the checkout that supplied it. Removing a linked worktree leaves the decision available from the main checkout. If a linked checkout already has an independent decision history from an earlier development build, the command reports `incompatible` and leaves both histories intact. To adopt an earlier checkout's decisions, run the following command while that checkout is still registered. Use the same history file for both checkouts.

```sh
node plugin/t3/standalone.mjs "$LINKED_CHECKOUT" --history "$HISTORY" --adopt-history
```

Adoption validates the source path, checkout identity and revision sequence before moving any rows. It appends the decisions to the main history in one SQLite transaction and retains each original revision as `checkoutRevision`. A repeat run moves zero records. This command only handles standalone file decisions. It does not import session memory or modify T3’s database.

The host test uses an emitted remote with temporary Git and SQLite data and an in-process MCP client. Its PR provider is simulated. The provider replay tests run recorded Codex, Claude and Cursor events through the host and the emitted Node remote. They check nested approval ownership, concurrent delegates and completion after a parent goes idle. The web tests need the T3 web workspace’s Playwright Chromium installation. The Bramblewick test writes a scrubbed timeline through EventSinkV2 into temporary SQLite. It passes the emitted worker’s roster to the emitted panel and checks recorded ownership and chronology, redaction, play, pause, seeking and return to live. The browser fixture supplies the feature client, so this test covers the evidence and panel behavior without a live T3 network transport. The comparison test uses the fork's code service and native engine with the same three-file edit and a fixed inventory. These checks do not establish full repository parity or justify retiring the fork's code or memory services.
