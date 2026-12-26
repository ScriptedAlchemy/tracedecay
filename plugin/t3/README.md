# TraceDecay for T3 Code

The project page and workspace panel show the current squad. Both can open an exact pending request when T3 provides the navigation action. T3 checks project membership, the live request and permissions. The plugin cannot answer, launch or approve work.

When T3 provides project navigation, choose a project in the **Project** selector and select **Visit project**. The list contains projects available to this release in the current environment and updates when access changes. Projects with the same name also show their IDs. Travel opens TraceDecay's project page with a fresh project scope; it does not carry the previous thread, selected decision, source file or request. If the host does not provide this capability, the current project remains available as usual.

The [standalone dashboard](../../docs/dashboard.md) serves checkout review. Use the T3 remote for the live Squad view and host activity.

## Explore the squad

Bramblewick opens on the playable world. Select a character on the street to inspect the thread’s recorded work, operations, deliveries and requests. **Agents** opens the roster on foot. In the overview, use **Residents** and **Agent details**. **Requests** lets you review the exact owner before taking action. Closing a drawer returns to the world. The observations disclosure explains coverage and omissions. In a T3 thread, **Tools** opens code inspection, summary settings and adopted memory.

Choose **Follow in world** on a live resident to travel toward their observed work. A route through town illustrates the journey between known locations. An agent’s home is separate from their last observed file. Manual controls interrupt following. Arrival leaves files and requests closed.

**Map** (M) raises the camera above the same street. Zoom, drag or select a home, creature or roster entry. Choose **Walk** (M) to return to the street. Escape closes the current drawer first. If WebGL 2 is unavailable, the accessible deployment map, roster and requests remain available. Choose **Retry village** to restore 3D.

With project travel enabled, the world opens on foot. From the village overview choose **Walk** to enter Market Square. Choose a footpath from the sign or with Left and Right. Hold Up to walk and Down to retrace the route. The on-screen arrows also support touch. Drag to look around. **Overlook** and **Harbor** change the camera without moving you. **Map** or Escape returns to the village.

Select a resident before walking to bring their latest completed file change to the workshop. Otherwise the walk favors a resident with a pending request. At the door, **Open source** uses the owning checkout when available. **Show requests** opens the list where you can review the owner before choosing **Open request**. The wharf shows up to three linked pull requests in that checkout and branch. From the wharf or **Harbor**, choose **Sail under bridge** to send a boat up the canal and back. The channel admits one vessel at a time. The PR number opens the linked work. Empty landmarks remain accessible. Pedestrian routes stay open even when the graph has no verified connections.

Homes take their shape from the earliest completed file change that still has a location. Recorded renames move the residents who shared a path in the same checkout and branch. Deleting the last path returns a resident to a home plot. The original observations stay in the ledger. The first file, more distinct files and a second code area add successive details. The books in the yard represent up to four paths. Scrub a home’s history to see the source observations. The ledger can include deletions and superseded changes. The history cannot establish lines of surviving code or a verified revision. Shared paths require the same known checkout.

An active resident visits the workbench or the common path. The operation count and inspector show concurrent activity. The post handles messages and delegation, a telescope represents web research and a magnifier represents file searches. A parcel marks a newly observed running child. A quiet resident stays home. Explicitly settled residents sleep when no work or request is active. Archived threads leave on catch-up. Movement illustrates the recorded activity. Select a resident to see messages with a recorded local sender and recipient, eight per page, newest first. Select the other participant to inspect their activity. The host supplies these routes without message bodies. A receipt establishes delivery only. It cannot establish when someone read a message or whether a test passed. Residents with pending requests show an exclamation mark; select one and choose **Show requests** to open the request list. Motion respects reduced motion and freezes on stale observations.

**Watch** follows new requests, work and failures until you take the camera back. **Replay** opens a paused timeline of retained file changes and finished tools. Select **Play** to advance and **Pause** to stop at the current observation. Choose 0.5×, 1× or 2× for the speed. A new speed applies to the time left on the current observation. The slider and the previous and next buttons seek. A seek pauses on the chosen observation and residents stay in place there. During playback a resident walks to a new station when its recorded activity changes station and stays put for a repeat at the same station. Reduced motion also keeps residents in place. Playback pauses when the tab is hidden or reduced motion turns on. Moving the camera to another street pauses it too.

In a thread or project village, **Back to live** returns to the current village. Replay groups equal timestamps and hides current requests and linked work in the scene. The Agents and Requests drawers remain live. A removed or corrected record invalidates the open replay.

Each tool observation shows its recorded owner, kind and terminal status. A command can also show its recorded exit code. The replay carries these fields without command text, arguments, output or patch bodies. A failed test command remains a failure in history after a corrective edit. The edit records a change. Test verification requires a separate test result, and replay infers none from order, timing or a command’s name. Checkpoints, failed edits and missing records do not earn a house upgrade.

## Replay a local Codex recording

In the Squad view, select **Open Codex recording** and choose one Codex session `.jsonl` file. The dashboard reads it in the browser and shows a separate Bramblewick with one resident named Codex recording. Select **Replay**, then **Play**. The exit control reads **Exit replay**, Watch is absent and no live claim appears. Select **Cancel import** to stop a read in progress, **Choose another recording** to replace the import, or **Return to stored squad** to restore the stored view and its selection. Leaving the Squad view or reloading discards the import. Replay needs WebGL 2. Without it the recording opens in Map and Replay is unavailable.

