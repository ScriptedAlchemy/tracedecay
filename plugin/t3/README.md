# TraceDecay for T3 Code

Bramblewick is a village built from your project's files, where you can walk and see what each agent is doing. T3 has one entry for it, **Bramblewick** in the project's sidebar menu. It opens beside the chat, and **Full view** gives it the whole page. It can open an exact pending request. T3 checks project membership, the live request and permissions. The plugin cannot answer, launch or approve work.

To see another project, choose it in the **Project** selector and select **Visit project**. The list contains projects available to this release in the current environment and updates when access changes. Projects with the same name also show their IDs. The chat stays on its thread during a visit, and that thread's tools wait. **Return** takes you back to its project. Choosing another thread moves the same world to that thread.

The [standalone dashboard](../../docs/dashboard.md) serves checkout review. Use the T3 remote for live agents and host activity.

On mobile, choose a project and open **Bramblewick** from project actions. It is the same world as on the web. T3 shows the list of agents, requests and recent work until the first picture is drawn, and whenever the world cannot run. From the composer's **More actions**, **Find symbol** searches the project checkout using the installed engine. A thread's worktree can contain different files.

## Native T3 reads

If one T3 action answers your question, use it directly. For example, use `t3_project_code_query` to find a symbol's callers. T3 calls the active TraceDecay release and owns the conversation, checkout, link permissions and forge credentials. These actions and the [T3 skills](#t3-skills) need no extra MCP server.

| Use in T3 | What TraceDecay supplies |
| --- | --- |
| `t3_thread_search` | `thread-search-evidence` suggests original messages cited by enabled conversation summaries or recalled facts. T3 verifies the visible source and can append it with `relatedBy`. |
| `t3_thread_read` | `thread-read-evidence` can add saved statements to the first page of messages. Each cites original items on that page. Open those items for exact wording. |
| `t3_project_code_query` and Code index in thread details | When TraceDecay is selected for code search, `code-query` answers graph questions. The row requests freshness only. A checkout can remain unindexed until the first code query. |
| `t3_project_file_history` and Prior work | `code-lineage` adds recorded thread edits alongside T3's checkpoint observations. Current symbol names require a verified checkout and a matched change. |
| `pull_request_read` and `read_issue` | `linked-work-evidence` adds up to five file observations from the linked calling thread, prioritizing unresolved current review paths T3 already fetched. The bounded sample may miss files. Check the forge diff and check head before attributing work to a PR. |

Search and history honor the project's existing opt-ins. Reading saved evidence never enables recall, schedules a summary or calls a model. Missing or invalid evidence leaves the original host read intact. A graph query needs an available selected provider.

## T3 skills

On a T3 host that supports skill packs, open **Settings → Plugins** and select the environment that runs the thread. Enable a trusted TraceDecay release that includes the pack. For code queries, also turn on **Code search in drafts and threads** under **Project intelligence**. Restart the environment when prompted and open a project.

For a task that takes several steps, choose a skill in the composer or type its full name in your message. Try `$tracedecay:assessing-impact Which tests should I run for my edits?`