The importer keeps completed `apply_patch` edits and completed command results, with their timestamps, paths, line counts and exit codes. A command shows as a test or a file search when its text matches a recognized form. Only the exit code shows how it ended. The importer leaves out prompts, messages, command text, output, patch bodies, the file name and the working directory. It also omits paths outside the recorded project, paths in `.git`, `.ssh`, `.aws`, `.codex` or `.env`, and paths with characters other than letters, digits, dot, underscore and hyphen. The page shows no requests, operations or live project streets for a recording. Malformed, unsupported, unfinished and ambiguous records are omitted and the coverage notice says so.

The importer reads up to 64 MiB and 50,000 lines, skips lines over 512 KiB, keeps up to 4,000 observations and omits a patch that names more than 64 files. It retains at most 8,000 patch file changes. A file that mixes sessions or holds no supported observation is rejected. The file stays on your machine. The import makes no network request, and a browser check with canary values found none of the omitted content in the page, address or browser storage.

## Read the repository

With native filesystem access, every file is a building and every folder a neighbourhood. A folder’s streets begin at a gate with its name, and you walk in under it. Fingerposts point to its subfolders. Folders that hold no files of their own share the first gate inside them. The **Village footpath** sign in Market Square lists the files and gates nearby. Select one and walk to it, or choose **Go to gate**. At the guild hall, **Parent folder** walks to the gate of the folder around the one you are in.

The card at a gate gives the full path, the file count, changes, code links to the folders beside it and the agents who last worked inside. A submodule or another repository has a gate too. **Walk into** opens its streets, or the card says why it’s closed. In a plain folder without Git, **Enter folder** opens a one-level list instead.

A project can hold several checkouts. Each repository that T3 lists in the project’s folder, and each submodule that is checked out, has its own land, revision and code links. Walk in from its entrance. An entrance that cannot be opened says why. T3 lists the repositories it finds in a project, and TraceDecay adds the submodules that Git records. `ignoreRepositories` in the project’s `t3.json` applies to both: an ignored repository keeps an entrance with its name, but it stays closed. It stays closed even if the file spells its path in another case or through a link. A repository that you add to the project yourself is open even if that file names it. A repository keeps its land when you move it inside the project, or take it out and bring it back. Another repository in the same place gets land of its own. So does a copy, for as long as the original is anywhere in the project. An archived project keeps its place too, so no other project moves or takes it. Land and streets always follow the same repository: a new clone gets both once the original is gone, also after a squash or a restarted history. T3 does not let plugins read the loose files of a project folder that is not a Git checkout, so only the repositories inside such a folder appear.

**Find file** takes a path relative to the project root. A path inside a repository or submodule leads to that checkout, even if another one has the same path. **Walk to file** checks the address and guides you to the gate. **Visit workshop** in a resident’s ledger uses the same route. **Inspect file** opens the source tools when available. If you change active threads in a compatible T3 panel, the camera follows the operator to the new address. Movement controls interrupt the trip. **Follow** resumes it.

Choose **Code warnings** in the square to check the surveyed buildings. A gold sign marks the nearest visible file or enclosing directory. **Find warning** goes to the first marked gate. Expand its summary to inspect the path, declaration, line and evidence. T3 samples up to 64 files and 512 KiB. A missing incoming reference is a review candidate. Dynamic imports, callbacks and external callers can affect the result.

Code links at a gate identify both endpoints and the evidence for each direction. **Guide me** traces a route to the other building. The native engine checks the checkout, HEAD, source digests and graph generation. It withholds stale, conflicting and guessed links. Coverage remains partial. Traffic counts come from recorded work. Walking around the world adds no traffic.

A survey can include up to twelve worktrees for matching homes. Branch wear uses the observed age and the distance from the locally known base branch. Missing distance stays unknown.

| Visible wear | Age at observation | Commits behind |
| --- | --- | --- |
| Moss | 14 days | 5 |
| Overgrowth | 45 days | 25 |
| Disrepair | 90 days | 100 |

The highest threshold reached by either measure applies. The base branch and detached checkouts are exempt from ordinary aging. Git marking a worktree prunable puts it in disrepair. An open PR’s boat ages from its saved update to its last sync. CI and review warnings have separate indicators. Missing times, quiet agents and settled threads alone never age a structure. No branch, worktree or PR is modified.

## Replay a function call

1. [Record a JavaScript or TypeScript test with manual probes](../../dashboard/scripts/bramblewick-record/README.md).
2. In the same checkout, walk to the file gate and select **Enter building**. Use **Search definitions** to find a function or method.
3. Select **Open recording** and choose the recorder’s JSON file. The recording stays in the browser. T3 rechecks the working files when you open it.
4. If the recording contains events, select **Next event** to see the operation and its invocation. Expand the list of probes without events to inspect another path. **Back** returns to the event.

The recording must match the revision, analyzer, configuration, and every analyzed source digest. A whole-repository recording can differ from T3’s bounded sample. If the source sets differ, record a run against the matching sample. Agent activity and proposed changes do not count as execution.

## Visit the orchard and harbor

**Explore open issues** reads up to 24 recently updated open issues from the current project's configured trackers. The project operation requires the host's version 3 open issue capability. It runs on demand and returns a timestamp and a partial-list indicator. The orchard displays up to three spirits at once. Choose any other issue in the menu to bring it into view. A thread link moves the same spirit to a shared garden with routes to the linked homes. A link establishes an association. An issue missing from the snapshot has unknown status and may still be open.

A boat represents one linked pull request. Crossed flags on the boat, affected homes and distant landmarks reflect the latest saved open PR snapshot with failing checks. Changes requested also put the sail under repair. **Inspect checks** in a linked thread’s workspace reads a separate provider report for that PR. It shows check counts, up to eight failed, cancelled or action-required check names, and any gaps in activity coverage. The PR head comes from the detail observation. Details and checks can have different timestamps. The checks commit is shown only when the checks response identifies it. An unknown commit stays unknown. The host verifies the link before and after the read. The report does not update the saved snapshot or verify local edits. A change to the saved state updates the town on the next refresh. The village never retries CI, assigns issues or starts agents.

## Build and check a development release

See [workflow ownership](OWNERSHIP.md) for the shared Effect services, retained native engine and remaining standalone callers.

For an installed trial, see [the canary guide](CANARY.md). For a build without a T3 checkout, use a trusted [feature SDK export](DISTRIBUTION.md#portable-feature-sdk). For a source build, use the T3 revision named by `T3_PIN_SHA` in the [integration workflow](../../.github/workflows/td-remote-t3-bazel.yml). Use an isolated profile for development. Fork databases have a different migration history. See [adoption](ADOPTION.md). Install its workspace dependencies and the TraceDecay dashboard dependencies first. Run these commands from the TraceDecay root with the Node version pinned by that T3 checkout.

```sh
node plugin/t3/build.mjs "$T3_ROOT"
dashboard/node_modules/.bin/tsc -p plugin/t3
T3_ROOT="$T3_ROOT" pnpm exec rstest run --root plugin/t3 test/panels/panel.test.ts
```

To verify PR Lens against the emitted native remote, build `@t3tools/plugin-pr-lens` in [t3-plugins](https://github.com/ScriptedAlchemy/t3-plugins) against the same T3 API and run this test after a TraceDecay build with `--engine`.

```sh
# T3_PLUGINS_ROOT points to the t3-plugins checkout with dependencies installed.
(cd "$T3_ROOT" && node scripts/t3-api/build.ts)
builder="$PWD/.github/tools/remote-canary/build-pr-lens.py"
(cd "$T3_PLUGINS_ROOT" && python3 "$builder" "$T3_ROOT/apps/server/dist/client/federation/t3_api")
T3_ROOT="$T3_ROOT" T3_PR_LENS_DIST="$T3_PLUGINS_ROOT/plugins/pr-lens/dist/web" \
  pnpm exec rstest run --root plugin/t3 test/panels/prLens.test.ts
```

The test opens the reviewed line for matching bytes. After a saved edit at the same HEAD, it verifies that the review opens without a line claim. Set `T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE` to the installed candidate's `plugin-artifacts` directory and `TD_QUALIFY_SHA256` to its trusted manifest SHA-256 to run against that selection.

The build links the host's installed dependencies into the plugin's ignored `node_modules` directory. It emits a Node remote under `dist/node` and a web remote under `dist/web`, both inside `plugin/t3`. Use `--prepare` to set up imports without emitting either remote.

Serve the entire Node output through T3's loopback artifact host and stage the entire web output on the web host's origin. Generate the selection with the actual manifest URLs. For example, a host listening on port 41234 with a web deployment under `/federation/tracedecay` would use this command.

```sh
node plugin/t3/selection.mjs http://127.0.0.1:41234/mf-manifest.json /federation/tracedecay/mf-manifest.json
```

Use the same release in the server's `T3CODE_FEATURE_PLUGINS` and the web build's `VITE_T3CODE_FEATURE_PLUGINS`. Merge the entry into any existing selection and retain the other plugins. The command writes JSON to standard output. It leaves the running host and installed selections alone.

## Evidence and limits

The worker reads canonical host records and stores a per-project checkpoint and bounded thread summaries. It reads threads only while a panel or a delegation query asks for them, and stops about 30 seconds after the last request. These include display names, operation labels, pending request reasons, identities and statuses. The owning thread can also supply its checkout label and branch, an opaque checkout identifier, and saved issue and pull request links. The village displays the last saved pull request snapshot and its sync time. A branch match alone does not associate an agent with a pull request. Raw transcripts, native item references and tool output bodies stay out of the collection. Removing a thread removes its summary on catch-up. Disabling the worker stops updates and does not purge the collection.

Saved threads fall behind while nobody asks, so the first answer after a pause is never called current. While the worker catches up, readers get the saved threads marked as updating. T3 confirms each one first, so archived, deleted and moved threads disappear at once. Counts then carry a plus because newer threads can be missing. A rebuild starts with the threads that are running, keeps the saved rows and withholds the checkpoint until it finishes. If the last reader leaves first, the next one continues it. T3 keeps about a day of change events, so a project that nobody opened for longer is read again in full. Rows from an older worker version are cleared first. Incomplete reads are labelled. Replay reconstructs retained observations, with gaps when the host lacks evidence, a record exceeds a read limit or ownership is unknown. It does not rerun tools or reconstruct every intervening state. If the project page lacks request navigation, open the conversation’s workspace panel to follow a request. Inspection results stay read-only when T3 cannot verify the owning checkout. The panel refreshes after activity and checks the stored revision every five seconds while visible.

### Native mobile apps

TraceDecay has no screens in T3's iOS and Android apps. The workspace panel, squad page, file actions and search results load only in T3's web and desktop clients. TraceDecay publishes a Node remote and a web remote. The mobile app does not load web remotes. It accepts separate [native releases](https://github.com/ScriptedAlchemy/t3code/blob/273e77b4e7063c7604753d10c5bae0b4cabb8609/docs/operations/federated-provider-pilot.md#native-mobile-ui-releases) chosen when the app is built, and TraceDecay does not publish one.

The server side does not depend on the client. Agents in a thread you opened on a phone can still use the enabled TraceDecay tools, because those run on the execution host. A `tracedecay recall <path>` message sent from the mobile app is accepted like one sent from the web. To review a decision, manage summaries or enter Bramblewick, use the web or desktop client.

T3 also limits what a native release could offer today. Its pages open only from Settings and the thread composer, and they can read from the server but not write to it. The Nitro mobile client does not load native releases.

### Provider lifecycle and compaction

The hosted plugin installs no provider hooks. See [hosted evidence and standalone hooks](HOSTED-EVIDENCE.md) for the source of each observation and the workflows that still need a standalone client. T3 records runs, messages, file changes, tool activity and pending requests. The TraceDecay worker uses the host's project change feed to refresh its view. A change can cover several events, so consumers must reread the current records.

When a provider reports compaction, the Agents panel shows the last status and time T3 recorded for this thread. The worker queries `FeatureEvidence` for `kind: 'turn-item'` with `turnItemFilter: 'compactions'` at the same revision as the thread. It uses the status and timestamp without loading the provider's summary. A provider can report completion without a start, or no compaction at all. A truncated page, conflicting latest statuses or missing metadata leave the indicator blank. Compaction alone never triggers a model call, session replacement or memory write.

## Inspect a worktree and save a decision

Build the native release on the target machine. The development packager accepts
macOS and Linux on arm64 or x64, and Windows x64 with MSVC. Publish only targets
that pass the [qualification check](DISTRIBUTION.md#qualify-every-target) on a
matching host.

```sh
bazel build //crates/tracedecay-engine-node:addon
node plugin/t3/build.mjs "$T3_ROOT" --engine
dashboard/node_modules/.bin/tsc -p plugin/t3
T3_ROOT="$T3_ROOT" pnpm exec rstest run --root plugin/t3 test/memory/decisionSearch.test.ts
```

See the [test guide](test/README.md) for suite selection, browser and artifact prerequisites, and CI assignments.

To check the installed village, run these commands after the native build with Chromium installed. The test installs a temporary distribution, walks across a bridge, opens the verified source line and follows a pending request to its owner. It supplies the provider events and browser session. The second run emulates touch in a 390-pixel viewport.

```sh
export T3_ROOT TD_BUILD_DIST="$PWD/plugin/t3/dist"
pnpm exec rstest run --root plugin/t3 test/journeys/installedVillage.test.ts
TOUCH=1 pnpm exec rstest run --root plugin/t3 test/journeys/installedVillage.test.ts
```

To measure the emitted panel separately, run `BRAMBLEWICK_SCALE=full pnpm exec rstest run --root plugin/t3 --include test/benchmarks/bramblewickScale.bench.ts` with the same environment. It checks synthetic populations of 1, 10, 50 and 200 residents. The timings include automated input and stop at the request callback.

For an offline distribution, run `node plugin/t3/package.mjs "$T3_ROOT" "$OUTPUT"` with a new output directory. The packager stages the selected remote under `public` and the locked release, resources and selection under `plugin-artifacts`. For installation on another execution host, distribute the server-only companion and publish its SHA-256 separately through a trusted channel. See [Distributing the T3 feature release](DISTRIBUTION.md) for target selection, verification and rollback. The command leaves existing installations alone. The helper exchanges at most 65,536 bytes per request or response, including the frame. The pinned T3 standalone executable can use its embedded Node runtime. Electron can run the helper in Node mode.

For a development host, regenerate the selection after building. Use `plugin/t3/dist/resources` as the resource root for this release when staging the host. T3 verifies the compressed and expanded addon digests and stages a read-only copy once per release registration. Concurrent workers and replacement children share it. Only a worker process loads the native library. The primary reader and up to two additional repository readers share one engine owner that retains at most two canonical checkouts per worker. Visiting a third checkout evicts the least recently used generation. Lineage proofs, map samples and place programs use short-lived engines that never displace a retained generation. On a saved edit, the native engine reuses verified extraction from the last sealed generation and rebuilds affected bindings. Shutdown releases the in-memory generations. A new release registration stages a fresh copy. A build without `--engine` can still read saved decisions.

In a T3 conversation, open **Code impact and decisions** in the Agents panel. Supply a repository-relative source path and an optional symbol. Select a candidate to open its current file and line in the conversation workspace. The [release descriptor](src/release.ts) lists the read tools and project worker version. Use the matching addon from the same build. Warm symbol and caller queries select bounded native rows from the retained generation.

| Tool | Scope and limits |
| --- | --- |
| `impact` | Inspects a path and optional symbol in the admitted checkout. Reading source requires filesystem read permission. |
| `code-query` | Runs a bounded code query through the native worker with filesystem read permission. Use `dead-code` with a file path for conservative [review hints](CODEGRAPH.md). |
| `code-repositories` | Returns repository IDs and names authorized for this thread. Pass the selected ID as `repository`. |
| `code-lineage` | Checks recorded tool edits against saved lines and declaration ranges for a file and optional symbol. |
| `discover-delegation` | Finds local delegated threads. Follow `next` even when a path filter gives an empty page. |
| `expand-delegation` | Reads one authorized descendant’s summary, cited history, repository list or edit evidence. [Follow an edit to its run](HOSTED-EVIDENCE.md). |
| `decision-search` | Lists project decisions without a worker. A query requests native ranking, which requires filesystem read permission. A search reads up to 16 pages of 64 records at one project revision, ranks up to 128 lexical matches and returns up to 16 results. The response marks partial coverage when a limit cuts the search short. Stored citations have unverified file freshness. |
| `memory-search` | Searches [project facts](#project-memory) and file decisions together, or reads one fact by ID. Checking a cited file requires filesystem read permission. |
| `fact-save`, `fact-edit`, `fact-supersede`, `fact-restore`, `fact-forget`, `fact-feedback` | Change project facts, in every permission mode and without an approval prompt. Each call needs a command ID and the memory revision it last read. |
| `thread-summary` | Reads the latest eligible cited summary of the current thread. Empty input. A read never starts generation. |
| `thread-summary-history` | Search with `{ "query": "storage" }` or expand a cited run with `{ "runId": "…" }`. Only local reads in an authorized thread are supported. |
| `compare-thread-activity` | Compares the local thread with one linked thread. Put the destination `environmentId` and `threadId` in the input. Each result carries its own revision and coverage. |
| `thread-activity` | Reads the thread revision and counts up to 100 messages and 100 runs. Partial coverage means at least one count is a lower bound. This is the only tool that opts into linked environments. Pass the destination environment and thread IDs. |

T3 owns peer discovery, routing and admission. Both hosts must agree on the plugin, tool, operation and version for a linked read. The destination checks the pairing when it admits the HTTP request. Revocation blocks the next request. An admitted read may still finish. Unlinking at the sender before the response arrives prevents delivery of that result.

T3 grants worker reads to an MCP provider only for its own thread and only with the `project-code` capability. An external client needs explicit filesystem read access. A full-access mode label alone does not grant it. T3 checks the session before dispatch and before returning the result. Linked callers cannot use the local worker. The plugin never opens a network listener.

On a saved decision in project search, choose **Open cited file**. TraceDecay reads that decision revision again. T3 opens the file only when the selected thread's checkout and saved file match the citation. A changed file requires a new inspection before you can save another decision. The panel keeps your draft.

When you open a saved source file in a T3 thread, expand **Callers and tests** and choose a declaration. The view lists direct callers and tests that may reach that declaration through other functions. It uses the saved text, including in an editable preview. Results are hidden if the saved source digest, checkout or index generation changes. The contribution is absent on draft threads, external files, rendered Markdown and incomplete previews. File locations in this view are plain text.

For explicit recall, send a user message containing only `tracedecay recall src/lib.rs` with the relevant path. Send `tracedecay scout` to look for a decision about a recent completed edit. The optional contributor verifies the original user message and selects decisions for the current worktree from up to 64 records for the path. Recall returns up to four decisions within the host’s 1,024-token allowance and labels file freshness unverified. The contributor checks the selection again before dispatch and consults delivery history for the message to avoid retrying an accepted or uncertain send. The host resolves checkout aliases and verifies Git worktree membership. A missing identity service or a changed binding withholds the context. An explicit replacement attempt can still send the user message without the recalled text.

For an explicit comparison with a linked pull request, pass `linkedPullRequest` with `host`, `repository` and `number` to the impact tool. T3 verifies that link and supplies check statuses. The response keeps missing head and observation time unknown and flags placeholders separately. A matching head refers only to the local commit. Checks may come from another snapshot and cannot certify local edits. The impact tool makes this comparison on demand. The village does not poll a forge.

The helper considers Git-listed tracked and unignored source files. It rejects traversal and symlinks and requires a Git worktree root in the project's repository. It prioritizes requested files, literal search matches, nearby sources and tests. Matching text only selects files for native analysis. It cannot establish a symbol or a call edge. Nearby context fills a sample of up to 64 files and 512 KiB. Requested files and literal matches can expand the total to 256 files and 1 MiB, with at most 512 open attempts. Questions that follow uses of a declaration in a larger checkout [walk the whole repository](CODEGRAPH.md#which-files-a-question-about-uses-reads) instead. Their answer lists the places that name the declaration and could not be resolved. It never shows that a declaration has no other use. On checkouts with over 4,096 tracked source files, another path-qualified query can narrow untracked discovery and literal matching to a reported ancestor directory. Tracked paths and requested endpoints remain eligible. Cross-directory matches can be missed. Repeated reads reuse the generation when the selected contents and HEAD match. A second capture checks the selected sources and HEAD before returning results. Changes during indexing invalidate the snapshot. Other results are partial. Callers and reaching tests are static candidates. A dense graph can exceed the test attribution budget. An empty list in that case gives no evidence about test coverage.

After an edit, the native owner builds a private successor from the current sealed generation and extracts only changed source rows. It retains one committed generation per checkout and releases superseded history. A failed or cancelled candidate leaves the previous generation intact. This reuses sealed extraction artifacts; it does not keep Tree-sitter edit state between requests. Status reads use the native census without transferring the full graph across Node-API.

For Rust callers and references, the helper can report a direct call site as a heuristic candidate when the receiver’s variable name resembles the method owner’s name and the sampled method name is unique. The receiver type is unresolved. Graph traversal and reaching-test queries exclude these candidates.

The host stores each new decision in the project `decisions` collection, separately from derived `execution` summaries. The record cites the originating thread, worktree, path and SHA-256 of the inspected file. The native source digest describes the same bytes. The panel compares the saved digest with the inspected file and reports changed, unavailable and different-worktree sources. It shows the four latest decisions per path. Before accepting a new save, the host invokes the plugin’s validator with the authorized project worker. A missing file, a changed digest or a different checkout blocks the write. Saving uses the collection revision and a command receipt. The `knowledge/remember` v2 receipt holds the decision revision. After an accepted save or replay, the panel rereads authorized history. Historical v1 receipts can contain text until retraction. An uncertain save can be retried with the same ID and input in the mounted panel. A conflicting write requires a fresh inspection.

Notes are saved as written, including any password in them. Thread summaries send the cited messages to the model unchanged.

To remove a decision, choose **Retract decision**, check the path and note, then choose **Confirm retraction**. Cancel leaves the decision intact. A confirmed retraction removes the record, scrubs its source from stored context in the project’s existing threads and erases old command results linked to the project commit. Exact retries keep the v2 acknowledgement or report an erased result. If the outcome is unclear, use **Retry same retraction**. Starting with v8, retraction also clears assisted-review snapshots for that decision revision across threads in the same project. It cannot recall text already sent to a provider, remove independent copies in transcripts or summaries, or locate a historical receipt with no project commit.

## Project memory

A fact is a decision, constraint, convention or note that belongs to the whole project. It holds up to 12,000 characters, 16 tags and eight optional citations, within 48,000 bytes. A citation names a file by path, worktree and SHA-256, or quotes a message in a thread. Decisions about a file keep their own form and collection.

In **Tools**, open **Project memory** to search facts and file decisions, or to add, edit and forget a fact. Agents use the tools listed above. **Edit** replaces the text in place and drops earlier feedback. **Supersede** saves a replacement and takes the old fact out of search and recall. **Restore** brings a superseded fact back and keeps its replacement.

**Forget** is permanent. It deletes the record and erases the fact from the context T3 stored for this project's threads. A mark with the ID stays, so a late change is refused. If an agent saved or read the fact with a tool, that conversation's history keeps the text, and other agents can still read it there. Text already sent to a model cannot be recalled. Supersede an outdated fact instead of forgetting it, so the project keeps what it used to believe. A superseded fact can still be forgotten. Facts are saved as written, including any password in them.

Every change names the memory revision its author last read. A retry with the same command ID returns the first result. A retry with a new command ID gets a conflict, so nothing is saved twice. A change to an unknown or forgotten ID is refused with the reason, and nothing is stored. So is an edit, a second supersede or a vote on a superseded fact.

An open panel looks for changes from other conversations every five seconds. If the fact you are editing was forgotten or superseded, the panel closes the draft.

Search and recall match a Chinese or Japanese word inside a longer run of text by comparing pairs of characters.

Search shows the state of each citation. `matching` and `changed` compare the source now. `other-worktree` cites a different checkout. `other-thread` means only the cited thread can check the message. `unavailable` means the source is gone or cannot be read. `unchecked` means a limit was reached: one search checks up to eight files for up to five seconds.

### Automatic recall

Automatic recall is off until you choose **Turn on automatic recall** for the project. T3 then adds up to four related facts, within 3,000 bytes, to a message you send from web or mobile that starts a turn. A fact must share at least three uncommon words with the message, or about six Chinese or Japanese characters that are not grammar. No model takes part. Superseded facts, and facts with more unhelpful than helpful votes, are skipped. Long facts are cut and can be read by ID. File decisions keep their typed command.

T3 checks the collection again just before sending. If a fact was forgotten or changed meanwhile, that turn goes out without recalled facts. Send exactly `tracedecay recalled` to see T3's delivery receipts for the conversation. They name each fact by ID and revision, never by text.

Nothing learns facts automatically, curates them on a schedule or imports T3's own project memory.

## Review a decision

Inspect a file and select **Review decisions**. You can mark a verified decision **Helpful**, **Unhelpful** or **Irrelevant**, or clear the vote. One current verdict is shared by the project. A changed citation or a competing update requires a fresh read. Inspection shows the four most recent decisions for the path across the project. Review looks through up to 64 decisions for the four most recent in this worktree and shows feedback only for matching file contents. Saving or clearing feedback always leaves the original note intact.

**Assisted review (optional)** appears for a verified decision you marked unhelpful. Opening it reads the current review and lists eligible models when you can request one. Check the note, choose a provider and model, then select **Request review**. The provider may charge for the request. The prompt contains the note and instructions for reviewing an unhelpful decision. T3 supplies no file, path, chat history or T3 tools. A provider can still load its own settings or built-in tools. The note is sent as written. Check it for private information before submitting it.

T3 schedules one attempt and checks the original checkout, citation and feedback before dispatch, publication and display. The task can suggest keeping, revising or retiring the note. It cannot edit the decision or change your vote. Use **Refresh assisted review** to see the result or **Stop review** to cancel pending work. If T3 refused the provider selection before sending the note, choose a current model and try again. If the panel loses a command receipt, use **Retry the same request**. This checks the original command without scheduling another review.

Stopping cannot recall a request already sent. If T3 cannot confirm the outcome after a stop, lost response or restart, the provider may have charged for the attempt. The panel requires confirmation before you can request another review. That confirmation applies only to the displayed attempt.

### Who runs the model

**Connected T3 provider** is the default for new requests. Choose the provider instance and model in the panel. T3 uses that instance's existing sign-in and settings. TraceDecay needs no separate API key or server. A subscription can cover a request when the provider supports it. Quotas, configured API credentials and provider billing still apply. An instance configured to use an API key can bill that key.

T3 supports single requests through Codex, Claude Code, Cursor, Muse, Pi and OpenCode where the installed driver exposes generation. The list reflects project settings, availability and known usage limits. Both forms omit model IDs longer than 256 characters, the command input limit. T3 checks the selected provider account and settings again at dispatch. A change, a pre-v6 selection or a restart with an unidentified account requires fresh consent. T3 can only detect account changes the driver reports. To choose again, reopen the review form or disable and re-enable summaries. T3 never substitutes a configured HTTP generator. To use a separate endpoint, choose **Configured HTTP text generator** and enter its T3 instance ID and model. Earlier HTTP summary opt-ins keep their original route. Disable summaries and opt in again to change it.

T3 runs the model in a temporary directory without supplying T3 tools, conversation history or workspace files. The provider's own instructions, built-in tools, sandbox and output limits vary. For example, Claude can load user settings. Codex and Muse cannot guarantee every native tool is disabled. Review the note or messages before sending them.

Hosted Scout and recall select context for a T3 turn. Reading history and giving feedback also make no extra model calls. The hosted plugin never starts its own provider process or scheduler. Standalone adapters remain separate. Automated fact curation and skill proposals are outside this release.

### Use a connected provider in a federated plugin

A local thread read in a plugin that declares generation tasks can list choices via `FeatureInvocation.generationModels`. TraceDecay exposes this as the read-only `generation-models` operation. Listing choices does not generate text. In a task with `resourceClass: "generation"`, use the selected instance and model with the host service.

```ts
import { FeatureGeneration, FeatureGenerationError, type FeatureProviderSelection } from '@t3tools/plugin-api/feature-generation';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';

const generateText = (modelSelection: FeatureProviderSelection, prompt: string) =>
  Effect.gen(function* () {
    const { provider } = yield* FeatureGeneration;
    if (!provider) return yield* new FeatureGenerationError({ code: 'unsupported', retryable: false });
    const { text } = yield* provider.generate({
      modelSelection, prompt, output: Schema.Struct({ text: Schema.String }),
    });
    return text;
  });
```

Use `yield* provider.models` inside a task to check eligibility before reserving work. Store the selected `instanceId`, `model` and opaque `revision` together when the user opts in. Pass that selection back unchanged. If the revision differs, ask the user to select again. The current port rejects nonempty model options and enforces a deadline of at most 30 seconds. It does not promise a provider token budget. For a full agent session with tools, use the existing `related-work.create` domain intent with a `modelSelection` and a task. T3 owns the thread, permissions and cancellation. TraceDecay never starts related work as a fallback.

## Opt in to thread summaries

Summaries are off by default for each thread. In **Tools**, open **Thread summary**, choose a provider and model, then select **Enable summaries**. T3 can make up to 15 sequential model requests per eligible run. Your provider may charge for each request.

The plugin considers completed runs requested at or after opt-in. Eligible sources include user messages, verified delegated instructions and assistant replies. To include public command output, searches, plans and edits, select **Include public tool results and code changes**. Private reasoning, commentary and notifications stay excluded. A delegated MCP start requires matching child, sender and item records and the child’s own opt-in. Unverified starts or missing essential evidence prevent generation.

Each request uses up to 24,000 prompt bytes including instructions and schema. The configured HTTP route may impose a lower limit and requires isolated generation with user instructions disabled. T3 groups up to 32 eligible sources in at most eight groups and combines their summaries in pairs. A larger run keeps the initiating message and final answer, then the newest messages, then the newest tool results that fit. Single-step opt-ins allow one request with up to 12 sources, prioritizing the initiating message and final answer. The panel reports clipped and omitted evidence.

TraceDecay records a request ID before each model call and saves the answer before asking T3 to advance. If T3 stops or restarts, **Refresh summary** shows the finished steps, including a saved answer T3 had not accepted yet.

**Stop summary** cancels summary work in this thread, even if a different run has started since you opened the panel. The panel names the turn it stopped by number and completion time. A failed or interrupted turn that is only recording its result cannot hold a summary open. A request already in progress can still go out after an interrupt and be charged. Automatic summaries stay paused through restarts. **Continue turn 7**, for example, resumes only turn 7. After resolving the stopped run, choose **Resume automatic summaries** to let later completions start summaries again.

**Dismiss** removes one waiting or stopped summary without calling the model. The panel asks first if the run has finished steps or may have been charged. **Disable summaries** ends the opt-in, discards all paused work and hides prior summaries.

T3 can refuse a request before sending it, for example when **Settings → Labs → Zack → Plugin model use** is off or the daily limit is used up. The panel names the reason. **Continue** starts the indicated run and shows the most model calls that click can use. If another window changed that run, refresh before trying again. If you switched branches or worktrees, return to the checkout shown in the panel. A missing or renamed checkout leaves the summary waiting. You can read verified finished steps, dismiss that summary or continue it when the original checkout returns. An edited or redacted source can stop a run because its saved evidence no longer matches.

If an upgrade cancels a queued first task before it starts, **Continue** can recover the waiting run from the thread. With automatic summaries on, a completed run can start its own summary and one waiting run, including a recovered run. While this thread is working, summaries wait. When a run completes or fails and leaves the thread quiet, at most two summaries start. Stopping a run starts none. T3 can count a refused request against the daily limit. The panel shows the maximum number of requests that can reach the model. T3 may count one extra unsent request if another task takes over. Nothing polls or wakes on a timer.

A timeout, an unusable answer or an interruption after recording the request can leave a step that **may have been charged**. TraceDecay never resends it automatically. **Request the missing step again** can cost you again and keeps the other finished steps. **Start again** requests a new plan for a run whose saved records or evidence cannot be used. The panel keeps up to eight waiting runs and eight stopped runs independently. The run you just chose keeps its place until that action settles, even if T3 refuses the request. A run named by **Stop summary** keeps its place until you resolve it. When a ninth run arrives in either group, the oldest other run with no saved step or possible charge leaves first. If all other runs have paid work, the oldest of those leaves. The panel counts those runs and their finished steps even after the lists empty.

Choose **Refresh summary** after a run completes. Each published statement cites a source. Select a citation to read up to 4,000 characters. T3 and the plugin recheck the scope and source records before publication and on reads. A changed source hides the summary. The panel shows the last verified publication. It reports known generator and output failures separately. T3 can publish after another thread writes to the same collection if the original reservation still matches. Older hosts require the collection revision to match as well. A changed reservation, lost task or interrupted request can leave a run without a summary, even if the provider charged for generation. Only your explicit choice can retry an uncertain request.

History search checks up to 24 publication pointers, revalidates up to eight candidates and returns at most five matches. Enter a turn number in **Open a saved summary** to check that turn, including older records from the current opt-in. Excerpts keep conversation order and are capped at 4,000 UTF-16 code units per source and 8,000 total, subject to T3's response limit. Disabling and re-enabling starts a fresh interval. No history is generated retroactively.

Send exactly `tracedecay handoff` as a direct web or mobile message to request a new provider session using saved summaries. T3 decides whether the start is eligible. The plugin proposes a handoff only when every run in T3's requested interval has a current publication, every source is cited, and the result fits the host budget. Missing coverage or changed evidence keeps the current session. This command starts no additional generation.

A run that used tools can be handed off when its commands, edits, searches, other tool calls, reasoning, task lists and commentary have all settled as completed or failed. The handoff counts them by kind and outcome and carries no command, path, patch, tool result, reasoning or commentary text, so the new session is told to inspect the workspace. Any item that is still running, cancelled, interrupted, declined, nested under another item or waiting on a person keeps the current session, as do a subagent, a native compaction, a provider error, a partial answer and any kind the plugin does not know.

## Availability and recovery

Disabling the release stops its worker, removes its tools and withdraws its context contributor. Project storage retains decisions and derived checkpoints. Re-enabling a compatible release lets the worker catch up. Without the native reader, decision listing still works. Source inspection and native ranking report unavailability.

The remote exports Effect services for memory policy, fact search scoring, summary planning and summary retrieval. T3 runs the completion task and owns generation and project storage. Historical imports and automated fact curation are separate from this loop. The [prior-host tests](ADOPTION.md) exercise compatibility on an isolated fork fixture. The federation host does not load that fork's intelligence services or provide a fallback engine.

## Storage ownership

| Records | Current writer | What survives a rebuild |
| --- | --- | --- |
| Conversations, execution owners, request controls and PR links | T3 | The worker rereads the host. It can replace its entire `execution` collection. |
| Cited decisions created in the panel | The plugin's `knowledge` command through T3 project storage | The separate `decisions` collection retains each revision, citation and originating thread ID after a thread disappears. |
| Project facts, feedback and the recall setting | The plugin's `facts` commands through T3 project storage | The `facts` collection keeps them after a thread disappears. A release without the collection leaves it untouched. If a later release raises its minimum reader version, this one reports `incompatible`. |
| Decision feedback and recommendations | T3 runs the plugin's commands and tasks | The project retains verdicts in `decision-feedback`. The thread's `decision-review` state holds the latest request or outcome. |
| Cited thread summaries | T3 runs the plugin’s generation task | Reservations and publications remain in the project `summaries` collection. Only a current, verified publication is displayed. |
| Historical fork facts and summaries | The original fork store | These records stay in their source store pending a verified import. The clean host does not open that database. |
| Existing TraceDecay memory and summaries | The standalone stores | Facts, assertions, feedback, evidence, purge records, summary nodes and ordered sources stay with their original writer. |
| Code candidates | The native reader for the current project and worktree | Rebuild from the checkout. No derived generation owns user-authored decisions. |

The [adoption rehearsal](ADOPTION.md) uses isolated, reviewed snapshots. The live host performs no bulk migration or dual write. The decision collection is for new, explicit file annotations. Its project revision belongs to that collection alone. Two notes citing the same file remain distinct. A worktree change or an unavailable file cannot erase a note.

Before migrating existing facts, preserve each source store's project, record ID, revision and original command identity. Resolve aliases through explicit host identities. Keep competing assertions and tombstones visible to the migration logic even if their text matches. Summary expansion needs ordered message or child-summary references, source ranges, digests and model provenance. An unavailable source cannot be recovered by assuming a pruned event stream is complete. The current plugin leaves those records where they are.

## Run without the host

After building the addon and installing the [standalone dependencies](STANDALONE.md), use the same Effect read from a standalone Node process without T3 packages. The optional SQLite file stores only decisions explicitly saved through this command. Omit `--remember` to inspect without appending a decision.

```sh
node plugin/t3/standalone.mjs "$CHECKOUT" src/lib.rs target --history "$HISTORY" --remember "Keep the public function"
node plugin/t3/standalone.mjs "$CHECKOUT" src/lib.rs target --history "$HISTORY"
```

With the same history file, registered Git worktrees share decisions under the main checkout’s canonical path. A citation keeps the identity of the checkout that supplied it. Removing a linked worktree leaves the decision available from the main checkout. If a linked checkout already has an independent decision history from an earlier development build, the command reports `incompatible` and leaves both histories intact. To adopt an earlier checkout's decisions, run the following command while that checkout is still registered. Use the same history file for both checkouts.

```sh
node plugin/t3/standalone.mjs "$LINKED_CHECKOUT" --history "$HISTORY" --adopt-history
```

Adoption validates the source path, checkout identity and revision sequence before moving any rows. It appends the decisions to the main history in one SQLite transaction and retains each original revision as `checkoutRevision`. A repeat run moves zero records. This command only handles standalone file decisions. It does not import session memory or modify T3’s database.

The host test uses an emitted remote with temporary Git and SQLite data and an in-process MCP client. Its PR provider is simulated. The provider replay tests run recorded Codex, Claude and Cursor events through the host and the emitted Node remote. They check nested approval ownership, concurrent delegates and completion after a parent goes idle. The web tests need the T3 web workspace’s Playwright Chromium installation. The Bramblewick test writes a scrubbed timeline through EventSinkV2 into temporary SQLite. It passes the emitted worker’s roster to the emitted panel and checks recorded ownership and chronology, redaction, play, pause, seeking and return to live. The browser fixture supplies the feature client, so this test covers the evidence and panel behavior without a live T3 network transport. The comparison test checks the hosted code operation, the direct project reader and the impact query against the same two saved states. It covers a small edit. Larger repositories can return partial results within the sampling limits above.