| Skill | When to use it |
| --- | --- |
| `$tracedecay:routing-tracedecay` | Choose the right T3 action for a question about code, memory or history. |
| `$tracedecay:exploring-code` | Find a definition, follow calls and check the implementation in the thread's checkout. |
| `$tracedecay:tracing-functions` | Follow callers, callees or a path between functions. |
| `$tracedecay:reviewing-changes` | Review a diff against callers, tests and prior decisions. |
| `$tracedecay:assessing-impact` | Trace a change to affected callers and identify candidate tests. Static matches cannot show which tests ran. |
| `$tracedecay:project-memory` | Find a saved decision or add, correct or forget a shared [project fact](#project-memory). |
| `$tracedecay:managing-session-context` | Recover an earlier conversation or prepare a handoff. Check summaries against the original messages. |
| `$tracedecay:using-the-cli` | Get a shell command for the separately installed standalone CLI. |

T3 sends the provider a path to the selected skill on the execution host. The provider needs access to that file and the tools the skill uses. Skills grant no permissions and leave recall and summary settings unchanged.

To withdraw the pack, disable or uninstall TraceDecay in that environment and restart when prompted. T3 stops offering the pack for new messages. This leaves separately installed provider skills and instructions already sent to a provider intact. For standalone use, see [routing TraceDecay](../skills/routing-tracedecay/SKILL.md).

## Explore the squad

Bramblewick opens on the playable world. Select a character on the street to inspect the thread’s recorded work, operations, deliveries and requests. **Agents** opens the roster, on foot and in the overview. **Requests** says who asks and what for before you open one. Closing a drawer returns to the world. The observations disclosure explains coverage and omissions. In a T3 thread, **Tools** opens code inspection, summary settings and adopted memory.

Choose **Follow in world** on a live resident to travel toward their observed work. A route through town illustrates the journey between known locations. An agent’s home is separate from their last observed file. Manual controls interrupt following. Arrival leaves files and requests closed.

**Map** (M) raises the camera above the same street. Zoom, drag or select a home, creature or roster entry. Choose **Walk** (M) to return to the street. Escape closes the current drawer first. If WebGL 2 is unavailable, the accessible deployment map, roster and requests remain available. Choose **Retry village** to restore 3D.

The project opens in the village overview. Choose **Walk** to enter Market Square. **Visit project** takes you to the square, on the road to that project. Choose a footpath from the sign or with Left and Right. Hold Up to walk and Down to retrace the route. The on-screen arrows also support touch. Drag to look around. **Overlook** and **Harbor** change the camera without moving you. **Map** or Escape returns to the village.

Select a resident before walking to bring their latest completed file change to the workshop. Otherwise the walk favors an agent that needs you. At the door, **Open source** uses the owning checkout when available. **Show requests** opens the list, which says who asks and what for. **Open request** opens it in T3. The wharf shows up to three linked pull requests in that checkout and branch. From the wharf or **Harbor**, choose **Sail under bridge** to send a boat up the canal and back. The channel admits one vessel at a time. The PR number opens the linked work. Empty landmarks remain accessible. Pedestrian routes stay open even when the graph has no verified connections.

Homes take their shape from the earliest completed file change that still has a location. Recorded renames move the residents who shared a path in the same checkout and branch. Deleting the last path returns a resident to a home plot. The original observations stay in the ledger. The first file, more distinct files and a second code area add successive details. The books in the yard represent up to four paths. Scrub a home’s history to see the source observations. The ledger can include deletions and superseded changes. The history cannot establish lines of surviving code or a verified revision. Shared paths require the same known checkout.

An active resident visits the workbench or the common path. The operation count and inspector show concurrent activity. The post handles messages and delegation, a telescope represents web research and a magnifier represents file searches. A parcel marks a newly observed running child. A quiet resident stays home. Explicitly settled residents sleep when no work or request is active. Archived threads leave on catch-up. Movement illustrates the recorded activity. Select a resident to see messages with a recorded local sender and recipient, eight per page, newest first. Select the other participant to inspect their activity. The host supplies these routes without message bodies. A receipt establishes delivery only. It cannot establish when someone read a message or whether a test passed. An agent that is stopped on a request reads **Needs you** wherever it appears and shows an exclamation mark. The **Needs you** button brings each of them into view, whoever has waited longest first. Motion respects reduced motion and freezes on stale observations.

**Watch** stays with whoever needs you, and otherwise follows new work and failures, until you take the camera back. **Replay** opens a paused timeline of retained file changes and finished tools. Select **Play** to advance and **Pause** to stop at the current observation. Choose 0.5×, 1× or 2× for the speed. A new speed applies to the time left on the current observation. The slider and the previous and next buttons seek. A seek pauses on the chosen observation and residents stay in place there. During playback a resident walks to a new station when its recorded activity changes station and stays put for a repeat at the same station. Reduced motion also keeps residents in place. Playback pauses when the tab is hidden or reduced motion turns on. Moving the camera to another street pauses it too.

In a thread or project village, **Back to live** returns to the current village. Replay groups equal timestamps and hides current requests and linked work in the scene. The Agents and Requests drawers remain live. A removed or corrected record invalidates the open replay.

Each tool observation shows its recorded owner, kind and terminal status. A command can also show its recorded exit code. The replay carries these fields without command text, arguments, output or patch bodies. A failed test command remains a failure in history after a corrective edit. The edit records a change. Test verification requires a separate test result, and replay infers none from order, timing or a command’s name. Checkpoints, failed edits and missing records do not earn a house upgrade.

## Replay a local Codex recording

This is part of the [standalone dashboard](../../docs/dashboard.md), not of T3. Above its Bramblewick page, select **Open Codex recording** and choose one Codex session `.jsonl` file. The dashboard reads it in the browser and shows a separate Bramblewick with one resident named Codex recording. Select **Replay**, then **Play**. The exit control reads **Exit replay**, Watch is absent and no live claim appears. Select **Cancel import** to stop a read in progress, **Choose another recording** to replace the import, or **Return to checkout** to go back to the checkout and its selection. Leaving the page or reloading discards the import. Replay needs WebGL 2. Without it the recording opens in Map and Replay is unavailable.

The importer keeps completed `apply_patch` edits and completed command results, with their timestamps, paths, line counts and exit codes. A command shows as a test or a file search when its text matches a recognized form. Only the exit code shows how it ended. The importer leaves out prompts, messages, command text, output, patch bodies, the file name and the working directory. It also omits paths outside the recorded project, paths in `.git`, `.ssh`, `.aws`, `.codex` or `.env`, and paths with characters other than letters, digits, dot, underscore and hyphen. The page shows no requests, operations or live project streets for a recording. Malformed, unsupported, unfinished and ambiguous records are omitted and the coverage notice says so.

The importer reads up to 64 MiB and 50,000 lines, skips lines over 512 KiB, keeps up to 4,000 observations and omits a patch that names more than 64 files. It retains at most 8,000 patch file changes. A file that mixes sessions or holds no supported observation is rejected. The file stays on your machine. The import makes no network request, and a browser check with canary values found none of the omitted content in the page, address or browser storage.

## Read the repository

With native filesystem access, every file is a building and every folder a neighbourhood. A folder’s streets begin at a gate with its name, and you walk in under it. Fingerposts point to its subfolders. Folders that hold no files of their own share the first gate inside them. The **Village footpath** sign in Market Square lists the files and gates nearby. Select one and walk to it, or choose **Go to gate**. At the guild hall, **Parent folder** walks to the gate of the folder around the one you are in.

The card at a gate gives the full path, the file count, changes, code links to the folders beside it and the agents who last worked inside. A submodule or another repository has a gate too. **Walk into** opens its streets, or the card says why it’s closed. In a plain folder without Git, **Enter folder** opens a one-level list instead.

A project can hold several checkouts. Each repository that T3 lists in the project’s folder, and each submodule that is checked out, has its own land, revision and code links. Walk in from its entrance. An entrance that cannot be opened says why. T3 lists the repositories it finds in a project, and TraceDecay adds the submodules that Git records using exclusion decisions from T3 for the current read. `ignoreRepositories` in the project’s `t3.json` applies to both: an ignored repository keeps an entrance with its name, but it stays closed. It stays closed even if the file spells its path in another case or through a link. A repository that you add to the project yourself is open even if that file names it. A repository keeps its land when you move it inside the project, or take it out and bring it back. Another repository in the same place gets land of its own. So does a copy, for as long as the original is anywhere in the project. An archived project keeps its place too, so no other project moves or takes it. Land and streets always follow the same repository: a new clone gets both once the original is gone, also after a squash or a restarted history. For a project folder outside Git, TraceDecay uses T3’s folder listing to locate repository entrances by ID. Loose files stay off the map. An incomplete listing cannot withdraw your selected repository. T3 checks access again on each read.

**Find file** takes a file name or any part of a path, and offers files while you type. A path inside a repository or submodule leads to that checkout, even if another one has the same path. **Walk to file** checks the address and guides you to the gate. **Visit workshop** in a resident’s ledger uses the same route. **Inspect file** opens the source tools when available. If you change active threads in a compatible T3 panel, the camera follows the operator to the new address. Movement controls interrupt the trip. **Go to** resumes a trip to a file, and **Follow** one to an agent.

Choose **Code warnings** in the square to check the surveyed buildings. A gold sign marks the nearest visible file or enclosing directory. **Find warning** goes to the first marked gate. Expand its summary to inspect the path, declaration, line and evidence. T3 samples up to 64 files and 512 KiB. A missing incoming reference is a review candidate. Dynamic imports, callbacks and external callers can affect the result.

Code links at a gate identify both endpoints and the evidence for each direction. **Guide me** traces a route to the other building. The native engine checks the checkout, HEAD, source digests and graph generation. It withholds stale, conflicting and guessed links. Coverage remains partial. Traffic counts come from recorded work. Walking around the world adds no traffic.

The coast has gates for up to twelve checkouts of one repository. Inside T3 a survey reads only its own checkout, and T3 lists the linked worktrees beside it. Their gates can therefore appear a little after the streets. **Walk into worktree** opens one, and **Return to the project’s checkout** leads back. If the list is late, incomplete or could not be read, the walk says so and keeps the gates it already has. A worktree that T3 has registered as another project has no gate here. Use that project’s own gate.

Branch wear uses the observed age and the distance from the locally known base branch. Missing distance stays unknown. T3 gives neither for a linked worktree, so its gate shows no wear until you walk in.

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

For an installed trial, see [the canary guide](CANARY.md). For a build without a T3 checkout, use a trusted [feature SDK export](DISTRIBUTION.md#portable-feature-sdk). For a source build, use the T3 revision named by `T3_PIN_SHA` in the [integration workflow](../../.github/workflows/td-remote-t3-bazel.yml). Use an isolated profile for development. Fork databases have a different migration history and cannot be opened by this host. Install its workspace dependencies and the TraceDecay dashboard dependencies first. Run these commands from the TraceDecay root with the Node version pinned by that T3 checkout.

```sh
node plugin/t3/build.ts "$T3_ROOT"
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
node plugin/t3/selection.ts http://127.0.0.1:41234/mf-manifest.json /federation/tracedecay/mf-manifest.json
```

Use the same release in the server's `T3CODE_FEATURE_PLUGINS` and the web build's `VITE_T3CODE_FEATURE_PLUGINS`. Merge the entry into any existing selection and retain the other plugins. The command writes JSON to standard output. It leaves the running host and installed selections alone.

## Evidence and limits

The worker reads canonical host records and stores a per-project checkpoint and bounded thread summaries. It reads threads only while Bramblewick, its list or a delegation query asks for them, and stops about 30 seconds after the last request. These include display names, operation labels, pending request reasons, identities and statuses. The owning thread can also supply its checkout label and branch, an opaque checkout identifier, and saved issue and pull request links. The village displays the last saved pull request snapshot and its sync time. A branch match alone does not associate an agent with a pull request. Raw transcripts, native item references and tool output bodies stay out of the collection. Removing a thread removes its summary on catch-up. Disabling the worker stops updates and does not purge the collection.

Saved threads fall behind while nobody asks, so the first answer after a pause is never called current. While the worker catches up, readers get the saved threads marked as updating. T3 confirms each one first, so archived, deleted and moved threads disappear at once. Counts then carry a plus because newer threads can be missing. A rebuild starts with the threads that are running, keeps the saved rows and withholds the checkpoint until it finishes. If the last reader leaves first, the next one continues it. T3 keeps about a day of change events, so a project that nobody opened for longer is read again in full. Rows from an older worker version are cleared first. Incomplete reads are labelled. Replay reconstructs retained observations, with gaps when the host lacks evidence, a record exceeds a read limit or ownership is unknown. It does not rerun tools or reconstruct every intervening state. If T3 withholds request navigation, open the request's conversation instead. Inspection results stay read-only when T3 cannot verify the owning checkout. Bramblewick refreshes after activity and checks the stored revision every five seconds while visible.

### Project screens on web, desktop and mobile

Open **Bramblewick** from the project's sidebar menu to see who needs you, every agent and the recorded operations. Where the world cannot run, T3 shows the same roster as a list. The list is read-only, and a pending request in it opens in its conversation. Choose **Next page** for more threads or **Refresh** to start again with the latest activity. If the roster changes between pages, refresh to continue.

Open [**Conversation summaries**](#conversation-summaries) in **Settings → Plugins → TraceDecay**. Choose a project under **Applies to**. Changes apply to the whole project.

Web and desktop also offer file actions and search results. To summarize earlier turns, use **Tools** in Bramblewick there. You can use enabled TraceDecay tools in a conversation on mobile because they run on the execution host. A `tracedecay recall <path>` message sent from a phone is accepted like one sent from the web.

### Provider lifecycle and compaction

The hosted plugin installs no provider hooks. See [hosted evidence and standalone hooks](HOSTED-EVIDENCE.md) for the source of each observation and the workflows that still need a standalone client. T3 records runs, messages, file changes, tool activity and pending requests. The TraceDecay worker uses the host's project change feed to refresh its view. A change can cover several events, so consumers must reread the current records.

When a provider reports compaction, Bramblewick shows the last status and time T3 recorded for the owning thread. The worker uses the host's bounded `readLatestCompaction` at the thread's revision without loading the provider's summary. Conflicting latest statuses or unavailable evidence leave the indicator blank and report a coverage gap. The provider stays unconfirmed when T3 cannot identify the originating provider instance. Compaction alone never triggers a model call, session replacement or memory write.

## Inspect a worktree and save a decision

Build the native release on the target machine. The development packager accepts
macOS and Linux on arm64 or x64, and Windows x64 with MSVC. Publish only targets
that pass the [qualification check](DISTRIBUTION.md#qualify-every-target) on a
matching host.

```sh
bazel build //engine/node:addon
node plugin/t3/build.ts "$T3_ROOT" --engine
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

To measure the emitted panel separately, run `BRAMBLEWICK_SCALE=full pnpm exec rstest run --root plugin/t3 --include test/benchmarks/bramblewickScale.bench.ts` with the same environment. It checks synthetic populations of 1, 10, 50 and 200 residents. After the request appears, the fixture holds a roster refresh open, samples the JavaScript heap and opens the request by keyboard or touch. Use `inputToOpenMs` for latency from the final input to the host callback. The longer `eventToOpenMs` includes automated navigation and the wait for that refresh to start. The [long-run workflow](../../.github/workflows/long-run.yml) runs the same command every week.

For an offline distribution, run `node plugin/t3/package.ts "$T3_ROOT" "$OUTPUT"` with a new output directory. The packager stages the selected remote under `public` and the locked release, resources and selection under `plugin-artifacts`. For installation on another execution host, distribute the server-only companion and publish its SHA-256 separately through a trusted channel. See [Distributing the T3 feature release](DISTRIBUTION.md) for target selection, verification and rollback. The command leaves existing installations alone. The helper exchanges at most 65,536 bytes per request or response, including the frame. The pinned T3 standalone executable can use its embedded Node runtime. Electron can run the helper in Node mode.

For a development host, regenerate the selection after building. Use `plugin/t3/dist/resources` as the resource root for this release when staging the host. T3 verifies the compressed and expanded addon digests and stages a read-only copy once per release registration. Concurrent workers and replacement children share it. Only a worker process loads the native library. The primary reader and up to two additional repository readers share one engine owner that retains at most two canonical checkouts per worker. Visiting a third checkout evicts the least recently used generation. Lineage proofs, map samples and place programs use short-lived engines that never displace a retained generation. On a saved edit, the native engine reuses verified extraction from the last sealed generation and rebuilds affected bindings. Shutdown releases the in-memory generations. A new release registration stages a fresh copy. A build without `--engine` can still read saved decisions.

In a T3 conversation, open Bramblewick, then **Tools** and **Code impact and decisions**. Supply a repository-relative source path and an optional symbol. Select a candidate to open its current file and line in the conversation workspace. The [release descriptor](src/release.ts) lists the read tools and project worker version. Use the matching addon from the same build. Warm symbol and caller queries select bounded native rows from the retained generation.

| Tool | Scope and limits |
| --- | --- |
| `impact` | Inspects a path and optional symbol in the admitted checkout, or in a registered folder when you pass its `repository` ID from `code-repositories`. A project folder that holds several repositories needs the ID. Reading source requires filesystem read permission. |
| `code-query` | Runs a bounded code query through the native worker with filesystem read permission. Use `dead-code` for conservative [review hints](CODEGRAPH.md#review-unused-code) about the whole checkout or one file. |
| `code-repositories` | Use `{}` for registered folders or `{"worktrees":true}` for linked checkouts. Pass the selected ID to `code-query` as `repository` or `worktreeId`, respectively. |
| `code-lineage` | Checks recorded tool edits against saved lines and declaration ranges for a file and optional symbol. |
| `discover-delegation` | Finds local delegated threads. Follow `next` even when a path filter gives an empty page. |
| `expand-delegation` | Reads one authorized descendant’s repository list or edit evidence. [Follow an edit to its run](HOSTED-EVIDENCE.md). |
| `decision-search` | Lists project decisions without a worker. A query requests native ranking, which requires filesystem read permission. A search reads up to 16 pages of 64 records at one project revision, ranks up to 128 lexical matches and returns up to 16 results. The response marks partial coverage when a limit cuts the search short. Stored citations have unverified file freshness. |
| `memory-search` | Searches [project facts](#project-memory) and file decisions together, or reads one fact by ID. Pass `next` as `cursor` for the same search. If either collection changes, start again without a cursor. Each cited file is checked in the registered checkout that the citation names. Checking a cited file requires filesystem read permission. |
| `fact-save`, `fact-edit`, `fact-supersede`, `fact-restore`, `fact-forget`, `fact-feedback` | Change project facts, in every permission mode and without an approval prompt. Each call needs a command ID and the memory revision it last read. |
| `project-summaries` | Searches saved [conversation summaries](#conversation-summaries) in every thread of the project with `{ "query": "storage" }`, or lists the newest with empty input. Add `threadId` for one thread. Pass `next` as `cursor` for the same search. If the collection changes, start again without a cursor. The `generation` field distinguishes off, paused, enabled and stopped. A stop includes its reason and time. You can still read saved summaries while generation is stopped. Searching never calls a model. |
| `project-summary` | Reads one summary with `{ "id": "…" }`. Add `"source": 1` for the original messages and follow `next`. |
| `person-recall` | Searches original web and phone messages, including in delegated threads whose turns are still running. Matches literal words, other word forms and near spellings in one pass, and labels each result. Quoted phrases require the original words. Results carry the thread's title and ID and the item ID, not one hit per thread. Add `threadId` to narrow the read. Follow `next` as `cursor` even after an empty page; restart on `conflict`. Large projects can take several bounded reads. This reads T3 evidence and never needs a summary, model call, or transcript copy. |
| `compare-thread-activity` | Compares the local thread with one linked thread. Put the destination `environmentId` and `threadId` in the input. Each result carries its own revision and coverage. If the linked environment cannot answer, the error says why when T3 knows: for example, the link expired, the environment did not answer, or it runs another TraceDecay version. |
| `thread-activity` | Reads the thread revision and counts up to 100 messages and 100 runs. Partial coverage means at least one count is a lower bound. This is the only tool that opts into linked environments. Pass the destination environment and thread IDs. |

T3 owns peer discovery, routing and admission. Both hosts must agree on the plugin, tool, operation and version for a linked read. The destination checks the pairing when it admits the HTTP request. Revocation blocks the next request. An admitted read may still finish. Unlinking at the sender before the response arrives prevents delivery of that result.

T3 grants worker reads to an MCP provider only for its own thread and only with the `project-code` capability. An external client needs explicit filesystem read access. A full-access mode label alone does not grant it. T3 checks the session before dispatch and before returning the result. Linked callers cannot use the local worker. The plugin never opens a network listener.

Search for saved decisions from a thread. Without a thread, the search says so. A result opens as a card in Bramblewick, which walks to the cited file. Choose **Open cited file** there to read it. TraceDecay reads that decision revision again. T3 opens the file only when the selected thread's checkout and saved file match the citation. A changed file requires a new inspection before you can save another decision. The panel keeps your draft.

When you open a saved source file in a T3 thread, expand **Callers and tests** and choose a declaration. The view lists direct callers and tests that may reach that declaration through other functions. It uses the saved text, including in an editable preview. Results are hidden if the saved source digest, checkout or index generation changes. The contribution is absent on draft threads, external files, rendered Markdown and incomplete previews. File locations in this view are plain text.

For explicit recall, send a user message containing only `tracedecay recall src/lib.rs` with the relevant path. Send `tracedecay scout` to look for a decision about a recent completed edit. The optional contributor verifies the original user message and selects decisions for the current worktree from up to 64 records for the path. Recall returns up to four decisions within the host’s 1,024-token allowance and labels file freshness unverified. The contributor checks the selection again before dispatch and consults delivery history for the message to avoid retrying an accepted or uncertain send. The host resolves checkout aliases and verifies Git worktree membership. A missing identity service or a changed binding withholds the context. An explicit replacement attempt can still send the user message without the recalled text.

For an explicit comparison with a linked pull request, pass `linkedPullRequest` with `host`, `repository` and `number` to the impact tool. T3 verifies that link and supplies check statuses. The response keeps missing head and observation time unknown and flags placeholders separately. A matching head refers only to the local commit. Checks may come from another snapshot and cannot certify local edits. The impact tool makes this comparison on demand. The village does not poll a forge.

The helper considers Git-listed tracked and unignored source files. It rejects traversal and symlinks and requires a Git worktree root in the project's repository. It prioritizes requested files, literal search matches, nearby sources and tests. Matching text only selects files for native analysis. It cannot establish a symbol or a call edge. Nearby context fills a sample of up to 64 files and 512 KiB. Requested files and literal matches can expand the total to 256 files and 1 MiB, with at most 512 open attempts. Questions that follow uses of a declaration in a larger checkout [walk the whole repository](CODEGRAPH.md#which-files-a-question-about-uses-reads) instead. Their answer lists the places that name the declaration and could not be resolved. It never shows that a declaration has no other use. On checkouts with over 4,096 tracked source files, another path-qualified query can narrow untracked discovery and literal matching to a reported ancestor directory. Tracked paths and requested endpoints remain eligible. Cross-directory matches can be missed. Repeated reads reuse the generation when the selected contents and HEAD match. A second capture checks the selected sources and HEAD before returning results. Changes during indexing invalidate the snapshot. Other results are partial. Callers and reaching tests are static candidates. A dense graph can exceed the test attribution budget. An empty list in that case gives no evidence about test coverage.

After an edit, the native owner builds a private successor from the current sealed generation and extracts only changed source rows. It retains one committed generation per checkout and releases superseded history. A failed or cancelled candidate leaves the previous generation intact. This reuses sealed extraction artifacts; it does not keep Tree-sitter edit state between requests. Status reads use the native census without transferring the full graph across Node-API.

For Rust callers and references, the helper can report a direct call site as a heuristic candidate when the receiver’s variable name resembles the method owner’s name and the sampled method name is unique. The receiver type is unresolved. Graph traversal and reaching-test queries exclude these candidates.

The host stores each new decision in the project `decisions` collection, separately from derived `execution` summaries. The record cites the originating thread, worktree, path and SHA-256 of the inspected file. The native source digest describes the same bytes. The panel compares the saved digest with the inspected file and reports changed, unavailable and different-worktree sources. It shows the four latest decisions per path. Before accepting a new save, the host invokes the plugin’s validator with the authorized project worker. A missing file, a changed digest or a different checkout blocks the write. Saving uses the collection revision and a command receipt. The `knowledge/remember` v2 receipt holds the decision revision. After an accepted save or replay, the panel rereads authorized history. Historical v1 receipts can contain text until retraction. An uncertain save can be retried with the same ID and input in the mounted panel. A conflicting write requires a fresh inspection.

Notes are saved as written, including any password in them. Conversation summaries send the cited messages to the model unchanged.

To remove a decision, choose **Retract decision**, check the path and note, then choose **Confirm retraction**. Cancel leaves the decision intact. A confirmed retraction removes the record, scrubs its source from stored context in the project’s existing threads and erases old command results linked to the project commit. Exact retries keep the v2 acknowledgement or report an erased result. If the outcome is unclear, use **Retry same retraction**. Starting with v8, retraction also clears assisted-review snapshots for that decision revision across threads in the same project. It cannot recall text already sent to a provider, remove independent copies in transcripts or summaries, or locate a historical receipt with no project commit.

## Project memory

A fact is a decision, constraint, convention or note that belongs to the whole project. It holds up to 12,000 characters, 16 tags and eight optional citations, within 48,000 bytes. A citation names a file by path, worktree and SHA-256, or quotes a message in a thread. Decisions about a file keep their own form and collection.

In **Tools**, open **Project memory** to search facts and file decisions, or to add, edit and forget a fact. Agents use the tools listed above. **Edit** replaces the text in place and drops earlier feedback. **Supersede** saves a replacement and takes the old fact out of search and recall. **Restore** brings a superseded fact back and keeps its replacement.

**Forget** is permanent. It deletes the record and erases the fact from the context T3 stored for this project's threads. A mark with the ID stays, so a late change is refused. If an agent saved or read the fact with a tool, that conversation's history keeps the text, and other agents can still read it there. Text already sent to a model cannot be recalled. Supersede an outdated fact instead of forgetting it, so the project keeps what it used to believe. A superseded fact can still be forgotten. Facts are saved as written, including any password in them.

Every change names the memory revision its author last read. A retry with the same command ID returns the first result. A retry with a new command ID gets a conflict, so nothing is saved twice. A change to an unknown or forgotten ID is refused with the reason, and nothing is stored. So is an edit, a second supersede or a vote on a superseded fact.

An open panel looks for changes from other conversations every five seconds. If the fact you are editing was forgotten or superseded, the panel closes the draft. If a refresh cannot read project memory, the list stays as it was and the panel says it may be out of date until a search or a later refresh succeeds.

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

Use the model picker to see which providers support plugin requests for this project. A provider can support chat alone. For example, the OpenCode driver in the pinned T3 host supports chat but does not offer plugin generation. The list reflects project settings, availability and known usage limits. Both forms omit model IDs longer than 256 characters, the command input limit. T3 checks the selected provider account and settings again at dispatch. A change, a pre-v6 selection or a restart with an unidentified account requires fresh consent. T3 can only detect account changes the driver reports. To choose again, reopen the review form or change **Summary model** in [Conversation summaries](#conversation-summaries). T3 never substitutes a configured HTTP generator. To use a separate endpoint for assisted review, choose **Configured HTTP text generator** and enter its T3 instance ID and model.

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

## Conversation summaries

In T3, TraceDecay's lossless context memory (LCM) saves short summaries of completed turns with citations to the original messages. You can search summaries across a project, and T3 can reuse them when handing a thread to another provider. T3 keeps the original conversation. The switch leaves provider compaction and [project memory](#project-memory) unchanged. It does not import standalone LCM history.

This release requires a T3 host with plugin screens, project model lists for plugins (`FeatureServiceInvocation.generationModels`), project commands, handoff summaries and a [file index](DISTRIBUTION.md#the-t3-that-a-release-needs).

Summaries are off by default. T3 controls whether TraceDecay can call models in the background. You choose which projects to summarize. Requests may use your subscription quota or incur API charges.

1. In the environment that runs the project, open **Settings → Plugins → TraceDecay**.
2. Select **All projects**. Under **Model use**, turn on **Background model calls** or **Call a model in the background** on mobile. This permission and the daily limit apply to TraceDecay across the environment. Granting permission alone leaves summaries off.
3. Choose one project at the top of Settings or under **Applies to** on mobile. Open **Conversation summaries**.
4. Turn on **Summarize conversations**. Choose a provider and model in T3's **Summary model** picker. Set **Requests per hour** for this project. TraceDecay has no default or fallback model.
5. Select **Review settings**. Check the model and limit, then select **Enable summaries** to confirm.

To change the model or hourly limit, select **Review settings** after editing, then **Save changes**. If summaries stopped, fix the cause shown under **Project status**. Select **Review settings**, then **Retry summaries**. The project switch can stay on even when T3 blocks background calls.

To pause, turn off **Summarize conversations**, select **Review settings**, then confirm with **Pause summaries**. You can pause even if the model is unavailable. To resume, turn the switch back on, review the settings and select **Enable summaries**.

A choice is tied to the provider’s account and settings. If they change, T3 no longer accepts the saved choice, and the settings ask you to choose again. For a Claude instance with a custom endpoint, set `T3CODE_CLAUDE_PIN_ROUTE=1` in its environment next to the endpoint and token. Without it, T3 cannot recognize the instance after a restart, and you have to choose the model again each time.

After each finished turn, one task chooses the messages and a second one sends the request, so the model gets nearly all of the 30 seconds that T3 allows a task. A request carries at most 8,000 bytes: the message that started the turn, the final answer, and the newest messages between them that fit. A message that is too long keeps its beginning and its end, and the model is told how much is missing in between and how many messages were left out. Messages from agents, the command line and schedules count like yours, and the model is told that no person typed them. The model is asked for up to four short statements. At 30 tokens a second they take about 12 seconds, which leaves time for a slow start. Only text is sent. Tool calls, their output, reasoning and attachments stay in T3.

| What happens | What TraceDecay does |
| --- | --- |
| You turn summaries on | Only turns that start afterwards count. For earlier ones, open **Tools → Project summaries** in a thread and select **Check this thread’s earlier turns**. It shows the number before you start any, and starts up to eight at a time, the newest first. Turns that failed before come after those not tried yet. |
| A turn has no text that can be sent, such as one whose final answer is over 24,000 characters | It gets no summary and no request. It leaves the list of earlier turns once TraceDecay has looked at it, until you make another choice. |
| Several turns finish together | It sends one request at a time across all projects. |
| The hourly limit is reached, or the thread is busy | The turn waits. It continues after the thread’s next finished turn, or when you start it under **Check this thread’s earlier turns**. Nothing polls. |
| A request takes too long | After dispatch, TraceDecay tries once more with a shorter prompt, keeping the beginning and end of each long message. If the same text would be sent again, it skips the turn. If T3 confirms that nothing was sent, TraceDecay retries with the full text. After a second timeout of the same kind, the turn is skipped and counted. |
| Three turns in a row fail under the current model choice | Summaries stop, and the settings show why. |
| The selected provider is unavailable, no longer lists the model, or refuses the request | **Project status** names the provider instance and why summaries stopped. Reconnect the provider, choose a listed model, or check its quota before selecting **Retry summaries**. |
| T3 stops during a request | The request is never repeated, because it may have been charged. |
| You turn summaries off or change the model | Nothing more is sent under the old choice, including earlier turns you had started. Saved summaries stay in place. While summaries are off, TraceDecay skips thread checks and hides saved summaries until you turn them back on. |

The settings show how many requests went out in the last hour and the median time of the last 50.

Every read checks a summary against the messages it cites. If a message changed, or its thread is archived or deleted, the summary is hidden. Records hold references to messages, not their text. Reading a summary shows which part of a long message the model did not see. The settings offer to delete the summaries of deleted threads after you confirm the cleanup in T3.

When a thread moves to another provider and its history does not fit, T3 asks for summaries that can stand in for messages. TraceDecay offers saved ones for messages that the model saw in full, and only while summaries are on. A message with an attachment is never replaced. It answers within a second and starts no model. If T3 asks again about the same messages, as a context restart does, it gets the same summaries as long as the messages are unchanged. T3’s own handoff covers everything else.

## Availability and recovery

Disabling the release stops its worker, removes its tools and withdraws its context contributor. Project storage retains decisions and derived checkpoints. Re-enabling a compatible release lets the worker catch up. Without the native reader, decision listing still works. Source inspection and native ranking report unavailability.

The remote provides no services to other plugins or to T3. T3 runs the completion task and owns generation and project storage. Automated fact curation is separate from this loop. The federation host does not load that fork's intelligence services or provide a fallback engine.

## Storage ownership

| Records | Current writer | What survives a rebuild |
| --- | --- | --- |
| Conversations, execution owners, request controls and PR links | T3 | The worker rereads the host. It can replace its entire `execution` collection. |
| Cited decisions created in the panel | The plugin's `knowledge` command through T3 project storage | The separate `decisions` collection retains each revision, citation and originating thread ID after a thread disappears. |
| Project facts, feedback and the recall setting | The plugin's `facts` commands through T3 project storage | The `facts` collection keeps them after a thread disappears. A release without the collection leaves it untouched. If a later release raises its minimum reader version, this one reports `incompatible`. |
| Decision feedback and recommendations | T3 runs the plugin's commands and tasks | The project retains verdicts in `decision-feedback`. The thread's `decision-review` state holds the latest request or outcome. |
| Conversation summaries | T3 runs the plugin’s tasks | The project’s `project-summaries` collection holds the settings, the usage counts, and each summary with references to its messages. The `summaries` collection of earlier releases stays in T3’s database, and nothing reads it. |
| Historical fork facts and summaries | The original fork store | These records stay in their source store. The clean host does not open that database, and there is no importer. |
| Fork records imported by an earlier release | None | They stay in T3 project storage under `project-adoption`. This release does not declare that collection, so it neither reads nor deletes them. |
| Existing TraceDecay memory and summaries | The standalone stores | Facts, assertions, feedback, evidence, purge records, summary nodes and ordered sources stay with their original writer. |
| Code candidates | The native reader for the current project and worktree | Rebuild from the checkout. No derived generation owns user-authored decisions. |

The live host performs no bulk migration or dual write. The decision collection is for new, explicit file annotations. Its project revision belongs to that collection alone. Two notes citing the same file remain distinct. A worktree change or an unavailable file cannot erase a note.

Before migrating existing facts, preserve each source store's project, record ID, revision and original command identity. Resolve aliases through explicit host identities. Keep competing assertions and tombstones visible to the migration logic even if their text matches. Summary expansion needs ordered message or child-summary references, source ranges, digests and model provenance. An unavailable source cannot be recovered by assuming a pruned event stream is complete. The current plugin leaves those records where they are.

## Run without the host

After building the addon and installing the [standalone dependencies](STANDALONE.md), use the same Effect read from a standalone Node process without T3 packages. The optional SQLite file stores only decisions explicitly saved through this command. Omit `--remember` to inspect without appending a decision.

```sh
node plugin/t3/standalone.ts "$CHECKOUT" src/lib.rs target --history "$HISTORY" --remember "Keep the public function"
node plugin/t3/standalone.ts "$CHECKOUT" src/lib.rs target --history "$HISTORY"
```

With the same history file, registered Git worktrees share one decision sequence. A citation keeps the identity of the checkout that supplied it. Removing a linked worktree leaves the decision available from the main checkout. Decisions that identify a checkout only by path, as earlier development builds saved them, are refused as `incompatible` and left unchanged.

The host test uses an emitted remote with temporary Git and SQLite data and an in-process MCP client. Its PR provider is simulated. The provider replay tests run recorded Codex, Claude and Cursor events through the host and the emitted Node remote. They check nested approval ownership, concurrent delegates and completion after a parent goes idle. The web tests need the T3 web workspace’s Playwright Chromium installation. The Bramblewick test writes a scrubbed timeline through EventSinkV2 into temporary SQLite. It passes the emitted worker’s roster to the emitted panel and checks recorded ownership and chronology, redaction, play, pause, seeking and return to live. The browser fixture supplies the feature client, so this test covers the evidence and panel behavior without a live T3 network transport. The comparison test checks the hosted code operation, the direct project reader and the impact query against the same two saved states. It covers a small edit. Larger repositories can return partial results within the sampling limits above.
